import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { PDFiumLibrary } from "@hyzyla/pdfium";
import katex from "katex";
import { Marked, type Tokens } from "marked";
import { CheatSheetError } from "./model.js";

export const papers = { A4: [210, 297], Letter: [215.9, 279.4], A3: [297, 420] } as const;
export type PrintSettings = {
	paper: keyof typeof papers;
	landscape: boolean;
	sheets: number;
	duplex: boolean;
	columns: number;
	font: "sans" | "serif";
};

const run = promisify(execFile);
export const pageLimit = (settings: PrintSettings) => settings.sheets * (settings.duplex ? 2 : 1);
export function paperSize(settings: PrintSettings): [number, number] {
	const [width, height] = papers[settings.paper];
	return settings.landscape ? [height, width] : [width, height];
}

let library: Promise<PDFiumLibrary> | undefined;
export async function pdfSizes(bytes: Uint8Array) {
	library ??= PDFiumLibrary.init().catch((error) => {
		library = undefined;
		throw error;
	});
	const document = await (await library).loadDocument(bytes);
	try {
		return Array.from(document.pages(), (page) => {
			const { originalWidth, originalHeight } = page.getOriginalSize();
			return { width: originalWidth, height: originalHeight };
		});
	} finally {
		document.destroy();
	}
}

export function checkPdf(sizes: Awaited<ReturnType<typeof pdfSizes>>, settings: PrintSettings) {
	const [width, height] = paperSize(settings).map((mm) => mm * 72 / 25.4);
	return sizes.length > 0 && sizes.length <= pageLimit(settings)
		&& sizes.every((page) => Math.abs(page.width - width) < 2 && Math.abs(page.height - height) < 2);
}

const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (char) => (
	{ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[char]!
));
const markdown = new Marked({ gfm: true });
const mathStart = /\$|\\(?:\(|\[)/;
export const hasPrintMath = (content: string) => mathStart.test(content);

function formulaError(source: string): never {
	const excerpt = source.trim().replace(/\s+/g, " ").slice(0, 72);
	throw new CheatSheetError(`公式无法排版，请在草稿中修改：${excerpt}`, "PRINT_MATH_INVALID");
}

function renderMath(token: Tokens.Generic) {
	const { text, display, raw } = token;
	if (!text.trim()) return formulaError(raw);
	try {
		// Chromium renders native MathML in the offline print document.
		return katex.renderToString(text, {
			displayMode: display, output: "mathml", strict: "error",
			trust: () => { throw new Error("External references are unavailable in print formulas"); },
		})
			.replace(/<annotation\b[^>]*>[\s\S]*?<\/annotation>/g, "");
	} catch {
		return formulaError(raw);
	}
}

markdown.use({ extensions: [
	{
		name: "displayMath", level: "block",
		tokenizer(src) {
			const match = /^(?:\$\$([\s\S]*?)\$\$|\\\[([\s\S]*?)\\\])[ \t]*(?:\n|$)/.exec(src);
			if (match) return { type: "displayMath", raw: match[0], text: match[1] ?? match[2], display: true };
		},
		renderer: renderMath,
	},
	{
		name: "inlineMath", level: "inline",
		start(src) { return src.search(mathStart); },
		tokenizer(src) {
			const opening = /^(\$\$?|\\(?:\(|\[))/.exec(src)?.[0];
			if (!opening) return;
			const rest = src.slice(opening.length);
			const match = (opening === "$" ? /^((?:\\[^\n]|[^\\$\n])*)\$/
				: opening === "$$" ? /^([\s\S]*?)\$\$/
				: opening === "\\(" ? /^([^\n]*?)\\\)/
				: /^([\s\S]*?)\\\]/).exec(rest);
			if (!match) return formulaError(src.split("\n", 1)[0]);
			return { type: "inlineMath", raw: opening + match[0], text: match[1], display: opening === "$$" || opening === "\\[" };
		},
		renderer: renderMath,
	},
] });
markdown.use({ renderer: {
	html: ({ text }) => escapeHtml(text),
	link: ({ tokens }) => markdown.Parser.parseInline(tokens),
	image: ({ text }) => escapeHtml(text),
} });

export function printHtml(content: string, settings: PrintSettings, size: number) {
	const [width, height] = paperSize(settings);
	const fonts = settings.font === "serif" ? '"Songti SC","Noto Serif CJK SC",serif' : '"PingFang SC","Noto Sans CJK SC",sans-serif';
	// Tighten vertical spacing on the smallest trial while leaving semantic
	// Markdown breaks, table cells, and formula text intact.
	const compact = size <= 9;
	const html = markdown.parse(content, { async: false });
	return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
@page { size: ${width}mm ${height}mm; margin: 9mm; }
body { margin: 0; font: ${size}pt/${compact ? 1.23 : 1.32} ${fonts}; overflow-wrap: anywhere; }
main { columns: ${settings.columns}; column-gap: 4mm; }
h1 { font-size: 1.5em; margin: 0 0 .6em; }
h2, h3 { font-size: 1.15em; margin: ${compact ? ".45em 0 .18em" : ".65em 0 .25em"}; break-after: avoid; }
p, ul, ol, pre, table { margin: 0 0 ${compact ? ".24em" : ".4em"}; }
ul, ol { padding-inline-start: 1.2em; }
table { width: 100%; table-layout: fixed; border-collapse: collapse; }
td, th { border: .5pt solid; padding: .12em .2em; }
tr { break-inside: avoid; }
math[display="block"] { break-inside: avoid; margin-block: .24em; }
pre { white-space: pre-wrap; }
</style><main>${html}</main></html>`;
}

export async function printPdf(chrome: string, content: string, settings: PrintSettings, size: number) {
	const html = printHtml(content, settings, size);
	const dir = await mkdtemp(resolve(tmpdir(), "inno-cheat-print-"));
	try {
		const input = resolve(dir, "sheet.html");
		const output = resolve(dir, "sheet.pdf");
		await writeFile(input, html, { mode: 0o600 });
		await run(chrome, [
			"--headless", "--no-first-run", "--disable-background-networking", "--no-pdf-header-footer",
			`--user-data-dir=${resolve(dir, "profile")}`, `--print-to-pdf=${output}`, pathToFileURL(input).href,
		], { timeout: 25_000, maxBuffer: 1024 * 1024 });
		return await readFile(output);
	} catch (error) {
		const timedOut = (error as { killed?: boolean }).killed;
		throw new CheatSheetError(timedOut ? "PDF 排版超时" : "Chrome 无法打印 PDF，请检查打印器配置",
			timedOut ? "PRINT_TIMEOUT" : "PRINT_FAILED", timedOut ? 504 : 502);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
