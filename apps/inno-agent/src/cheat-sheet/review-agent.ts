import {
	createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type FileEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { InnoConfig } from "../config.js";
import { readJsonAsync } from "../storage/file-store.js";
import { CheatSheetError, openContentModel } from "./model.js";
import { worker, type CheatSheetWorkflow } from "./workflow.js";

function messages(entries: FileEntry[]) {
	return entries.flatMap((entry) => {
		if (entry.type !== "message") return [];
		const { message } = entry;
		if (message.role !== "user" && message.role !== "assistant") return [];
		if (message.role === "assistant" && ["error", "aborted"].includes(message.stopReason)) return [];
		const content = typeof message.content === "string" ? message.content
			: message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
		return content ? [{ role: message.role, content, timestamp: message.timestamp, entryId: entry.id }] : [];
	});
}

export async function readReviewMessages(file: string) {
	return messages(await readJsonAsync<FileEntry[]>(file, []));
}

type ReviewEvent = { type: "text"; delta: string } | { type: "saved" } | { type: "error"; error: string } | { type: "done" };
const REVIEW_TURN_TIMEOUT_MS = 20 * 60_000;

export async function reviewTurn(options: {
	dir: string; file: string; configDir: string; config: InnoConfig;
	workflow: CheatSheetWorkflow; input: string; version: string; emit: (event: ReviewEvent) => void;
}) {
	const { dir, file, configDir, config, workflow, input, version, emit } = options;
	const { model, runtime, thinkingLevel } = await openContentModel(configDir, dir, config);
	const manager = SessionManager.inMemory(dir, undefined, await readJsonAsync<FileEntry[]>(file, []));
	const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir, agentDir: dir, settingsManager: settings,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		systemPromptOverride: () => [
			"你是 EasyLearn Cheat Sheet 内容审阅助手。用 read_cheat_sheet 查看当前保存的正文。",
			"普通问题可以回答。遇到要求补充、删除、纠正、重排或压缩正文，必须调用 revise_cheat_sheet 实际保存。",
			"该工具会基于本次上传资料及最新草稿生成并验证修订。不能用聊天建议替代保存，也不能虚构出处。",
			"每轮最多保存一次。只在工具确认保存后告知用户已修改。纸型、方向、栏数和字号由排版页面控制。",
		].join("\n"),
	});
	await resourceLoader.reload();
	let attempted = false;
	let failure: string | undefined;
	const { session } = await createAgentSession({
		cwd: dir, agentDir: dir, modelRuntime: runtime, model, settingsManager: settings, resourceLoader, sessionManager: manager,
		thinkingLevel: thinkingLevel ?? "low", tools: ["read_cheat_sheet", "revise_cheat_sheet"],
		customTools: [
			{
				name: "read_cheat_sheet", label: "读取当前 Cheat Sheet", description: "读取该制作记录最新保存的 Markdown",
				parameters: Type.Object({}),
				async execute() {
					const content = await workflow.savedMarkdown(workflow.view().draft?.version);
					return { content: [{ type: "text", text: content ?? "" }], details: {} };
				},
			},
			{
				name: "revise_cheat_sheet", label: "修改当前 Cheat Sheet", description: "按用户本轮请求调用生成器保存修订",
				parameters: Type.Object({ clarification: Type.Optional(Type.String({ maxLength: 1000 })),
					showSourceLines: Type.Optional(Type.Boolean({ description: "只要求隐藏或恢复出处行时填写" })),
					preference: Type.Optional(Type.Object({ conflictTitle: Type.String(), claim: Type.String() }, { description: "用户选用待核对说法时填写其冲突标题和候选说法原文" })),
				}),
				async execute(_id, { clarification, showSourceLines, preference }) {
					if (attempted) throw new Error("本轮已经调用过保存工具");
					attempted = true;
					try {
						if (preference) {
							const conflicts = workflow.view().draft?.conflicts ?? [];
							const index = conflicts.findIndex(item => item.title === preference.conflictTitle);
							const candidate = conflicts[index]?.possible?.candidates.findIndex(item => item.claim === preference.claim);
							await workflow.dispatch({ action: "reviewPreference", version, index, candidate });
						} else if (typeof showSourceLines === "boolean") {
							await workflow.dispatch({ action: "reviewPreference", version, showSourceLines });
						} else await workflow.dispatch({ action: "revise", instruction: [input, clarification].filter(Boolean).join("\n").slice(0, 5000), version });
						if (workflow.view().draft?.version === version) throw new Error("草稿没有更新");
						emit({ type: "saved" });
					} catch (error) {
						failure = error instanceof CheatSheetError ? error.message : "修改失败，已保留上次保存的内容";
						throw new Error(failure);
					}
					return { content: [{ type: "text", text: "已保存新版 Markdown" }], details: {} };
				},
			},
		],
	});
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
			emit({ type: "text", delta: event.assistantMessageEvent.delta });
		}
	});
	// Review may invoke the full serial excerpt and revision workflow. Its
	// turn budget must accommodate more than a single model request and retry.
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		void session.abort().catch(() => {});
	}, REVIEW_TURN_TIMEOUT_MS);
	try {
		await session.prompt(input, { expandPromptTemplates: false }).catch((error) => {
			if (!timedOut) throw error;
		});
		const header = manager.getHeader();
		if (header) await worker({ action: "save", path: file, data: [header, ...manager.getEntries()] });
		if (timedOut) throw new CheatSheetError("审阅等待超时，请检查草稿后重试", "REVIEW_TIMEOUT", 504);
		const last = session.messages.at(-1);
		if (last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted")) {
			throw new CheatSheetError("Agent 未完成本轮回复，请检查模型连接后重试", "REVIEW_FAILED", 502);
		}
		if (failure) throw new CheatSheetError(failure, "REVIEW_FAILED");
	} finally {
		clearTimeout(timer);
		unsubscribe();
		session.dispose();
	}
}
