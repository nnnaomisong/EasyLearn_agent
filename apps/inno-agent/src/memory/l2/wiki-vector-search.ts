import type { StoredWikiVector } from "./l2-index-store.js";

export type WikiVectorHit = Omit<StoredWikiVector, "vector"> & { score: number };

export function rankWikiVectors(query: Float32Array, rows: StoredWikiVector[], minScore: number): WikiVectorHit[] {
	const queryNorm = Math.sqrt(query.reduce((sum, value) => sum + value * value, 0));
	const hits: WikiVectorHit[] = [];
	for (const { vector, ...chunk } of rows) {
		if (vector.length !== query.length) throw new Error("Wiki embedding dimensions changed");
		let squaredNorm = 0;
		let dot = 0;
		for (let i = 0; i < vector.length; i++) {
			squaredNorm += vector[i] * vector[i];
			dot += query[i] * vector[i];
		}
		const cosine = dot / (Math.sqrt(squaredNorm) * queryNorm);
		if (!Number.isFinite(cosine)) throw new Error("Invalid stored Wiki embedding norm");
		const score = Math.max(-1, Math.min(1, cosine));
		if (score >= minScore) hits.push({ ...chunk, score });
	}
	return hits.sort((a, b) => b.score - a.score);
}
