import { randomUUID } from "node:crypto";
import { mkdir, open, rename, stat, unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename } from "node:path";
import type { InnoConfig } from "../../config.js";
import { locatedWikiEvidence, wikiCandidateLimit, wikiCandidatesPerTopic, type EvidenceResult } from "../../cheat-sheet/evidence.js";
import { getL2Memory } from "../../memory/l2/l2-memory.js";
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

function validUploadName(name: unknown): name is string {
	return typeof name === "string" && name === basename(name) && !/[\\\u0000-\u001f]/.test(name)
		&& name.length <= sourceLimits.name && supportsSource(name);
}

async function uploadSource(req: IncomingMessage, dir: string, name: string, slot?: { path: string; size: number }) {
	if (!validUploadName(name)) {
		throw new HttpError(400, "仅支持文件名有效的 PDF、PPTX 和 DOCX");
	}
	const exceedsLimit = () => new HttpError(413, `${name} 超过 ${sourceLimits.bytes / 1024 ** 2} MiB`);
	if (Number(req.headers["content-length"]) > sourceLimits.bytes) {
		req.resume();
		throw exceedsLimit();
	}
	const id = slot?.path ?? `${randomUUID()}-${name}`;
	const uploads = await contained(dir, "uploads");
	const path = await contained(uploads, id);
	const partial = await contained(uploads, `${randomUUID()}.part`);
	const file = await open(partial, "wx", 0o600);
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
				if (slot && size > slot.size) {
					req.resume();
					throw new HttpError(422, "文件大小与待上传记录不一致");
				}
				await file.writeFile(chunk);
			}
			if (!size) throw new HttpError(400, "文件为空");
			if (slot && size !== slot.size) throw new HttpError(422, "文件大小与待上传记录不一致");
		} finally {
			await file.close();
		}
		// Refresh can race the upload response. Only the completed file is visible to the workflow.
		await rename(partial, path);
	} catch (error) {
		await unlink(partial).catch(() => logger.warn("Cheat Sheet partial upload cleanup failed"));
		throw error;
	}
	return id;
}

type ActionBody = Partial<Paper & SheetLayout> & Record<string, unknown>;

async function actionBody(req: IncomingMessage) {
	const data = await readBody(req, { maxBytes: 96 * 1024 });
	if (!data || typeof data !== "object" || Array.isArray(data)) throw new HttpError(400, "操作格式无效");
	return data as ActionBody;
}

function sourceSettings(body: ActionBody) {
	if (!isPaper(body) || (body.targetPages !== undefined && body.targetPages !== targetPages(body))) {
		throw new HttpError(422, "请选择有效的纸型、纸张张数和打印方式");
	}
	if (body.orientation !== undefined && body.orientation !== "portrait" && body.orientation !== "landscape") {
		throw new HttpError(422, "请选择有效的纸张方向");
	}
	return printSettings(body, { ...defaultLayout, orientation: body.orientation ?? defaultLayout.orientation });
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

	async function openWorkflow(dir: string) {
		const workflow = new CheatSheetWorkflow(dir, paths.workspaceDir, {
			generate: async (...args) => (await makeContentModel(paths.configDir, dir, getConfig()))(...args),
			evidence: async (request, deadline) => {
				const memory = getConfig().memory;
				const l1 = memory?.l1Enabled !== false;
				const l2 = memory?.l2Enabled !== false;
				if (!l2 && (!l1 || request.wikiMode === "keyword")) return { learning: [], wiki: [] };
				const l2Memory = l2 && request.wikiMode === "scope" ? getL2Memory(paths.l2DataDir) : undefined;
				if (l2Memory?.vectorEnabled) void l2Memory.backfill().catch(() => logger.debug("Cheat Sheet Wiki backfill unavailable"));
				const evidence = await worker<EvidenceResult>({ action: "evidence", path: paths.dataDir,
					data: { ...request, l1: l1 && request.wikiMode !== "keyword", l2 } }, deadline);
				if (!l2Memory || !evidence.scopes) return evidence;
				const timeout = AbortSignal.timeout(8_000);
				const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
				const queries = evidence.scopes.flatMap(({ course, pages, queries }) =>
					queries.map(({ topic, query }) => ({ course, pages, topic, query }))).slice(0, wikiCandidateLimit);
				const matches = await Promise.all(queries.map(async ({ course, pages, topic, query }) => {
					const { status, hits } = await l2Memory.searchScopedVector(query, pages, wikiCandidatesPerTopic, signal);
					logger.debug({ via: "vector", status, hits: hits.length }, "Cheat Sheet Wiki retrieval");
					return hits.map(({ path, heading, contentHash, sourceIds, text, score }) =>
						locatedWikiEvidence({ path, heading, contentHash, course, via: "vector", score }, sourceIds, topic, text));
				}));
				// Give each matching topic a first candidate before a second or third.
				const wiki = Array.from({ length: wikiCandidatesPerTopic }, (_, rank) => rank).flatMap((rank) => matches.flatMap((hits) => hits[rank] ? [hits[rank]] : [])).slice(0, wikiCandidateLimit);
				return { learning: evidence.learning, wiki };
			},
			validateWiki: async (wiki, signal) => {
				if (getConfig().memory?.l2Enabled === false) return [];
				const vector = wiki.flatMap(({ id, location }) => location?.via === "vector" ? [{ id, ...location }] : []);
				const [archived, current] = await Promise.all([
					worker<string[]>({ action: "validateWiki", path: paths.dataDir, data: wiki }, signal),
					vector.length ? getL2Memory(paths.l2DataDir).revalidateVectorHits(vector) : [],
				]);
				const currentIds = new Set(current.map(({ id }) => id));
				return archived.filter((id) => !vector.some((entry) => entry.id === id) || currentIds.has(id));
			},
			print: (content, settings, size) => printPdf(process.env.CHEAT_SHEET_CHROME
				|| (process.platform === "darwin" ? macChrome : "chromium"), content, settings, size, { checkOverflow: true, annotateInvalidMath: true }),
		}, true);
		await workflow.initialize();
		return workflow;
	}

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
			uploads: (await workflow.uploads())?.map(({ slot, name, size, received }) => ({ slot, name, size, received })),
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
				const body = await actionBody(req);
				const newId = randomUUID();
				const dir = await contained(root, newId);
				const files = body.files;
				if (files === undefined) {
					await mkdir(await contained(dir, "uploads"), { recursive: true, mode: 0o700 });
					json(res, 201, { id: newId });
					return true;
				}
				if (!Array.isArray(files) || files.length < 1 || files.length > sourceLimits.count
					|| files.some((file) => !validUploadName(file?.name) || !Number.isSafeInteger(file.size)
						|| file.size < 1 || file.size > sourceLimits.bytes)) {
					throw new HttpError(422, "请选择有效的学习资料");
				}
				const settings = sourceSettings(body);
				await mkdir(await contained(dir, "uploads"), { recursive: true, mode: 0o700 });
				const workflow = await openWorkflow(dir);
				await workflow.dispatch({ action: "prepareUploads", name: body.name, course: body.course, scope: body.requirements ?? "",
					settings, uploadSizes: files.map(({ size }) => size),
					selections: files.map(({ name }) => ({ path: `${randomUUID()}-${name}`, kind: "upload", exam: false })) });
				json(res, 201, { id: newId, record: await snapshot(workflow, await contained(dir, "review.json"), false) });
				return true;
			}
			if (!id || !uuid.test(id)) throw new HttpError(404, "制作记录不存在");
			const dir = await contained(root, id);
			if (!(await stat(dir).catch(() => undefined))?.isDirectory()) throw new HttpError(404, "制作记录不存在");
			const sessionFile = await contained(dir, "review.json");
			let record = records.get(id);
			if (!record) {
				record = { workflow: openWorkflow(dir), users: 0, writing: false };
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
					const name = url.searchParams.get("name") ?? "";
					const slotId = url.searchParams.get("slot");
					const uploads = await workflow.uploads();
					if (!uploads && slotId === null) {
						json(res, 201, { file: await uploadSource(req, dir, name) });
						return true;
					}
					const slot = uploads?.find(({ slot }) => String(slot) === slotId);
					if (!slot || slot.name !== name) throw new HttpError(409, "文件与当前待上传记录不一致");
					if (slot.received) req.resume();
					const file = slot.received ? slot.path : await uploadSource(req, dir, name, slot);
					json(res, slot.received ? 200 : 201, { file });
					if (uploads?.every((entry) => entry === slot || entry.received)) {
						// Keep the existing record writer until generation finishes, even if the browser reloads.
						await workflow.dispatch({ action: "generate" }).catch((error) => { publicError(error); });
					}
					return true;
				}
				const body = await actionBody(req);
				const view = workflow.view();
				switch (action) {
					case "read":
					case "generate": {
						if (view.draft) throw new HttpError(409, "草稿已生成，请新建制作任务来更换资料");
						if (action === "generate" && body.files === undefined) {
							await workflow.dispatch({ action });
							break;
						}
						if (await workflow.uploads()) throw new HttpError(409, "请先完成当前任务的上传");
						const settings = sourceSettings(body);
						if (!Array.isArray(body.files) || body.files.some((file) => typeof file !== "string"
							|| file !== basename(file) || !uuid.test(file.slice(0, 36)) || file[36] !== "-")) {
							throw new HttpError(422, "请选择本次上传的学习资料");
						}
						await workflow.dispatch({ action, name: body.name, course: body.course, scope: body.requirements ?? "",
							settings,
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
