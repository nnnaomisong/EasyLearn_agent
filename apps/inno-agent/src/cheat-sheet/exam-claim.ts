const examQualification = /仅在|只在|仅限补考|仅补考|只有|除非|否则|如果|若|视情况|的情况下|(?:不得|禁止|不准)\s*[，,；;\n:]|\b(?:if|unless|except|only when|provided that|otherwise)\b/i;

export function verifiedExamClaim(
	option: { source: string; quote: string; claim: string; condition: string },
	sources: ReadonlyArray<{ id: string; text: string }>,
) {
	const source = sources.find(({ id }) => id.startsWith("E") && id === option.source);
	if (!source || typeof option.quote !== "string" || typeof option.claim !== "string"
		|| typeof option.condition !== "string" || !source.text.includes(option.quote)) return false;
	const cleanQuote = (text: string) => text.trim().replace(/[。！？.!?]$/, "").trimEnd();
	const quote = cleanQuote(option.quote);
	const statements = source.text.match(/[^。！？.!?]+[。！？.!?]?/g)?.filter((text) => cleanQuote(text)) ?? [];
	// Require the positive assertion and its condition from the original text.
	// A period after the assertion does not make a following qualification optional.
	return statements.some((sentence, index) => {
		const statement = cleanQuote(sentence);
		const asserted = /^(?:考试(?:中|时)?(?:明确)?(?:步骤为|规定(?:为)?|采用|使用|要求采用|要求使用)|(?:本次)?考试(?:口径|步骤)\s*[:：])\s*(.+)$/.exec(statement)?.[1];
		const [claim, inline, extra] = asserted?.split(/[，,；;]/).map((part) => part.trim()) ?? [];
		if (!claim || claim !== option.claim.trim() || extra || examQualification.test(claim)
			|| /不|禁|勿|无须|无需/.test(claim)) return false;
		const previous = cleanQuote(statements[index - 1] ?? "");
		const following = cleanQuote(statements[index + 1] ?? "");
		if (examQualification.test(previous) || /(?:禁止|不得|不准).*[：:]$/.test(previous)) return false;
		const nextCondition = examQualification.test(following) ? following : undefined;
		if (inline && nextCondition) return false;
		const condition = inline ?? nextCondition;
		if (!condition) return statement === quote;
		const complete = nextCondition ? cleanQuote(sentence + statements[index + 1]) : statement;
		return quote === complete && /^(?:仅|只)在[^，,；;\n]+时适用$/.test(condition) && option.condition.trim() === condition;
	});
}
