import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { writeJson, appendJsonl, writeText, ensureDir } from "../storage/file-store.js";
import { createLearningEvidenceEvent } from "../memory/learner/evidence.js";
import { createDefaultProfile } from "../memory/learner/types.js";
import { collectCheatEvidence, validateCheatWiki } from "./evidence.js";

describe("Cheat Sheet memory inputs", () => {
	it("retrieves an untagged archive by original bytes and rejects a same-size replacement", async () => {
		const data = await mkdtemp(resolve(tmpdir(), "inno-cheat-original-"));
		try {
			const raw = resolve(data, "l2/raw/original.txt");
			writeText(raw, "abc");
			appendJsonl(resolve(data, "l2/manifest.jsonl"), {
				id: "a", rawPath: "raw/original.txt", status: "indexed", source: { origin: "user_upload" },
				tags: [], wikiPages: ["wiki/concepts/topic.md"],
			});
			writeText(resolve(data, "l2/wiki/concepts/topic.md"), "---\nsource_ids: [a]\n---\n## Sorting\nSorting uses comparisons.");
			const archiveKey = "3-" + createHash("sha256").update("abc").digest("hex");
			const request = { course: "", topics: ["Sorting"], l1: false, l2: true,
				contexts: [{ title: "Sorting", pages: [{ archiveKey, text: "comparison algorithms", peers: [] }] }] };
			const { wiki } = await collectCheatEvidence(data, request);
			expect(wiki).toHaveLength(1);
			expect(await validateCheatWiki(data, wiki)).toEqual(["W1"]);
			writeText(raw, "xyz");
			const upload = { ...request, wikiByContent: true, contexts: [{ title: "Sorting",
				pages: [{ text: "How to order elements", peers: [] }] }] };
			const scoped = await collectCheatEvidence(data, { ...upload, wikiMode: "scope" });
			expect(scoped.scopes?.[0]?.queries[0].query).toContain("How to order elements");
			expect(scoped.scopes?.[0]?.pages).toHaveLength(1);
			const fallback = await collectCheatEvidence(data, { ...upload, wikiMode: "keyword" });
			expect(await validateCheatWiki(data, fallback.wiki)).toEqual(["W1"]);
			expect(await validateCheatWiki(data, wiki)).toEqual([]);
			expect((await collectCheatEvidence(data, request)).wiki).toEqual([]);
		} finally {
			await rm(data, { recursive: true, force: true });
		}
	});

	it("matches each source section independently and renumbers Wiki excerpts across courses and layers", async () => {
		const data = await mkdtemp(resolve(tmpdir(), "inno-cheat-match-test-"));
		try {
			const profile = createDefaultProfile();
			for (const [domain, concept_name, concept_id] of [
				["数据结构", "AVL 左右双旋", "avl"], ["数据结构", "平衡因子", "balance"],
				["数据结构", "排序", "ds-sort"], ["数据库", "事务隔离", "txn"], ["数据库", "排序", "db-sort"],
			]) {
				profile.knowledge_states.push({
					domain, concept_name, concept_id, mastery: 0.2, confidence: 0.8, stability: 0.2,
					evidence_ids: [], diagnosis: "", next_actions: [],
				});
				appendJsonl(resolve(data, "learner/events.jsonl"), createLearningEvidenceEvent(profile.learner_id, {
					concept_id, kind: "self_report", result: "partial", evaluator: "self", evaluator_confidence: 0.4,
				}));
			}
			writeJson(resolve(data, "learner/profile.json"), profile);
			for (const [id, course, text] of [
				["ds", "数据结构", "AVL 左右双旋的第一步是左旋。\n\n## 排序\n排序的课外资料"],
				["db", "数据库", "事务隔离控制并发可见性。"],
			]) {
				appendJsonl(resolve(data, "l2/manifest.jsonl"), {
					id, status: "indexed", source: { origin: "user_upload" }, tags: [course], wikiPages: [`wiki/${id}.md`],
				});
				writeText(resolve(data, `l2/wiki/${id}.md`), `---\nsource_ids: [${id}]\n---\n${text}`);
			}
			const scoped = await collectCheatEvidence(data, { course: "数据结构", l1: false, l2: true, wikiMode: "scope",
				topics: ["Rotation procedure"], contexts: [{ title: "Rotation procedure",
					pages: [{ text: "数据结构 · AVL 左右双旋", peers: [] }] }] });
			expect(scoped.scopes?.[0]?.queries[0]?.query).toContain("AVL 左右双旋");
			const sharedPage = "排序\n把元素按指定顺序排列\n数据结构\nAVL 左右双旋\n根据平衡因子选择旋转";
			const contexts = [
				{ title: "排序", pages: [{ text: sharedPage, peers: ["AVL 左右双旋"] }] },
				{ title: "AVL 左右双旋", pages: [{ text: sharedPage, peers: ["排序"] }] },
				{ title: "事务隔离", pages: [{ text: "数据库 · 第三章\n事务隔离和并发可见性", peers: [] }] },
			];
			const request = { course: "", topics: contexts.map(({ title }) => title), contexts, l1: true, l2: true };
			const matched = await collectCheatEvidence(data, request);
			expect(matched.learning.map(({ topic }) => topic)).toEqual(["AVL 左右双旋", "事务隔离"]);
			expect(matched.wiki).toMatchObject([
				{ id: "W1", topics: ["AVL 左右双旋"], sourceIds: ["ds"] },
				{ id: "W2", topics: ["事务隔离"], sourceIds: ["db"] },
			]);
			expect(matched.wiki[0].text).not.toContain("排序");
			expect((await collectCheatEvidence(data, { ...request, l1: false })).learning).toEqual([]);
			expect((await collectCheatEvidence(data, { ...request, l2: false })).wiki).toEqual([]);
			expect((await collectCheatEvidence(data, { ...request, course: "数据库" })).learning.map(({ topic }) => topic)).toEqual(["事务隔离"]);
			expect(await collectCheatEvidence(data, { ...request, l1: false, l2: false })).toEqual({ learning: [], wiki: [] });
			expect(await collectCheatEvidence(resolve(data, "empty"), request)).toEqual({ learning: [], wiki: [] });

			const infer = async (text: string) => collectCheatEvidence(data, {
				...request, topics: ["AVL 左右双旋"], contexts: [{ title: "AVL 左右双旋", pages: [{ text, peers: [] }] }],
			});
			expect((await infer("AVL 左右双旋按平衡因子区分步骤")).learning).toHaveLength(1);
			expect(await infer("AVL 左右双旋")).toEqual({ learning: [], wiki: [] });
			expect(await infer("数据结构与数据库都涉及 AVL 左右双旋")).toEqual({ learning: [], wiki: [] });
		} finally {
			await rm(data, { recursive: true, force: true });
		}
	});

	it("only scopes current same-course archived pages and rechecks keyword sources before saving", async () => {
		const data = await mkdtemp(resolve(tmpdir(), "inno-cheat-wiki-scope-"));
		try {
			for (const [id, course, text] of [
				["semantic", "数据结构", "## LR 型失衡\n\n左孩子先左旋，再对失衡节点右旋。"],
				["keyword", "数据结构", "## 平衡因子\n\n比较左右子树的高度。"],
				["other", "数据库", "## AVL 左右双旋\n\n无关内容。"],
				["mixed", "数据结构", "## AVL 左右双旋\n\n来源不全属于本课。"],
				["empty", "数据结构", "## 空页"],
			]) {
				appendJsonl(resolve(data, "l2/manifest.jsonl"), {
					id, status: "indexed", source: { origin: "user_upload" }, tags: [course], wikiPages: [`wiki/${id}.md`],
				});
				writeText(resolve(data, `l2/wiki/${id}.md`), `---\nsource_ids: [${id}${id === "mixed" ? ", other" : ""}]\n---\n${text}`);
			}
			const contexts = ["AVL 左右双旋", "平衡因子"].map((title) => ({
				title, pages: [{ text: `数据结构\n${title}\n考点上下文`, peers: [] }],
			}));
			const request = { course: "", topics: contexts.map(({ title }) => title), contexts, l1: false, l2: true };
			const scoped = await collectCheatEvidence(data, { ...request, wikiMode: "scope" });
			expect(scoped.wiki).toEqual([]);
			expect(scoped.scopes).toMatchObject([{ course: "数据结构", queries: [
				{ topic: "AVL 左右双旋", query: expect.stringContaining("考点上下文") }, { topic: "平衡因子" },
			], pages: [
				{ path: "wiki/semantic.md", sourceIds: ["semantic"], indexable: true },
				{ path: "wiki/keyword.md", sourceIds: ["keyword"], indexable: true },
				{ path: "wiki/empty.md", sourceIds: ["empty"], indexable: false },
			] }]);
			const keyword = await collectCheatEvidence(data, { ...request, wikiMode: "keyword" });
			expect(keyword.wiki).toMatchObject([{ topics: ["平衡因子"], location: { via: "keyword", heading: "平衡因子" } }]);
			expect(await validateCheatWiki(data, keyword.wiki)).toEqual(["W1"]);
			writeText(resolve(data, "l2/wiki/keyword.md"), "---\nsource_ids: [keyword]\n---\n## 平衡因子\n改过的内容");
			expect(await validateCheatWiki(data, keyword.wiki)).toEqual([]);
			await rm(resolve(data, "l2/wiki/keyword.md"));
			expect(await validateCheatWiki(data, keyword.wiki)).toEqual([]);
			expect(await collectCheatEvidence(data, { ...request, wikiMode: "scope", l2: false })).toEqual({ learning: [], wiki: [] });
		} finally {
			await rm(data, { recursive: true, force: true });
		}
	});

	it("uses a matched self-report and Wiki backed exclusively by same-course uploads", async () => {
		const data = await mkdtemp(resolve(tmpdir(), "inno-cheat-memory-test-"));
		try {
			const learner = resolve(data, "learner");
			const wiki = resolve(data, "l2/wiki");
			ensureDir(learner);
			ensureDir(wiki);
			const profile = createDefaultProfile();
			profile.knowledge_states.push({
				concept_id: "avl-lr", concept_name: "AVL 左右双旋", domain: "数据结构", mastery: 0.2, confidence: 0.8,
				stability: 0.2, evidence_ids: [], diagnosis: "", next_actions: [],
			});
			writeJson(resolve(learner, "profile.json"), profile);
			const item = createLearningEvidenceEvent(profile.learner_id, {
				concept_id: "avl-lr", kind: "self_report", result: "partial", evaluator: "self",
				evaluator_confidence: 0.4, metadata: { note: "容易把第一步转错方向" },
			});
			appendJsonl(resolve(learner, "events.jsonl"), item);
			appendJsonl(resolve(data, "l2/manifest.jsonl"), {
				id: "avl-source", status: "indexed", source: { origin: "user_upload" }, tags: ["数据结构"],
				wikiPages: ["wiki/AVL.md", "wiki/mixed.md"],
			});
			writeText(resolve(wiki, "AVL.md"), "---\nsource_ids: [avl-source]\n---\nAVL 左右双旋先对左孩子左旋。");
			writeText(resolve(wiki, "mixed.md"), "---\nsource_ids: [avl-source, other-course]\n---\nAVL 左右双旋。");
			const on = await collectCheatEvidence(data, { course: "数据结构", topics: ["1.3 AVL 左右双旋——LR"], l1: true, l2: true });
			expect(on.learning).toMatchObject([{ event: item.event_id, id: item.evidence?.evidence_id, note: "容易把第一步转错方向" }]);
			expect(on.wiki).toMatchObject([{ where: "Wiki wiki/AVL.md", sourceIds: ["avl-source"] }]);
			expect(await collectCheatEvidence(data, { course: "数据结构", topics: ["AVL 左右双旋"], l1: false, l2: false }))
				.toEqual({ learning: [], wiki: [] });
			expect(await collectCheatEvidence(data, { course: "其他课程", topics: ["AVL 左右双旋"], l1: true, l2: true }))
				.toEqual({ learning: [], wiki: [] });
			// 同课程同名会命中两个概念。保留可核实的 Wiki，但跳过无法确定归属的自评。
			profile.knowledge_states.push({ ...profile.knowledge_states[0], concept_id: "avl-lr-ambiguous" });
			writeJson(resolve(learner, "profile.json"), profile);
			const ambiguous = await collectCheatEvidence(data, { course: "数据结构", topics: ["1.3 AVL 左右双旋——LR"], l1: true, l2: true });
			expect(ambiguous.learning).toEqual([]);
			expect(ambiguous.wiki).toEqual(on.wiki);
		} finally {
			await rm(data, { recursive: true, force: true });
		}
	});
});
