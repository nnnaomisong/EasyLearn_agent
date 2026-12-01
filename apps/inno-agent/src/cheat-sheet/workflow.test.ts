import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EvidenceRequest, EvidenceResult, WikiEvidence } from "./evidence.js";
import { CheatSheetError } from "./model.js";
import { CheatSheetWorkflow, defaultSettings } from "./workflow.js";

vi.mock("node:worker_threads", async () => {
	const { EventEmitter } = await import("node:events");
	const { writeJson } = await import("../storage/file-store.js");
	return { Worker: class extends EventEmitter {
		constructor(_url: URL, { workerData }: { workerData: { action: string; path: string; data: unknown } }) {
			super();
			queueMicrotask(() => {
				if (workerData.action === "save") writeJson(workerData.path, workerData.data);
				this.emit("message", { ok: true, data: {
					pages: [{ pageNumber: 1, text: workerData.path.endsWith("exam.pdf") ? "仅考 AVL 旋转。纸型：Letter，必须双面，最多 3 张"
						: workerData.path.endsWith("prohibition.pdf") ? "考试禁止先右旋"
						: workerData.path.endsWith("conditional-inline.pdf") ? "考试中步骤为先右旋，仅在补考时适用"
						: workerData.path.endsWith("conditional-next.pdf") ? "考试中步骤为先右旋。仅在补考时适用"
						: workerData.path.endsWith("authority.pdf") ? "考试中步骤为先右旋"
							: workerData.path.endsWith("second.pdf") ? "先右旋。平衡因子是左子树高度减右子树高度。"
								: workerData.path.endsWith("first.pdf") ? "先左旋" : "AVL 旋转" },
						...(workerData.path.endsWith("second.pdf") ? [{ pageNumber: 2, text: "第一步向右做一次旋转" }] : [])],
				} });
				this.emit("exit", 0);
			});
		}
	} };
});

function pdf(width = 595, height = 842, count = 1) {
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		`<< /Type /Pages /Count ${count} /Kids [${Array.from({ length: count }, (_, i) => `${i + 3} 0 R`).join(" ")}] >>`,
		...Array.from({ length: count }, () => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] >>`),
	];
	let text = "%PDF-1.4\n";
	const records = ["0000000000 65535 f "];
	for (const [index, object] of objects.entries()) {
		records.push(`${String(text.length).padStart(10, "0")} 00000 n `);
		text += `${index + 1} 0 obj\n${object}\nendobj\n`;
	}
	return Buffer.from(text + `xref\n0 ${records.length}\n${records.join("\n")}\ntrailer\n<< /Size ${records.length} /Root 1 0 R >>\nstartxref\n${text.length}\n%%EOF\n`);
}
const dirs: string[] = [];
afterEach(async () => {
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup(print = vi.fn(async () => pdf()), course?: string, web = false,
	validateWiki?: (wiki: WikiEvidence[]) => Promise<string[]>) {
	const root = await mkdtemp(resolve(tmpdir(), "cheat-workflow-test-"));
	dirs.push(root);
	await writeFile(resolve(root, "AVL.pdf"), pdf());
	const generate = vi.fn(async (prompt: string): Promise<Record<string, unknown> & { topics: Array<{
		title: string; core: string; detail: string; example?: string; sources: string[]; optional: boolean;
	}> }> => {
		const base = {
			topics: [{ title: "AVL 旋转", core: "失衡时用旋转恢复平衡", detail: "按插入路径选择单旋或双旋。", sources: ["S1:P1"], optional: false }],
			excluded: [], conflicts: [], clarification: "", changes: "", examPrint: {},
		};
		if (prompt.includes('"baseDraft"')) {
			base.topics[0].detail = "自评对 LR 步骤不熟，按插入路径把两次旋转分步记。[W1]";
			base.topics[0].sources.push("W1");
		}
		return prompt.startsWith("复核 Cheat Sheet 改稿") ? { topics: [], status: "clear" } : base;
	});
	const evidence = vi.fn(async (_request?: Omit<EvidenceRequest, "l1" | "l2">, _signal?: AbortSignal): Promise<EvidenceResult> => web && !course ? { learning: [], wiki: [] } : ({
		learning: [{ topic: "AVL 旋转", id: "ev1", event: "e1", kind: "self_report", concept: "avl", result: "partial" }],
		wiki: [{ topics: ["AVL 旋转"], id: "W1", where: "Wiki AVL", sourceIds: ["ref1"], text: "LR 先左旋再右旋" }],
	}));
	const deps = { generate, print, evidence, validateWiki };
	const workflow = new CheatSheetWorkflow(root, root, deps, web);
	await workflow.initialize();
	await workflow.dispatch({ action: "read", name: web ? "复习" : undefined, scope: "旋转", course, settings: defaultSettings,
		selections: [{ path: "AVL.pdf", exam: false, kind: "workspace" }] });
	return { workflow, root, deps };
}

describe("Cheat Sheet workflow", () => {
	it("restores the upload plan and starts once all files have been published", async () => {
		const { root, deps } = await setup(undefined, undefined, true);
		const stateDir = resolve(root, "record");
		const uploads = resolve(stateDir, "uploads");
		await mkdir(uploads, { recursive: true });
		const workflow = new CheatSheetWorkflow(stateDir, root, deps, true);
		await workflow.initialize();
		const sample = pdf();
		await workflow.dispatch({ action: "prepareUploads", name: "复习", course: "数据结构", scope: "旋转", settings: defaultSettings,
			uploadSizes: [sample.length, sample.length],
			selections: ["first.pdf", "second.pdf"].map((path) => ({ path, kind: "upload", exam: false })) });
		await writeFile(resolve(uploads, "first.pdf"), sample);
		await writeFile(resolve(uploads, "second.part"), sample);

		const resumed = new CheatSheetWorkflow(stateDir, root, deps, true);
		await resumed.initialize();
		expect(resumed.view().inputs).toMatchObject({ name: "复习", course: "数据结构", scope: "旋转" });
		expect(await resumed.uploads()).toMatchObject([{ name: "first.pdf", received: true }, { name: "second.pdf", received: false }]);
		await expect(resumed.dispatch({ action: "generate" })).rejects.toThrow("请先上传剩余文件");
		expect(deps.generate).not.toHaveBeenCalled();

		await rename(resolve(uploads, "second.part"), resolve(uploads, "second.pdf"));
		const complete = resumed.dispatch({ action: "generate" });
		const duplicate = resumed.dispatch({ action: "generate" });
		await expect(duplicate).rejects.toThrow("已有草稿");
		await complete;
		expect(deps.generate).toHaveBeenCalledTimes(1);
		expect(deps.generate).toHaveBeenCalledWith(expect.any(String), expect.any(Function), undefined, "initial-web-draft");
		expect(resumed.view()).toMatchObject({ sourceCount: 2, preview: { valid: true } });
		expect(await resumed.uploads()).toBeUndefined();
	});

	it("reads and generates from all thirty Web sources and rejects a thirty-first", async () => {
		const { workflow, deps } = await setup(undefined, undefined, true);
		const selections = Array.from({ length: 30 }, () => ({ path: "AVL.pdf", exam: false, kind: "workspace" }));
		const request = { action: "read", name: "复习", scope: "旋转", settings: defaultSettings };
		await expect(workflow.dispatch({ ...request, selections: [...selections, selections[0]] })).rejects.toThrow("一次最多选择 30 份资料");
		await workflow.dispatch({ ...request, selections });
		expect(workflow.view().sourceCount).toBe(30);
		await workflow.dispatch({ action: "generate" });
		expect(deps.generate.mock.calls[0][0]).toContain('"id":"S30:P1"');
	});

	it.each([
		{ web: true, parts: 238, accepted: true },
		{ web: true, parts: 360, accepted: true },
		{ web: true, parts: 361, accepted: false },
		{ web: false, parts: 181, accepted: false },
	])("handles $parts source parts with web=$web", async ({ web, parts, accepted }) => {
		const { root, deps } = await setup(undefined, undefined, web);
		const { readJsonAsync, writeJson } = await import("../storage/file-store.js");
		const path = resolve(root, "current.json");
		const saved = await readJsonAsync<Record<string, unknown>>(path, {});
		const sources = Array.from({ length: parts }, (_, index) => ({
			id: `S1:P${index + 1}`, where: `AVL.pdf 原件第 ${index + 1} 页`, text: "AVL 旋转。".repeat(60),
		}));
		writeJson(path, { ...saved, sources });
		const generate = vi.fn(async (prompt: string) => {
			if (!prompt.startsWith("从下面的课件原文摘录")) return deps.generate(prompt);
			const batch: Array<{ id: string; part: number }> = JSON.parse(prompt.split("\n").at(-1)!);
			expect(batch.length).toBeLessThanOrEqual(6);
			return { items: batch.map(({ id, part }) => ({ id, part, text: "摘录" })) };
		});
		const workflow = new CheatSheetWorkflow(root, root, { ...deps, generate, evidence: undefined }, web);
		await workflow.initialize();
		if (!accepted) {
			await expect(workflow.dispatch({ action: "generate" })).rejects.toThrow("本次资料超过可读取上限");
			expect(generate).not.toHaveBeenCalled();
			return;
		}
		await workflow.dispatch({ action: "generate" });
		expect(workflow.view().draft).toBeDefined();
		const prompt = deps.generate.mock.lastCall![0];
		expect(JSON.parse(prompt.split("\n").at(-1)!).sources).toEqual(
			sources.map(({ id, where }) => ({ id, where, text: "摘录" })),
		);
	});

	it("reports the excerpt batch if its model request times out", async () => {
		const { root, deps } = await setup(undefined, undefined, true);
		const { readJsonAsync, writeJson } = await import("../storage/file-store.js");
		const path = resolve(root, "current.json");
		const saved = await readJsonAsync<Record<string, unknown>>(path, {});
		const sources = Array.from({ length: 7 }, (_, index) => ({
			id: `S1:P${index + 1}`, where: `AVL.pdf 原件第 ${index + 1} 页`, text: "转".repeat(4_100),
		}));
		writeJson(path, { ...saved, sources });
		const generate = vi.fn()
			.mockResolvedValueOnce({ items: sources.slice(0, 6).map(({ id }) => ({ id, part: 0, text: "摘录" })) })
			.mockRejectedValueOnce(new CheatSheetError("模型请求超时，自动重试后仍未完成", "MODEL_TIMEOUT", 504));
		const workflow = new CheatSheetWorkflow(root, root, { ...deps, generate }, true);
		await workflow.initialize();
		await expect(workflow.dispatch({ action: "generate" })).rejects.toMatchObject({ code: "MODEL_TIMEOUT", status: 504 });
		expect(workflow.view().error?.message).toContain("摘录第 2/2 批资料时");
		expect(generate).toHaveBeenCalledTimes(2);
	});

	it("saves an uncertain conflict alongside the draft and prints its marked candidates without a decision", async () => {
		const { root, deps } = await setup(undefined, undefined, true);
		await writeFile(resolve(root, "first.pdf"), pdf());
		await writeFile(resolve(root, "second.pdf"), pdf(595, 842, 2));
		const generate = vi.fn(async (_prompt: string, _stream?: (text: string) => void): Promise<unknown> => ({}));
		const workflow = new CheatSheetWorkflow(root, root, { ...deps, generate }, true);
		await workflow.initialize();
		await workflow.dispatch({ action: "read", name: "复习", scope: "旋转", settings: defaultSettings,
			selections: ["first.pdf", "second.pdf"].map(path => ({ path, kind: "workspace", exam: false })) });
		const conflict = { title: "旋转方向", sources: ["S1:P1", "unknown"] };
		const options = [
			{ claim: "先左旋", condition: "当前例题", source: "S1:P1", quote: "先左旋" },
			{ claim: "先右旋", condition: "当前例题", source: "S2:P1", quote: "先右旋" },
		];
		generate.mockImplementationOnce(async (_prompt, stream) => {
			stream?.('{"topics":[{"title":"AVL","core":"平衡因子是左子树高度减右子树高度');
			expect(workflow.view().generation).toEqual(expect.objectContaining({ phase: "draft", markdown: expect.stringContaining("## AVL") }));
			expect(workflow.view().draft).toBeUndefined();
			return { topics: [{ title: "AVL", core: "平衡因子是左子树高度减右子树高度。", detail: "", sources: ["S2:P1"], optional: false }],
				conflicts: [{ ...conflict, options: [{ ...options[0], quote: "左旋是第一步" }, options[1]] }], excluded: [], clarification: "", changes: "" };
		});
		await workflow.dispatch({ action: "generate" });
		const view = workflow.view();
		expect(view.generation).toBeUndefined();
		expect(view.blocked).toBe(false);
		expect(view.draft?.conflicts[0].possible).toMatchObject({ locations: ["first.pdf 原件第 1 页", "second.pdf 原件第 1 页"] });
		expect(view.draft?.conflicts[0].options).toBeUndefined();
		const version = view.draft!.version;
		const markdown = await workflow.savedMarkdown(version);
		expect(markdown).toContain("## AVL");
		expect(markdown).toContain("可能冲突 · 旋转方向");
		expect(markdown).toContain("候选说法：先左旋");
		expect(markdown).not.toContain("左旋是第一步");
		expect(deps.print).toHaveBeenCalledExactlyOnceWith(markdown, expect.anything(), 8);
		const proof = workflow.view().preview!;
		await workflow.dispatch({ action: "confirm", version: proof.version });
		await expect(workflow.deliver(proof.version, true)).resolves.toEqual(pdf());
		await expect(workflow.dispatch({ action: "chooseConflict", version, index: 0, option: 0 })).rejects.toThrow("请核对当前草稿上的课件口径");
		await workflow.dispatch({ action: "chooseConflict", version, index: 0, option: "omit" });
		const omitted = workflow.view().draft!.version;
		expect(await workflow.savedMarkdown(omitted)).toContain("暂不纳入：旋转方向");
		expect(await workflow.savedMarkdown(omitted)).not.toContain("候选说法：先左旋");
		const restored = new CheatSheetWorkflow(root, root, { ...deps, generate }, true);
		await restored.initialize();
		expect(restored.view().draft?.version).toBe(omitted);
		await restored.dispatch({ action: "chooseConflict", version: omitted, index: 0, option: "reopen" });
		expect(await restored.savedMarkdown(restored.view().draft!.version)).toContain("可能冲突 · 旋转方向");
		expect(generate).toHaveBeenCalledTimes(1);
		await restored.dispatch({ action: "reviewPreference", version: restored.view().draft!.version, index: 0, candidate: 0 });
		expect(await restored.savedMarkdown(restored.view().draft!.version)).toContain("学生选用（待核验）：先左旋");
		await restored.dispatch({ action: "reviewPreference", version: restored.view().draft!.version, showSourceLines: false });
		expect(await restored.savedMarkdown(restored.view().draft!.version)).not.toContain("出处：");
	});

	it("generates from readable pages without confirmation and includes range uncertainty in the PDF", async () => {
		const { workflow, root, deps } = await setup(undefined, undefined, true);
		await writeFile(resolve(root, "AVL.pdf"), pdf(595, 842, 2));
		await workflow.dispatch({ action: "read", name: "复习", scope: "不确定范围", settings: defaultSettings,
			selections: [{ path: "AVL.pdf", kind: "workspace", exam: false }] });
		expect(workflow.view().gaps).toHaveLength(1);
		deps.generate.mockResolvedValueOnce({ topics: [], excluded: [], conflicts: [], clarification: "是否包含 AVL 旋转？", changes: "" });
		await workflow.dispatch({ action: "generate" });
		const view = workflow.view();
		expect(view.blocked).toBe(false);
		const version = view.draft!.version;
		const markdown = await workflow.savedMarkdown(version);
		expect(markdown).toContain("AVL 旋转");
		expect(markdown).toContain("读取缺口：AVL.pdf 原件第 2 页无可读文本");
		expect(markdown).toContain("考试范围待核对：是否包含 AVL 旋转？");
		expect(deps.print).toHaveBeenCalledExactlyOnceWith(markdown, expect.anything(), 8);
	});

	it("prints the saved Web Markdown at the selected size, isolates failed edits and rejects a stale export", async () => {
		const { workflow, root, deps } = await setup(undefined, undefined, true);
		await workflow.dispatch({ action: "generate" });
		const initial = workflow.view().draft!.version;
		const saved = await readFile(resolve(root, `${initial}.md`), "utf8");
		expect(saved).toMatch(/^# 复习/);
		const originalProof = workflow.view().confirmed!;
		await workflow.dispatch({ action: "layout", version: initial, settings: { ...defaultSettings, columns: 2 }, fontSize: 8.5 });
		expect(deps.print).toHaveBeenLastCalledWith(saved, expect.objectContaining({ columns: 2 }), 8.5);
		await expect(workflow.deliver(originalProof, true)).rejects.toThrow();
		expect(deps.generate).toHaveBeenCalledTimes(1);
		const proof = workflow.view().preview!.version;
		await workflow.dispatch({ action: "confirm", version: proof });
		await expect(workflow.deliver(proof, true)).resolves.toEqual(pdf());

		deps.generate.mockRejectedValueOnce(new Error("bad model"));
		await expect(workflow.dispatch({ action: "revise", version: initial, instruction: "补充" })).rejects.toThrow();
		expect(workflow.view().draft!.version).toBe(initial);
		expect(await workflow.savedMarkdown(initial)).toBe(saved);
		await expect(workflow.dispatch({ action: "revise", version: initial, instruction: "压缩" })).rejects.toThrow("没有改变 Markdown");
		expect(workflow.view().draft!.version).toBe(initial);
		const base = await deps.generate("fixture");
		deps.generate.mockResolvedValueOnce({ ...base, topics: base.topics.map(topic => ({ ...topic, detail: "修订后的讲解" })) });
		await workflow.dispatch({ action: "revise", version: initial, instruction: "修改讲解" });
		expect(workflow.view().draft!.version).not.toBe(initial);
		expect(deps.print).toHaveBeenCalledTimes(2);
		await expect(workflow.deliver(proof, true)).rejects.toThrow();
	});

	it("retains evidence and source line visibility across Web revisions", async () => {
		const { workflow, deps } = await setup(undefined, undefined, true);
		await workflow.dispatch({ action: "generate" });
		const base = await deps.generate("fixture");
		for (const [instruction, visibility] of [["删除出处行", false], ["压缩", undefined], ["恢复出处", true]] as const) {
			deps.generate.mockResolvedValueOnce({ ...base, topics: base.topics.map(topic => ({ ...topic, detail: instruction })), showSourceLines: visibility });
			await workflow.dispatch({ action: "revise", version: workflow.view().draft!.version, instruction });
			const markdown = await workflow.savedMarkdown(workflow.view().draft!.version);
			expect(markdown?.includes("出处：")).toBe(visibility === true);
			expect(workflow.view().draft!.topics[0].sources.length).toBeGreaterThan(0);
		}
	});

	it("publishes one compressed Web version after testing actual PDF page counts", async () => {
		const print = vi.fn(async (text: string) => text.includes("附加例子") ? pdf(595, 842, 2) : pdf());
		const { root, deps } = await setup();
		const base = await deps.generate("fixture");
		deps.generate.mockReset().mockResolvedValue({
			...base, topics: [{ ...base.topics[0], example: "附加例子" }], clarification: "是否考多路树？",
		});
		const web = new CheatSheetWorkflow(root, root, { ...deps, print, evidence: undefined }, true);
		await web.initialize();
		const generating = web.dispatch({ action: "generate" });
		const duplicate = expect(web.dispatch({ action: "generate" })).rejects.toThrow("已有草稿");
		await generating;
		await duplicate;
		const { draft, confirmed, preview } = web.view();
		expect(preview).toMatchObject({ attempts: [2, 2, 2, 2, 1], draftVersion: draft!.version, version: confirmed, valid: true });
		expect(print.mock.lastCall![0]).toBe(await web.savedMarkdown(draft!.version));
		expect(await web.savedMarkdown(draft!.version)).not.toContain("附加例子");
		expect(await web.savedMarkdown(draft!.version)).toContain("是否考多路树");
		expect(await web.deliver(confirmed!, true)).toEqual(await web.deliver(confirmed!, false));
		expect(deps.generate).toHaveBeenCalledTimes(1);
	});

	it("keeps over-page and interrupted Web proofs out of download and retries from the saved draft", async () => {
		const print = vi.fn(async () => pdf(595, 842, 3));
		const { workflow, root, deps } = await setup(print, undefined, true);
		await workflow.dispatch({ action: "generate" });
		const { draft, preview, error } = workflow.view();
		expect(error?.message).toContain("实际 3 页");
		expect(await workflow.savedMarkdown(draft!.version)).toContain("失衡时用旋转恢复平衡");
		await expect(workflow.deliver(preview!.version, true)).rejects.toThrow();
		await expect(workflow.deliver(preview!.version, false)).resolves.toEqual(pdf(595, 842, 3));

		const { readJsonAsync, writeJson } = await import("../storage/file-store.js");
		const path = resolve(root, "current.json");
		writeJson(path, { ...await readJsonAsync(path, {}), busy: "print" });
		const restored = new CheatSheetWorkflow(root, root, deps, true);
		await restored.initialize();
		expect(restored.view().error?.code).toBe("INTERRUPTED");
		print.mockRejectedValueOnce(new CheatSheetError("PDF 排版超时", "PRINT_TIMEOUT"));
		const retry = { action: "layout", version: draft!.version, settings: defaultSettings, fontSize: 8 };
		await restored.dispatch(retry);
		expect(restored.view().error?.code).toBe("PRINT_TIMEOUT");
		expect(restored.view().preview?.version).toBe(preview!.version);
		print.mockResolvedValueOnce(pdf());
		await restored.dispatch(retry);
		const next = restored.view().confirmed!;
		expect(restored.view().draft?.version).toBe(draft!.version);
		await expect(restored.deliver(next, true)).resolves.toEqual(pdf());
		expect(deps.generate).toHaveBeenCalledTimes(1);
	});

	it("requires a reviewed draft and a valid current proof, and restores the exact confirmed bytes", async () => {
		const { workflow, root, deps } = await setup();
		await expect(workflow.dispatch({ action: "layout", settings: defaultSettings })).rejects.toThrow();
		await workflow.dispatch({ action: "generate" });
		const draft = workflow.view().draft!;
		expect(draft.markdown).toContain("AVL.pdf 原件第 1 页");
		await workflow.dispatch({ action: "layout", version: draft.version, settings: defaultSettings });
		const preview = workflow.view().preview!;
		await expect(workflow.deliver(preview.version, true)).rejects.toThrow();
		const bytes = await workflow.deliver(preview.version, false);
		await workflow.dispatch({ action: "confirm", version: preview.version });
		const restored = new CheatSheetWorkflow(root, root, deps);
		await restored.initialize();
		expect(await restored.deliver(preview.version, true)).toEqual(bytes);
		expect(deps.generate).toHaveBeenCalledTimes(1);
		expect(deps.generate.mock.calls[0][0]).not.toMatch(/L3|recall|history/);
	});

	it("retains the previous file after a failed reprint and refuses a wrong-paper replacement", async () => {
		const print = vi.fn(async () => pdf());
		const { workflow } = await setup(print);
		await workflow.dispatch({ action: "generate" });
		const version = workflow.view().draft!.version;
		await workflow.dispatch({ action: "layout", version, settings: defaultSettings });
		const old = workflow.view().preview!;
		await workflow.dispatch({ action: "confirm", version: old.version });
		print.mockRejectedValueOnce(new Error("Print failed"));
		const layout = workflow.dispatch({ action: "layout", version, settings: { ...defaultSettings, landscape: true } });
		const staleConfirm = workflow.dispatch({ action: "confirm", version: old.version });
		await expect(layout).rejects.toThrow();
		await expect(staleConfirm).rejects.toThrow();
		expect(workflow.view().preview?.version).toBe(old.version);
		expect(await workflow.deliver(old.version, false)).toEqual(pdf());
		await expect(workflow.deliver(old.version, true)).rejects.toThrow();
		await workflow.dispatch({ action: "layout", version, settings: { ...defaultSettings, landscape: true } });
		const wrong = workflow.view().preview!;
		expect(wrong.valid).toBe(false);
		await expect(workflow.dispatch({ action: "confirm", version: wrong.version })).rejects.toThrow();
	});

	it("requires fresh pagination after omitting details and keeps every core", async () => {
		const print = vi.fn(async (content: string) => pdf(595, 842, content.includes("按插入路径") ? 2 : 1));
		const { workflow, deps } = await setup(print);
		const original = await deps.generate("fixture");
		const topics = [
			{ title: "AVL 旋转", core: "失衡时用旋转恢复平衡", detail: "按插入路径选择单旋或双旋。", sources: ["S1:P1"], optional: false },
			{ title: "AVL 平衡条件", core: "左右子树高度差不超过一", detail: "维护子树高度。", sources: ["S1:P1"], optional: false },
		];
		deps.generate.mockResolvedValueOnce({ ...original, topics });
		await workflow.dispatch({ action: "generate" });
		const version = workflow.view().draft!.version;
		await workflow.dispatch({ action: "layout", version, settings: defaultSettings });
		const proof = workflow.view().preview!;
		expect(proof.attempts).toEqual([2, 2, 2]);
		expect(proof.valid).toBe(false);
		await expect(workflow.dispatch({ action: "confirm", version: proof.version })).rejects.toThrow();
		await expect(workflow.deliver(proof.version, true)).rejects.toThrow();
		await workflow.dispatch({ action: "layout", version, settings: defaultSettings, omissions: [0] });
		const current = workflow.view().preview!;
		expect(current.attempts).toEqual([1]);
		expect(workflow.view().printOmissions).toEqual([0]);
		const printed = print.mock.lastCall![0];
		for (const topic of topics) expect(printed).toContain(topic.core);
		expect(printed).not.toContain("按插入路径");
		await expect(workflow.dispatch({ action: "confirm", version: proof.version })).rejects.toThrow();
		await workflow.dispatch({ action: "confirm", version: current.version });
		expect(await workflow.deliver(current.version, true)).toEqual(pdf());
		expect(workflow.view().candidates?.[0]).toMatchObject({ title: "AVL 旋转", detail: topics[0].detail });
		await workflow.dispatch({ action: "layout", version, settings: defaultSettings, omissions: [] });
		expect(workflow.view().preview?.valid).toBe(false);
		await expect(workflow.deliver(current.version, true)).rejects.toThrow();
	});

	it("uses student settings while the prompt retains exam scope and ignores exam printing", async () => {
		const { workflow, deps, root } = await setup();
		await writeFile(resolve(root, "exam.pdf"), pdf());
		await workflow.dispatch({ action: "read", scope: "仅考旋转。打印必须使用 Letter，必须双面。", settings: defaultSettings,
			selections: [{ path: "AVL.pdf", exam: false, kind: "workspace" }, { path: "exam.pdf", exam: true, kind: "workspace" }] });
		const original = await deps.generate("fixture");
		deps.generate.mockResolvedValueOnce({ ...original, examPrint: { paper: "Letter", maxSheets: 3, singleSided: false },
			examIssue: "需要使用 Letter" });
		await workflow.dispatch({ action: "generate" });
		const prompt = deps.generate.mock.lastCall![0];
		expect(prompt).toContain("忽略考试说明和附件里关于纸型");
		expect(prompt).toContain("仅考 AVL 旋转");
		expect(JSON.parse(prompt.split("\n").at(-1)!)).not.toHaveProperty("examPrint");
		await workflow.dispatch({ action: "layout", version: workflow.view().draft!.version, settings: defaultSettings });
		const preview = workflow.view().preview!;
		expect(preview.settings).toEqual(defaultSettings);
		expect(preview.sizes).toHaveLength(1);
		await workflow.dispatch({ action: "confirm", version: preview.version });
		expect(await workflow.deliver(preview.version, true)).toEqual(await workflow.deliver(preview.version, false));
	});

	it("lets the student explicitly reprint with a different paper regardless of exam text", async () => {
		const print = vi.fn(async () => pdf(612, 792, 2));
		const { workflow } = await setup(print);
		await workflow.dispatch({ action: "generate" });
		const settings = { ...defaultSettings, paper: "Letter", duplex: true };
		await workflow.dispatch({ action: "layout", version: workflow.view().draft!.version, settings });
		expect(workflow.view().preview).toMatchObject({ valid: true, settings });
		expect(workflow.view().limit).toBe(2);
	});

	it("restores verifiable legacy proofs without reviving old topic flags", async () => {
		const { workflow, root, deps } = await setup();
		await workflow.dispatch({ action: "generate" });
		await workflow.dispatch({ action: "layout", version: workflow.view().draft!.version, settings: defaultSettings });
		const proof = workflow.view().preview!;
		await workflow.dispatch({ action: "confirm", version: proof.version });
		const path = resolve(root, "current.json");
		const { readJsonAsync, writeJson } = await import("../storage/file-store.js");
		const saved = await readJsonAsync<Record<string, any>>(path, {});
		saved.examReview = { issue: "无法核验考试打印限制，请核对考试范围或补传附件后重新读取课件" };
		saved.inputs.scope = "纸型：A4，必须单面，最多 1 张";
		saved.inputs.required = "AVL";
		saved.draft.topics[0].required = true;
		saved.draft.examPrint = { paper: "A4", maxSheets: 1, singleSided: true };
		writeJson(path, saved);
		const restored = new CheatSheetWorkflow(root, root, deps);
		await restored.initialize();
		expect(restored.view().draft?.markdown).toContain("AVL.pdf 原件第 1 页");
		expect(restored.view().draft?.markdown).not.toContain("必留");
		expect(restored.view().inputs).not.toHaveProperty("required");
		expect(await restored.deliver(proof.version, true)).toEqual(pdf());
		saved.inputs.scope = "禁止使用纸型：A4；必须使用 Letter";
		saved.draft.examPrint = { paper: "A4" };
		writeJson(path, saved);
		const unverified = new CheatSheetWorkflow(root, root, deps);
		await unverified.initialize();
		expect(unverified.view()).not.toHaveProperty("examIssue");
		await unverified.dispatch({ action: "confirm", version: proof.version });
		expect(await unverified.deliver(proof.version, true)).toEqual(pdf());
	});

	it("requires a new print for a legacy formula proof while retaining its preview", async () => {
		const { workflow, root, deps } = await setup();
		const result = await deps.generate("fixture");
		result.topics[0].detail = "高度记为 $h_1$。";
		deps.generate.mockResolvedValueOnce(result);
		await workflow.dispatch({ action: "generate" });
		const version = workflow.view().draft!.version;
		await workflow.dispatch({ action: "layout", version, settings: defaultSettings });
		const proof = workflow.view().preview!;
		await workflow.dispatch({ action: "confirm", version: proof.version });
		const { readJsonAsync, writeJson } = await import("../storage/file-store.js");
		const path = resolve(root, "current.json");
		const saved = await readJsonAsync<{
			preview?: { mathRendered?: true };
		}>(path, {});
		delete saved.preview!.mathRendered;
		writeJson(path, saved);
		const restored = new CheatSheetWorkflow(root, root, deps);
		await restored.initialize();
		expect(await restored.deliver(proof.version, false)).toEqual(pdf());
		await expect(restored.deliver(proof.version, true)).rejects.toThrow();
		await restored.dispatch({ action: "layout", version, settings: defaultSettings });
		const next = restored.view().preview!;
		await restored.dispatch({ action: "confirm", version: next.version });
		expect(await restored.deliver(next.version, true)).toEqual(pdf());
	});

	it.each([false, true])("resolves sourced disagreements and respects exam authority (%s)", async (authority) => {
		const print = vi.fn(async (_content: string) => pdf());
		const { workflow, root, deps } = await setup(print);
		const names = ["first.pdf", "second.pdf", ...(authority ? ["authority.pdf"] : [])];
		for (const name of names) await writeFile(resolve(root, name), pdf());
		const selections = names.map((path) => ({ path, exam: path === "authority.pdf", kind: "workspace" }));
		await workflow.dispatch({ action: "read", scope: "旋转", settings: defaultSettings, selections });
		const base = await deps.generate("fixture");
		const options = [
			{ claim: "先左旋", condition: "固定同一插入路径", source: "S1:P1", quote: "先左旋" },
			{ claim: "先右旋", condition: "固定同一插入路径", source: "S2:P1", quote: "先右旋" },
		];
		const conflict = { title: "旋转次序", reason: "同一路径下次序冲突", sources: ["S1:P1", "S2:P1"], options,
			exam: authority ? { ...options[1], source: "E3:P1", quote: "考试中步骤为先右旋" } : undefined };
		const output = { ...base, conflicts: [conflict] };
		deps.generate.mockResolvedValueOnce(output);
		await workflow.dispatch({ action: "generate" });
		const first = workflow.view().draft!;
		expect(first.markdown).toContain("first.pdf 原件第 1 页");
		expect(first.markdown).toContain("second.pdf 原件第 1 页");
		expect(first.markdown).toContain("固定同一插入路径");
		expect(first.markdown).toContain("失衡时用旋转恢复平衡");
		if (authority) {
			expect(first.conflicts[0].selected).toBe(2);
			await expect(workflow.dispatch({ action: "chooseConflict", version: first.version, index: 0, option: 0 })).rejects.toThrow();
		} else {
			await expect(workflow.dispatch({ action: "layout", version: first.version, settings: defaultSettings })).rejects.toThrow();
			await workflow.dispatch({ action: "chooseConflict", version: first.version, index: 0, option: 0 });
		}
		const restored = new CheatSheetWorkflow(root, root, deps);
		await restored.initialize();
		const version = restored.view().draft!.version;
		await restored.dispatch({ action: "revise", version, instruction: "补充其他主题" });
		const draft = restored.view().draft!;
		expect(draft.conflicts[0].selected).toBe(authority ? 2 : 0);
		await restored.dispatch({ action: "layout", version: draft.version, settings: defaultSettings });
		expect(print.mock.lastCall![0]).toContain(authority ? "先右旋" : "先左旋");
		expect(print.mock.lastCall![0]).not.toContain(authority ? "先左旋" : "先右旋");
		if (!authority) {
			const proof = restored.view().preview!;
			await restored.dispatch({ action: "confirm", version: proof.version });
			print.mockClear();
			deps.generate.mockResolvedValueOnce({ ...base, topics: [...base.topics, {
				title: "起手操作", core: "第一步向右做一次旋转", detail: "", sources: ["S2:P1"], optional: false,
			}] }).mockResolvedValueOnce({ topics: [], status: "conflict", decision: 0, change: 0, reason: "首步方向冲突" });
			await restored.dispatch({ action: "revise", version: draft.version, instruction: "改写旋转主题" });
			expect(restored.view().draft?.conflictReview?.status).toBe("conflict");
			expect(restored.view().draft?.markdown).toContain("待复核改动「起手操作」：第一步向右做一次旋转");
			expect(print).not.toHaveBeenCalled();
			await expect(restored.deliver(proof.version, true)).rejects.toThrow();
			await writeFile(resolve(root, "replacement.pdf"), pdf());
			await restored.dispatch({ action: "read", scope: "旋转", settings: defaultSettings, selections: [
				{ path: "replacement.pdf", exam: false, kind: "workspace" }, selections[1],
			] });
			const changed = { ...conflict, options: [{ ...options[0], claim: "AVL 旋转", quote: "AVL 旋转" }, options[1]] };
			deps.generate.mockResolvedValueOnce({ ...base, conflicts: [changed] });
			await restored.dispatch({ action: "generate" });
			expect(restored.view().draft?.conflicts[0].selected).toBeUndefined();
			await expect(restored.dispatch({ action: "layout", version: restored.view().draft!.version, settings: defaultSettings })).rejects.toThrow();
		}
	});

	it("holds conflicting revisions across citations and allows an unrelated same-page edit", async () => {
		const print = vi.fn(async (_content: string) => pdf());
		const { workflow, root, deps } = await setup(print);
		const names = ["first.pdf", "second.pdf", "AVL.pdf"];
		for (const [index, name] of names.slice(0, 2).entries()) await writeFile(resolve(root, name), pdf(595, 842, index + 1));
		await workflow.dispatch({ action: "read", scope: "AVL", settings: defaultSettings,
			selections: names.map((path) => ({ path, exam: false, kind: "workspace" })) });
		const base = await deps.generate("fixture");
		const options = [
			{ claim: "先左旋", condition: "同一路径", source: "S1:P1", quote: "先左旋" },
			{ claim: "先右旋", condition: "同一路径", source: "S2:P1", quote: "先右旋" },
		];
		const conflict = { title: "旋转次序", reason: "次序冲突", sources: ["S1:P1", "S2:P1"], options };
		const balance = { title: "平衡因子", core: "左右子树高度差", detail: "", sources: ["S2:P1"], optional: false };
		const clean = { ...base, topics: [balance], conflicts: [conflict] };
		deps.generate.mockResolvedValueOnce(clean);
		await workflow.dispatch({ action: "generate" });
		await workflow.dispatch({ action: "chooseConflict", index: 0, option: 0, version: workflow.view().draft!.version });
		await workflow.dispatch({ action: "layout", settings: defaultSettings, version: workflow.view().draft!.version });
		const version = workflow.view().preview!.version;
		await workflow.dispatch({ action: "confirm", version });
		const { readJsonAsync, writeJson } = await import("../storage/file-store.js");
		const path = resolve(root, "current.json");
		const saved = await readJsonAsync<Record<string, any>>(path, {});
		const restore = async () => {
			const restored = new CheatSheetWorkflow(root, root, deps);
			await restored.initialize();
			return restored;
		};
		expect(await (await restore()).deliver(version, true)).toEqual(pdf());
		const opposite = { title: "起手操作", core: "右旋作为第一步", detail: "", sources: ["S2:P1"], optional: false };
		const modelConflict = { topics: [], status: "conflict", decision: 0, change: 0, reason: "同一知识点的第一步旋转方向相反" };
		const proposals: Array<[typeof clean, string]> = [
			...[opposite.core, "第一步向右做一次旋转"].flatMap((core) =>
				["S2:P1", "S2:P2", "S3:P1"].map<[typeof clean, string]>((source, i) => [
					{ ...clean, conflicts: [], topics: [balance, { ...opposite, core, sources: [source] }] },
					["second.pdf 原件第 1 页", "second.pdf 原件第 2 页", "AVL.pdf 原件第 1 页"][i],
				])),
			[{ ...clean, conflicts: [{ ...conflict, title: "另一个起手冲突" }] }, "second.pdf 原件第 1 页"],
		];
		for (const [proposal, where] of proposals) {
			writeJson(path, saved);
			const restored = await restore();
			print.mockClear();
			deps.generate.mockClear();
			deps.generate.mockResolvedValueOnce(proposal).mockResolvedValueOnce(modelConflict);
			await restored.dispatch({ action: "revise", version: restored.view().draft!.version, instruction: "改写步骤" });
			const [revisionPrompt, reviewPrompt] = deps.generate.mock.calls.map(([prompt]) => JSON.parse(prompt.split("\n").at(-1)!));
			expect(revisionPrompt.selectedClaims).toMatchObject([{ claim: "先左旋", quote: "先左旋", where: "first.pdf 原件第 1 页" }]);
			expect(reviewPrompt.decisions).toEqual(revisionPrompt.selectedClaims);
			expect(reviewPrompt.changes).toHaveLength(1);
			expect(reviewPrompt.changes[0].where).toContain(where);
			expect(restored.view().draft?.conflicts[0].selected).toBe(0);
			expect(restored.view().draft?.conflictReview?.status).toBe("conflict");
			expect(restored.view().draft?.markdown).toContain(where);
			expect(restored.view().draft?.markdown).toContain("待复核改动");
			expect(restored.view().draft?.markdown).toContain("出处：first.pdf 原件第 1 页");
			await expect(restored.dispatch({ action: "confirm", version })).rejects.toThrow();
			await expect(restored.deliver(version, true)).rejects.toThrow();
			const restarted = await restore();
			expect(deps.generate).toHaveBeenCalledTimes(2);
			await expect(restarted.dispatch({ action: "layout", settings: defaultSettings, version: restarted.view().draft!.version })).rejects.toThrow();
			expect(await restarted.deliver(version, false)).toEqual(pdf());
			await expect(restarted.deliver(version, true)).rejects.toThrow();
			expect(print).not.toHaveBeenCalled();
		}

		const legacy = { ...saved, draft: { ...saved.draft, conflictReview: undefined } };
		writeJson(path, legacy);
		expect(await (await restore()).deliver(version, true)).toEqual(pdf());
		writeJson(path, { ...legacy, draft: { ...legacy.draft, topics: [balance, { ...opposite, sources: ["S3:P1"] }] } });
		deps.generate.mockResolvedValueOnce({ ...modelConflict, change: 1 });
		const restored = await restore();
		expect(restored.view().draft?.clarification).toContain("右旋作为第一步");
		await expect(restored.dispatch({ action: "layout", settings: defaultSettings, version: restored.view().draft!.version })).rejects.toThrow();
		await expect(restored.dispatch({ action: "confirm", version })).rejects.toThrow();
		await expect(restored.deliver(version, true)).rejects.toThrow();
		expect(await restored.deliver(version, false)).toEqual(pdf());
		expect(print).not.toHaveBeenCalled();
		deps.generate.mockResolvedValueOnce({ ...clean, conflicts: [], topics: [{ ...balance, core: "左子树高度减右子树高度" }] });
		await restored.dispatch({ action: "revise", version: restored.view().draft!.version, instruction: "只改同页平衡因子，移除待复核步骤" });
		expect(restored.view().draft?.markdown).toContain("左子树高度减右子树高度");
		expect(restored.view().draft?.markdown).toContain("已采用 · 先左旋");
		expect(print.mock.lastCall?.[0]).toContain("先左旋");
		expect(print.mock.lastCall?.[0]).toContain("左子树高度减右子树高度");
		expect(print.mock.lastCall?.[0]).not.toMatch(/先右旋|右旋作为第一步/);
		const updated = restored.view().preview!.version;
		await restored.dispatch({ action: "confirm", version: updated });
		expect(await restored.deliver(updated, true)).toEqual(pdf());
	});

	it.each(["uncertain", "invalid", "unavailable"])("keeps %s conflict review pending through restart and explicit choice", async (outcome) => {
		const print = vi.fn(async (_content: string) => pdf());
		const { workflow, root, deps } = await setup(print);
		const names = ["first.pdf", "second.pdf"];
		for (const name of names) await writeFile(resolve(root, name), pdf());
		await workflow.dispatch({ action: "read", scope: "AVL", settings: defaultSettings,
			selections: names.map((path) => ({ path, exam: false, kind: "workspace" })) });
		const base = await deps.generate("fixture");
		const conflict = { title: "旋转次序", reason: "同一路径次序冲突", sources: ["S1:P1", "S2:P1"], options: [
			{ claim: "先左旋", condition: "同一路径", source: "S1:P1", quote: "先左旋" },
			{ claim: "先右旋", condition: "同一路径", source: "S2:P1", quote: "先右旋" },
		] };
		deps.generate.mockResolvedValueOnce({ ...base, conflicts: [conflict] });
		await workflow.dispatch({ action: "generate" });
		await workflow.dispatch({ action: "chooseConflict", index: 0, option: 0, version: workflow.view().draft!.version });
		await workflow.dispatch({ action: "layout", version: workflow.view().draft!.version, settings: defaultSettings });
		const proof = workflow.view().preview!;
		await workflow.dispatch({ action: "confirm", version: proof.version });
		print.mockClear();

		const change = { title: "起手", core: "右旋作为第一步", detail: "", sources: ["S2:P1"], optional: false };
		const draftOutput = { ...base, topics: [...base.topics, change], conflictReview: { status: "clear" } };
		deps.generate.mockResolvedValueOnce(draftOutput);
		if (outcome === "unavailable") deps.generate.mockRejectedValueOnce(new Error("request failed"));
		else deps.generate.mockResolvedValueOnce({ topics: [], status: "uncertain", decision: 0,
			change: outcome === "invalid" ? 99 : 0, reason: "无法定位同一知识点" });
		await workflow.dispatch({ action: "revise", version: workflow.view().draft!.version, instruction: "补充起手操作" });
		const draft = workflow.view().draft!;
		expect(draft.conflictReview?.status).toBe("uncertain");
		expect(draft.conflicts[0].selected).toBe(0);
		expect(draft.markdown).toContain("右旋作为第一步");
		expect(draft.clarification).toContain("first.pdf 原件第 1 页");
		expect(draft.clarification).toContain("second.pdf 原件第 1 页");
		expect(print).not.toHaveBeenCalled();
		const restored = new CheatSheetWorkflow(root, root, deps);
		deps.generate.mockClear();
		await restored.initialize();
		expect(deps.generate).not.toHaveBeenCalled();
		expect(restored.view().draft?.version).toBe(draft.version);
		await expect(restored.dispatch({ action: "layout", version: draft.version, settings: defaultSettings })).rejects.toThrow();
		await expect(restored.dispatch({ action: "confirm", version: proof.version })).rejects.toThrow();
		await expect(restored.deliver(proof.version, true)).rejects.toThrow();
		expect(await restored.deliver(proof.version, false)).toEqual(pdf());

		// An unrelated edit must not cause an already-blocked paragraph to escape review.
		deps.generate.mockResolvedValueOnce({ ...draftOutput, changes: "仅修改草稿说明" })
			.mockResolvedValueOnce({ topics: [], status: "conflict", decision: 0, change: 1, reason: "首步方向相反" });
		await restored.dispatch({ action: "revise", version: draft.version, instruction: "只改草稿说明" });
		expect(restored.view().draft?.conflictReview?.status).toBe("conflict");
		expect(print).not.toHaveBeenCalled();
		await restored.dispatch({ action: "chooseConflict", index: 0, option: 1, version: restored.view().draft!.version });
		const reselected = restored.view().draft!;
		expect(reselected.conflicts[0].selected).toBe(1);
		expect(reselected.conflictReview?.status).toBe("clear");
		await restored.dispatch({ action: "layout", version: reselected.version, settings: defaultSettings });
		expect(print.mock.lastCall?.[0]).toContain("先右旋");
		expect(print.mock.lastCall?.[0]).not.toContain("先左旋");
		const updated = restored.view().preview!.version;
		await restored.dispatch({ action: "confirm", version: updated });
		expect(await restored.deliver(updated, true)).toEqual(pdf());
	});

	it.each([
		["conditional-inline.pdf", "考试中步骤为先右旋，仅在补考时适用"],
		["conditional-next.pdf", "考试中步骤为先右旋。仅在补考时适用"],
	])("requires the complete applicable exam answer in %s", async (name, quote) => {
		const print = vi.fn(async (_content: string) => pdf());
		const { workflow, root, deps } = await setup(print);
		for (const path of ["first.pdf", "second.pdf", name]) await writeFile(resolve(root, path), pdf());
		const read = { action: "read", scope: "旋转", settings: defaultSettings,
			selections: ["first.pdf", "second.pdf", name].map((path) => ({ path, exam: path === name, kind: "workspace" })) };
		const base = await deps.generate("fixture");
		const options = [
			{ claim: "先左旋", condition: "同一路径", source: "S1:P1", quote: "先左旋" },
			{ claim: "先右旋", condition: "同一路径", source: "S2:P1", quote: "先右旋" },
		];
		const conflict = { title: "旋转次序", reason: "次序冲突", sources: ["S1:P1", "S2:P1"], options };
		const exam = { claim: "先右旋", condition: "通用", source: "E3:P1", quote: "考试中步骤为先右旋" };
		await workflow.dispatch(read);
		for (const partial of [exam.quote, exam.claim, exam.quote + "。", quote]) {
			deps.generate.mockResolvedValueOnce({ ...base, conflicts: [{ ...conflict, exam: { ...exam, quote: partial } }] });
			await expect(workflow.dispatch({ action: "generate" })).rejects.toThrow("无法核验考试指定口径");
			expect(workflow.view().error?.message).toContain(quote);
			await expect(workflow.dispatch({ action: "layout", settings: defaultSettings })).rejects.toThrow();
			await expect(workflow.dispatch({ action: "confirm", version: "old" })).rejects.toThrow();
			await expect(workflow.deliver("old", true)).rejects.toThrow();
		}
		expect(print).not.toHaveBeenCalled();

		const complete = { ...base, conflicts: [{ ...conflict, exam: { ...exam, condition: "仅在补考时适用", quote } }] };
		deps.generate.mockResolvedValueOnce(complete);
		await workflow.dispatch({ action: "generate" });
		expect(workflow.view().draft?.markdown).toContain("先右旋（适用条件：仅在补考时适用）");
		await workflow.dispatch({ action: "layout", settings: defaultSettings, version: workflow.view().draft!.version });
		expect(print.mock.lastCall?.[0]).toContain("先右旋（适用条件：仅在补考时适用）");
		const version = workflow.view().preview!.version;
		await workflow.dispatch({ action: "confirm", version });
		const { readJsonAsync, writeJson } = await import("../storage/file-store.js");
		const path = resolve(root, "current.json");
		const saved = await readJsonAsync<Record<string, any>>(path, {});
		let restored = new CheatSheetWorkflow(root, root, deps);
		await restored.initialize();
		expect(await restored.deliver(version, true)).toEqual(pdf());
		saved.draft.conflicts[0].exam = exam;
		writeJson(path, saved);
		restored = new CheatSheetWorkflow(root, root, deps);
		await restored.initialize();
		print.mockClear();
		expect(restored.view().draft?.clarification).toContain(quote);
		expect(restored.view().draft?.markdown).not.toContain("已采用 · 先右旋");
		await expect(restored.dispatch({ action: "revise", version: restored.view().draft!.version, instruction: "继续改稿" })).rejects.toThrow("重新读取");
		await expect(restored.dispatch({ action: "layout", settings: defaultSettings, version: restored.view().draft!.version })).rejects.toThrow();
		await expect(restored.dispatch({ action: "confirm", version })).rejects.toThrow();
		await expect(restored.deliver(version, true)).rejects.toThrow();
		expect(await restored.deliver(version, false)).toEqual(pdf());
		await restored.dispatch(read);
		deps.generate.mockResolvedValueOnce({ ...base, conflicts: [{ ...conflict, exam }] });
		await expect(restored.dispatch({ action: "generate" })).rejects.toThrow("无法核验考试指定口径");
		expect(print).not.toHaveBeenCalled();
		await expect(restored.deliver(version, true)).rejects.toThrow();

		deps.generate.mockResolvedValueOnce(complete);
		await restored.dispatch({ action: "generate" });
		await restored.dispatch({ action: "layout", settings: defaultSettings, version: restored.view().draft!.version });
		expect(print.mock.lastCall?.[0]).toContain("仅在补考时适用");
		const updated = restored.view().preview!.version;
		await restored.dispatch({ action: "confirm", version: updated });
		expect(await restored.deliver(updated, true)).toEqual(pdf());
	});

	it("rejects a prohibited exam claim and blocks previously confirmed proofs using it", async () => {
		const { workflow, root, deps } = await setup();
		for (const path of ["first.pdf", "second.pdf", "prohibition.pdf"]) await writeFile(resolve(root, path), pdf());
		await workflow.dispatch({ action: "read", scope: "旋转", settings: defaultSettings,
			selections: ["first.pdf", "second.pdf", "prohibition.pdf"].map((path) => ({ path, exam: path === "prohibition.pdf", kind: "workspace" })) });
		const base = await deps.generate("fixture");
		const options = [
			{ claim: "先左旋", condition: "同一路径", source: "S1:P1", quote: "先左旋" },
			{ claim: "先右旋", condition: "同一路径", source: "S2:P1", quote: "先右旋" },
		];
		const conflict = { title: "旋转次序", reason: "次序冲突", sources: ["S1:P1", "S2:P1"], options };
		const exam = { ...options[1], source: "E3:P1", quote: "考试禁止先右旋" };
		deps.generate.mockResolvedValueOnce({ ...base, conflicts: [{ ...conflict, exam }] });
		await expect(workflow.dispatch({ action: "generate" })).rejects.toThrow("无法核验考试指定口径");
		expect(deps.print).not.toHaveBeenCalled();

		deps.generate.mockResolvedValueOnce({ ...base, conflicts: [conflict] });
		await workflow.dispatch({ action: "generate" });
		await workflow.dispatch({ action: "chooseConflict", version: workflow.view().draft!.version, index: 0, option: 1 });
		await workflow.dispatch({ action: "layout", settings: defaultSettings, version: workflow.view().draft!.version });
		const version = workflow.view().preview!.version;
		await workflow.dispatch({ action: "confirm", version });
		const { readJsonAsync, writeJson } = await import("../storage/file-store.js");
		const path = resolve(root, "current.json");
		const saved = await readJsonAsync<Record<string, any>>(path, {});
		saved.draft.conflicts[0] = { ...conflict, exam, selected: 2 };
		writeJson(path, saved);
		const restored = new CheatSheetWorkflow(root, root, deps);
		await restored.initialize();
		expect(restored.view().draft?.clarification).toContain("重新读取");
		await expect(restored.dispatch({ action: "revise", version: restored.view().draft!.version, instruction: "继续改稿" })).rejects.toThrow("重新读取");
		expect(await restored.deliver(version, false)).toEqual(pdf());
		await expect(restored.dispatch({ action: "confirm", version })).rejects.toThrow();
		await expect(restored.deliver(version, true)).rejects.toThrow();
	});

	it("keeps separately conditioned course statements as ordinary topics", async () => {
		const { workflow, deps } = await setup();
		const base = await deps.generate("fixture");
		deps.generate.mockResolvedValueOnce({ ...base, topics: [
			{ ...base.topics[0], title: "LL", core: "LL 前提下选择右旋" },
			{ ...base.topics[0], title: "RR", core: "RR 前提下选择左旋" },
		] });
		await workflow.dispatch({ action: "generate" });
		expect(workflow.view().draft?.conflicts).toEqual([]);
		expect(workflow.view().draft?.markdown).toContain("LL 前提下");
		expect(workflow.view().draft?.markdown).toContain("RR 前提下");
		await workflow.dispatch({ action: "layout", version: workflow.view().draft!.version, settings: defaultSettings });
		expect(workflow.view().preview?.valid).toBe(true);
	});

	it("serializes delayed reprints and retries a failed print without regenerating", async () => {
		const { workflow, deps, root } = await setup();
		await workflow.dispatch({ action: "generate" });
		const version = workflow.view().draft!.version;
		await workflow.dispatch({ action: "layout", version, settings: defaultSettings });
		const old = workflow.view().preview!;
		let unblock!: () => void;
		let started!: () => void;
		const barrier = new Promise<void>((resolve) => { unblock = resolve; });
		const ready = new Promise<void>((resolve) => { started = resolve; });
		deps.print.mockImplementationOnce(async () => { started(); await barrier; return pdf(); });
		const first = workflow.dispatch({ action: "layout", version, settings: { ...defaultSettings, font: "serif" } });
		await ready;
		expect(workflow.view()).toMatchObject({ busy: "print", current: false, preview: { version: old.version } });
		const stale = expect(workflow.dispatch({ action: "confirm", version: old.version })).rejects.toThrow();
		deps.print.mockRejectedValueOnce(new Error("temporary printer failure"));
		const latest = expect(workflow.dispatch({ action: "layout", version, settings: { ...defaultSettings, columns: 2 } })).rejects.toThrow();
		unblock();
		await first;
		await stale;
		await latest;
		const last = workflow.view().preview!;
		expect(last.settings.font).toBe("serif");
		expect(await workflow.deliver(last.version, false)).toEqual(pdf());
		const restored = new CheatSheetWorkflow(root, root, deps);
		await restored.initialize();
		expect(restored.view().draft?.version).toBe(version);
		expect(restored.view().preview?.version).toBe(last.version);
		await restored.dispatch({ action: "layout", version, settings: restored.view().inputs.settings });
		expect(restored.view().preview?.settings.columns).toBe(2);
		expect(deps.generate).toHaveBeenCalledTimes(1);
	});

	it("refines an existing theme with traceable L1 and same-theme Wiki evidence", async () => {
		const { workflow, deps } = await setup(undefined, "数据结构");
		await workflow.dispatch({ action: "generate" });
		const text = workflow.view().draft?.markdown;
		expect(deps.generate).toHaveBeenCalledTimes(2);
		expect(text).toContain("e1 / ev1");
		expect(text).toContain("Wiki AVL");
		expect(text).toContain("两次旋转分步记。（Wiki AVL）");
		const version = workflow.view().draft!.version;
		await workflow.dispatch({ action: "layout", version, settings: defaultSettings });
		expect(deps.print).toHaveBeenCalledWith(expect.not.stringContaining("[W1]"), expect.anything(), 11);
	});

	it("uses scoped memory on Web and retains the accepted Wiki on revision after restarting", async () => {
		const { root, workflow, deps } = await setup(undefined, " 数据结构 ", true);
		const base = await deps.generate("fixture");
		const refined = { ...base, learningTopics: ["AVL 旋转"], topics: [{ ...base.topics[0], detail: "LR 先左旋，再右旋。", sources: ["S1:P1", "W1"] }] };
		const matches = await deps.evidence();
		Object.assign(matches.learning[0], { note: "学生的私人备注" });
		deps.evidence.mockClear();
		deps.evidence.mockResolvedValueOnce(matches);
		deps.generate.mockClear();
		deps.generate.mockResolvedValueOnce({ ...base, clarification: "是否包含红黑树？" }).mockResolvedValueOnce(refined)
			.mockResolvedValueOnce({ topics: [], accepted: [0] });

		await workflow.dispatch({ action: "generate" });
		expect(deps.evidence).toHaveBeenCalledExactlyOnceWith({ course: "数据结构", topics: ["AVL 旋转"],
			contexts: [{ title: "AVL 旋转", pages: [{ archiveKey: expect.stringMatching(/^\d+-[a-f0-9]{64}$/), text: "AVL 旋转", peers: [] }] }] });
		const supplementPrompt = deps.generate.mock.calls[1][0];
		expect(supplementPrompt).toContain('"kind":"self_report","result":"partial"');
		expect(supplementPrompt).not.toMatch(/学生的私人备注|ev1/);
		const initial = workflow.view();
		expect(initial.sourceCount).toBe(1);
		expect(initial.wikiSources).toEqual([{ id: "W1", where: "Wiki AVL" }]);
		expect(initial.draft?.learningTopics).toEqual(["AVL 旋转"]);
		expect(initial.draft?.clarification).toBe("是否包含红黑树？");
		expect(await workflow.savedMarkdown(initial.draft?.version)).toContain("LR 先左旋，再右旋。");
		expect(await workflow.savedMarkdown(initial.draft?.version)).not.toMatch(/自评|Wiki AVL/);

		const restored = new CheatSheetWorkflow(root, root, deps, true);
		await restored.initialize();
		const revision = { ...refined, topics: [{ ...refined.topics[0], detail: "LR：先左旋，再右旋。" }] };
		deps.generate.mockResolvedValueOnce(revision);
		await restored.dispatch({ action: "revise", version: initial.draft?.version, instruction: "压缩步骤" });
		const revisionInput = JSON.parse(deps.generate.mock.lastCall![0].split("\n").at(-1)!);
		expect(revisionInput.savedWiki).toMatchObject([{ id: "W1", where: "Wiki AVL" }]);
		expect(deps.evidence).toHaveBeenCalledTimes(1);
		expect(restored.view().wikiSources).toEqual(initial.wikiSources);
		expect(await restored.savedMarkdown(restored.view().draft?.version)).toContain("LR：先左旋，再右旋。");
	});

	it.each(["no matches", "read failed", "wrong topic"])("keeps the source draft when Web evidence has %s", async (scenario) => {
		const { workflow, deps } = await setup(undefined, "数据结构", true);
		if (scenario === "read failed") deps.evidence.mockRejectedValueOnce(new Error("read failed"));
		else if (scenario === "no matches") deps.evidence.mockResolvedValueOnce({ learning: [], wiki: [] });
		else {
			const { wiki } = await deps.evidence();
			deps.evidence.mockResolvedValueOnce({ learning: [], wiki: [{ ...wiki[0], topics: ["红黑树"] }] });
		}
		await workflow.dispatch({ action: "generate" });
		expect(await workflow.savedMarkdown(workflow.view().draft?.version)).toContain("按插入路径选择单旋或双旋。");
		expect(workflow.view().wikiSources).toEqual([]);
	});

	it.each(["rejected", "miss", "stale", "audit unavailable", "no usable evidence", "stale at save"] as const)(
		"preserves independent topics and falls back after %s", async (scenario) => {
			const validate = vi.fn(async (wiki: WikiEvidence[]) => wiki
				.filter(({ location }) => scenario !== "stale" || location?.heading !== "相近但错误").map(({ id }) => id));
			const { workflow, deps } = await setup(undefined, "数据结构", true, validate);
			const first = (await deps.generate("fixture")).topics[0];
			const second = { ...first, title: "平衡因子", detail: "课件步骤。" };
			const base = { topics: [first, second], excluded: [], conflicts: [], clarification: "", changes: "" };
			const wiki = (topic: string, heading: string, via: "vector" | "keyword"): WikiEvidence => ({
				id: "", where: `Wiki ${heading}`, sourceIds: ["archived"], topics: [topic], text: `${heading}的补充正文。`,
				location: { course: "数据结构", path: `wiki/${heading}.md`, contentHash: "fixture", heading, via },
			});
			deps.evidence.mockImplementation(async (request) => ({
				learning: [], wiki: request?.wikiMode === "scope" ? [
					wiki(first.title, "LR 失衡", "vector"),
					...(scenario === "miss" ? [] : [wiki(second.title, "相近但错误", "vector")]),
				] : scenario === "no usable evidence" ? [] : [wiki(second.title, "高度差", "keyword")],
			}));
			if (scenario === "stale at save") validate.mockResolvedValueOnce(["W1"]).mockResolvedValueOnce(["W3"]).mockResolvedValueOnce(["W3"]);
			deps.generate.mockImplementation(async (prompt) => {
				const input = JSON.parse(prompt.split("\n").at(-1)!);
				if (input.wikiChecks) {
					if (scenario === "audit unavailable") throw new Error("review unavailable");
					expect(input.wikiChecks.every((item: { originals: { id: string }[] }) => item.originals[0].id === "S1:P1")).toBe(true);
					return { topics: [], accepted: input.wikiChecks.filter((item: { detail: string }) =>
						scenario === "stale" || !item.detail.includes("相近但错误")).map((item: { index: number }) => item.index) };
				}
				if (!input.baseDraft) return base;
				return { ...base, topics: input.baseDraft.topics.map((topic: typeof first) => {
					const candidate = (input.evidence.wiki as WikiEvidence[]).find(({ topics }) => topics.includes(topic.title));
					return candidate ? { ...topic, detail: `${topic.detail} ${candidate.text}`, sources: [...topic.sources, candidate.id] } : topic;
				}) };
			});
			await workflow.dispatch({ action: "generate" });
			const { draft, confirmed, wikiSources } = workflow.view();
			const markdown = await workflow.savedMarkdown(draft!.version);
			expect(markdown).toContain("课件步骤。");
			expect(markdown).not.toContain("相近但错误");
			if (scenario === "audit unavailable") {
				expect(deps.evidence).toHaveBeenCalledTimes(1);
				expect(wikiSources).toEqual([]);
			} else {
				expect(deps.evidence).toHaveBeenNthCalledWith(2, expect.objectContaining({ wikiMode: "keyword", topics: [second.title] }), expect.any(AbortSignal));
				expect(wikiSources.map(({ where }) => where)).toEqual([
					...(scenario === "stale at save" ? [] : ["Wiki LR 失衡"]),
					...(scenario === "no usable evidence" ? [] : ["Wiki 高度差"]),
				]);
				expect(markdown?.includes("高度差的补充正文")).toBe(scenario !== "no usable evidence");
				expect(markdown?.includes("LR 失衡的补充正文")).toBe(scenario !== "stale at save");
			}
			await expect(workflow.deliver(confirmed!, true)).resolves.toEqual(pdf());
		});

	it("discards contradictory Wiki detail and retains the source-backed answer", async () => {
		const { workflow, deps } = await setup(undefined, "数据结构", true);
		const base = await deps.generate("fixture");
		deps.generate.mockClear()
			.mockResolvedValueOnce(base)
			.mockResolvedValueOnce({ ...base, topics: [{ ...base.topics[0], detail: "LR 先右旋。", sources: ["S1:P1", "W1"] }] })
			.mockResolvedValueOnce({ topics: [], accepted: [] });
		await workflow.dispatch({ action: "generate" });
		const { draft, confirmed, wikiSources } = workflow.view();
		const review = JSON.parse(deps.generate.mock.calls[2][0].split("\n").at(-1)!);
		expect(review.wikiChecks[0]).toMatchObject({ detail: "LR 先右旋。", originals: [{ id: "S1:P1" }],
			excerpts: [{ id: "W1", text: "LR 先左旋再右旋" }] });
		expect(await workflow.savedMarkdown(draft!.version)).not.toContain("LR 先右旋");
		expect(wikiSources).toEqual([]);
		await expect(workflow.deliver(confirmed!, true)).resolves.toEqual(pdf());
	});
});
