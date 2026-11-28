import { parentPort, workerData } from "node:worker_threads";
import { writeJson } from "../storage/file-store.js";
import { DocumentParseError, parseDocument } from "../memory/l2/document-parser.js";

import { readOfficeText } from "./office-source.js";
import { collectCheatEvidence, type EvidenceRequest } from "./evidence.js";

type Task = { path: string } & ({ action: "parse" | "office" } | { action: "save"; data: unknown } | { action: "evidence"; data: EvidenceRequest });
const task = workerData as Task;
// The existing parser and atomic writer use synchronous metadata/IO internally.
try {
	if (task.action === "save") {
		writeJson(task.path, task.data, { mode: 0o600 });
		parentPort!.postMessage({ ok: true });
	} else if (task.action === "office") {
		parentPort!.postMessage({ ok: true, data: await readOfficeText(task.path) });
	} else if (task.action === "evidence") {
		parentPort!.postMessage({ ok: true, data: await collectCheatEvidence(task.path, task.data) });
	} else {
		parentPort!.postMessage({ ok: true, data: await parseDocument(task.path) });
	}
} catch (error) {
	parentPort!.postMessage({ ok: false, code: error instanceof DocumentParseError ? error.code : "IO_FAILED" });
}
