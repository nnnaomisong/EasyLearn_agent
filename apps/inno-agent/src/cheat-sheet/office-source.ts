import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { Readable } from "node:stream";
import JSZip from "jszip";
import { XMLParser } from "fast-xml-parser";

type Node = { [tag: string]: unknown; ":@"?: Record<string, string> };
type LocatedText = { position: string; text: string; gap?: string };

const parser = new XMLParser({
	preserveOrder: true, ignoreAttributes: false, parseTagValue: false, trimValues: false,
});
const local = (name: string) => name.split(":").at(-1)!;

function* elements(nodes: Node[]): Generator<{ name: string; node: Node; children: Node[] }> {
	for (const node of nodes) {
		for (const [name, value] of Object.entries(node)) {
			if (!Array.isArray(value)) continue;
			yield { name: local(name), node, children: value as Node[] };
			yield* elements(value as Node[]);
		}
	}
}

async function xml(zip: JSZip, path: string): Promise<Node[]> {
	const entry = zip.file(path);
	if (!entry) throw new Error("Required OOXML part missing");
	const chunks: Buffer[] = [];
	let length = 0;
	for await (const chunk of new Readable().wrap(entry.nodeStream())) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		length += bytes.length;
		if (length > 3 * 1024 * 1024) throw new Error("OOXML part too large");
		chunks.push(bytes);
	}
	const text = Buffer.concat(chunks).toString();
	if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error("Unexpected OOXML DTD");
	return parser.parse(text) as Node[];
}

function paragraphs(raw: Node[]) {
	const nodes = [...elements(raw)];
	const lines = nodes.filter((n) => n.name === "p").map(({ children }) =>
		[...elements(children)].filter((n) => n.name === "t")
			.map((n) => n.children.map((child) => String(child["#text"] ?? "")).join("")).join("").trim(),
	).filter(Boolean);
	const partial = nodes.some((n) => ["pic", "drawing", "oMath", "oMathPara", "oleObj", "graphicFrame", "AlternateContent"].includes(n.name));
	return { lines, partial };
}

export async function readOfficeText(path: string): Promise<LocatedText[]> {
	const zip = await JSZip.loadAsync(await readFile(path));
	if (path.toLowerCase().endsWith(".docx")) {
		const { lines, partial } = paragraphs(await xml(zip, "word/document.xml"));
		// Word pagination depends on a renderer. Paragraph ordinals refer to
		// non-empty text paragraphs in the main OOXML document.
		const groups: LocatedText[] = [];
		for (let i = 0; i < lines.length; i += 12) {
			groups.push({ position: `正文文字段落 ${i + 1}–${Math.min(i + 12, lines.length)}`, text: lines.slice(i, i + 12).join("\n") });
		}
		if (partial) groups.push({ position: "正文", text: "", gap: "包含图形、嵌入对象或公式，完整性待核对" });
		if (!groups.length) groups.push({ position: "正文", text: "", gap: "无可读文字" });
		return groups;
	}
	const relationships = new Map([...elements(await xml(zip, "ppt/_rels/presentation.xml.rels"))]
		.filter((n) => n.name === "Relationship" && n.node[":@"]?.["@_Type"]?.endsWith("/slide")
			&& n.node[":@"]?.["@_TargetMode"] !== "External")
		.map(({ node }) => [node[":@"]?.["@_Id"], node[":@"]?.["@_Target"]]));
	const slides = [...elements(await xml(zip, "ppt/presentation.xml"))].filter((n) => n.name === "sldId");
	if (slides.length > 300) throw new Error("Too many slides");
	const result: LocatedText[] = [];
	for (const [index, slide] of slides.entries()) {
		const position = `原件第 ${index + 1} 张幻灯片`;
		const key = Object.entries(slide.node[":@"] ?? {}).find(([attribute]) => attribute.endsWith(":id"))?.[1];
		const relation = relationships.get(key);
		const target = relation && (relation.startsWith("/") ? relation.slice(1) : posix.normalize(`ppt/${relation}`));
		if (!target || !/^ppt\/slides\/[^/]+\.xml$/.test(target)) {
			result.push({ position, text: "", gap: "原片关系无法解析" });
			continue;
		}
		try {
			const { lines, partial } = paragraphs(await xml(zip, target));
			result.push({ position, text: lines.join("\n"),
				gap: !lines.length ? "无可读文字" : partial ? "图片、公式或嵌入对象完整性待核对" : undefined });
		} catch {
			result.push({ position, text: "", gap: "原片内容无法解析" });
		}
	}
	return result.length ? result : [{ position: "演示文稿", text: "", gap: "未发现幻灯片" }];
}
