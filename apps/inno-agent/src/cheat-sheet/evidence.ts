import { basename, extname, resolve } from "node:path";
import { collectLearningEvidence } from "../memory/learner/evidence.js";
import { loadProfile, loadRecentEvents } from "../memory/learner/profile-store.js";
import { readManifest } from "../memory/l2/manifest-store.js";
import { readWikiFrontmatterArray } from "../memory/l2/wiki-page-model-view.js";
import { readTextAsync } from "../storage/file-store.js";
import { resolveContainedPathAsync } from "../utils/path-safety.js";

type TopicContext = { title: string; pages: Array<{ text: string; peers: string[] }> };
export type EvidenceRequest = { course: string; topics: string[]; l1: boolean; l2: boolean; contexts?: TopicContext[] };
export type EvidenceResult = Awaited<ReturnType<typeof collectCourseEvidence>>;
const topicName = (text: string) => text.replace(/^\d+(?:\.\d+)*[.、\s]+/, "").split(/——|：/)[0];
const key = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, "");

const userEntries = (dir: string) => readManifest(dir).filter((entry) =>
	entry.status === "indexed" && entry.source.origin === "user_upload");

async function collectCourseEvidence(data: string, request: EvidenceRequest, scoped = false) {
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
		const entries = userEntries(dir).filter((entry) => entry.tags.some((tag) => key(tag) === course));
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
			if (scoped) {
				const blocks = text.split(/\r?\n(?=#{1,6}\s)|(?:\r?\n){2,}/);
				for (const topic of topics) {
					const excerpt = blocks.filter((block) => key(block).includes(term(topic))).join("\n\n").slice(0, 2200);
					if (key(excerpt).includes(term(topic))) {
						wiki.push({ id: `W${wiki.length + 1}`, where: `Wiki ${candidate}`, sourceIds: ids, topics: [topic], text: excerpt });
					}
					if (wiki.length >= 8) break;
				}
			} else if (topics.length) wiki.push({ id: `W${wiki.length + 1}`, where: `Wiki ${candidate}`, sourceIds: ids, topics, text: text.slice(0, 2200) });
			if (wiki.length >= 8) break;
		}
	}
	return { learning, wiki };
}

const term = (text: string) => key(topicName(text));
const generic = new Set(["排序", "索引", "查询", "搜索", "树", "图", "概述", "基础", "复习", "重点", "算法", "计算", "设计"]);
const specific = (text: string) => text.length >= 3 && !generic.has(text);

function mentions(text: string, name: string) {
	if (!/^[a-z0-9]/.test(name)) return key(text).includes(name);
	// Keep English labels such as SQL distinct from MySQL and NoSQL.
	const escaped = [...name].map((char) => char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*");
	return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(text.normalize("NFKC").toLowerCase());
}

function topicSections({ title, pages }: TopicContext, courseNames: string[]) {
	const topic = term(title);
	return pages.flatMap(({ text, peers }) => {
		const lines = text.split(/[\n。！？；]+/).map((line) => line.trim()).filter(Boolean);
		const siblings = peers.map(term).filter((peer) => peer && peer !== topic);
		return lines.flatMap((line, i) => {
			const normalized = key(line);
			if (!topic || !normalized.includes(topic) || siblings.some((peer) => normalized.includes(peer))) return [];
			// Use the anchor and nearby continuation. Another topic or a new
			// heading ends the section, even when both cite the same source page.
			const section = [line];
			for (const following of lines.slice(i + 1, i + 4)) {
				if (/^(?:#|第.{1,10}[章节]|\d+[.、])/.test(following)
					|| courseNames.some((name) => key(following).includes(name))
					|| siblings.some((peer) => key(following).includes(peer))) break;
				section.push(following);
			}
			const previous = lines[i - 1];
			if (previous && previous.length <= 80 && !siblings.some((peer) => key(previous).includes(peer))
				&& courseNames.some((name) => {
					const heading = key(previous).replace(/^#+/, "");
					return heading === name || heading === `课程：${name}`.normalize("NFKC")
						|| heading.startsWith(`${name}:`) || heading.startsWith(`${name}·`);
				})) section.unshift(previous);
			return [section.join("\n").slice(0, 650)];
		});
	});
}

export async function collectCheatEvidence(data: string, request: EvidenceRequest) {
	if (!request.contexts) return collectCourseEvidence(data, request);
	const layer = <T>(read: () => T[]): T[] => {
		try { return read(); } catch { return []; }
	};
	const states = request.l1 ? layer(() => loadProfile(resolve(data, "learner")).knowledge_states) : [];
	const entries = request.l2 ? layer(() => userEntries(resolve(data, "l2"))) : [];
	const courses = new Map<string, Set<string>>();
	function register(name: string, cues: string[]) {
		const course = key(name);
		if (course.length < 2 || generic.has(course)) return;
		const terms = courses.get(course) ?? new Set<string>();
		for (const cue of cues.map(term)) if (specific(cue) && cue !== course) terms.add(cue);
		courses.set(course, terms);
	}
	for (const state of states) register(state.domain, [state.concept_name]);
	for (const entry of entries) {
		const titles = [entry.title ?? "", ...entry.wikiPages.map((path) => basename(path, extname(path)))];
		for (const tag of entry.tags) register(tag, titles);
	}
	const names = [...courses.keys()];
	const explicit = key(request.course);
	const groups = new Map<string, string[]>();
	for (const context of request.contexts) {
		const sections = topicSections(context, names);
		if (!sections.length) continue;
		const normalized = sections.map(key);
		const named = names.filter((name) => sections.some((section) => mentions(section, name)));
		const supported = names.filter((name) => normalized.some((section) => {
			const different = [...courses.get(name)!].filter((cue) => section.includes(cue));
			return different.some((cue) => different.some((other) => !cue.includes(other) && !other.includes(cue)));
		}));
		const candidates = explicit ? (courses.has(explicit)
			&& (specific(term(context.title)) || named.includes(explicit) || supported.includes(explicit))
			&& named.every((name) => name === explicit)
			&& supported.every((name) => name === explicit) ? [explicit] : [])
			: [...new Set([...named, ...supported])];
		if (candidates.length !== 1) continue;
		const course = candidates[0];
		groups.set(course, [...(groups.get(course) ?? []), context.title]);
	}
	const result: EvidenceResult = { learning: [], wiki: [] };
	for (const [course, topics] of groups) {
		// Each layer can independently fail or have no evidence. The legacy
		// reader still checks exact course, exact topic, and archived sources.
		for (const [l1, l2] of [[request.l1, false], [false, request.l2]]) {
			if (!l1 && !l2) continue;
			const match = await collectCourseEvidence(data, { course, topics, l1, l2 }, true).catch(() => undefined);
			if (!match) continue;
			result.learning.push(...match.learning);
			for (const wiki of match.wiki) result.wiki.push({ ...wiki, id: `W${result.wiki.length + 1}` });
		}
	}
	return result;
}
