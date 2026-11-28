import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { readOfficeText } from "./office-source.js";

async function useArchive(name: string, parts: Record<string, string>) {
	const root = await mkdtemp(resolve(tmpdir(), "cheat-office-test-"));
	try {
		const zip = new JSZip();
		for (const [path, value] of Object.entries(parts)) zip.file(path, value);
		const archive = resolve(root, name);
		await writeFile(archive, await zip.generateAsync({ type: "nodebuffer" }));
		return await readOfficeText(archive);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

describe("native Office reading", () => {
	it("uses presentation relationships and original order instead of slide part filenames", async () => {
		expect(await useArchive("notes.pptx", {
			"ppt/presentation.xml": '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>',
			"ppt/_rels/presentation.xml.rels": '<Relationships><Relationship Id="rId1" Target="slides/slide1.xml" Type="x/slide"/><Relationship Id="rId2" Target="slides/slide2.xml" Type="x/slide"/></Relationships>',
			"ppt/slides/slide1.xml": "<p:sld><p:pic/></p:sld>",
			"ppt/slides/slide2.xml": "<p:sld><a:p><a:r><a:t>双旋</a:t></a:r></a:p></p:sld>",
		})).toEqual([
			{ position: "原件第 1 张幻灯片", text: "双旋" },
			{ position: "原件第 2 张幻灯片", text: "", gap: "无可读文字" },
		]);
	});

	it("uses stable Word body positions and preserves XML entities", async () => {
		expect(await useArchive("requirements.docx", {
			"word/document.xml": "<w:document><w:body><w:p><w:r><w:t>A4 &amp; 单面</w:t></w:r></w:p></w:body></w:document>",
		})).toEqual([{ position: "正文文字段落 1–1", text: "A4 & 单面" }]);
	});
});
