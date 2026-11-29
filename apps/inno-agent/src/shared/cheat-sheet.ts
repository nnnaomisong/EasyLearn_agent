export const webPapers = { A4: [210, 297], A3: [297, 420], A5: [148, 210], B5: [176, 250] } as const;
export const sheetCounts = [1, 2, 3, 4] as const;
export const printModes = ["single", "double"] as const;
export const orientations = ["portrait", "landscape"] as const;
export const columnCounts = [1, 2, 3, 4, 5, 6, 7, 8] as const;
export const fontRange = { min: 6, max: 14, step: 0.5 } as const;
export const sourceLimits = { extensions: [".pdf", ".docx", ".pptx"], count: 30, bytes: 50 * 1024 ** 2, name: 180 } as const;
export const standaloneSourceLimits = { count: 12, bytes: 25 * 1024 ** 2 } as const;

export type Paper = {
	paperSize: keyof typeof webPapers;
	sheetCount: typeof sheetCounts[number];
	printMode: typeof printModes[number];
};
export type SheetLayout = {
	orientation: typeof orientations[number];
	columns: typeof columnCounts[number];
	fontSize: number;
};

export type SheetGeneration =
	| { phase: "excerpt"; completed: number; total: number }
	| { phase: "draft" | "check"; markdown: string };

export const defaultPaper: Paper = { paperSize: "A4", sheetCount: 1, printMode: "double" };
export const defaultLayout: SheetLayout = { orientation: "portrait", columns: 2, fontSize: 8 };
export const targetPages = (paper: Paper) => paper.sheetCount * (paper.printMode === "double" ? 2 : 1);
export const maxColumnsForWidth = (width: number) => Math.min(8, Math.floor((width - 14) / 34));

export function isPaper<T extends Partial<Paper>>(value: T): value is T & Paper {
	return typeof value.paperSize === "string" && Object.hasOwn(webPapers, value.paperSize)
		&& sheetCounts.includes(value.sheetCount!) && printModes.includes(value.printMode!);
}

export function isLayout<T extends Partial<SheetLayout>>(value: T): value is T & SheetLayout {
	const { fontSize } = value;
	return orientations.includes(value.orientation!) && columnCounts.includes(value.columns!)
		&& typeof fontSize === "number" && fontSize >= fontRange.min && fontSize <= fontRange.max
		&& Number.isInteger(fontSize / fontRange.step);
}
