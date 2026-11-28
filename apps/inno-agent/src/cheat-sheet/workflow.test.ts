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
					pages: [{ pageNumber: 1, text: "AVL 旋转" }],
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
	const generate = vi.fn(async (prompt: string) => {
		const base = {
			topics: [{ title: "AVL 旋转", core: "失衡时用旋转恢复平衡", detail: "按插入路径选择单旋或双旋。", sources: ["S1:P1"], required: true, optional: false }],
			excluded: [], conflicts: [], clarification: "", changes: "",
		};
		if (prompt.includes('"baseDraft"')) {
			base.topics[0].detail = "自评对 LR 步骤不熟，按插入路径把两次旋转分步记。[W1]";
			base.topics[0].sources.push("W1");
		}
		return base;
	});
	const evidence = vi.fn(async () => ({
		learning: [{ topic: "AVL 旋转", id: "ev1", event: "e1", kind: "self_report", concept: "avl", result: "partial" }],
		wiki: [{ topics: ["AVL 旋转"], id: "W1", where: "Wiki AVL", sourceIds: ["ref1"], text: "LR 先左旋再右旋" }],
	}));
	const deps = { generate, print, evidence };
	const workflow = new CheatSheetWorkflow(root, root, deps);
	await workflow.initialize();
	await workflow.dispatch({ action: "read", scope: "旋转", required: "AVL", course, settings: defaultSettings,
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

	it("blocks an over-page proof and enforces protected details", async () => {
		const { workflow } = await setup(vi.fn(async () => pdf(595, 842, 2)));
		await workflow.dispatch({ action: "generate" });
		const version = workflow.view().draft!.version;
		await expect(workflow.dispatch({ action: "layout", version, settings: defaultSettings, omissions: [0] })).rejects.toThrow();
		await workflow.dispatch({ action: "layout", version, settings: defaultSettings });
		const proof = workflow.view().preview!;
		expect(proof.attempts).toEqual([2, 2, 2]);
		expect(proof.valid).toBe(false);
		await expect(workflow.deliver(proof.version, true)).rejects.toThrow();
		await workflow.dispatch({ action: "layout", version, settings: { ...defaultSettings, duplex: true } });
		expect(workflow.view().preview?.valid).toBe(true);
	});

	it("enforces explicit exam print restrictions during re-layout", async () => {
		const { workflow, deps } = await setup();
		const original = await deps.generate("fixture");
		const restricted = { ...original, examPrint: { paper: "A4", maxSheets: 1, singleSided: true } };
		deps.generate.mockResolvedValueOnce(restricted);
		await workflow.dispatch({ action: "generate" });
		const version = workflow.view().draft!.version;
		for (const settings of [{ ...defaultSettings, paper: "Letter" }, { ...defaultSettings, duplex: true }]) {
			await expect(workflow.dispatch({ action: "layout", version, settings })).rejects.toThrow("考试限制");
		}
		await workflow.dispatch({ action: "layout", version, settings: defaultSettings });
		expect(workflow.view().preview?.valid).toBe(true);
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
