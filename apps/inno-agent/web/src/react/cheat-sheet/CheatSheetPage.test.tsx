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
}

const source = (name: string) => new File(["content"], name);

beforeEach(() => {
	window.history.replaceState({}, "", "/?page=cheat-sheet");
	vi.mocked(newSheet).mockResolvedValue({ id: "sheet-1" });
	vi.mocked(uploadSheetSource).mockImplementation(async (_id, file) => ({ file: `ref-${file.name}` }));
	vi.mocked(sheetAction).mockResolvedValue({
		files: ["保留.pdf"], requirements: "", paper: defaultPaper, layout: defaultLayout,
		revision: 1, limit: 2, working: false, gaps: ["部分页面无可读文本"], sourceCount: 0, messages: [],
	});
});

afterEach(() => {
	cleanup();
	vi.resetAllMocks();
});

describe("Cheat Sheet file selection", () => {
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

		await waitFor(() => expect(sheetAction).toHaveBeenCalledWith("sheet-1", "read", expect.objectContaining({
			files: ["ref-保留.pdf"],
		})));
		expect(uploadSheetSource).toHaveBeenCalledExactlyOnceWith("sheet-1", keep);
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

	it("discards the prepared record when a source is removed after reading", async () => {
		const keep = source("保留.pdf");
		selectFiles([keep, source("移除.pdf")]);
		fireEvent.click(screen.getByRole("button", { name: "生成 Cheat Sheet" }));
		await screen.findByRole("button", { name: "按已读资料生成" });

		fireEvent.click(screen.getByRole("button", { name: "移除 移除.pdf" }));
		expect(screen.queryByText("部分页面无可读文本")).toBeNull();
		vi.mocked(uploadSheetSource).mockClear();
		fireEvent.click(screen.getByRole("button", { name: "生成 Cheat Sheet" }));

		await waitFor(() => expect(sheetAction).toHaveBeenCalledTimes(2));
		expect(uploadSheetSource).toHaveBeenCalledExactlyOnceWith("sheet-1", keep);
		expect(sheetAction).toHaveBeenLastCalledWith("sheet-1", "read", expect.objectContaining({
			files: ["ref-保留.pdf"],
		}));
	});

	it("opens Markdown while generating and replaces the provisional text with the saved draft", async () => {
		const read: SheetRecord = {
			name: "复习", files: ["保留.pdf"], requirements: "", paper: defaultPaper, layout: defaultLayout,
			revision: 1, limit: 2, working: false, gaps: ["有一页未读到文字"], sourceCount: 1, messages: [],
		};
		let finish!: (saved: SheetRecord) => void;
		const generating = new Promise<SheetRecord>((resolve) => { finish = resolve; });
		vi.mocked(sheetAction).mockResolvedValueOnce(read).mockReturnValueOnce(generating);
		const extracting: SheetRecord = { ...read, revision: 2, working: true, generation: { phase: "excerpt", completed: 1, total: 2 } };
		vi.mocked(getSheet).mockResolvedValueOnce(extracting).mockResolvedValue({
			...extracting, generation: { phase: "draft", markdown: "## 正在生成的主题" },
		});
		selectFiles([source("保留.pdf")]);
		fireEvent.click(screen.getByRole("button", { name: "生成 Cheat Sheet" }));
		await screen.findByRole("heading", { name: "Markdown 预览" });
		expect(sheetAction).toHaveBeenCalledWith("sheet-1", "generate", { acceptGaps: true });
		expect(window.location.search).toContain("sheet=sheet-1");
		await screen.findByText("已摘录 1/2 批资料");
		await screen.findByText("## 正在生成的主题", undefined, { timeout: 2500 });
		expect(screen.queryByRole("button", { name: "确认内容，进入排版" })).toBeNull();
		finish({ ...read, revision: 3, draft: { version: "v1", markdown: "## 已保存的主题", blocked: false, clarification: "", conflicts: [
			{ title: "旋转方向", reason: "适用条件待确认", possible: { issue: "引文尚未核验", locations: ["课件原件第 1 页"], candidates: [] } },
		] } });
		await screen.findByText("## 已保存的主题");
		expect(screen.getByText("可能冲突 · 旋转方向")).toBeTruthy();
		expect(screen.queryByText("## 正在生成的主题")).toBeNull();
		expect(screen.getByRole<HTMLButtonElement>("button", { name: "确认内容，进入排版" }).disabled).toBe(false);
	});
});
