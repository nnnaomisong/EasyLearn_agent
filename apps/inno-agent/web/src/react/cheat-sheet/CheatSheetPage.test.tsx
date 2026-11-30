import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultLayout, defaultPaper, sourceLimits } from "../../../../src/shared/cheat-sheet.js";
import { getSheet, newSheet, sheetAction, uploadSheetSource, type SheetRecord } from "../../api/cheat-sheet.js";
import CheatSheetPage from "./CheatSheetPage.js";

vi.mock("../../api/cheat-sheet.js", () => ({
	getSheet: vi.fn(), newSheet: vi.fn(), sheetAction: vi.fn(), sheetPdf: vi.fn(),
	streamSheetReview: vi.fn(), uploadSheetSource: vi.fn(),
}));
vi.mock("../chat/MessageBubble.js", () => ({ MessageBubble: () => null }));
vi.mock("../MarkdownArtifact.js", () => ({ MarkdownArtifact: ({ content }: { content: string }) => <div>{content}</div> }));

function selectFiles(files: File[]) {
	const { container } = render(<CheatSheetPage />);
	fireEvent.change(screen.getByLabelText("Cheat Sheet 名称"), { target: { value: "复习" } });
	fireEvent.change(container.querySelector("input[type=file]")!, { target: { files } });
	return container;
}

const source = (name: string) => new File(["content"], name);

function prepared(inputs: Parameters<typeof newSheet>[0], id = "sheet-1") {
	const { files, name, course, requirements, paperSize, sheetCount, printMode, orientation } = inputs;
	const record: SheetRecord = {
		name, course, requirements, paper: { paperSize, sheetCount, printMode }, layout: { ...defaultLayout, orientation },
		files: files.map(({ name }) => name), uploads: files.map((file, slot) => ({ ...file, slot, received: false })),
		revision: 1, limit: 2, sourceCount: 0, gaps: [], messages: [], working: false,
	};
	return { id, record };
}

beforeEach(() => {
	window.history.replaceState({}, "", "/?page=cheat-sheet");
	vi.mocked(newSheet).mockImplementation(async (inputs) => prepared(inputs));
	vi.mocked(uploadSheetSource).mockImplementation(async (_id, _slot, file) => ({ file: `ref-${file.name}` }));
	const unread: SheetRecord = {
		name: "复习", files: ["保留.pdf"], requirements: "", paper: defaultPaper, layout: defaultLayout,
		revision: 1, limit: 2, working: false, gaps: ["部分页面无可读文本"], sourceCount: 0, messages: [],
	};
	vi.mocked(sheetAction).mockResolvedValue(unread);
	vi.mocked(getSheet).mockResolvedValue(unread);
});

afterEach(() => {
	cleanup();
	vi.resetAllMocks();
});

describe("Cheat Sheet file selection", () => {
	it("submits the optional course and shows the evidence used in review", async () => {
		const read: SheetRecord = {
			name: "复习", course: "数据结构", files: ["保留.pdf"], requirements: "", paper: defaultPaper, layout: defaultLayout,
			revision: 1, limit: 2, working: false, gaps: [], sourceCount: 1, messages: [],
		};
		const saved: SheetRecord = { ...read, revision: 2, draft: {
			version: "v1", markdown: "## AVL 旋转", blocked: false, clarification: "", conflicts: [],
			learningTopics: ["AVL 旋转"], wikiReferences: [{ title: "AVL 旋转", locations: ["Wiki AVL"] }],
		} };
		vi.mocked(getSheet).mockResolvedValue(saved);
		selectFiles([source("保留.pdf")]);
		fireEvent.change(screen.getByPlaceholderText("例如：数据结构"), { target: { value: " 数据结构 " } });
		fireEvent.click(screen.getByRole("button", { name: "生成 Cheat Sheet" }));
		await screen.findByText("参考学情调整了以下主题的详略：AVL 旋转");
		expect(screen.getByText("Wiki 补充出处 · AVL 旋转 · Wiki AVL")).toBeTruthy();
		expect(newSheet).toHaveBeenCalledWith(expect.objectContaining({ course: "数据结构" }));
	});

	it("identifies the oversized file and submits only the remaining selection", async () => {
		const keep = source("保留.pdf");
		const oversized = source("过大.pdf");
		Object.defineProperty(oversized, "size", { value: sourceLimits.bytes + 1 });
		selectFiles([keep, oversized]);

		const submit = screen.getByRole<HTMLButtonElement>("button", { name: "生成 Cheat Sheet" });
		expect(screen.getByText(/文件超过 50 MiB/)).toBeTruthy();
		expect(screen.getByText(/符合 50 MiB 上限/)).toBeTruthy();
		expect(submit.disabled).toBe(true);

		fireEvent.click(screen.getByRole("button", { name: "移除 过大.pdf" }));
		expect(screen.queryByText("过大.pdf")).toBeNull();
		expect(screen.queryByText(/文件超过 50 MiB/)).toBeNull();
		expect(submit.disabled).toBe(false);
		fireEvent.click(submit);

		await waitFor(() => expect(newSheet).toHaveBeenCalledWith(expect.objectContaining({
			files: [{ name: keep.name, size: keep.size }],
		})));
		await waitFor(() => expect(uploadSheetSource).toHaveBeenCalledExactlyOnceWith("sheet-1", 0, keep));
	});

	it("disables generation after removing the last selected file", () => {
		selectFiles([source("保留.pdf")]);
		fireEvent.click(screen.getByRole("button", { name: "移除 保留.pdf" }));
		expect(screen.queryByRole("list", { name: "已选文件" })).toBeNull();
		expect(screen.getByRole<HTMLButtonElement>("button", { name: "生成 Cheat Sheet" }).disabled).toBe(true);
		expect(newSheet).not.toHaveBeenCalled();
	});

	it("allows thirty files, including one at the exact size limit", () => {
		const selected = Array.from({ length: 31 }, (_, index) => source(`资料 ${index + 1}.pdf`));
		Object.defineProperty(selected[0], "size", { value: 50 * 1024 ** 2 });
		selectFiles(selected);
		const submit = screen.getByRole<HTMLButtonElement>("button", { name: "生成 Cheat Sheet" });
		expect(submit.disabled).toBe(true);
		expect(screen.getByText(/已选择 31 份/)).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "移除 资料 31.pdf" }));
		expect(screen.getByText("50.00 MiB · 符合 50 MiB 上限")).toBeTruthy();
		expect(submit.disabled).toBe(false);
	});

	it("allows choosing new files after no readable material was found", async () => {
		const keep = source("保留.pdf");
		vi.mocked(newSheet).mockImplementationOnce(async (inputs) => prepared(inputs, "sheet-1"))
			.mockImplementationOnce(async (inputs) => prepared(inputs, "sheet-2"));
		const container = selectFiles([keep, source("无正文.pdf")]);
		fireEvent.click(screen.getByRole("button", { name: "生成 Cheat Sheet" }));
		await screen.findByText("部分页面无可读文本");

		fireEvent.change(container.querySelector("input[type=file]")!, { target: { files: [keep] } });
		expect(screen.queryByText("部分页面无可读文本")).toBeNull();
		vi.mocked(uploadSheetSource).mockClear();
		fireEvent.click(screen.getByRole("button", { name: "生成 Cheat Sheet" }));

		await waitFor(() => expect(uploadSheetSource).toHaveBeenCalledExactlyOnceWith("sheet-2", 0, keep));
		expect(newSheet).toHaveBeenLastCalledWith(expect.objectContaining({ files: [{ name: keep.name, size: keep.size }] }));
	});

	it("opens Markdown while generating and replaces the provisional text with the saved draft", async () => {
		const read: SheetRecord = {
			name: "复习", files: ["保留.pdf"], requirements: "", paper: defaultPaper, layout: defaultLayout,
			revision: 1, limit: 2, working: false, gaps: ["有一页未读到文字"], sourceCount: 1, messages: [],
		};
		const extracting: SheetRecord = { ...read, revision: 2, working: true, generation: { phase: "excerpt", completed: 1, total: 2 } };
		vi.mocked(getSheet).mockResolvedValueOnce(extracting).mockResolvedValueOnce(extracting).mockResolvedValue({
			...extracting, generation: { phase: "draft", markdown: "## 正在生成的主题" },
		});
		selectFiles([source("保留.pdf")]);
		fireEvent.click(screen.getByRole("button", { name: "生成 Cheat Sheet" }));
		await screen.findByRole("heading", { name: "Markdown 预览" });
		expect(uploadSheetSource).toHaveBeenCalledWith("sheet-1", 0, expect.objectContaining({ name: "保留.pdf" }));
		expect(window.location.search).toContain("sheet=sheet-1");
		await screen.findByText("已摘录 1/2 批资料");
		await screen.findByText("## 正在生成的主题", undefined, { timeout: 2500 });
		expect(screen.queryByRole("button", { name: "确认内容，进入排版" })).toBeNull();
		const drafted: SheetRecord = { ...read, revision: 3, working: true, phase: "print", draft: {
			version: "v1", markdown: "## 已保存的主题", blocked: false, clarification: "", conflicts: [
			{ title: "旋转方向", reason: "适用条件待确认", possible: { issue: "引文尚未核验", locations: ["课件原件第 1 页"], candidates: [] } },
		] } };
		vi.mocked(getSheet).mockResolvedValue(drafted);
		await screen.findByText("## 已保存的主题");
		expect(screen.getByText("Markdown 已保存，正在排版并验页…")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "导出 PDF" })).toBeNull();
		vi.mocked(getSheet).mockResolvedValue({ ...drafted, revision: 4, working: false, phase: undefined, confirmed: "p1",
			preview: { version: "p1", draftVersion: "v1", sizes: [{ width: 595, height: 842 }], valid: true } });
		await screen.findByRole("button", { name: "导出 PDF" });
		expect(screen.getByText("可能冲突 · 旋转方向")).toBeTruthy();
		expect(screen.queryByText("## 正在生成的主题")).toBeNull();
		expect(screen.queryByText(/课程待核验/)).toBeNull();
		expect(screen.getByRole<HTMLButtonElement>("button", { name: "排版与 PDF 预览" }).disabled).toBe(false);
		expect(sheetAction).not.toHaveBeenCalled();
	});

	it("opens the saved record before the upload response arrives", async () => {
		vi.mocked(uploadSheetSource).mockReturnValue(new Promise(() => {}));
		vi.mocked(getSheet).mockImplementation(async () => prepared(vi.mocked(newSheet).mock.calls[0][0]).record);
		selectFiles([source("一.pdf"), source("二.pdf")]);
		fireEvent.click(screen.getByRole("button", { name: "生成 Cheat Sheet" }));
		await screen.findByText("已上传 0/2 份");
		expect(window.location.search).toContain("sheet=sheet-1");
		expect(uploadSheetSource).toHaveBeenCalledTimes(1);
	});

	it("restores a partially uploaded record and sends only the file selected to resume", async () => {
		window.history.replaceState({}, "", "/?page=cheat-sheet&sheet=sheet-1");
		const second = source("二.pdf");
		const { record } = prepared({ ...defaultPaper, orientation: "portrait", name: "复习", course: "", requirements: "",
			files: [source("一.pdf"), second].map(({ name, size }) => ({ name, size })) });
		record.uploads![0].received = true;
		vi.mocked(getSheet).mockResolvedValue(record);
		const { container } = render(<CheatSheetPage />);
		await screen.findByText("已上传 1/2 份");
		expect(screen.queryByRole("button", { name: "补传 一.pdf" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "补传 二.pdf" }));
		const input = container.querySelector("input[type=file]")!;
		fireEvent.change(input, { target: { files: [source("其他.pdf")] } });
		expect(screen.getByRole("alert").textContent).toContain("请选择原文件 二.pdf");
		expect(uploadSheetSource).not.toHaveBeenCalled();
		vi.mocked(getSheet).mockResolvedValue({ ...record, revision: 2, uploads: undefined, working: true, phase: "read" });
		fireEvent.change(input, { target: { files: [second] } });
		await screen.findByText("正在读取资料…");
		expect(uploadSheetSource).toHaveBeenCalledExactlyOnceWith("sheet-1", 1, second);
		expect(newSheet).not.toHaveBeenCalled();
		expect(sheetAction).not.toHaveBeenCalled();
	});

	it("sends revised paper specifications with the current draft when retrying layout", async () => {
		window.history.replaceState({}, "", "/?page=cheat-sheet&sheet=sheet-1&sheetStage=layout");
		const record: SheetRecord = {
			name: "复习", files: ["课件.pdf"], requirements: "", paper: defaultPaper, layout: defaultLayout,
			revision: 2, limit: 2, working: false, gaps: [], sourceCount: 1, messages: [],
			draft: { version: "draft-1", markdown: "## 原稿", blocked: false, conflicts: [], clarification: "" },
		};
		vi.mocked(getSheet).mockResolvedValue(record);
		vi.mocked(sheetAction).mockResolvedValue({ ...record, revision: 3, paper: { ...defaultPaper, paperSize: "A3" } });
		render(<CheatSheetPage />);
		fireEvent.click(await screen.findByRole("radio", { name: "A3" }));
		fireEvent.click(screen.getByRole("button", { name: "更新预览" }));
		await waitFor(() => expect(sheetAction).toHaveBeenCalledExactlyOnceWith("sheet-1", "layout",
			{ ...defaultPaper, ...defaultLayout, paperSize: "A3", version: "draft-1" }));
	});
});
