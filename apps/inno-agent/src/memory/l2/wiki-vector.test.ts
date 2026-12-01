import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeText } from "../../storage/file-store.js";
import { readWikiPageHash } from "./l2-indexer.js";
import { L2Memory } from "./l2-memory.js";
import { createL2Tools } from "./l2-tools.js";
import { splitWikiSections } from "./structural-chunker.js";
import { WikiEmbeddings } from "./wiki-embeddings.js";
import { queryWikiHybridDetailed } from "./wiki-query.js";
import { completeWikiLlm } from "./wiki-llm-compat.js";

vi.mock("./wiki-llm-compat.js", async (importOriginal) => ({
	...await importOriginal<typeof import("./wiki-llm-compat.js")>(),
	completeWikiLlm: vi.fn(),
}));

const TCP = "wiki/concepts/tcp.md";
const DB = "wiki/concepts/transactions.md";
const QUERY = "网络刚开始为什么发得少？";

describe("Wiki embedding chunks", () => {
	it("keeps nested sections, unheaded text, and literal fenced headings", () => {
		const body = "前言。\r\n\r\n# TCP #\r\n\r\n## 慢启动\r\n~~~md\r\n# 代码里的标题\r\n~~~\r\n原文。\r\n## 拥塞避免\r\n正文";
		expect(splitWikiSections(body, "计算机网络")).toEqual([
			{ heading: "计算机网络", text: "前言。\r\n\r\n" },
			{ heading: "TCP > 慢启动", text: "~~~md\r\n# 代码里的标题\r\n~~~\r\n原文。\r\n" },
			{ heading: "TCP > 拥塞避免", text: "正文" },
		]);
		expect(splitWikiSections("# 标题\n\n## 空节\n", "空页")).toEqual([]);
	});

	it("prefers paragraphs, keeps exact source characters, and bounds oversized paragraphs", () => {
		const first = "甲".repeat(400);
		const second = "乙".repeat(1_250);
		const third = "🦉".repeat(1_700);
		const body = `${first}\n\n${second}\n\n${third}`;
		const chunks = splitWikiSections(`慢启动\n---\n${body}`, "TCP");
		expect(chunks[0].text.trim()).toBe(first);
		expect(chunks.map(({ text }) => text).join("")).toBe(body);
		expect(chunks.every(({ text, heading }) => text.length <= 1_600 && heading === "慢启动" && !/[\uD800-\uDFFF]/u.test(text))).toBe(true);
	});
});

describe("Wiki embedding lifecycle", () => {
	let root: string;
	let memory: L2Memory;
	let digest: string;
	let serve: (inputs: string[]) => unknown | Promise<unknown>;
	let embedRequests: string[][];
	const complete = vi.mocked(completeWikiLlm);
	const auth = vi.fn().mockResolvedValue({ ok: true, apiKey: "test", headers: {} });
	const ctx = { model: { maxTokens: 4096 }, modelRegistry: { getApiKeyAndHeaders: auth } } as never;

	function replyWith(value: unknown) {
		return { stopReason: "stop", content: [{ type: "text", text: JSON.stringify(value) }] } as Awaited<ReturnType<typeof complete>>;
	}

	function queryTool() {
		return createL2Tools(root, () => true, memory).find(({ name }) => name === "l2_query")!;
	}

	function writePage(path: string, body: string) {
		writeText(join(root, path), `---\ntitle: ${path === TCP ? "计算机网络" : "数据库"}\nsource_ids: [l2src_test]\n---\n${body}`);
	}

	function newMemory(timeoutMs = 200) {
		return new L2Memory(root, new WikiEmbeddings("http://127.0.0.1:11434", "bge-m3", 0.6, timeoutMs));
	}

	async function vectorRows() {
		const store = (await memory.getStore())!;
		return store.readWikiVectors(`sections-v1:bge-m3:latest:${digest}`);
	}

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "l2-wiki-vector-"));
		digest = "digest-one";
		complete.mockReset();
		auth.mockClear();
		embedRequests = [];
		serve = (inputs) => inputs.map((input) => {
			if (/慢启动|发得少/.test(input)) return [3, 4, 0];
			if (/事务/.test(input)) return [-4, 3, 0];
			if (/校验和/.test(input)) return [-3, -4, 0];
			return [0, 0, 1];
		});
		vi.stubGlobal("fetch", vi.fn(async (url: URL, options: RequestInit) => {
			if (url.pathname === "/api/tags") return Response.json({ models: [{ name: "bge-m3:latest", digest }] });
			expect(url.pathname).toBe("/api/embed");
			const { model, input, truncate } = JSON.parse(String(options.body)) as { model: string; input: string[]; truncate: boolean };
			expect(truncate).toBe(false);
			expect(model).toBe("bge-m3:latest");
			embedRequests.push(input);
			return Response.json({ model, embeddings: await serve(input) });
		}));
		memory = newMemory();
	});

	afterEach(async () => {
		memory.close();
		vi.unstubAllGlobals();
		await rm(root, { force: true, recursive: true });
	});

	it("upgrades an existing lexical index, returns cited fragments and reports a clean miss", async () => {
		const legacy = new L2Memory(root, null);
		writeText(join(root, TCP), "---\r\ntitle: 计算机网络\r\nsource_ids: [l2src_test]\r\n---\r\n# TCP\r\n## 慢启动\r\n从小拥塞窗口起步。\r\n## 校验和\r\n独立章节。");
		writePage(DB, "# 事务\n事务有原子性。");
		await legacy.backfill();
		expect((await legacy.getStore())!.pageCount()).toBe(2);
		legacy.close();
		await memory.backfill();
		await vi.waitFor(async () => expect(await vectorRows()).toHaveLength(3));
		expect(embedRequests.flat()).toEqual(expect.arrayContaining([expect.stringContaining("数据库\n事务")]));

		complete.mockResolvedValueOnce(replyWith({ supported: [{ id: 1, quote: "从小拥塞窗口起步。" }] }));
		const result = await queryTool().execute("call", { query: QUERY }, undefined, undefined, ctx);
		expect(result.details).toMatchObject({ mode: "vector", review: "passed", hits: [{
			path: TCP, title: "计算机网络", via: ["vector"], score: 1, heading: "TCP > 慢启动",
			excerpt: "从小拥塞窗口起步。", sourceIds: ["l2src_test"],
		}] });
		expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("TCP > 慢启动") }]);
		expect(JSON.stringify(result.content)).not.toContain("独立章节");
		const miss = await queryTool().execute("miss", { query: "古典芭蕾的起源是什么？" }, undefined, undefined, ctx);
		expect(miss.details).toMatchObject({ mode: "vector", review: "no-evidence", hits: [] });
		expect(complete).toHaveBeenCalledTimes(1);
		const overview = await queryWikiHybridDetailed(memory, "");
		expect(overview).toMatchObject({ mode: "indexed", hits: [], text: expect.stringContaining("Wiki 索引") });
		const omitted = await queryTool().execute("overview", {}, undefined, undefined, ctx);
		expect(omitted.details).toEqual({ disabled: false, mode: "indexed", hits: [] });
		const disabledTool = createL2Tools(root, () => false, memory).find(({ name }) => name === "l2_query")!;
		expect((await disabledTool.execute("call", { query: QUERY }, undefined, undefined, {} as never)).details)
			.toMatchObject({ disabled: true });
	});

	it("limits scoring before Top K and distinguishes partial coverage, miss, failure and disabled", async () => {
		const missing = "wiki/missing.md";
		writePage(TCP, "## 慢启动\n从小窗口起步。");
		writePage(DB, "## 慢启动\n异课程同词。");
		writePage(missing, "## 计时\n缺失段落。");
		const original = vi.mocked(fetch).getMockImplementation()!;
		let failure = false;
		serve = (inputs) => inputs.map((input) => input.includes("从小窗口起步") ? [4, 3, 0]
			: /慢启动|发得少/.test(input) ? [3, 4, 0] : [0, 0, 1]);
		vi.mocked(fetch).mockImplementation(async (url, args) => {
			if ((url as URL).pathname === "/api/embed" && (failure || String(args?.body).includes("缺失段落"))) {
				return Response.json({ error: "embedding unavailable" }, { status: 404 });
			}
			return original(url, args);
		});
		await memory.backfill();
		await vi.waitFor(async () => expect(await vectorRows()).toHaveLength(2));
		const page = async (path: string) => ({ path, contentHash: (await readWikiPageHash(root, path))!, sourceIds: ["l2src_test"], indexable: true });
		const tcp = await page(TCP);
		const scope = [tcp, await page(missing)];
		expect(await memory.searchVector(QUERY, 1)).toMatchObject([{ path: DB }]);
		expect(await memory.searchScopedVector(QUERY, scope, 1)).toMatchObject({ status: "partial", hits: [{ path: TCP, score: 0.96 }] });
		expect(await memory.searchScopedVector(QUERY, [scope[1]])).toEqual({ status: "unindexed", hits: [] });
		expect(await memory.searchScopedVector("古典芭蕾", [tcp])).toEqual({ status: "ready", hits: [] });
		expect(await memory.searchScopedVector(QUERY, [])).toEqual({ status: "ready", hits: [] });
		expect(await memory.searchScopedVector(QUERY, [tcp], 3, AbortSignal.abort())).toEqual({ status: "timeout", hits: [] });
		failure = true;
		expect(await memory.searchScopedVector(QUERY, [tcp])).toEqual({ status: "unavailable", hits: [] });
		const disabled = new L2Memory(root, null);
		expect(await disabled.searchScopedVector(QUERY, [tcp])).toEqual({ status: "disabled", hits: [] });
	});

	it("reviews a single batch of at most three candidates and only publishes approved quotes", async () => {
		writePage(TCP, "## 慢启动\n从小窗口起步。跨度外原文。\n## 慢启动二\n误召第二段。\n## 慢启动三\n误召第三段。\n## 慢启动四\n第四段。");
		await memory.backfill();
		await vi.waitFor(async () => expect(await vectorRows()).toHaveLength(4));
		complete.mockResolvedValueOnce(replyWith({ supported: [{ id: 1, quote: "从小窗口起步。" }] }));
		const result = await queryTool().execute("call", { query: QUERY }, undefined, undefined, ctx);
		const request = complete.mock.calls[0][1];
		expect(JSON.parse(String(request.messages[0].content))).toMatchObject({
			question: QUERY, candidates: [{ id: 1, heading: "慢启动" }, { id: 2 }, { id: 3 }],
		});
		expect(complete).toHaveBeenCalledTimes(1);
		expect(result.details).toMatchObject({ review: "passed", hits: [{ excerpt: "从小窗口起步。" }] });
		expect(JSON.stringify(result)).not.toMatch(/误召|跨度外|第四段/);
	});

	it.each([
		[{ id: 1, quote: "伪造引文。" }],
		[{ id: 2, quote: "原句。" }],
		[{ id: 1, quote: "原句。" }, { id: 1, quote: "原句。" }],
		[{ id: 1, quote: " " }],
	].map((supported) => ({ supported })))("rejects an invalid review reference $supported", async ({ supported }) => {
		writePage(TCP, "## 慢启动\n原句。");
		await memory.backfill();
		await vi.waitFor(async () => expect(await vectorRows()).toHaveLength(1));
		complete.mockResolvedValueOnce(replyWith({ supported }));
		const result = await queryTool().execute("call", { query: QUERY }, undefined, undefined, ctx);
		expect(result.details).toMatchObject({ review: "unavailable", hits: [] });
		expect(JSON.stringify(result)).not.toContain("原句。");
	});

	it.each(["none", "edit", "delete"] as const)("recovers from a cold embed 503 with concurrent change: %s", async (change) => {
		const third = "wiki/concepts/review.md";
		const legacy = new L2Memory(root, null);
		const pages = [TCP, DB, third];
		for (const path of pages) writePage(path, `## 慢启动\n旧资料 ${path}。\n## 事务\n旁证。`);
		await legacy.backfill();
		expect((await legacy.getStore())?.pageCount()).toBe(3);
		legacy.close();
		const original = vi.mocked(fetch).getMockImplementation()!;
		let failed = false;
		let failedInput: string[] = [];
		vi.mocked(fetch).mockImplementation(async (url, args) => {
			if (failed || (url as URL).pathname !== "/api/embed") return original(url, args);
			failed = true;
			failedInput = JSON.parse(String(args?.body)).input;
			return Response.json({ error: "test temporarily unavailable" }, { status: 503 });
		});
		await memory.backfill();
		await vi.waitFor(() => expect(failed).toBe(true));
		const changedPath = pages.find((path) => failedInput[0].includes(path))!;
		if (change === "edit") {
			writePage(changedPath, "## 慢启动\n更新版本。\n## 事务\n有效旁证。");
			await memory.indexPageByPath(changedPath);
		} else if (change === "delete") {
			await rm(join(root, changedPath));
			await memory.removePage(changedPath);
		}
		await vi.waitFor(async () => expect(await vectorRows()).toHaveLength(change === "delete" ? 4 : 6));
		if (change !== "none") {
			const changedRows = (await vectorRows()).filter(({ path }) => path === changedPath);
			expect(changedRows.map(({ text }) => text.trim())).toEqual(change === "delete" ? [] : ["更新版本。", "有效旁证。"]);
		}
	});

	it.each(["reject", "error", "cancel", "unavailable", "no-evidence"] as const)("handles %s review without disclosing candidates", async (outcome) => {
		writePage(TCP, "## 慢启动\n原句。");
		await memory.backfill();
		await vi.waitFor(async () => expect(await vectorRows()).toHaveLength(1));
		const abort = new AbortController();
		const reply = replyWith({ supported: [] });
		if (outcome === "error") complete.mockResolvedValueOnce({ ...reply, stopReason: "error" });
		if (outcome === "reject") complete.mockRejectedValueOnce(new Error("provider unavailable"));
		if (outcome === "no-evidence") complete.mockResolvedValueOnce(reply);
		if (outcome === "cancel") {
			complete.mockImplementationOnce(() => new Promise(() => {}));
		}
		const pending = queryTool().execute("call", { query: QUERY }, abort.signal, undefined, outcome === "unavailable" ? {} as never : ctx);
		if (outcome === "cancel") {
			await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
			abort.abort();
		}
		const result = await pending;
		expect(result.details).toMatchObject({ review: outcome === "no-evidence" ? "no-evidence" : "unavailable", hits: [] });
		expect(JSON.stringify(result)).not.toContain("原句。");
	});

	it.each(["edit", "delete", "disk-only"] as const)("discards approved evidence during concurrent %s", async (change) => {
		writePage(TCP, "## 慢启动\n旧资料。");
		await memory.backfill();
		await vi.waitFor(async () => expect(await vectorRows()).toHaveLength(1));
		let finish!: (value: Awaited<ReturnType<typeof complete>>) => void;
		complete.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
		const pending = queryTool().execute("call", { query: QUERY }, undefined, undefined, ctx);
		await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
		if (change === "delete") {
			await rm(join(root, TCP));
			await memory.removePage(TCP);
		} else {
			writePage(TCP, "## 慢启动\n新资料。");
			if (change === "edit") await memory.indexPageByPath(TCP);
		}
		finish(replyWith({ supported: [{ id: 1, quote: "旧资料。" }] }));
		const result = await pending;
		expect(result.details).toMatchObject({ review: "unavailable", hits: [] });
		expect(JSON.stringify(result)).not.toContain("旧资料。");
	});

	it("updates only changed pages, ignores unchanged hashes, and cascades removals", async () => {
		writePage(TCP, "# 慢启动\n旧资料");
		writePage(DB, "# 事务\n保留资料");
		await memory.backfill();
		await vi.waitFor(async () => expect(await vectorRows()).toHaveLength(2));
		embedRequests.length = 0;
		writePage(TCP, "# 慢启动\n新资料");
		await memory.indexPageByPath(TCP);
		expect((await vectorRows()).some(({ text }) => text.includes("旧资料"))).toBe(false);
		await vi.waitFor(async () => expect((await vectorRows()).find(({ path }) => path === TCP)?.text).toBe("新资料"));
		await memory.indexPageByPath(DB);
		await rm(join(root, TCP));
		await memory.removePage(TCP);
		expect((await vectorRows()).map(({ path }) => path)).toEqual([DB]);
		expect(embedRequests).toHaveLength(1);
		writeText(join(root, DB), "\n");
		await memory.indexPageByPath(DB);
		expect(await vectorRows()).toEqual([]);
		expect(await memory.search("事务")).toEqual([]);
	});

	it.each(["edit", "delete", "disk-only"] as const)("discards an in-flight embedding after a concurrent %s", async (change) => {
		let releaseBatch!: (vectors: number[][]) => void;
		const batch = new Promise<number[][]>((resolve) => { releaseBatch = resolve; });
		serve = (input) => input[0].includes("旧资料") ? batch : [[3, 4]];
		writePage(TCP, "# 慢启动\n旧资料");
		await memory.backfill();
		await vi.waitFor(() => expect(embedRequests).toHaveLength(1));
		const store = (await memory.getStore())!;
		const replace = vi.spyOn(store, "replaceWikiVectors");
		if (change === "delete") {
			await rm(join(root, TCP));
			await memory.removePage(TCP);
		} else {
			writePage(TCP, "# 慢启动\n新资料");
			if (change === "edit") await memory.indexPageByPath(TCP);
		}
		// An independently queued page proves the worker drained the delayed batch.
		writePage(DB, "# 事务\n旁证");
		await memory.indexPageByPath(DB);
		releaseBatch([[3, 4]]);
		await vi.waitFor(async () => expect((await vectorRows()).some(({ path }) => path === DB)).toBe(true));
		expect(replace.mock.calls.some(([, , , chunks]) => chunks.some(({ text }) => text.includes("旧资料")))).toBe(false);
		expect((await vectorRows()).find(({ path }) => path === TCP)?.text).toBe(change === "edit" ? "新资料" : undefined);
	});

	it("does not commit a partially embedded page and can retry on subsequent sync", async () => {
		writePage(TCP, Array.from({ length: 9 }, (_, i) => `## 章节 ${i}\n正文`).join("\n"));
		serve = (input) => input.length === 8 ? input.map(() => [1, 2]) : [];
		await memory.backfill();
		await vi.waitFor(() => expect(embedRequests.map((input) => input.length)).toEqual([8, 1]));
		expect(await vectorRows()).toEqual([]);
		serve = (input) => input.map(() => [1, 2]);
		await memory.indexPageByPath(TCP);
		await vi.waitFor(async () => expect(await vectorRows()).toHaveLength(9));
	});

	it("drops old evidence if the source file disappears during query embedding", async () => {
		writePage(TCP, "# 慢启动\n旧资料");
		await memory.backfill();
		await vi.waitFor(async () => expect(await vectorRows()).toHaveLength(1));
		let releaseQuery!: (vectors: number[][]) => void;
		const embedding = new Promise<number[][]>((resolve) => { releaseQuery = resolve; });
		serve = () => embedding;
		const search = memory.searchVector(QUERY);
		await vi.waitFor(() => expect(embedRequests.at(-1)).toEqual([QUERY]));
		await rm(join(root, TCP));
		releaseQuery([[3, 4, 0]]);
		expect(await search).toEqual([]);
	});

	it("falls back when the model digest changes and re-embeds the unchanged page on startup", async () => {
		writePage(TCP, "# 慢启动\n拥塞窗口");
		await memory.backfill();
		await vi.waitFor(async () => expect(await vectorRows()).toHaveLength(1));
		digest = "digest-two";
		const pending = await queryWikiHybridDetailed(memory, "慢启动");
		expect(pending).toMatchObject({ mode: "indexed", hits: [{ path: TCP }] });
		memory.close();
		memory = newMemory();
		await memory.backfill();
		await vi.waitFor(async () => expect(await vectorRows()).toHaveLength(1));
		expect(await memory.searchVector("慢启动")).toMatchObject([{ path: TCP }]);
		expect(embedRequests.filter(([input]) => input.includes("拥塞窗口"))).toHaveLength(2);
	});

	it("keeps lexical queries available with the switch off, offline, and on a query timeout", async () => {
		writePage(TCP, "# 慢启动\n拥塞窗口");
		await memory.backfill();
		await vi.waitFor(async () => expect(await vectorRows()).toHaveLength(1));
		const disabled = new L2Memory(root, WikiEmbeddings.fromEnv({}));
		const disabledTool = createL2Tools(root, () => true, disabled).find(({ name }) => name === "l2_query")!;
		const lexical = await disabledTool.execute("lexical", { query: "慢启动" }, undefined, undefined, ctx);
		expect(lexical.details).toMatchObject({ mode: "indexed", hits: [{ path: TCP }] });
		expect(lexical.details).not.toHaveProperty("vectorFallback");
		disabled.close();
		const original = vi.mocked(fetch).getMockImplementation()!;
		vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
		const offline = await queryTool().execute("fallback", { query: "慢启动" }, undefined, undefined, ctx);
		expect(offline.details).toMatchObject({ mode: "indexed", vectorFallback: true, hits: [{ path: TCP }] });
		expect(complete).not.toHaveBeenCalled();
		vi.mocked(fetch).mockImplementation((url, options) => {
			if ((url as URL).pathname !== "/api/embed") return original(url, options);
			return new Promise((_resolve, reject) => options?.signal?.addEventListener(
				"abort", () => reject(options.signal?.reason), { once: true },
			));
		});
		expect(await queryWikiHybridDetailed(memory, "慢启动")).toMatchObject({ mode: "indexed", hits: [{ path: TCP }] });
	});

	it.each([
		{ embeddings: [[0, 0]] }, { embeddings: [[1, 1e100]] }, { embeddings: [[1, null]] }, { embeddings: [[1], [1, 2]] },
	])("rejects malformed response $embeddings", async ({ embeddings: responseVectors }) => {
		serve = () => responseVectors;
		const embeddings = new WikiEmbeddings("http://127.0.0.1:11434", "bge-m3", 0.55);
		await expect(embeddings.embed(["test"], await embeddings.version())).rejects.toThrow();
	});
});
