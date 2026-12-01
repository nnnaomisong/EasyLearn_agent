import { ModelRegistry, ModelRuntime, readStoredCredential } from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore, type AssistantMessage, type AssistantMessageEventStream, type Context } from "@earendil-works/pi-ai";
import type { InnoConfig } from "../config.js";
import { modelConfigToProviderModel } from "../agent/provider-model.js";
import { resolve } from "node:path";
import { readJsonAsync } from "../storage/file-store.js";

export class CheatSheetError extends Error {
	constructor(message: string, readonly code: string, readonly status = 422) {
		super(message);
	}
}

type ContentModelConfig = Pick<InnoConfig, "defaultProvider" | "defaultModel" | "providers">;

function objectSchema(properties: Record<string, object>, required = Object.keys(properties)) {
	return { type: "object", properties, required, additionalProperties: false };
}

const text = { type: "string" };
const citations = { type: "array", items: text };
const finding = { title: text, reason: text, sources: citations };
const conflictOption = objectSchema({ claim: text, condition: text, source: text, quote: text });
const initialDraftFormat = {
	type: "json_schema",
	json_schema: {
		name: "cheat_sheet_initial_draft",
		strict: true,
		schema: objectSchema({
			topics: {
				type: "array",
				items: objectSchema({ title: text, core: text, detail: text, sources: citations, optional: { type: "boolean" }, example: text },
					["title", "core", "detail", "sources", "optional"]),
			},
			excluded: { type: "array", items: objectSchema(finding) },
			conflicts: {
				type: "array",
				items: objectSchema({ ...finding, options: { type: "array", items: conflictOption }, exam: conflictOption },
					["title", "reason", "sources"]),
			},
			clarification: text,
			changes: text,
			readingNotes: { anyOf: [text, { type: "array", items: text }] },
		}, ["topics", "excluded", "conflicts", "clarification", "changes"]),
	},
};

export async function openContentModel(configDir: string, stateDir: string, config?: ContentModelConfig) {
	const { defaultProvider: provider, defaultModel: modelId, providers } = config
		?? await readJsonAsync<Partial<ContentModelConfig>>(resolve(configDir, "config.json"), {});
	if (!provider || !modelId) throw new CheatSheetError("请先在设置中配置默认模型", "MODEL_CONFIG");
	const credentials = new InMemoryCredentialStore();
	await credentials.modify(provider, async () => readStoredCredential(provider, resolve(configDir, "auth.json")));
	const runtime = await ModelRuntime.create({
		credentials, modelsPath: null, modelsStorePath: resolve(stateDir, "models-store.json"), refreshOnCreate: false,
	});
	const registry = new ModelRegistry(runtime);
	const custom = providers?.[provider];
	if (custom) {
		registry.registerProvider(provider, {
			baseUrl: custom.baseUrl, apiKey: custom.apiKey || "local", api: custom.api ?? "openai-completions",
			headers: custom.headers, authHeader: custom.authHeader,
			models: custom.models.map(modelConfigToProviderModel),
		});
	}
	const model = registry.find(provider, modelId);
	if (!model) throw new CheatSheetError("未找到配置的默认模型", "MODEL_CONFIG");
	const configuredLevel = custom?.models.find(({ id }) => id === model.id)?.thinkingLevel;
	// Some Codex models reject the SDK's default effort of "none". Use the
	// configured level, or the same low default as the review agent for older configs.
	const thinkingLevel = model.reasoning
		? configuredLevel ?? (model.api === "openai-codex-responses" ? "low" : undefined)
		: undefined;
	return { runtime, model, thinkingLevel };
}

async function completeDraftStream(stream: AssistantMessageEventStream, onText: (text: string) => void) {
	let text = "";
	for await (const event of stream) {
		if (event.type === "text_delta") {
			text += event.delta;
			onText(text);
		}
	}
	return stream.result();
}

export async function makeContentModel(configDir: string, stateDir: string, config?: InnoConfig) {
	const { runtime, model, thinkingLevel } = await openContentModel(configDir, stateDir, config);
	const local = URL.canParse(model.baseUrl) && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(model.baseUrl).hostname);
	// Local Ollama Qwen3 returned detail arrays and omitted optional despite the JSON example.
	// Limit Ollama's response_format to its verified Web initial draft path.
	const supportsInitialDraftFormat = model.api === "openai-completions" && local
		&& (model.provider === "ollama" || model.id.startsWith("qwen3:"));
	return async (prompt: string, onText?: (text: string) => void, deadline?: AbortSignal, mode?: "initial-web-draft") => {
		// Direct Workflow requests bypass the Agent Session's thinking settings.
		// The provider-neutral SDK path translates a selected level for each API.
		const context: Context = {
			messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
		};
		// Long excerpts can exceed the original one-minute deadline. Give each
		// call more time and retry only that call if its deadline expires.
		for (const timeoutMs of [120_000, 240_000]) {
			deadline?.throwIfAborted();
			const timeout = AbortSignal.timeout(timeoutMs);
			const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
			const options = {
				maxTokens: 6500, signal, timeoutMs,
				...(mode === "initial-web-draft" && supportsInitialDraftFormat && {
					onPayload: (payload: unknown) => ({ ...(payload as object), response_format: initialDraftFormat }),
				}),
			};
			const reasoning = thinkingLevel === "off" ? undefined : thinkingLevel;
			let request: Promise<AssistantMessage>;
			if (onText) {
				onText("");
				const stream = reasoning ? runtime.streamSimple(model, context, { ...options, reasoning }) : runtime.stream(model, context, options);
				request = completeDraftStream(stream, onText);
			} else {
				request = reasoning ? runtime.completeSimple(model, context, { ...options, reasoning }) : runtime.complete(model, context, options);
			}
			const response = await request.catch(() => undefined);
			deadline?.throwIfAborted();
			if (timeout.aborted) continue;
			if (!response || response.stopReason !== "stop") {
				throw new CheatSheetError("模型没有返回完整草稿，请检查模型连接后重试", "MODEL_FAILED", 502);
			}
			const output = response.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("").trim();
			try {
				return JSON.parse(output.replace(/^```(?:json)?\s*|\s*```$/g, "")) as unknown;
			} catch {
				throw new CheatSheetError("模型返回的草稿格式不完整，请重试", "MODEL_FORMAT");
			}
		}
		throw new CheatSheetError("模型请求超时，自动重试后仍未完成", "MODEL_TIMEOUT", 504);
	};
}
