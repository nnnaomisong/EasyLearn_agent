import type { PrintSettings } from "./print.js";

export type ExamPrint = { paper?: PrintSettings["paper"]; landscape?: boolean; maxSheets?: number; singleSided?: boolean };
export type ExamEvidence = { field: keyof ExamPrint; source: string; quote: string };
type Source = { id: string; where: string; text: string };
export type ExamReview = {
	limits: ExamPrint;
	evidence: Array<ExamEvidence & { where: string }>;
	issue?: string;
	reviewSources?: Array<{ where: string; text: string }>;
};

const fields = ["paper", "landscape", "maxSheets", "singleSided"] as const;

function clauseRule(clause: string): ExamPrint | undefined {
	const paper = /^(?:纸型\s*[:：]\s*|必须使用\s*|paper\s*:\s*)(a4|a3|letter)$/i.exec(clause)?.[1]?.toLowerCase();
	if (paper) return { paper: paper === "letter" ? "Letter" : paper === "a4" ? "A4" : "A3" };
	const sheets = /^(?:最多\s*(\d+)\s*张|maximum\s+(\d+)\s+sheets?)$/i.exec(clause);
	if (sheets) {
		const maxSheets = Number(sheets[1] ?? sheets[2]);
		if (Number.isSafeInteger(maxSheets) && maxSheets > 0) return { maxSheets };
	}
	if (/^(?:(?:仅限|必须)?单面(?:打印)?|single[- ]sided only)$/i.test(clause)) return { singleSided: true };
	if (/^(?:允许双面(?:打印)?|double[- ]sided allowed)$/i.test(clause)) return { singleSided: false };
	if (/^(?:横向打印|横版打印|landscape only)$/i.test(clause)) return { landscape: true };
	if (/^(?:纵向打印|竖版打印|portrait only)$/i.test(clause)) return { landscape: false };
}

// Inspect complete clauses independently of the model. Substring matches can turn
// a prohibition into permission, and a model may omit an entire applicable field.
export function reviewExam(output: unknown, candidates: Source[], incomplete: boolean, legacy = false): ExamReview {
	const raw = output as { examPrint?: ExamPrint; examEvidence?: ExamEvidence[]; examIssue?: string } | undefined;
	const limits: ExamPrint = {};
	const evidence: ExamReview["evidence"] = [];
	const clauses: Array<{ source: Source; quote: string; rule: ExamPrint }> = [];
	let uncertain = incomplete;
	for (const source of candidates) {
		for (const fragment of source.text.split(/[，,；;。.!！\n]/)) {
			const quote = fragment.trim();
			if (!quote) continue;
			const rule = clauseRule(quote);
			if (rule) clauses.push({ source, quote, rule });
			else if (!/^(?:无(?:额外)?打印(?:限制|要求)|no printing restrictions)$/i.test(quote)
				&& /纸型|纸张|单面|双面|横版|竖版|横向|纵向|打印|\d+\s*张|\b(?:A[34]|letter|paper|print(?:ing)?|sheets?|duplex|landscape|portrait|sided)\b/i.test(quote)) uncertain = true;
		}
	}
	const proposed = raw?.examPrint;
	if (proposed !== undefined && (!proposed || typeof proposed !== "object" || Array.isArray(proposed)
		|| Object.keys(proposed).some((field) => !fields.includes(field as typeof fields[number])))) uncertain = true;
	for (const field of fields) {
		const matching = clauses.filter(({ rule }) => rule[field] !== undefined);
		const value = proposed?.[field];
		const first = matching[0];
		if (!first) {
			if (value !== undefined) uncertain = true;
			continue;
		}
		const cite = legacy ? first : matching.find(({ source, quote }) => Array.isArray(raw?.examEvidence)
			&& raw.examEvidence.some((entry) => entry?.field === field && entry.source === source.id
				&& typeof entry.quote === "string" && entry.quote.includes(quote) && source.text.includes(entry.quote)));
		if (!cite || value !== first.rule[field] || matching.some(({ rule }) => rule[field] !== first.rule[field])) {
			uncertain = true;
			continue;
		}
		Object.assign(limits, { [field]: value });
		evidence.push({ field, source: cite.source.id, quote: cite.quote, where: cite.source.where });
	}
	const issue = uncertain ? "无法核验考试打印限制，请核对考试范围或补传附件后重新读取课件"
		: typeof raw?.examIssue === "string" ? raw.examIssue.trim() : "";
	return { limits, evidence, issue: issue || undefined,
		reviewSources: issue ? candidates.filter(({ text }) => text.trim()).map(({ where, text }) => ({ where, text })) : undefined };
}
