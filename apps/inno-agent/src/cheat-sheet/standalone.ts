import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { logger } from "../logger.js";
import { resolveContainedPathAsync } from "../utils/path-safety.js";
import { CheatSheetError, makeContentModel } from "./model.js";
import { readJsonAsync } from "../storage/file-store.js";
import type { EvidenceResult } from "./evidence.js";
import { CheatSheetWorkflow, supportsSource, worker } from "./workflow.js";
import { printPdf } from "./print.js";
import { standaloneSourceLimits } from "../shared/cheat-sheet.js";

const [config, workspace, storage, chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"] = process.argv.slice(2);
if (!config || !workspace || !storage) throw new Error("用法：standalone.js <配置目录> <工作区目录> <制作记录目录> [Chrome 路径]");

const stateDir = resolve(storage);
const uploads = resolve(stateDir, "uploads");
const root = resolve(workspace);
const apiPort = 3417;
const uiPort = 3418;
const permittedOrigins = new Set([apiPort, uiPort].map((port) => `http://127.0.0.1:${port}`));

function send(res: ServerResponse, status: number, data: unknown) {
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(data));
}

async function body(req: IncomingMessage, limit: number) {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req.iterator({ destroyOnReturn: false })) {
		size += chunk.length;
		if (size > limit) {
			req.resume();
			throw new CheatSheetError("请求内容过大", "BODY_LIMIT", 413);
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

async function workspaceFiles() {
	const files: string[] = [];
	const dirs = [""];
	for (let i = 0; i < dirs.length && i < 250 && files.length < 500; i++) {
		const dir = dirs[i];
		const path = await resolveContainedPathAsync(root, dir);
		if (!path) continue;
		for (const entry of await readdir(path, { withFileTypes: true })) {
			if (entry.name.startsWith(".")) continue;
			const relative = dir ? `${dir}/${entry.name}` : entry.name;
			if (entry.isDirectory() && dirs.length < 250) dirs.push(relative);
			if (entry.isFile() && supportsSource(relative) && files.length < 500) files.push(relative);
		}
	}
	return files.sort();
}

let workflow: CheatSheetWorkflow | undefined;
const server = createServer((req, res) => {
	res.setHeader("Cache-Control", "no-store");
	res.setHeader("X-Content-Type-Options", "nosniff");
	void handle(req, res).catch((error) => {
		if (error instanceof CheatSheetError) send(res, error.status, { code: error.code, message: error.message });
		else {
			logger.warn("Cheat Sheet standalone request failed");
			send(res, 500, { code: "INTERNAL", message: "制作服务暂时不可用" });
		}
	});
});

async function handle(req: IncomingMessage, res: ServerResponse) {
	if (!req.headers.host || ![apiPort, uiPort].some((port) => req.headers.host === `127.0.0.1:${port}`)
		|| (req.headers.origin && !permittedOrigins.has(req.headers.origin))
		|| req.headers["sec-fetch-site"] === "cross-site") {
		return send(res, 403, { message: "仅允许本机独立页面访问" });
	}
	if (!workflow) return send(res, 503, { message: "制作服务正在启动" });
	const url = new URL(req.url ?? "/", `http://127.0.0.1:${apiPort}`);
	if (req.method === "GET") {
		switch (url.pathname) {
			case "/cheat-api/state": return send(res, 200, workflow.view());
			case "/cheat-api/files": return send(res, 200, await workspaceFiles());
			case "/cheat-api/pdf": {
				const download = url.searchParams.get("download") === "1";
				const bytes = await workflow.deliver(url.searchParams.get("version") ?? "", download);
				res.writeHead(200, {
					"Content-Type": "application/pdf", "Content-Length": bytes.length,
					"Content-Disposition": `${download ? "attachment" : "inline"}; filename="cheat-sheet.pdf"`,
				});
				return res.end(bytes);
			}
		}
	}
	if (req.method === "POST" && req.headers["x-cheat-sheet"] === "1") {
		if (url.pathname === "/cheat-api/upload") {
			const name = url.searchParams.get("name") ?? "";
			if (!name || name !== basename(name) || /[\\\r\n]/.test(name) || name.length > 180 || !supportsSource(name)) {
				throw new CheatSheetError("仅支持 PDF、PPTX 和 DOCX", "BAD_FILENAME");
			}
			const file = `${randomUUID()}-${name}`;
			const path = await resolveContainedPathAsync(uploads, file);
			if (!path) throw new CheatSheetError("上传路径不可用", "BAD_PATH");
			const bytes = await body(req, standaloneSourceLimits.bytes);
			await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
			return send(res, 201, { path: file, name, kind: "upload", exam: false });
		}
		if (url.pathname === "/cheat-api/action") {
			let action;
			try { action = JSON.parse((await body(req, 48 * 1024)).toString()); }
			catch (error) {
				if (error instanceof CheatSheetError) throw error;
				throw new CheatSheetError("操作格式无效", "BAD_JSON", 400);
			}
			if (!action || typeof action.action !== "string") throw new CheatSheetError("操作格式无效", "BAD_JSON", 400);
			await workflow.dispatch(action);
			return send(res, 200, workflow.view());
		}
	}
	return send(res, 404, { message: "页面或操作不存在" });
}

// The fixed loopback listener is acquired before state recovery. A second
// instance cannot acquire the listener and start writing the same record.
await new Promise<void>((done, fail) => {
	server.once("error", fail);
	server.listen(apiPort, "127.0.0.1", done);
});
try {
	await mkdir(uploads, { recursive: true, mode: 0o700 });
	const generate = await makeContentModel(resolve(config), stateDir);
	const memory = await readJsonAsync<{ memory?: { l1Enabled?: boolean; l2Enabled?: boolean } }>(
		resolve(config, "config.json"), {},
	);
	const dataDir = process.env.CHEAT_SHEET_MEMORY_DIR;
	const evidence = dataDir ? (request: { course: string; topics: string[] }) => worker<EvidenceResult>({
		action: "evidence", path: resolve(dataDir), data: {
			...request, l1: memory.memory?.l1Enabled !== false, l2: memory.memory?.l2Enabled !== false,
		},
	}) : undefined;
	const service = new CheatSheetWorkflow(stateDir, root, {
		generate, evidence, print: (content, settings, size) => printPdf(chrome, content, settings, size),
	});
	await service.initialize();
	workflow = service;
	logger.info({ port: apiPort }, "Cheat Sheet standalone service started");
} catch (error) {
	server.close();
	throw error;
}
