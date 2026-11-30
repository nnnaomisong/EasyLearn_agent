import { randomUUID } from "node:crypto";
import { mkdir, open, stat, unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename } from "node:path";
import type { InnoConfig } from "../../config.js";
import type { EvidenceResult } from "../../cheat-sheet/evidence.js";
import { CheatSheetError, makeContentModel } from "../../cheat-sheet/model.js";
import { printPdf, type PrintSettings } from "../../cheat-sheet/print.js";
import { readReviewMessages, reviewTurn } from "../../cheat-sheet/review-agent.js";
import { CheatSheetWorkflow, supportsSource, worker } from "../../cheat-sheet/workflow.js";
import { logger } from "../../logger.js";
import type { RuntimePaths } from "../../runtime.js";
import { defaultLayout, isLayout, isPaper, sourceLimits, targetPages, type Paper, type SheetLayout } from "../../shared/cheat-sheet.js";
import { resolveContainedPathAsync } from "../../utils/path-safety.js";
import { HttpError, json, readBody } from "../http-helpers.js";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const base = "/api/cheat-sheet";
const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

async function contained(root: string, path: string) {
	const result = await resolveContainedPathAsync(root, path);
	if (!result) throw new HttpError(400, "文件引用无效");
	return result;
}

function printSettings(paper: Paper, layout: SheetLayout): PrintSettings {
	return {
		paper: paper.paperSize, sheets: paper.sheetCount, duplex: paper.printMode === "double",
		landscape: layout.orientation === "landscape", columns: layout.columns, font: "sans",
	};
}

async function uploadSource(req: IncomingMessage, dir: string, name: string) {
	if (!name || name !== basename(name) || /[\\\u0000-\u001f]/.test(name) || name.length > sourceLimits.name || !supportsSource(name)) {
		throw new HttpError(400, "仅支持文件名有效的 PDF、PPTX 和 DOCX");
	}
	const exceedsLimit = () => new HttpError(413, `${name} 超过 ${sourceLimits.bytes / 1024 ** 2} MiB`);
	if (Number(req.headers["content-length"]) > sourceLimits.bytes) {
		req.resume();
		throw exceedsLimit();
	}
	const id = `${randomUUID()}-${name}`;
	const uploads = await contained(dir, "uploads");
	const path = await contained(uploads, id);
	const file = await open(path, "wx", 0o600);
	try {
		try {
			// Await each write so bigger uploads do not retain the whole body in memory.
			let size = 0;
			for await (const chunk of req.iterator({ destroyOnReturn: false })) {
				size += chunk.length;
				if (size > sourceLimits.bytes) {
					req.resume();
					throw exceedsLimit();
				}
				await file.writeFile(chunk);
			}
			if (!size) throw new HttpError(400, "文件为空");
		} finally {
			await file.close();
		}
	} catch (error) {
		await unlink(path).catch(() => logger.warn("Cheat Sheet partial upload cleanup failed"));
		throw error;
	}
	return id;
}

function openReviewStream(res: ServerResponse) {
	res.writeHead(200, {
		"Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no",
	});
	res.flushHeaders();
	const write = (value: string) => { if (!res.destroyed && !res.writableEnded) res.write(value); };
	const heartbeat = setInterval(() => write(": heartbeat\n\n"), 15_000);
	const cleanup = () => {
		clearInterval(heartbeat);
		res.removeListener("close", cleanup);
		res.removeListener("error", cleanup);
	};
	res.once("close", cleanup);
	res.once("error", cleanup);
	return {
		emit: (event: unknown) => write(`data: ${JSON.stringify(event)}\n\n`),
		close: () => {
			cleanup();
			if (!res.destroyed && !res.writableEnded) res.end("data: [DONE]\n\n");
		},
	};
}

function publicError(error: unknown) {
	if (error instanceof CheatSheetError) return { status: error.status, error: error.message, code: error.code };
	if (error instanceof HttpError) return { status: error.statusCode, error: error.message };
	logger.warn("Cheat Sheet Web request failed");
	return { status: 500, error: "制作服务暂时不可用，请重试" };
}

export function createCheatSheetRoutes(paths: RuntimePaths, getConfig: () => InnoConfig) {
	const records = new Map<string, { workflow: Promise<CheatSheetWorkflow>; users: number; writing: boolean }>();

	async function snapshot(workflow: CheatSheetWorkflow, file: string, working: boolean) {
		const view = workflow.view();
		const { settings, selections, name, course, scope } = view.inputs;
		const draft = view.draft;
		const wikiSources = new Map(view.wikiSources.map(({ id, where }) => [id, where]));
		return {
			name, course, requirements: scope, files: selections.map(({ name }) => name), revision: view.revision,
			paper: { paperSize: settings.paper, sheetCount: settings.sheets, printMode: settings.duplex ? "double" : "single" },
			layout: {
				orientation: settings.landscape ? "landscape" : "portrait",
				columns: settings.columns || defaultLayout.columns, fontSize: view.webFontSize ?? defaultLayout.fontSize,
			},
			limit: view.limit, working, phase: view.busy, gaps: view.gaps, sourceCount: view.sourceCount, error: view.error?.message, generation: view.generation,
			draft: draft && {
				version: draft.version, markdown: await workflow.savedMarkdown(draft.version),
				blocked: view.blocked, clarification: draft.clarification, readingNotes: draft.readingNotes,
				learningTopics: draft.learningTopics,
				wikiReferences: draft.topics.flatMap(({ title, sources }) => {
					const locations = sources.flatMap((id) => wikiSources.get(id) ?? []);
					return locations.length ? [{ title, locations }] : [];
				}),
				conflicts: draft.conflicts.map(({ title, reason, options, selected, possible }) => ({ title, reason, options, selected, possible })),
			},
			preview: view.previewForDraft && view.preview ? { ...view.preview,
				staleLayout: JSON.stringify(view.preview.settings) !== JSON.stringify(settings)
					|| view.preview.fontSize !== (view.webFontSize ?? defaultLayout.fontSize),
			} : undefined,
			confirmed: view.current ? view.confirmed : undefined,
			messages: await readReviewMessages(file),
		};
	}

	return async (req: IncomingMessage, res: ServerResponse, method: string, rawUrl: string) => {
		const url = new URL(rawUrl, "http://localhost");
		if (url.pathname !== base && !url.pathname.startsWith(base + "/")) return false;
		const [, id, action, extra] = url.pathname.slice(base.length).split("/");
		if (extra !== undefined) return false;
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("X-Content-Type-Options", "nosniff");
		try {
			if (req.headers["sec-fetch-site"] === "cross-site"
				|| (method === "POST" && action === "upload" && req.headers["content-type"] !== "application/octet-stream")
				|| (method === "POST" && action !== "upload" && !req.headers["content-type"]?.startsWith("application/json"))) {
				throw new HttpError(415, "请求格式无效");
			}
			const root = await contained(paths.dataDir, "cheat-sheet-web");
			if (!id && method === "POST") {
				const newId = randomUUID();
				const dir = await contained(root, newId);
				await mkdir(await contained(dir, "uploads"), { recursive: true, mode: 0o700 });
				json(res, 201, { id: newId });
				return true;
			}
			if (!id || !uuid.test(id)) throw new HttpError(404, "制作记录不存在");
			const dir = await contained(root, id);
			if (!(await stat(dir).catch(() => undefined))?.isDirectory()) throw new HttpError(404, "制作记录不存在");
			const sessionFile = await contained(dir, "review.json");
			let record = records.get(id);
			if (!record) {
				const workflow = new CheatSheetWorkflow(dir, paths.workspaceDir, {
					generate: async (prompt, onText) => (await makeContentModel(paths.configDir, dir, getConfig()))(prompt, onText),
					evidence: async (request) => {
						const memory = getConfig().memory;
						const l1 = memory?.l1Enabled !== false;
						const l2 = memory?.l2Enabled !== false;
						if (!l1 && !l2) return { learning: [], wiki: [] };
						return worker<EvidenceResult>({ action: "evidence", path: paths.dataDir, data: { ...request, l1, l2 } });
					},
					print: (content, settings, size) => printPdf(process.env.CHEAT_SHEET_CHROME
						|| (process.platform === "darwin" ? macChrome : "chromium"), content, settings, size, { checkOverflow: true, annotateInvalidMath: true }),
				}, true);
				record = { workflow: workflow.initialize().then(() => workflow), users: 0, writing: false };
				records.set(id, record);
			}
			record.users++;
			let writer = false;
			try {
				const workflow = await record.workflow;
				if (method === "GET" && !action) {
					json(res, 200, await snapshot(workflow, sessionFile, record.writing));
					return true;
				}
				if (method === "GET" && action === "pdf") {
					const download = url.searchParams.get("download") === "1";
					const version = url.searchParams.get("version") ?? "";
					if (download && record.writing) throw new HttpError(409, "正在更新制作记录");
					const bytes = await workflow.deliver(version, download);
					if (download && record.writing) throw new HttpError(409, "正在更新制作记录");
					res.writeHead(200, {
						"Content-Type": "application/pdf", "Content-Length": bytes.length,
						"Content-Disposition": `${download ? "attachment" : "inline"}; filename="cheat-sheet.pdf"`,
					});
					res.end(bytes);
					return true;
				}
				if (method !== "POST" || !action) throw new HttpError(404, "制作操作不存在");
				if (record.writing) throw new HttpError(409, "当前制作记录正在更新，请等待完成");
				record.writing = writer = true;
				if (action === "upload") {
					if (workflow.view().draft) throw new HttpError(409, "草稿已生成，请新建制作任务来更换资料");
					json(res, 201, { file: await uploadSource(req, dir, url.searchParams.get("name") ?? "") });
					return true;
				}
				const data = await readBody(req, { maxBytes: 96 * 1024 });
				if (!data || typeof data !== "object" || Array.isArray(data)) throw new HttpError(400, "操作格式无效");
				const body = data as Partial<Paper & SheetLayout> & Record<string, unknown>;
				const view = workflow.view();
				switch (action) {
					case "read":
					case "generate": {
						if (view.draft) throw new HttpError(409, "草稿已生成，请新建制作任务来更换资料");
						if (action === "generate" && body.files === undefined) {
							await workflow.dispatch({ action });
							break;
						}
						if (!isPaper(body) || (body.targetPages !== undefined && body.targetPages !== targetPages(body))) {
							throw new HttpError(422, "请选择有效的纸型、纸张张数和打印方式");
						}
						if ((body.orientation !== undefined && body.orientation !== "portrait" && body.orientation !== "landscape")
							|| !Array.isArray(body.files) || body.files.some((file) => typeof file !== "string"
							|| file !== basename(file) || !uuid.test(file.slice(0, 36)) || file[36] !== "-")) {
							throw new HttpError(422, "请选择本次上传的学习资料");
						}
						await workflow.dispatch({ action, name: body.name, course: body.course, scope: body.requirements ?? "",
							settings: printSettings(body, { ...defaultLayout, orientation: body.orientation ?? defaultLayout.orientation }),
							selections: body.files.map((path) => ({ path, kind: "upload", exam: false })) });
						break;
					}
					case "conflict":
						await workflow.dispatch({ ...body, action: "chooseConflict" });
						break;
					case "layout": {
						if (!isLayout(body)) throw new HttpError(422, "请选择有效的方向、栏数和字号");
						const changesPaper = body.paperSize !== undefined || body.sheetCount !== undefined || body.printMode !== undefined;
						if (changesPaper && !isPaper(body)) throw new HttpError(422, "请选择有效的纸型、纸张张数和打印方式");
						await workflow.dispatch({ action, version: body.version, fontSize: body.fontSize, settings: {
							...view.inputs.settings, ...(isPaper(body) && printSettings(body, body)),
							landscape: body.orientation === "landscape", columns: body.columns,
						} });
						break;
					}
					case "review": {
						if (!view.draft || body.version !== view.draft.version) throw new HttpError(409, "草稿版本已更新，请重试");
						if (typeof body.input !== "string" || !body.input.trim() || body.input.length > 4000) {
							throw new HttpError(422, "请输入 1–4000 字的修改要求");
						}
						const stream = openReviewStream(res);
						try {
							await reviewTurn({ dir, file: sessionFile, configDir: paths.configDir, config: getConfig(),
								workflow, input: body.input, version: view.draft.version, emit: stream.emit });
							stream.emit({ type: "done" });
						} catch (error) {
							stream.emit({ type: "error", error: publicError(error).error });
						} finally {
							stream.close();
						}
						return true;
					}
					default: throw new HttpError(404, "制作操作不存在");
				}
				json(res, 200, await snapshot(workflow, sessionFile, false));
				return true;
			} finally {
				if (writer) record.writing = false;
				if (--record.users === 0) records.delete(id);
			}
		} catch (error) {
			const failure = publicError(error);
			json(res, failure.status, failure);
			return true;
		}
	};
}
