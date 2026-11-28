import { ModelRegistry, ModelRuntime, readStoredCredential } from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { resolve } from "node:path";
import { readJsonAsync } from "../storage/file-store.js";

export class CheatSheetError extends Error {
	constructor(message: string, readonly code: string, readonly status = 422) {
		super(message);
	}
}

export async function makeContentModel(configDir: string, stateDir: string) {
	const config = await readJsonAsync<{ defaultProvider?: string; defaultModel?: string }>(
		resolve(configDir, "config.json"), {},
	);
	const { defaultProvider: provider, defaultModel: modelId } = config;
	if (!provider || !modelId) throw new Error("请先在 Inno Agent 中配置默认模型");
	const credentials = new InMemoryCredentialStore();
	await credentials.modify(provider, async () => readStoredCredential(provider, resolve(configDir, "auth.json")));
	const runtime = await ModelRuntime.create({
		credentials, modelsPath: null, modelsStorePath: resolve(stateDir, "models-store.json"), refreshOnCreate: false,
	});
	const registry = new ModelRegistry(runtime);
	const model = registry.find(provider, modelId);
	if (!model) throw new Error("独立入口未找到配置的默认模型");
	return async (prompt: string) => {
		// This request is built directly from Workflow inputs. No Agent Session,
		// extensions, conversation history or before_agent_start hooks are created.
		const signal = AbortSignal.timeout(60_000);
		const response = await registry.complete(model, {
			messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
		}, { maxTokens: 6500, signal, timeoutMs: 60_000 }).catch(() => undefined);
		if (signal.aborted) throw new CheatSheetError("模型请求超时", "MODEL_TIMEOUT", 504);
		if (!response || response.stopReason !== "stop") {
			throw new CheatSheetError("模型没有返回完整草稿，请检查模型连接后重试", "MODEL_FAILED", 502);
		}
		const output = response.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("").trim();
		try {
			return JSON.parse(output.replace(/^```(?:json)?\s*|\s*```$/g, "")) as unknown;
		} catch {
			throw new CheatSheetError("模型返回的草稿格式不完整，请重试", "MODEL_FORMAT");
		}
	};
}
