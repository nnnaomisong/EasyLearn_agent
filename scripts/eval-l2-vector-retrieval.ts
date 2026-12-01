import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { resolveContainedPathAsync } from "../apps/inno-agent/src/utils/path-safety.js";
import { writeText } from "../apps/inno-agent/src/storage/file-store.js";
import { L2Memory } from "../apps/inno-agent/src/memory/l2/l2-memory.js";
import { WikiEmbeddings } from "../apps/inno-agent/src/memory/l2/wiki-embeddings.js";
import { queryWikiHybridDetailed } from "../apps/inno-agent/src/memory/l2/wiki-query.js";
import { rankWikiVectors } from "../apps/inno-agent/src/memory/l2/wiki-vector-search.js";

const tcp = "wiki/concepts/tcp.md";
const fixtures = [
	{ path: tcp, title: "计算机网络课程笔记", section: "TCP 慢启动", body:
		"慢启动阶段，TCP 发送方从一个较小的拥塞窗口开始。成功收到确认后逐步增大拥塞窗口，在每个往返周期内窗口通常增长很快。达到慢启动阈值后转入拥塞避免。" },
	{ path: "wiki/concepts/transactions.md", title: "数据库课程笔记", section: "事务基础", body:
		"数据库事务是一组作为整体处理的操作。原子性要求操作全部提交或全部回滚。持久性要求提交后的变化在故障恢复后仍然存在。" },
	{ path: "wiki/concepts/spaced-repetition.md", title: "学习方法笔记", section: "间隔重复", body:
		"把同一内容的复习分散到多天，每次先主动回忆，再查看答案。随着记忆变牢，可以延长复习间隔。" },
];
const calibration = [
	{ question: "慢启动什么时候进入拥塞避免？", expected: tcp },
	{ question: "数据库提交以后，断电重启还找得到已保存的数据吗？", expected: fixtures[1].path },
	{ question: "数据库事务怎样防止死锁？", expected: null },
	{ question: "巴洛克时期的作曲家有哪些？", expected: null },
];
const holdout = [
	{ question: "TCP 慢启动是什么？", expected: tcp },
	{ question: "网络连接刚开始为什么发得少，之后却很快加大发送量？", expected: tcp },
	{ question: "Wiki 里有没有介绍数据库的快照隔离？", expected: null },
	{ question: "古典芭蕾是怎么起源的？", expected: null },
];

const embeddings = WikiEmbeddings.fromEnv({ ...process.env, INNO_WIKI_VECTOR: "1" })!;
const version = await embeddings.version();
const root = await mkdtemp((await resolveContainedPathAsync(tmpdir(), "eval-l2-vector-"))!);
const vector = new L2Memory(root, embeddings);
const legacy = new L2Memory(root, null);

try {
	for (const page of fixtures) {
		const path = await resolveContainedPathAsync(root, page.path);
		if (!path) throw new Error("Invalid fixture path");
		writeText(path, `---\ntitle: ${page.title}\n---\n## ${page.section}\n${page.body}\n`);
	}
	await vector.backfill();
	const store = await vector.getStore();
	if (!store) throw new Error("This evaluation requires Node with node:sqlite");
	const deadline = Date.now() + 90_000;
	let rows = store.readWikiVectors(version);
	while (rows.length < fixtures.length && Date.now() < deadline) {
		await delay(100);
		rows = store.readWikiVectors(version);
	}
	if (rows.length !== fixtures.length) throw new Error(`Expected ${fixtures.length} ready vectors, got ${rows.length}`);

	const calibrationResults = [];
	for (const { question, expected } of calibration) {
		const [embedding] = await embeddings.embed([question], version);
		const candidates = rankWikiVectors(embedding, rows, -1);
		calibrationResults.push({
			question, expected, top: candidates[0].path, topScore: candidates[0].score,
			relevantScore: candidates.find(({ path }) => path === expected)?.score,
		});
	}

	const results = [];
	for (const { question, expected } of holdout) {
		const measurements = [];
		for (const memory of [vector, legacy]) {
			const started = performance.now();
			const { mode, hits } = await queryWikiHybridDetailed(memory, question);
			const top3 = hits.slice(0, 3);
			const rank = top3.findIndex(({ path, heading }) => path === expected &&
				(mode !== "vector" || heading === fixtures.find((page) => page.path === expected)?.section));
			measurements.push({
				mode, ms: Math.round((performance.now() - started) * 10) / 10, firstRelevantRank: rank < 0 ? null : rank + 1,
				falseRecall: expected === null && top3.length > 0,
				top3: top3.map(({ path, heading, via, score }) => ({ path, heading, via, score })),
			});
		}
		const [vectorResult, legacyResult] = measurements;
		results.push({ question, expected, vector: vectorResult, legacy: legacyResult });
	}
	const passed = results.every(({ expected, vector }) => vector.mode === "vector" &&
		(expected ? vector.firstRelevantRank !== null : !vector.falseRecall));
	process.stdout.write(JSON.stringify({
		version, minScore: embeddings.minScore, pages: fixtures.length, calibration: calibrationResults,
		holdout: results, note: "Holdout query latency is warm. Setup and calibration invoked the model first.", passed,
	}, null, 2) + "\n");
	if (!passed) process.exitCode = 1;
} finally {
	vector.close();
	legacy.close();
	await rm(root, { recursive: true, force: true });
}
