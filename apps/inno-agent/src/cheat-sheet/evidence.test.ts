import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { writeJson, appendJsonl, writeText, ensureDir } from "../storage/file-store.js";
import { createLearningEvidenceEvent } from "../memory/learner/evidence.js";
import { createDefaultProfile } from "../memory/learner/types.js";
import { collectCheatEvidence } from "./evidence.js";

describe("Cheat Sheet memory inputs", () => {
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
