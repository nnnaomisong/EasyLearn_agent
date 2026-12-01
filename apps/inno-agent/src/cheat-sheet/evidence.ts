import { basename, extname, resolve } from "node:path";
import { collectLearningEvidence } from "../memory/learner/evidence.js";
import { loadProfile, loadRecentEvents } from "../memory/learner/profile-store.js";
import { contentHashOf } from "../memory/l2/l2-indexer.js";
import { splitWikiSections } from "../memory/l2/structural-chunker.js";
import { isWikiContentPath } from "../memory/l2/wiki-page-files.js";
import { readManifest } from "../memory/l2/manifest-store.js";
import { readWikiFrontmatterArray } from "../memory/l2/wiki-page-model-view.js";
import { readTextAsync } from "../storage/file-store.js";
import { resolveContainedPathAsync } from "../utils/path-safety.js";

type TopicContext = { title: string; pages: Array<{ text: string; peers: string[] }> };
export type EvidenceRequest = { course: string; topics: string[]; l1: boolean; l2: boolean; contexts?: TopicContext[]; wikiMode?: "scope" | "keyword" };
export type WikiLocation = { path: string; heading: string; contentHash: string; course: string; via: "vector" | "keyword"; score?: number };
export type WikiEvidence = { id: string; where: string; sourceIds: string[]; topics: string[]; text: string; location?: WikiLocation };
export type WikiPageScope = { path: string; contentHash: string; sourceIds: string[]; indexable: boolean };
export type WikiScope = { course: string; queries: Array<{ topic: string; query: string }>; pages: WikiPageScope[] };
export type EvidenceResult = { learning: Awaited<ReturnType<typeof collectCourseEvidence>>["learning"]; wiki: WikiEvidence[]; scopes?: WikiScope[] };
export const wikiCandidateLimit = 8;
export const wikiCandidatesPerTopic = 3;

export function locatedWikiEvidence(location: WikiLocation, sourceIds: string[], topic: string, text: string): WikiEvidence {
	return { id: "", where: `Wiki ${location.path} · ${location.heading}`, sourceIds, topics: [topic], text: text.slice(0, 2200), location };
}
const topicName = (text: string) => text.replace(/^\d+(?:\.\d+)*[.、\s]+/, "").split(/——|：/)[0];
const key = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, "");

const userEntries = (dir: string) => readManifest(dir).filter((entry) =>
	entry.status === "indexed" && entry.source.origin === "user_upload");

async function collectCourseEvidence(data: string, request: EvidenceRequest) {
	const course = key(request.course);
	const learning: Array<{ topic: string; concept: string; event: string; id: string; kind: string; result: string; note?: string }> = [];
	const wiki: WikiEvidence[] = [];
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
		for await (const { path, sourceIds, body } of archivedWikiPages(dir, course)) {
			const topics = request.topics.filter((topic) => term(topic).length >= 3 && key(body).includes(term(topic)));
			if (topics.length) wiki.push({ id: `W${wiki.length + 1}`, where: `Wiki ${path}`, sourceIds, topics, text: body.slice(0, 2200) });
			if (wiki.length >= wikiCandidateLimit) break;
		}
	}
	return { learning, wiki };
}

const term = (text: string) => key(topicName(text));
const generic = new Set(["排序", "索引", "查询", "搜索", "树", "图", "概述", "基础", "复习", "重点", "算法", "计算", "设计"]);
const specific = (text: string) => text.length >= 3 && !generic.has(text);

async function* archivedWikiPages(dir: string, course: string, candidates?: Set<string>) {
	const entries = userEntries(dir).filter((entry) => entry.tags.some((tag) => key(tag) === course));
	const entryIds = new Set(entries.map((entry) => entry.id));
	const paths = [...new Set(entries.flatMap((entry) => entry.wikiPages))];
	for (const path of (candidates ? paths.filter((item) => candidates.has(item)) : paths.slice(0, 120))) {
		if (!isWikiContentPath(path)) continue;
		const file = await resolveContainedPathAsync(resolve(dir, "wiki"), path.slice("wiki/".length));
		if (!file) continue;
		const content = await readTextAsync(file);
		const sourceIds = readWikiFrontmatterArray(content, "source_ids");
		if (!sourceIds.length || sourceIds.some((id) => !entryIds.has(id))) continue;
		yield { path, sourceIds, contentHash: contentHashOf(content),
			body: content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "") };
	}
}

export async function validateCheatWiki(data: string, wiki: WikiEvidence[]) {
	const valid = new Set<string>();
	const courses = new Set(wiki.flatMap(({ location }) => location ? [location.course] : []));
	for (const course of courses) {
		const entries = wiki.filter(({ location }) => location?.course === course);
		for await (const page of archivedWikiPages(resolve(data, "l2"), course, new Set(entries.map(({ location }) => location!.path)))) {
			for (const { id, location, sourceIds } of entries) {
				if (location!.path === page.path && location!.contentHash === page.contentHash
					&& sourceIds.length === page.sourceIds.length && sourceIds.every((id) => page.sourceIds.includes(id))) valid.add(id);
			}
		}
	}
	return [...valid];
}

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

export async function collectCheatEvidence(data: string, request: EvidenceRequest): Promise<EvidenceResult> {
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
	const groups = new Map<string, WikiScope["queries"]>();
	for (const context of request.contexts) {
		if (!request.topics.includes(context.title)) continue;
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
		groups.set(course, [...(groups.get(course) ?? []), { topic: context.title, query: `${topicName(context.title)}\n${sections[0]}`.slice(0, 450) }]);
	}
	const result: EvidenceResult = { learning: [], wiki: [] };
	const keyword = new Map<string, WikiEvidence[]>();
	if (request.l2 && request.wikiMode === "scope") result.scopes = [];
	for (const [course, queries] of groups) {
		if (request.l1) {
			const match = await collectCourseEvidence(data, { course, topics: queries.map(({ topic }) => topic), l1: true, l2: false })
				.catch(() => undefined);
			if (match) result.learning.push(...match.learning);
		}
		if (!request.l2) continue;
		const pages: WikiPageScope[] = [];
		try {
			for await (const { path, contentHash, sourceIds, body } of archivedWikiPages(resolve(data, "l2"), course)) {
				const sections = splitWikiSections(body, basename(path, extname(path)));
				if (result.scopes) {
					pages.push({ path, contentHash, sourceIds, indexable: sections.length > 0 });
					continue;
				}
				for (const { topic } of queries) {
					const matches = keyword.get(topic) ?? [];
					if (matches.length >= wikiCandidatesPerTopic) continue;
					const needle = term(topic);
					const section = sections.find(({ heading, text }) => needle.length >= 3 && key(`${heading}\n${text}`).includes(needle));
					if (!section) continue;
					const item = locatedWikiEvidence({ path, heading: section.heading, contentHash, course, via: "keyword" },
						sourceIds, topic, key(section.heading).includes(needle) ? section.text : section.text.split(/(?:\r?\n){2,}/)
							.filter((block) => key(block).includes(needle)).join("\n\n"));
					matches.push(item);
					keyword.set(topic, matches);
				}
				if (queries.every(({ topic }) => keyword.get(topic)?.length === wikiCandidatesPerTopic)) break;
			}
			result.scopes?.push({ course, queries, pages });
		} catch {
			// A Wiki read failure leaves the upload-backed draft available.
		}
	}
	for (let rank = 0; rank < wikiCandidatesPerTopic; rank++) {
		for (const matches of keyword.values()) {
			if (result.wiki.length === wikiCandidateLimit) return result;
			const item = matches[rank];
			if (item) result.wiki.push({ ...item, id: `W${result.wiki.length + 1}` });
		}
	}
	return result;
}
