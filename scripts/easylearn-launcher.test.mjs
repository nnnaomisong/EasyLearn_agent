import { test } from "node:test";
import assert from "node:assert/strict";
import { configureWikiVectors } from "./easylearn-launcher.mjs";

test("uses a managed loopback Ollama by default", () => {
	const env = {};
	assert.equal(configureWikiVectors(env), true);
	assert.deepEqual(env, { INNO_WIKI_VECTOR: "1", INNO_WIKI_OLLAMA_URL: "http://127.0.0.1:11446" });
});

test("leaves a user-managed Ollama alone", () => {
	const env = { INNO_WIKI_OLLAMA_URL: "http://localhost:11434" };
	assert.equal(configureWikiVectors(env), false);
	assert.deepEqual(env, { INNO_WIKI_VECTOR: "1", INNO_WIKI_OLLAMA_URL: "http://localhost:11434" });
});

test("honors an explicit opt-out", () => {
	const env = { INNO_WIKI_VECTOR: "0" };
	assert.equal(configureWikiVectors(env), false);
	assert.deepEqual(env, { INNO_WIKI_VECTOR: "0" });
});
