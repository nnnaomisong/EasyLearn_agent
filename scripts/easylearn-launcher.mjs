#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const MANAGED_OLLAMA_URL = "http://127.0.0.1:11446";

export function configureWikiVectors(env) {
	env.INNO_WIKI_VECTOR ??= "1";
	if (env.INNO_WIKI_VECTOR !== "1" || env.INNO_WIKI_OLLAMA_URL) return false;
	env.INNO_WIKI_OLLAMA_URL = MANAGED_OLLAMA_URL;
	return true;
}

async function ollamaListening() {
	try {
		const response = await fetch(MANAGED_OLLAMA_URL + "/api/tags", { signal: AbortSignal.timeout(500) });
		return response.ok && Array.isArray((await response.json()).models);
	} catch {
		return false;
	}
}

async function launch(args) {
	const env = { ...process.env };
	const cli = args[0] === "--cli";
	const entry = fileURLToPath(new URL(cli ? "../apps/inno-agent/dist/cli.js" : "../apps/inno-agent/dist/server.js", import.meta.url));
	let ollama;
	let app;
	let stopping;
	const stop = (signal) => {
		stopping ??= signal;
		app?.kill(signal);
		ollama?.kill();
	};
	const interrupt = () => stop("SIGINT");
	const terminate = () => stop("SIGTERM");
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", terminate);
	try {
		if (configureWikiVectors(env) && !(await ollamaListening()) && !stopping) {
			ollama = spawn(env.INNO_WIKI_OLLAMA_BIN || "ollama", ["serve"], {
				env: { ...env, OLLAMA_HOST: new URL(MANAGED_OLLAMA_URL).host, OLLAMA_NO_CLOUD: "1" },
				stdio: "ignore",
			});
			let failed = false;
			ollama.once("error", () => { failed = true; });
			const deadline = performance.now() + 10_000;
			let listening = false;
			while (!stopping && !failed && ollama.exitCode === null && ollama.signalCode === null && performance.now() < deadline) {
				if (await ollamaListening()) {
					listening = true;
					break;
				}
				await delay(150);
			}
			if (!listening && !stopping) {
				ollama.kill();
				process.stderr.write("[EasyLearn] 本机 Ollama 未就绪，Wiki 查询可回退到关键词检索。\n");
			}
		}
		if (!stopping) {
			app = spawn(process.execPath, [entry, ...(cli ? args.slice(1) : args)], { env, stdio: "inherit" });
			const [code] = await once(app, "exit");
			return code ?? (stopping === "SIGINT" ? 130 : stopping === "SIGTERM" ? 143 : 1);
		}
		return stopping === "SIGINT" ? 130 : 143;
	} finally {
		if (ollama?.pid && ollama.exitCode === null && ollama.signalCode === null) {
			const exited = once(ollama, "exit");
			ollama.kill();
			await exited;
		}
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", terminate);
	}
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		process.exitCode = await launch(process.argv.slice(2));
	} catch (error) {
		process.stderr.write(`[EasyLearn] ${error.message}\n`);
		process.exitCode = 1;
	}
}
