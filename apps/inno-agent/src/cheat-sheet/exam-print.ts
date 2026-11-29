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
const printLanguage = /纸型|纸张|用纸|单面|双面|正反|(?:限|使用|用|可写在)\s*(?:正面|反面|背面)|横版|竖版|横向|纵向|打印|(?:\d+|[一二两三四五六七八九十]+)\s*张|(?:最多|限|不超过|不得超过|上限)\s*(?:为\s*)?(?:\d+|[一二两三四五六七八九十]+)\s*页|\b(?:[AB][0-9]+|letter|legal|paper|print(?:ing)?|sheets?|duplex|landscape|portrait|sided)\b|(?:at most|no more than|maximum)\s+.+\bpages?\b/i;
export const examQualification = /仅在|只在|仅限补考|仅补考|只有|除非|否则|如果|若|视情况|的情况下|(?:不得|禁止|不准)\s*[，,；;\n:]|\b(?:if|unless|except|only when|provided that|otherwise)\b/i;
const restrictsRule = (text: string) => examQualification.test(text) || /禁止|不得|不准|严禁/.test(text);
const noPrintLimits = /^(?:无(?:额外)?打印(?:限制|要求)|no printing restrictions)$/i;
const printHeading = /^打印(?:要求|限制)\s*[:：]$/;
const clauseText = (text: string) => text.replace(/^(?:[-*•]\s+|\d+[、)]\s*)/, "");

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
	let noLimits = false;
	for (const source of candidates) {
		// Keep neighbouring fragments in order, including across sentence breaks.
		// A heading can govern a list and a following sentence can limit its last rule.
		const fragments = source.text.split(/[。.!！？?]+/).flatMap((sentence) =>
			sentence.split(/[，,；;\r\n]+/).map((part) => ({ sentence, quote: part.trim() })).filter(({ quote }) => quote));
		const standaloneCondition = /^(?:仅在|只在|只有|仅限补考|仅补考|除非|否则|视情况|only when\b|unless\b|except\b|provided that\b|otherwise\b)/i;
		let restrictedHeading = false;
		for (const [index, { quote, sentence }] of fragments.entries()) {
			const rule = clauseRule(clauseText(quote));
			const next = fragments[index + 1]?.quote ?? "";
			const noRestrictions = noPrintLimits.test(quote);
			noLimits ||= noRestrictions;
			const describesPrinting = !!rule || printLanguage.test(quote);
			if (/[:：]$/.test(quote)) restrictedHeading = restrictsRule(quote);
			if (describesPrinting) {
				if (restrictedHeading || examQualification.test(sentence)
					|| /^(?:禁止|不得|不准|严禁)$/.test(fragments[index - 1]?.quote ?? "")
					|| standaloneCondition.test(next) || /^(?:如果|若|if\b).*(?:适用|生效|有效)/i.test(next)) {
					uncertain = true;
					continue;
				}
				if (rule) clauses.push({ source, quote, rule });
				else if (!noRestrictions && !(printHeading.test(quote) && (clauseRule(clauseText(next)) || noPrintLimits.test(next)))) uncertain = true;
			} else if (!/[:：]$/.test(quote) && !restrictsRule(quote)) restrictedHeading = false;
		}
	}
	if (noLimits && clauses.length) uncertain = true;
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
				&& typeof entry.quote === "string" && entry.quote.includes(clauseText(quote)) && source.text.includes(entry.quote)));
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
