import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type AssistantMessage, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import type { InnoConfig } from "../config.js";
import { writeJson } from "../storage/file-store.js";
import { makeContentModel } from "./model.js";

const dirs: string[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function setup(api: string, reasoning: boolean, level?: ModelThinkingLevel, fromDisk = false,
	endpoint = { baseUrl: "https://example.invalid/v1", modelId: "selected" }) {
	const dir = await mkdtemp(join(tmpdir(), "cheat-model-test-"));
	dirs.push(dir);
	const model = { id: endpoint.modelId, name: "Selected", reasoning, input: ["text"] as ["text"], contextWindow: 32_000, maxTokens: 8192 };
	const config: InnoConfig = {
		defaultProvider: "cheat-fixture", defaultModel: model.id,
		providers: { "cheat-fixture": {
			baseUrl: endpoint.baseUrl, apiKey: "fixture", api,
			models: [{ ...model, id: "other", thinkingLevel: "medium" }, { ...model, thinkingLevel: level }],
		} },
	};
	if (fromDisk) writeJson(join(dir, "config.json"), config);
	const response = { stopReason: "stop", content: [{ type: "text", text: '{"ok":true}' }] } as AssistantMessage;
	const complete = vi.spyOn(ModelRuntime.prototype, "complete").mockResolvedValue(response);
	const completeSimple = vi.spyOn(ModelRuntime.prototype, "completeSimple").mockResolvedValue(response);
	const generate = await makeContentModel(dir, dir, fromDisk ? undefined : config);
	return { generate, complete, completeSimple };
}

it.each([
	{ api: "openai-codex-responses", reasoning: true, level: "low", expected: "low", fromDisk: false },
	{ api: "openai-codex-responses", reasoning: true, level: undefined, expected: "low", fromDisk: true },
	{ api: "openai-responses", reasoning: true, level: "high", expected: "high", fromDisk: true },
	{ api: "openai-responses", reasoning: true, level: "off", expected: undefined, fromDisk: false },
	{ api: "openai-completions", reasoning: false, level: undefined, expected: undefined, fromDisk: false },
] as const)("applies $api thinking preference $level (from disk: $fromDisk)", async ({ api, reasoning, level, expected, fromDisk }) => {
	const { generate, complete, completeSimple } = await setup(api, reasoning, level, fromDisk);
	await expect(generate("摘录资料")).resolves.toEqual({ ok: true });
	if (expected) {
		expect(completeSimple).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ id: "selected", api }), expect.anything(),
			expect.objectContaining({ reasoning: expected, maxTokens: 6500 }),
		);
		expect(complete).not.toHaveBeenCalled();
	} else {
		expect(complete).toHaveBeenCalledOnce();
		expect(completeSimple).not.toHaveBeenCalled();
	}
});

it("constrains Ollama's initial Web draft fields and leaves subsequent requests unchanged", async () => {
	const { generate, complete } = await setup("openai-completions", false, undefined, false, {
		baseUrl: "http://127.0.0.1:11434/v1", modelId: "qwen3:1.7b",
	});
	await generate("生成初稿", undefined, undefined, "initial-web-draft");
	await generate("复核补充");
	const [[model, , first], [, , second]] = complete.mock.calls;
	expect(await first?.onPayload?.({ stream: true }, model)).toMatchObject({
		stream: true,
		response_format: {
			type: "json_schema",
			json_schema: { schema: { properties: {
				topics: { items: {
					required: ["title", "core", "detail", "sources", "optional"],
					properties: { detail: { type: "string" }, optional: { type: "boolean" }, example: { type: "string" } },
				} },
				conflicts: { items: { properties: { options: { type: "array" }, exam: { type: "object" } } } },
			} } },
		},
	});
	expect(second?.onPayload).toBeUndefined();
});

it("keeps the existing request for a remotely hosted Qwen initial draft", async () => {
	const { generate, complete } = await setup("openai-completions", false, undefined, false, {
		baseUrl: "https://example.invalid/v1", modelId: "qwen3:1.7b",
	});
	await generate("生成初稿", undefined, undefined, "initial-web-draft");
	expect(complete.mock.calls[0][2]?.onPayload).toBeUndefined();
});

it("retries only the timed-out request with a fresh signal and a longer deadline", async () => {
	const { generate, completeSimple } = await setup("openai-codex-responses", true, "low");
	const expired = AbortSignal.abort();
	const next = new AbortController().signal;
	vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(expired).mockReturnValueOnce(next);
	completeSimple.mockRejectedValueOnce(new Error("aborted"));
	await expect(generate("摘录资料")).resolves.toEqual({ ok: true });
	expect(completeSimple).toHaveBeenCalledTimes(2);
	const [[, firstContext, firstOptions], [, secondContext, secondOptions]] = completeSimple.mock.calls;
	expect(secondContext).toEqual(firstContext);
	expect(firstOptions).toMatchObject({ timeoutMs: 120_000, signal: expired, reasoning: "low" });
	expect(secondOptions).toMatchObject({ timeoutMs: 240_000, signal: next, reasoning: "low" });
});

it("stops after two local deadlines and skips retry for other failures", async () => {
	const { generate, completeSimple } = await setup("openai-codex-responses", true, "low");
	const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
	completeSimple.mockRejectedValue(new Error("request failed"));
	await expect(generate("摘录资料")).rejects.toMatchObject({ code: "MODEL_TIMEOUT", status: 504 });
	expect(completeSimple).toHaveBeenCalledTimes(2);
	timeout.mockReturnValue(new AbortController().signal);
	completeSimple.mockClear();
	await expect(generate("摘录资料")).rejects.toMatchObject({ code: "MODEL_FAILED", status: 502 });
	expect(completeSimple).toHaveBeenCalledOnce();
});

it("publishes growing text from the streaming adapter and parses only the final output", async () => {
	const { generate, completeSimple } = await setup("openai-codex-responses", true, "low");
	const stream = createAssistantMessageEventStream();
	const streamSimple = vi.spyOn(ModelRuntime.prototype, "streamSimple").mockReturnValue(stream);
	const onText = vi.fn();
	const output = generate("输出 JSON", onText);
	const message = { stopReason: "stop", content: [{ type: "text", text: '{"ok":true}' }] } as AssistantMessage;
	stream.push({ type: "text_delta", contentIndex: 0, delta: '{"ok":', partial: message });
	await vi.waitFor(() => expect(onText).toHaveBeenLastCalledWith('{"ok":'));
	stream.push({ type: "text_delta", contentIndex: 0, delta: "true}", partial: message });
	stream.push({ type: "done", reason: "stop", message });
	await expect(output).resolves.toEqual({ ok: true });
	expect(onText.mock.calls).toEqual([[""], ['{"ok":'], ['{"ok":true}']]);
	expect(streamSimple).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ reasoning: "low" }));
	expect(completeSimple).not.toHaveBeenCalled();
});
