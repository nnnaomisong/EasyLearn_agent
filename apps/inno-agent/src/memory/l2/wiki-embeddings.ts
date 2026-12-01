import { WIKI_VECTOR_CHUNK_VERSION } from "./structural-chunker.js";

const DEFAULT_MIN_SCORE = 0.55;
const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 502, 503, 504]);
const TRANSIENT_NETWORK_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "UND_ERR_SOCKET"]);

export class TemporaryWikiEmbeddingError extends Error {}

export class WikiEmbeddings {
	static fromEnv(env = process.env): WikiEmbeddings | null {
		if (env.INNO_WIKI_VECTOR !== "1") return null;
		const score = Number(env.INNO_WIKI_VECTOR_MIN_SCORE ?? DEFAULT_MIN_SCORE);
		return new WikiEmbeddings(
			env.INNO_WIKI_OLLAMA_URL || "http://127.0.0.1:11434",
			env.INNO_WIKI_EMBED_MODEL || "bge-m3:latest",
			Number.isFinite(score) && score > 0 && score <= 1 ? score : DEFAULT_MIN_SCORE,
		);
	}

	private readonly model: string;

	constructor(
		private readonly baseUrl: string,
		model: string,
		readonly minScore: number,
		private readonly timeoutMs = 15_000,
	) {
		this.model = model.split("/").at(-1)?.includes(":") ? model : `${model}:latest`;
	}

	private async request(path: string, body?: object, signal?: AbortSignal): Promise<unknown> {
		const url = new URL(path, this.baseUrl);
		if (url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) {
			throw new Error("Wiki embeddings require a local Ollama endpoint");
		}
		let response: Response;
		try {
			response = await fetch(url, {
				method: body ? "POST" : "GET",
				headers: body ? { "Content-Type": "application/json" } : undefined,
				body: body ? JSON.stringify(body) : undefined,
				redirect: "error",
				signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs),
			});
		} catch (error) {
			const cause = error instanceof Error ? error.cause as { code?: string } | undefined : undefined;
			if ((error instanceof Error && error.name === "TimeoutError") || TRANSIENT_NETWORK_CODES.has(cause?.code ?? "")) {
				throw new TemporaryWikiEmbeddingError("Ollama temporarily unreachable");
			}
			throw error;
		}
		if (TRANSIENT_HTTP_STATUSES.has(response.status)) {
			await response.body?.cancel();
			throw new TemporaryWikiEmbeddingError(`Ollama returned HTTP ${response.status}`);
		}
		if (!response.ok) throw new Error(`Ollama returned HTTP ${response.status}`);
		return response.json();
	}

	/** A tag can be re-pulled in place. Include the installed model's digest. */
	async version(signal?: AbortSignal): Promise<string> {
		const result = await this.request("/api/tags", undefined, signal) as { models?: Array<{ name: string; digest: string }> };
		const model = result.models?.find((entry) => entry.name === this.model);
		if (!model?.digest) throw new Error("Ollama embedding model is not installed");
		return `${WIKI_VECTOR_CHUNK_VERSION}:${this.model}:${model.digest}`;
	}

	async embed(input: string[], expectedVersion: string, signal?: AbortSignal): Promise<Float32Array[]> {
		const result = await this.request("/api/embed", { model: this.model, input, truncate: false }, signal) as {
			model?: string;
			embeddings?: unknown;
		};
		if (result.model !== this.model || !Array.isArray(result.embeddings) || result.embeddings.length !== input.length) {
			throw new Error("Unexpected Ollama embedding response");
		}
		const dimensions = Array.isArray(result.embeddings[0]) ? result.embeddings[0].length : 0;
		const vectors = result.embeddings.map((values: unknown) => {
			if (!dimensions || !Array.isArray(values) || values.length !== dimensions ||
				!values.every((value) => typeof value === "number" && Number.isFinite(value))) {
				throw new Error("Invalid Ollama embedding dimensions or values");
			}
			const vector = Float32Array.from(values);
			if (!vector.every(Number.isFinite) || !vector.some((value) => value !== 0)) {
				throw new Error("Invalid Float32 embedding");
			}
			return vector;
		});
		if (await this.version(signal) !== expectedVersion) throw new Error("Ollama embedding model changed during request");
		return vectors;
	}
}
