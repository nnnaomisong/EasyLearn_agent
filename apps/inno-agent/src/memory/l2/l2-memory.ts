/**
 * L2 wiki memory holder.
 *
 * Owns the lazily-opened {@link L2IndexStore} singleton for a data dir and keeps
 * the index in sync with the wiki pages on disk. Retrieval (lexical + graph) is
 * layered on in l2-search.ts and exposed via {@link L2Memory.search}.
 *
 * Everything degrades to a no-op when node:sqlite is unavailable so the agent
 * keeps working on older runtimes (the query tool falls back to substring
 * search in that case).
 *
 * Use {@link getL2Memory} to obtain a per-dir singleton so the agent extension
 * and the HTTP server share ONE handle within a process.
 */

import { logger } from "../../logger.js";
import { setTimeout as delay } from "node:timers/promises";
import { openL2IndexStore, type L2IndexStore, type WikiVectorChunk } from "./l2-index-store.js";
import { indexAllPages, indexPage, readWikiPageHash, removePageFromIndex } from "./l2-indexer.js";
import { searchL2, type L2SearchResult } from "./l2-search.js";
import { splitWikiSections } from "./structural-chunker.js";
import { TemporaryWikiEmbeddingError, WikiEmbeddings } from "./wiki-embeddings.js";
import { isWikiContentPath } from "./wiki-page-files.js";
import { rankWikiVectors, type WikiVectorHit } from "./wiki-vector-search.js";

const EMBEDDING_BATCH_SIZE = 8;
type ScopedVectorPage = { path: string; contentHash: string; sourceIds: string[]; indexable: boolean };
type VectorSearch = { hits: WikiVectorHit[]; status: "ready" | "partial" | "unindexed" | "disabled" | "unavailable" | "timeout" };

export class L2Memory {
	private store: L2IndexStore | null = null;
	private opening: Promise<L2IndexStore | null> | null = null;
	private indexQueue: Promise<unknown> = Promise.resolve();
	private backfilled = false;
	private backfillPromise: Promise<void> | null = null;
	private readonly pendingVectors = new Set<string>();
	private vectorWorker: Promise<void> | null = null;

	constructor(
		private readonly l2DataDir: string,
		private readonly embeddings = WikiEmbeddings.fromEnv(),
	) {}

	private async ensureStore(): Promise<L2IndexStore | null> {
		// Concurrent searches must await the same open, rather than observe a temporary null.
		this.opening ??= openL2IndexStore(this.l2DataDir).then((store) => {
			this.store = store;
			if (!store) logger.warn("[L2] node:sqlite unavailable; index-backed retrieval disabled.");
			return store;
		});
		return this.opening;
	}

	private enqueueIndex<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.indexQueue.then(operation);
		this.indexQueue = result.catch(() => {});
		return result;
	}

	/** Expose the store for the search layer; null when sqlite is unavailable. */
	async getStore(): Promise<L2IndexStore | null> {
		return this.ensureStore();
	}

	get dataDir(): string {
		return this.l2DataDir;
	}

	get vectorEnabled(): boolean {
		return this.embeddings !== null;
	}

	/**
	 * One-time backfill of all existing wiki pages (cheap: skips unchanged
	 * files). Index sync always runs — even when L2 is disabled — so the
	 * layer can be re-enabled without a backfill gap (same philosophy as L3).
	 * Backfill is index-only: ingestion reads an existing overview during ingest
	 * but does not create aggregate model-visible context as a startup side effect.
	 */
	async backfill(): Promise<void> {
		if (this.backfilled) return;
		if (this.backfillPromise) return this.backfillPromise;

		const run = this.runBackfill();
		this.backfillPromise = run;
		try {
			await run;
		} finally {
			if (this.backfillPromise === run) this.backfillPromise = null;
		}
	}

	private async runBackfill(): Promise<void> {
		const store = await this.ensureStore();
		if (!store) return;
		try {
			const { indexed, pruned } = await this.enqueueIndex(() => indexAllPages(store, this.l2DataDir));
			this.backfilled = true;
			if (this.embeddings) this.scheduleVectors(store, store.listIndexedPaths());
			if (indexed > 0 || pruned > 0) logger.info(`[L2] backfill indexed ${indexed} page(s), pruned ${pruned}.`);
		} catch (err) {
			logger.warn({ err }, `[L2] backfill failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	/** Reconcile every page after an incremental update failed in this process. */
	async reconcile(): Promise<boolean> {
		const store = await this.ensureStore();
		if (!store) return false;
		try {
			await this.enqueueIndex(() => indexAllPages(store, this.l2DataDir));
			if (this.embeddings) this.scheduleVectors(store, store.listIndexedPaths());
			return true;
		} catch (err) {
			logger.warn({ err }, `[L2] reconciliation failed: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
	}

	/** Incrementally (re)index a single wiki page by its wiki-relative path. */
	async indexPageByPath(wikiPath: string): Promise<void> {
		if (!wikiPath) return;
		const store = await this.ensureStore();
		if (!store) return;
		await this.enqueueIndex(() => indexPage(store, this.l2DataDir, wikiPath));
		this.scheduleVectors(store, [wikiPath]);
	}

	private scheduleVectors(store: L2IndexStore, paths: string[]): void {
		const embeddings = this.embeddings;
		if (!embeddings || this.store !== store) return;
		for (const path of paths) {
			if (isWikiContentPath(path)) this.pendingVectors.add(path);
		}
		if (!this.vectorWorker && this.pendingVectors.size) {
			this.vectorWorker = this.indexPendingVectors(store, embeddings);
		}
	}

	private async indexPendingVectors(store: L2IndexStore, embeddings: WikiEmbeddings): Promise<void> {
		// Yield before draining so the existing index operation can finish.
		await Promise.resolve();
		try {
			for (const path of this.pendingVectors) {
				if (this.store !== store) return;
				this.pendingVectors.delete(path);
				try {
					await this.indexWikiVectors(store, embeddings, path).catch(async (error: unknown) => {
						if (!(error instanceof TemporaryWikiEmbeddingError)) throw error;
						// Tags can succeed while embed returns a transient 503. Retry once
						// outside the write queue, starting from the current page snapshot.
						await delay(300);
						if (this.store === store) await this.indexWikiVectors(store, embeddings, path);
					});
				} catch {
					logger.warn("[L2] Wiki vector indexing failed; page can be retried on the next index sync.");
				}
			}
		} finally {
			if (this.store === store) this.vectorWorker = null;
		}
	}

	private async indexWikiVectors(store: L2IndexStore, embeddings: WikiEmbeddings, path: string): Promise<void> {
		const page = store.getVectorPage(path);
		if (!page) return;
		const sections = splitWikiSections(page.body, page.title);
		if (!sections.length) return; // A changed/empty page already invalidated its old rows.
		const version = await embeddings.version();
		if (this.store !== store || store.hasWikiVectors(version, path)) return;

		const chunks: WikiVectorChunk[] = [];
		for (let i = 0; i < sections.length; i += EMBEDDING_BATCH_SIZE) {
			const batch = sections.slice(i, i + EMBEDDING_BATCH_SIZE);
			const vectors = await embeddings.embed(batch.map(({ heading, text }) => `${page.title}\n${heading}\n\n${text}`), version);
			if (this.store !== store) return;
			if (chunks.length && chunks[0].vector.length !== vectors[0].length) {
				throw new Error("Wiki embedding dimensions changed between batches");
			}
			chunks.push(...batch.map((section, index) => ({ ...section, vector: vectors[index] })));
		}

		await this.enqueueIndex(async () => {
			// Disk may have changed even before the edit/delete reaches the SQLite queue.
			if (this.store !== store || await readWikiPageHash(this.l2DataDir, path) !== page.contentHash) return;
			if (this.store === store && store.replaceWikiVectors(path, page.contentHash, version, chunks)) {
				logger.debug({ chunks: chunks.length }, "[L2] Wiki page vectors ready");
			}
		});
	}

	/** null signals legacy fallback. An empty array is a successful search with insufficient evidence. */
	async searchVector(query: string, limit = 3): Promise<WikiVectorHit[] | null> {
		const result = await this.findWikiVectors(query, limit);
		return result.status === "ready" ? result.hits : null;
	}

	searchScopedVector(query: string, pages: readonly ScopedVectorPage[], limit = 3, signal?: AbortSignal): Promise<VectorSearch> {
		return this.findWikiVectors(query, limit, pages, signal);
	}

	private async findWikiVectors(query: string, limit: number, pages?: readonly ScopedVectorPage[], signal?: AbortSignal): Promise<VectorSearch> {
		const embeddings = this.embeddings;
		if (!embeddings || !query.trim()) return { hits: [], status: "disabled" };
		const scope = pages && new Map(pages.filter(({ indexable }) => indexable).map((page) => [page.path, page]));
		if (scope?.size === 0) return { hits: [], status: "ready" };
		const started = performance.now();
		try {
			signal?.throwIfAborted();
			const store = await this.ensureStore();
			if (!store) return { hits: [], status: "unavailable" };
			if (!store.hasWikiVectors()) return { hits: [], status: "unindexed" };
			const version = await embeddings.version(signal);
			if (this.store !== store || !store.hasWikiVectors(version)) return { hits: [], status: "unindexed" };
			const [vector] = await embeddings.embed([query], version, signal);
			if (this.store !== store) return { hits: [], status: "unavailable" };
			// Read after embedding so a concurrent edit or removal cannot reuse a pre-request snapshot.
			const rows = store.readWikiVectors(version, scope && [...scope.keys()]).filter((row) => {
				if (!scope) return true;
				const page = scope.get(row.path);
				return page?.contentHash === row.contentHash && page.sourceIds.length === row.sourceIds.length
					&& row.sourceIds.every((id) => page.sourceIds.includes(id));
			});
			if (!rows.length) return { hits: [], status: "unindexed" };
			const hits: WikiVectorHit[] = [];
			const diskHashes = new Map<string, string | null>();
			for (const hit of rankWikiVectors(vector, rows, embeddings.minScore)) {
				if (!diskHashes.has(hit.path)) diskHashes.set(hit.path, await readWikiPageHash(this.l2DataDir, hit.path));
				if (diskHashes.get(hit.path) === hit.contentHash) hits.push(hit);
				if (hits.length >= limit) break;
			}
			if (this.store !== store) return { hits: [], status: "unavailable" };
			const current = hits.filter((hit) => store.getIndexState(hit.path)?.contentHash === hit.contentHash);
			const partial = scope && (new Set(rows.map(({ path }) => path)).size < scope.size
				|| [...diskHashes].some(([path, hash]) => hash !== scope.get(path)?.contentHash));
			logger.debug({ ms: Math.round(performance.now() - started), hits: current.length }, "[L2] Wiki vector search");
			return { hits: current, status: partial ? "partial" : "ready" };
		} catch {
			logger.debug({ ms: Math.round(performance.now() - started) }, "[L2] Wiki vector search unavailable; using legacy retrieval");
			return { hits: [], status: signal?.aborted ? "timeout" : "unavailable" };
		}
	}

	async revalidateVectorHits<T extends Pick<WikiVectorHit, "path" | "contentHash">>(hits: readonly T[]): Promise<T[]> {
		const store = this.store;
		if (!store || !hits.length) return [];
		const diskHashes = new Map<string, string | null>();
		for (const { path } of hits) {
			if (!diskHashes.has(path)) diskHashes.set(path, await readWikiPageHash(this.l2DataDir, path));
		}
		if (this.store !== store) return [];
		return hits.filter(({ path, contentHash }) =>
			diskHashes.get(path) === contentHash && store.getIndexState(path)?.contentHash === contentHash);
	}

	/**
	 * Search indexed pages (lexical BM25 + graph expansion). Returns null when
	 * the index store is unavailable, so callers can fall back to the legacy
	 * substring search.
	 */
	async search(query: string, limit = 5): Promise<L2SearchResult[] | null> {
		const store = await this.ensureStore();
		if (!store) return null;
		try {
			return await searchL2(store, query, { limit });
		} catch (err) {
			logger.warn({ err }, `[L2] search failed: ${err instanceof Error ? err.message : String(err)}`);
			return null;
		}
	}

	/** Remove a page from the index (after the page file is deleted). */
	async removePage(wikiPath: string): Promise<void> {
		if (!wikiPath) return;
		const store = await this.ensureStore();
		if (!store) return;
		try {
			// Deletions must follow pending reads/upserts so an older backfill
			// cannot recreate a page after its removal.
			await this.enqueueIndex(async () => removePageFromIndex(store, wikiPath));
		} catch (err) {
			logger.warn({ err }, `[L2] remove ${wikiPath} failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	/**
	 * Close the index store and reset the lazy-init flags so the holder can be
	 * reused. Mainly needed by tests: on Windows an open sqlite handle keeps
	 * index.db locked and temp-dir cleanup fails with EBUSY.
	 */
	close(): void {
		this.store?.close();
		this.store = null;
		this.opening = null;
		this.indexQueue = Promise.resolve();
		this.backfilled = false;
		this.backfillPromise = null;
		this.vectorWorker = null;
		this.pendingVectors.clear();
	}
}

const registry = new Map<string, L2Memory>();

/** Per-dir singleton so the agent extension and HTTP server share one handle. */
export function getL2Memory(l2DataDir: string): L2Memory {
	let mem = registry.get(l2DataDir);
	if (!mem) {
		mem = new L2Memory(l2DataDir);
		registry.set(l2DataDir, mem);
	}
	return mem;
}

/**
 * Close and drop the per-dir singleton. Tests must call this before deleting
 * their temp data dir, otherwise the open sqlite handle keeps index.db locked
 * on Windows and cleanup fails with EBUSY.
 */
export function closeL2Memory(l2DataDir: string): void {
	const mem = registry.get(l2DataDir);
	if (!mem) return;
	mem.close();
	registry.delete(l2DataDir);
}
