import { describe, expect, it } from "vitest";
import { defaultLayout, defaultPaper, isLayout, isPaper, targetPages, webPapers, type Paper } from "./cheat-sheet.js";

describe("Web Cheat Sheet print contract", () => {
	it.each([[1, "double", 2], [4, "double", 8], [2, "single", 2], [2, "double", 4]] as const)(
		"maps %i %s sheets to %i pages", (sheetCount, printMode, pages) => {
			expect(targetPages({ ...defaultPaper, sheetCount, printMode })).toBe(pages);
		},
	);

	it("only accepts the declared papers and discrete settings", () => {
		expect(webPapers.B5).toEqual([176, 250]);
		expect(isPaper(defaultPaper)).toBe(true);
		for (const change of [{ paperSize: "Letter" }, { sheetCount: 0 }, { sheetCount: 5 }, { sheetCount: 1.5 }, { printMode: "invalid" }]) {
			expect(isPaper({ ...defaultPaper, ...change } as Paper)).toBe(false);
		}
		expect(isLayout(defaultLayout)).toBe(true);
		for (const invalid of [{ orientation: "invalid" as never }, { columns: 0 as never }, { columns: 9 as never },
			{ columns: 1.5 as never }, { fontSize: 5.5 }, { fontSize: 14.5 }, { fontSize: 8.2 }]) {
			expect(isLayout({ ...defaultLayout, ...invalid })).toBe(false);
		}
	});
});
