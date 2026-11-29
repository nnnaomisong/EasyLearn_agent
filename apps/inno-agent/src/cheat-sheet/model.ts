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
	return async (prompt: string, onText?: (text: string) => void) => {
		// Direct Workflow requests bypass the Agent Session's thinking settings.
		// The provider-neutral SDK path translates a selected level for each API.
		const context: Context = {
			messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
		};
		// Long excerpts can exceed the original one-minute deadline. Give each
		// call more time and retry only that call if its deadline expires.
		for (const timeoutMs of [120_000, 240_000]) {
			const signal = AbortSignal.timeout(timeoutMs);
			const options = { maxTokens: 6500, signal, timeoutMs };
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
			if (signal.aborted) continue;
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
