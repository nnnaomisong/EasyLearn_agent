import { describe, expect, it } from "vitest";
import type { Model } from "@earendil-works/pi-ai";
import { normalizeWikiLlmPayload, withWikiLlmPayloadAlignment } from "./wiki-llm-compat.js";

const codex = { api: "openai-codex-responses" } as Model<any>;

describe("Wiki model wire compatibility", () => {
	it("removes unsupported Codex temperature without mutating caller payload", () => {
		const original = { model: "test", temperature: 0.1, input: [{ role: "user" }], store: false };
		expect(normalizeWikiLlmPayload(original, codex)).toEqual({ model: "test", input: original.input, store: false });
		expect(original.temperature).toBe(0.1);
	});

	it("normalizes the final payload after a caller payload hook", async () => {
		const options = withWikiLlmPayloadAlignment({ onPayload: () => ({ temperature: 0.5, input: [] }) });
		expect(await options.onPayload!({}, codex)).toEqual({ input: [] });
	});

	it("preserves temperature and original payloads for other providers", () => {
		const payload = { temperature: 0.1, messages: [] };
		expect(normalizeWikiLlmPayload(payload, { api: "openai-completions" } as Model<any>)).toBe(payload);
		expect(normalizeWikiLlmPayload(payload, { api: "anthropic-messages" } as Model<any>)).toBe(payload);
	});
});
