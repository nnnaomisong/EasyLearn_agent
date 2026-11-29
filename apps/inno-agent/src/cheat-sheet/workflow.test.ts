import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
					pages: [{ pageNumber: 1, text: workerData.path.endsWith("exam.pdf") ? "纸型：A4，必须单面，最多 1 张"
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

async function setup(print = vi.fn(async () => pdf()), course?: string) {
	const root = await mkdtemp(resolve(tmpdir(), "cheat-workflow-test-"));
	dirs.push(root);
	await writeFile(resolve(root, "AVL.pdf"), pdf());
	const generate = vi.fn(async (prompt: string): Promise<Record<string, unknown> & { topics: Array<{
		title: string; core: string; detail: string; sources: string[]; optional: boolean;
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
	const evidence = vi.fn(async () => ({
		learning: [{ topic: "AVL 旋转", id: "ev1", event: "e1", kind: "self_report", concept: "avl", result: "partial" }],
		wiki: [{ topics: ["AVL 旋转"], id: "W1", where: "Wiki AVL", sourceIds: ["ref1"], text: "LR 先左旋再右旋" }],
	}));
	const deps = { generate, print, evidence };
	const workflow = new CheatSheetWorkflow(root, root, deps);
	await workflow.initialize();
	await workflow.dispatch({ action: "read", scope: "旋转", course, settings: defaultSettings,
		selections: [{ path: "AVL.pdf", exam: false, kind: "workspace" }] });
	return { workflow, root, deps };
}

describe("Cheat Sheet workflow", () => {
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

	it("keeps verified exam attachment restrictions through revisions and restart", async () => {
		const { workflow, deps, root } = await setup();
		const quote = "纸型：A4，必须单面，最多 1 张";
		await writeFile(resolve(root, "exam.pdf"), pdf());
		const selections = [{ path: "AVL.pdf", exam: false, kind: "workspace" }, { path: "exam.pdf", exam: true, kind: "workspace" }];
		await workflow.dispatch({ action: "read", scope: "旋转", settings: defaultSettings, selections });
		const original = await deps.generate("fixture");
		const restricted = { ...original, examPrint: { paper: "A4", maxSheets: 1, singleSided: true },
			examEvidence: ["paper", "maxSheets", "singleSided"].map((field) => ({ field, source: "E2:P1", quote })) };
		deps.generate.mockResolvedValueOnce(restricted);
		await workflow.dispatch({ action: "generate" });
		expect(workflow.view().examReview?.evidence[0].where).toBe("exam.pdf 原件第 1 页");
		const { examPrint: _examPrint, ...withoutExam } = original;
		for (const output of [withoutExam, { ...withoutExam, examPrint: { paper: "A4" } },
			{ ...withoutExam, examPrint: { paper: "Letter", maxSheets: 3, singleSided: false } }]) {
			deps.generate.mockResolvedValueOnce(output);
			await workflow.dispatch({ action: "revise", version: workflow.view().draft!.version, instruction: "补充旋转步骤" });
		}
		const restored = new CheatSheetWorkflow(root, root, deps);
		await restored.initialize();
		const version = restored.view().draft!.version;
		for (const settings of [{ ...defaultSettings, paper: "Letter" }, { ...defaultSettings, duplex: true }, { ...defaultSettings, sheets: 2 }]) {
			await expect(restored.dispatch({ action: "layout", version, settings })).rejects.toThrow("考试限制");
		}
		expect(deps.print).not.toHaveBeenCalled();
		deps.generate.mockResolvedValueOnce({ ...withoutExam, layoutProposal: { font: "serif" } });
		await restored.dispatch({ action: "revise", version, instruction: "换宋体" });
		expect(restored.view().draft?.version).toBe(version);
		expect(restored.view().examReview?.limits).toEqual(restricted.examPrint);
		await restored.dispatch({ action: "layout", version, settings: defaultSettings });
		const preview = restored.view().preview!;
		await restored.dispatch({ action: "confirm", version: preview.version });
		expect(await restored.deliver(preview.version, true)).toEqual(await restored.deliver(preview.version, false));
		await restored.dispatch({ action: "read", scope: "纸型：Letter", settings: defaultSettings, selections: selections.slice(0, 1) });
		deps.generate.mockResolvedValueOnce({ ...withoutExam, examPrint: { paper: "Letter" },
			examEvidence: [{ field: "paper", source: "scope", quote: "纸型：Letter" }] });
		await restored.dispatch({ action: "generate" });
		expect(restored.view().examIssue).toContain("冲突");
		await expect(restored.dispatch({ action: "confirm", version: preview.version })).rejects.toThrow();
		await expect(restored.deliver(preview.version, true)).rejects.toThrow();
		expect(await restored.deliver(preview.version, false)).toEqual(pdf());
	});

	it.each([
		["empty", {}, []],
		["partial", { paper: "A4" }, [{ field: "paper", source: "E2:P1", quote: "纸型：A4" }]],
		["opposite", { singleSided: false }, [{ field: "singleSided", source: "E2:P1", quote: "必须单面" }]],
	])("blocks %s initial exam extraction", async (_name, examPrint, examEvidence) => {
		const { workflow, root, deps } = await setup();
		await writeFile(resolve(root, "exam.pdf"), pdf());
		await workflow.dispatch({ action: "generate" });
		await workflow.dispatch({ action: "layout", version: workflow.view().draft!.version, settings: defaultSettings });
		const old = workflow.view().preview!;
		await workflow.dispatch({ action: "confirm", version: old.version });
		deps.print.mockClear();
		const settings = { ...defaultSettings, duplex: true };
		await workflow.dispatch({ action: "read", scope: "旋转", settings, selections: [
			{ path: "AVL.pdf", exam: false, kind: "workspace" }, { path: "exam.pdf", exam: true, kind: "workspace" },
		] });
		deps.generate.mockResolvedValueOnce({ ...await deps.generate("fixture"), examPrint, examEvidence });
		await workflow.dispatch({ action: "generate" });
		await expect(workflow.dispatch({ action: "layout", settings, version: workflow.view().draft!.version })).rejects.toThrow("核对");
		expect(deps.print).not.toHaveBeenCalled();
		expect(workflow.view().examReview?.reviewSources?.some((source) => source.text.includes("必须单面"))).toBe(true);
		await expect(workflow.dispatch({ action: "confirm", version: old.version })).rejects.toThrow();
		await expect(workflow.deliver(old.version, true)).rejects.toThrow();
		expect(await workflow.deliver(old.version, false)).toEqual(pdf());
	});

	it("allows an exam attachment that specifies topics without a printing requirement", async () => {
		const { workflow, root } = await setup();
		await writeFile(resolve(root, "scope.pdf"), pdf());
		await workflow.dispatch({ action: "read", scope: "复习课件第 1 页的旋转", settings: defaultSettings, selections: [
			{ path: "AVL.pdf", exam: false, kind: "workspace" }, { path: "scope.pdf", exam: true, kind: "workspace" },
		] });
		await workflow.dispatch({ action: "generate" });
		expect(workflow.view().examReview).toMatchObject({ limits: {}, evidence: [] });
		expect(workflow.view().examIssue).toBeUndefined();
		await workflow.dispatch({ action: "layout", version: workflow.view().draft!.version, settings: defaultSettings });
		const version = workflow.view().preview!.version;
		await workflow.dispatch({ action: "confirm", version });
		expect(await workflow.deliver(version, true)).toEqual(pdf());
	});

	it.each([
		["只准使用 B5", {}, []],
		["打印要求：", {}, []],
		["不得超过一页", {}, []],
		["正反两侧仅可使用正面", {}, []],
		["仅在补考时，必须单面", { singleSided: true }, [{ field: "singleSided", source: "scope", quote: "必须单面" }]],
		["禁止以下规格：\n必须使用 A4", { paper: "A4" }, [{ field: "paper", source: "scope", quote: "必须使用 A4" }]],
		["必须单面。仅在补考时适用", { singleSided: true }, [{ field: "singleSided", source: "scope", quote: "必须单面" }]],
		["禁止使用以下纸型：\n纸型：A4", { paper: "A4" }, [{ field: "paper", source: "scope", quote: "纸型：A4" }]],
	])("holds first generation and an already confirmed record for %s", async (scope, examPrint, examEvidence) => {
		const { workflow, root, deps } = await setup();
		await workflow.dispatch({ action: "generate" });
		await workflow.dispatch({ action: "layout", settings: defaultSettings, version: workflow.view().draft!.version });
		const version = workflow.view().preview!.version;
		await workflow.dispatch({ action: "confirm", version });
		const path = resolve(root, "current.json");
		const { readJsonAsync, writeJson } = await import("../storage/file-store.js");
		const saved = await readJsonAsync<Record<string, any>>(path, {});
		saved.inputs.scope = scope;
		saved.examReview = { limits: examPrint, evidence: examEvidence };
		writeJson(path, saved);
		for (const legacy of [false, true]) {
			if (legacy) {
				delete saved.examReview;
				saved.draft.examPrint = examPrint;
				writeJson(path, saved);
			}
			const restored = new CheatSheetWorkflow(root, root, deps);
			await restored.initialize();
			expect(restored.view().examReview?.reviewSources).toContainEqual({ where: "考试范围与限制", text: scope });
			expect(restored.view().current).toBe(false);
			await expect(restored.dispatch({ action: "layout", settings: defaultSettings, version: restored.view().draft!.version })).rejects.toThrow();
			await expect(restored.dispatch({ action: "confirm", version })).rejects.toThrow();
			await expect(restored.deliver(version, true)).rejects.toThrow();
			expect(await restored.deliver(version, false)).toEqual(pdf());
		}
		expect(deps.print).toHaveBeenCalledTimes(1);

		deps.print.mockClear();
		await workflow.dispatch({ action: "read", scope, settings: defaultSettings,
			selections: [{ path: "AVL.pdf", exam: false, kind: "workspace" }] });
		deps.generate.mockResolvedValueOnce({ ...await deps.generate("fixture"), examPrint, examEvidence });
		await workflow.dispatch({ action: "generate" });
		expect(workflow.view().examReview?.reviewSources?.[0].text).toBe(scope);
		expect(workflow.view().examReview?.evidence).toEqual([]);
		await expect(workflow.dispatch({ action: "layout", settings: defaultSettings, version: workflow.view().draft!.version })).rejects.toThrow("核对");
		await expect(workflow.dispatch({ action: "confirm", version })).rejects.toThrow();
		await expect(workflow.deliver(version, true)).rejects.toThrow();
		expect(deps.print).not.toHaveBeenCalled();
	});

	it.each([
		["无打印限制", {}, []],
		["打印要求：\n- 纸型：A4\n- 必须单面\n- 最多 1 张", { paper: "A4", singleSided: true, maxSheets: 1 }, ["纸型：A4", "必须单面", "最多 1 张"]],
		["若复习 AVL，应复习插入。纸型：A4\n必须单面\n最多 1 张", { paper: "A4", singleSided: true, maxSheets: 1 }, ["纸型：A4", "必须单面", "最多 1 张"]],
	])("allows complete independent printing rules in %s", async (scope, examPrint, quotes) => {
		const { workflow, root, deps } = await setup();
		await workflow.dispatch({ action: "read", scope, settings: defaultSettings,
			selections: [{ path: "AVL.pdf", exam: false, kind: "workspace" }] });
		deps.generate.mockResolvedValueOnce({ ...await deps.generate("fixture"), examPrint,
			examEvidence: Object.keys(examPrint).map((field, index) => ({ field, source: "scope", quote: quotes[index] })) });
		await workflow.dispatch({ action: "generate" });
		expect(workflow.view().examIssue).toBeUndefined();
		await workflow.dispatch({ action: "layout", settings: defaultSettings, version: workflow.view().draft!.version });
		const version = workflow.view().preview!.version;
		await workflow.dispatch({ action: "confirm", version });
		const restored = new CheatSheetWorkflow(root, root, deps);
		await restored.initialize();
		expect(await restored.deliver(version, true)).toEqual(pdf());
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
		delete saved.examReview;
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
		expect(unverified.view().examIssue).toContain("无法核验");
		expect(await unverified.deliver(proof.version, false)).toEqual(pdf());
		await expect(unverified.deliver(proof.version, true)).rejects.toThrow();
		await expect(unverified.dispatch({ action: "confirm", version: proof.version })).rejects.toThrow();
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
});
