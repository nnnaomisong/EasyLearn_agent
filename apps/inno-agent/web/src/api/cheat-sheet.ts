import type { Paper, SheetGeneration, SheetLayout } from "../../../src/shared/cheat-sheet.js";
import type { ChatMessage } from "../types/chat.js";
import { apiFetch, streamSSE } from "./client.js";

export type SheetRecord = {
	name?: string;
	course?: string;
	files: string[];
	requirements: string;
	revision: number;
	paper: Paper;
	layout: SheetLayout;
	limit: number;
	working: boolean;
	uploads?: Array<{ slot: number; name: string; size: number; received: boolean }>;
	phase?: "read" | "model" | "print";
	gaps: string[];
	sourceCount: number;
	error?: string;
	generation?: SheetGeneration;
	messages: ChatMessage[];
	draft?: {
		version: string;
		markdown: string;
		blocked: boolean;
		clarification: string;
		readingNotes?: string;
		learningTopics?: string[];
		wikiReferences?: Array<{ title: string; locations: string[] }>;
		conflicts: Array<{
			title: string;
			reason: string;
			selected?: 0 | 1 | 2 | "omit";
			options?: Array<{ claim: string; condition: string; quote: string; where?: string }>;
			possible?: { issue: string; locations: string[]; candidates: Array<{ claim: string; condition?: string; where?: string }> };
		}>;
	};
	preview?: { version: string; draftVersion: string; sizes: Array<{ width: number; height: number }>; valid: boolean; staleLayout?: boolean };
	confirmed?: string;
};

type ReviewEvent = { type: "text"; delta: string } | { type: "saved" } | { type: "done" } | { type: "error"; error: string };
const base = "/api/cheat-sheet";
const recordUrl = (id: string) => `${base}/${encodeURIComponent(id)}`;
const post = <T,>(url: string, body: unknown) => apiFetch<T>(url, { method: "POST", body: JSON.stringify(body) });

type NewSheetInputs = Paper & {
	name: string; course: string; requirements: string; orientation: SheetLayout["orientation"];
	files: Array<{ name: string; size: number }>;
};
export const newSheet = (inputs: NewSheetInputs) => post<{ id: string; record: SheetRecord }>(base, inputs);
export const getSheet = (id: string, signal?: AbortSignal) => apiFetch<SheetRecord>(recordUrl(id), { signal });
export const uploadSheetSource = (id: string, slot: number, file: File) => apiFetch<{ file: string }>(
	`${recordUrl(id)}/upload?slot=${slot}&name=${encodeURIComponent(file.name)}`, {
		method: "POST", body: file, headers: { "Content-Type": "application/octet-stream" },
	},
);
export const sheetAction = (id: string, action: "read" | "generate" | "layout" | "conflict", body: unknown) =>
	post<SheetRecord>(`${recordUrl(id)}/${action}`, body);
export const streamSheetReview = (id: string, input: string, version: string, signal: AbortSignal) =>
	streamSSE<ReviewEvent>(`${recordUrl(id)}/review`, { input, version }, signal);
export const sheetPdf = (id: string, version: string, download = false) =>
	`${recordUrl(id)}/pdf?version=${encodeURIComponent(version)}${download ? "&download=1" : ""}`;
