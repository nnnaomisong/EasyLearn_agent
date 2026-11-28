import { resolve } from "node:path";
import { collectLearningEvidence } from "../memory/learner/evidence.js";
import { loadProfile, loadRecentEvents } from "../memory/learner/profile-store.js";
import { readManifest } from "../memory/l2/manifest-store.js";
import { readWikiFrontmatterArray } from "../memory/l2/wiki-page-model-view.js";
import { readTextAsync } from "../storage/file-store.js";
import { resolveContainedPathAsync } from "../utils/path-safety.js";

export type EvidenceRequest = { course: string; topics: string[]; l1: boolean; l2: boolean };
export type EvidenceResult = Awaited<ReturnType<typeof collectCheatEvidence>>;
const topicName = (text: string) => text.replace(/^\d+(?:\.\d+)*[.、\s]+/, "").split(/——|：/)[0];
const key = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, "");

export async function collectCheatEvidence(data: string, request: EvidenceRequest) {
	const course = key(request.course);
	const learning: Array<{ topic: string; concept: string; event: string; id: string; kind: string; result: string; note?: string }> = [];
	const wiki: Array<{ id: string; where: string; sourceIds: string[]; topics: string[]; text: string }> = [];
	if (!course) return { learning, wiki };
	if (request.l1) {
		const dir = resolve(data, "learner");
		const profile = loadProfile(dir);
		const events = loadRecentEvents(dir, 2000).filter((event) => event.learner_id === profile.learner_id);
		const byId = new Map(events.map((event) => [event.event_id, event]));
		const evidence = collectLearningEvidence(events);
		for (const topic of request.topics) {
			const matches = profile.knowledge_states.filter((state) => key(state.domain) === course && key(state.concept_name) === key(topicName(topic)));
			if (matches.length !== 1) continue;
			for (const item of evidence.filter((x) => x.concept_id === matches[0].concept_id).slice(-12)) {
				const event = byId.get(item.event_id);
				if (!event || !["exercise_attempt", "self_assessed", "learning_evidence"].includes(event.event_type)
					|| !["self_report", "guided_recall", "free_recall", "application", "transfer"].includes(item.kind)) continue;
				const note = [event.payload.notes, event.payload.note, item.metadata?.note, item.metadata?.reason]
					.find((value): value is string => typeof value === "string" && !!value.trim());
				if (item.result === "unknown" && !note) continue;
				learning.push({ topic, concept: item.concept_id, event: item.event_id, id: item.evidence_id,
					kind: item.kind, result: item.result, note: note?.slice(0, 450) });
			}
		}
	}
	if (request.l2) {
		const dir = resolve(data, "l2");
		const entries = readManifest(dir).filter((entry) => entry.status === "indexed" && entry.source.origin === "user_upload"
			&& entry.tags.some((tag) => key(tag) === course));
		const entryIds = new Set(entries.map((entry) => entry.id));
		const candidates = [...new Set(entries.flatMap((entry) => entry.wikiPages))].slice(0, 120);
		for (const candidate of candidates) {
			const path = await resolveContainedPathAsync(resolve(dir, "wiki"), resolve(dir, candidate));
			if (!path) continue;
			const content = await readTextAsync(path);
			const ids = readWikiFrontmatterArray(content, "source_ids");
			if (!ids.length || ids.some((id) => !entryIds.has(id))) continue;
			const text = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
			const topics = request.topics.filter((topic) => key(topicName(topic)).length >= 3 && key(text).includes(key(topicName(topic))));
			if (topics.length) wiki.push({ id: `W${wiki.length + 1}`, where: `Wiki ${candidate}`, sourceIds: ids, topics, text: text.slice(0, 2200) });
			if (wiki.length >= 8) break;
		}
	}
	return { learning, wiki };
}
