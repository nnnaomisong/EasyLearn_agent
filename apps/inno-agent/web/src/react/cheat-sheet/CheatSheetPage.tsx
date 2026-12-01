import { lazy, Suspense, useEffect, useRef, useState } from "react";
import {
	columnCounts, defaultLayout, defaultPaper, fontRange, maxColumnsForWidth, orientations, printModes,
	sheetCounts, sourceLimits, targetPages, webPapers, type Paper, type SheetLayout,
} from "../../../../src/shared/cheat-sheet.js";
import {
	getSheet, newSheet, sheetAction, sheetPdf, streamSheetReview, uploadSheetSource, type SheetRecord,
} from "../../api/cheat-sheet.js";
import { NAVIGATION_HISTORY_CHANGE_EVENT, syncNavigationHistory } from "../../stores/navigation-history.js";
import { MessageBubble } from "../chat/MessageBubble.js";
import { MarkdownArtifact } from "../MarkdownArtifact.js";
import { downloadBlob } from "../markdown/shared.js";
import { Button, Input, SegmentedControl, Spinner, Textarea } from "../ui/index.js";
import "./workbench.css";

const PdfPreview = lazy(() => import("../office/PdfPreview.js"));
const paperNames = Object.keys(webPapers) as Paper["paperSize"][];
const maxSourceMiB = sourceLimits.bytes / 1024 ** 2;
const errorText = (error: unknown) => error instanceof Error ? error.message : "操作失败，请重试";
const summary = (paper: Paper) =>
	`${paper.paperSize} · ${paper.sheetCount} 张 · ${paper.printMode === "double" ? "双面" : "单面"} · 目标最多 ${targetPages(paper)} 页`;

function sourceError(file: File) {
	if (file.size > sourceLimits.bytes) return `文件超过 ${maxSourceMiB} MiB`;
	if (!file.size) return "文件为空";
	if (file.name.length > sourceLimits.name) return `文件名不能超过 ${sourceLimits.name} 个字符`;
	if (!sourceLimits.extensions.some((ext) => file.name.toLowerCase().endsWith(ext))) return "仅支持 PDF、DOCX 或 PPTX";
	return "";
}

function sourceSize(bytes: number) {
	if (bytes < 1024) return `${bytes} B`;
	return bytes < 1024 ** 2
		? `${(bytes / 1024).toFixed(1)} KiB`
		: `${(bytes / 1024 ** 2).toFixed(2)} MiB`;
}

function locationState() {
	const query = new URLSearchParams(window.location.search);
	return { id: query.get("sheet"), stage: query.get("sheetStage") === "layout" ? "layout" : "review" };
}

function openStage(id?: string, stage: "review" | "layout" = "review") {
	const url = new URL(window.location.href);
	if (id) {
		url.searchParams.set("sheet", id);
		url.searchParams.set("sheetStage", stage);
	} else {
		url.searchParams.delete("sheet");
		url.searchParams.delete("sheetStage");
	}
	syncNavigationHistory(url, "push");
}

function Notice({ children }: { children?: string }) {
	return children ? <p role="alert" className="text-sm text-[var(--inno-danger)]">{children}</p> : null;
}

type PreparedSheet = { id: string; record: SheetRecord };

async function runSheetRequest(id: string, run: () => Promise<SheetRecord>) {
	try {
		return { record: await run() };
	} catch (failure) {
		const record = await getSheet(id).catch(() => undefined);
		return { record, error: errorText(failure) };
	}
}

type PendingSheet = PreparedSheet & { result: ReturnType<typeof runSheetRequest> };

function PaperControls({ paper, onChange }: { paper: Paper; onChange: (paper: Paper) => void }) {
	return <>
		<div className="grid gap-2 text-sm">
			<span>纸张类型</span>
			<SegmentedControl ariaLabel="纸张类型" value={paper.paperSize} items={paperNames.map((value) => ({ value, label: value }))}
				onValueChange={(paperSize) => onChange({ ...paper, paperSize })} />
		</div>
		<div className="grid gap-2 text-sm">
			<span>纸张张数</span>
			<SegmentedControl ariaLabel="纸张张数" value={String(paper.sheetCount)} items={sheetCounts.map((n) => ({ value: String(n), label: `${n} 张` }))}
				onValueChange={(value) => onChange({ ...paper, sheetCount: Number(value) as Paper["sheetCount"] })} />
		</div>
		<div className="grid gap-2 text-sm">
			<span>打印方式</span>
			<SegmentedControl ariaLabel="打印方式" value={paper.printMode}
				items={printModes.map((value) => ({ value, label: value === "single" ? "单面" : "双面" }))}
				onValueChange={(printMode) => onChange({ ...paper, printMode })} />
			<p className="text-[var(--inno-text-muted)]">{summary(paper)}</p>
		</div>
	</>;
}

function CreateSheet({ initial, onPrepared }: { initial?: PreparedSheet; onPrepared: (prepared: PreparedSheet, files: File[]) => void }) {
	const [name, setName] = useState(initial?.record.name ?? "");
	const [course, setCourse] = useState(initial?.record.course ?? "");
	const [paper, setPaper] = useState<Paper>(initial?.record.paper ?? defaultPaper);
	const [orientation, setOrientation] = useState(initial?.record.layout.orientation ?? defaultLayout.orientation);
	const [files, setFiles] = useState<File[]>([]);
	const [requirements, setRequirements] = useState(initial?.record.requirements ?? "");
	const [ready, setReady] = useState(initial);
	const [working, setWorking] = useState(false);
	const [error, setError] = useState(initial?.record.error ?? "");
	const fileInput = useRef<HTMLInputElement>(null);
	const active = useRef(true);
	useEffect(() => {
		active.current = true;
		return () => { active.current = false; };
	}, []);
	const selected = files.map((file) => ({ file, error: sourceError(file) }));
	const tooManyFiles = files.length > sourceLimits.count;
	const invalidSelection = tooManyFiles || selected.some(({ error }) => Boolean(error));
	const hasFiles = files.length > 0 || Boolean(ready?.record.files.length);
	const busy = Boolean(working) || Boolean(initial?.record.working);

	async function generate() {
		if (busy || invalidSelection) return;
		setError("");
		try {
			if (!name.trim() || !files.length) throw new Error("请输入名称并选择至少一份资料");
			setWorking(true);
			const prepared = await newSheet({ ...paper, name: name.trim(), course: course.trim(), orientation, requirements,
				files: files.map(({ name, size }) => ({ name, size })) });
			if (active.current) onPrepared(prepared, files);
		} catch (failure) {
			setError(errorText(failure));
		} finally {
			setWorking(false);
		}
	}

	return (
		<form className="sheet-create" onSubmit={(event) => { event.preventDefault(); void generate(); }}>
			<fieldset className="grid gap-5" disabled={busy}>
				<label className="grid gap-2 text-sm">Cheat Sheet 名称
					<Input required maxLength={120} placeholder="请输入 Cheat Sheet 名称" value={name} onChange={(event) => { setName(event.target.value); setReady(undefined); }} />
				</label>
				<div className="grid gap-2 text-sm">
					<label htmlFor="sheet-course">课程（选填）</label>
					<Input id="sheet-course" maxLength={120} placeholder="例如：数据结构" value={course} aria-describedby="sheet-course-hint"
						onChange={(event) => { setCourse(event.target.value); setReady(undefined); }} />
					<p id="sheet-course-hint" className="text-[var(--inno-text-muted)]">留空时按课件考点自动匹配。填写课程可限定学情和 Wiki 的匹配范围。</p>
				</div>
				<div className="grid gap-2 text-sm">
					<span>文件</span>
					<input ref={fileInput} type="file" multiple accept={sourceLimits.extensions.join(",")} hidden
						onChange={(event) => {
							const selected = Array.from(event.target.files ?? []);
							if (selected.length) { setFiles(selected); setReady(undefined); setError(""); }
							event.target.value = "";
						}} />
					<div><Button variant="secondary" onClick={() => fileInput.current?.click()}>选择文件</Button></div>
					<p className="text-[var(--inno-text-muted)]">最多 {sourceLimits.count} 份 PDF、DOCX 或 PPTX，单份不超过 {maxSourceMiB} MiB。</p>
					{tooManyFiles && <Notice>{`已选择 ${files.length} 份，请移除多余的文件。`}</Notice>}
					{selected.length > 0 ? (
						<ul aria-label="已选文件" className="max-h-80 divide-y divide-[var(--inno-border)] overflow-auto">
							{selected.map(({ file, error }, index) => (
								<li key={`${file.name}-${index}`} className="flex items-start justify-between gap-3 py-1">
									<div className="min-w-0 break-all py-1">
										<p>{file.name}</p>
										<p className={error ? "text-[var(--inno-danger)]" : "text-[var(--inno-text-muted)]"}>
											{sourceSize(file.size)} · {error || `符合 ${maxSourceMiB} MiB 上限`}
										</p>
									</div>
									<Button variant="ghost" size="xs" className="shrink-0" aria-label={`移除 ${file.name}`}
										onClick={() => {
											setFiles((current) => current.filter((_, position) => position !== index));
											// A prepared record includes sources from the previous selection.
											// Re-read the remaining sources before generating.
											setReady(undefined);
											setError("");
										}}>移除</Button>
								</li>
							))}
						</ul>
					) : ready?.record.files.length ? (
						<p className="break-words text-[var(--inno-text-muted)]">{ready.record.files.join("、")}</p>
					) : null}
				</div>
				<PaperControls paper={paper} onChange={(value) => { setPaper(value); setReady(undefined); }} />
				<div className="grid gap-2 text-sm">
					<span>纸张方向</span>
					<SegmentedControl ariaLabel="纸张方向" value={orientation}
						items={orientations.map((value) => ({ value, label: value === "portrait" ? "纵向" : "横向" }))}
						onValueChange={(value) => { setOrientation(value); setReady(undefined); }} />
				</div>
				<label className="grid gap-2 text-sm">其他要求（选填）
					<Textarea rows={4} maxLength={12000} placeholder="请输入其他生成要求" value={requirements}
						onChange={(event) => { setRequirements(event.target.value); setReady(undefined); }} />
				</label>
				{Boolean(ready?.record.gaps.length) && <ul className="list-disc space-y-1 pl-5 text-sm text-[var(--inno-warning)]">
					{ready?.record.gaps.map((gap, index) => <li key={index}>{gap}</li>)}
				</ul>}
				<div>
					<Button variant="primary" type="submit" disabled={!hasFiles || invalidSelection || (Boolean(ready) && !ready?.record.sourceCount)}>
						生成 Cheat Sheet
					</Button>
				</div>
			</fieldset>
			{working && <p role="status" className="flex items-center gap-2 text-sm"><Spinner size={16} />正在准备上传…</p>}
			<Notice>{error}</Notice>
		</form>
	);
}

type RecordProps = { id: string; record: SheetRecord; onRecord: (record: SheetRecord) => void };

function DownloadPdf({ id, name, version, disabled }: { id: string; name?: string; version?: string; disabled: boolean }) {
	const [running, setRunning] = useState(false);
	const [error, setError] = useState("");

	async function download() {
		if (!version || running) return;
		setRunning(true);
		setError("");
		try {
			const response = await fetch(sheetPdf(id, version, true));
			if (!response.ok) throw new Error((await response.json()).error || "PDF 导出失败");
			const url = URL.createObjectURL(await response.blob());
			const anchor = document.createElement("a");
			anchor.href = url;
			anchor.download = `${name || "cheat-sheet"}.pdf`;
			anchor.click();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
		} catch (failure) { setError(errorText(failure)); }
		finally { setRunning(false); }
	}

	return <div>
		<Button variant="primary" disabled={disabled || running || !version} onClick={() => void download()}>导出 PDF</Button>
		<Notice>{error}</Notice>
	</div>;
}

function ReviewSheet({ id, record, onRecord }: RecordProps) {
	const [input, setInput] = useState("");
	const [pending, setPending] = useState("");
	const [streamed, setStreamed] = useState("");
	const [status, setStatus] = useState("");
	const [error, setError] = useState("");
	const [running, setRunning] = useState(false);
	const stream = useRef<AbortController | null>(null);
	const newest = useRef<HTMLDivElement>(null);
	useEffect(() => () => stream.current?.abort(), []);
	useEffect(() => {
		// Chromium can return a Promise here. React treats an effect's return
		// value as a cleanup function, so keep the scroll call inside the block.
		newest.current?.scrollIntoView?.({ block: "nearest" });
	}, [record.messages.length, pending, streamed]);
	const draft = record.draft!;
	const busy = running || record.working;

	async function turn() {
		const request = input.trim();
		if (!request || busy || stream.current) return;
		const controller = new AbortController();
		stream.current = controller;
		setRunning(true);
		setPending(request);
		setInput("");
		setStreamed("");
		setError("");
		setStatus("Agent 正在处理…");
		let saved = false;
		let completed = false;
		try {
			for await (const event of streamSheetReview(id, request, draft.version, controller.signal)) {
				if (event.type === "text") setStreamed((previous) => previous + event.delta);
				if (event.type === "saved") {
					saved = true;
					try { onRecord(await getSheet(id, controller.signal)); setStatus("新版 Markdown 已保存"); }
					catch { setStatus("新版已保存，正在同步…"); }
				}
				if (event.type === "done") completed = true;
				if (event.type === "error") throw new Error(event.error);
			}
			if (!controller.signal.aborted && !completed) throw new Error("连接中断，正在重新读取制作记录");
			if (!saved) setStatus("本轮没有保存新的 Markdown");
		} catch (failure) {
			if (!controller.signal.aborted) {
				setError(errorText(failure));
				setStatus(saved ? "新版 Markdown 已保存" : "");
				if (!saved) setInput(request);
			}
		} finally {
			if (!controller.signal.aborted) {
				try { onRecord(await getSheet(id, controller.signal)); }
				catch (failure) { setError(errorText(failure)); }
				setPending("");
				setRunning(false);
			}
			stream.current = null;
		}
	}

	async function choose(index: number, option: number | "omit" | "reopen") {
		setRunning(true);
		setError("");
		try { onRecord(await sheetAction(id, "conflict", { version: draft.version, index, option })); }
		catch (failure) { setError(errorText(failure)); }
		finally { setRunning(false); }
	}

	return (
		<section className="sheet-stage">
			<header className="sheet-header">
				<div><h2 className="break-words font-medium">{record.name}</h2><p className="text-sm text-[var(--inno-text-muted)]">{summary(record.paper)}</p></div>
				<div className="flex flex-wrap gap-2">
					<Button variant="secondary" onClick={() => openStage()}>新建</Button>
					<Button variant="secondary" disabled={busy} onClick={() => openStage(id, "layout")}>排版与 PDF 预览</Button>
					{record.confirmed && <DownloadPdf id={id} name={record.name} version={record.confirmed} disabled={busy} />}
				</div>
			</header>
			<div className="sheet-review">
				<section className="sheet-chat">
					<h3 className="sheet-panel-title">EasyLearn Agent</h3>
					<div className="sheet-thread">
						{record.messages.map((message, index) => <MessageBubble key={message.entryId ?? index} message={message} showActions={false} animateEntry={false} />)}
						{pending && <MessageBubble message={{ role: "user", content: pending, timestamp: Date.now() }} showActions={false} animateEntry={false} />}
						{pending && streamed && <MarkdownArtifact content={streamed} streaming />}
						<div ref={newest} />
					</div>
					<form className="grid gap-2 p-3" onSubmit={(event) => { event.preventDefault(); void turn(); }}>
						<Notice>{error}</Notice>
						<Textarea aria-label="修改要求" placeholder="例如：补充公式的适用条件，压缩重复的例子" rows={3} maxLength={4000} value={input}
							disabled={busy} onChange={(event) => setInput(event.target.value)} />
						<div><Button variant="primary" type="submit" disabled={busy || !input.trim()}>发送</Button></div>
					</form>
				</section>
				<section className="sheet-markdown">
					<header className="sheet-panel-title flex flex-wrap justify-between gap-2">
						<h3>Markdown 预览</h3>
						<Button size="sm" variant="secondary" onClick={() => downloadBlob(
							`${record.name || "cheat-sheet"}.md`, new Blob([draft.markdown], { type: "text/markdown;charset=utf-8" }),
						)}>下载 Markdown</Button>
						<span role="status" className="text-[var(--inno-text-muted)]">{record.phase === "print" ? "Markdown 已保存，正在排版并验页…"
							: status || (busy ? "正在更新…" : "已保存")}</span>
					</header>
					<div className="sheet-content">
						<Notice>{record.error}</Notice>
						{(Boolean(draft.learningTopics?.length) || Boolean(draft.wikiReferences?.length)) && (
							<div className="mb-4 space-y-1 text-sm text-[var(--inno-text-muted)]">
								{Boolean(draft.learningTopics?.length) && <p>参考学情调整了以下主题的详略：{draft.learningTopics?.join("、")}</p>}
								{draft.wikiReferences?.map(({ title, locations }, index) => <p key={index}>Wiki 补充出处 · {title} · {locations.join("、")}</p>)}
							</div>
						)}
						{draft.conflicts.map((conflict, index) => <div className="mb-4 space-y-2 text-sm" key={index}>
							<strong>{conflict.possible ? "可能冲突 · " : ""}{conflict.title}</strong>
							<p>{conflict.reason}</p>
							{conflict.possible && <>
								<p className="text-[var(--inno-warning)]">{conflict.possible.issue}</p>
								{conflict.possible.locations.length > 0 && <p className="text-[var(--inno-text-muted)]">相关出处：{conflict.possible.locations.join("、")}</p>}
								{conflict.possible.candidates.map(({ claim, condition, where }, candidateIndex) => <p key={candidateIndex}>
									待核对说法：{[claim, condition, where].filter(Boolean).join(" · ")}
								</p>)}
								{conflict.selected === "omit" ? <div className="flex flex-wrap items-center gap-2">
									<span className="text-[var(--inno-text-muted)]">已暂不纳入</span>
									<Button size="sm" variant="secondary" disabled={busy} onClick={() => void choose(index, "reopen")}>恢复待核对</Button>
								</div> : conflict.selected === undefined && <div className="flex flex-wrap gap-2">
									<Button size="sm" variant="secondary" disabled={busy} onClick={() => setInput(`请核对「${conflict.title}」的两方原文出处和适用条件。`)}>请 Agent 核对</Button>
									<Button size="sm" variant="secondary" disabled={busy} onClick={() => void choose(index, "omit")}>暂不纳入</Button>
								</div>}
							</>}
							{conflict.options?.map((option, optionIndex) => <div className="space-y-1" key={optionIndex}>
								<p>{option.claim}（{option.condition}，{option.where}）</p>
								<blockquote>{option.quote}</blockquote>
								<Button size="sm" variant="secondary" disabled={busy || conflict.selected === "omit" || conflict.selected === optionIndex}
									onClick={() => void choose(index, optionIndex)}>{conflict.selected === optionIndex ? "已采用" : "采用此口径"}</Button>
							</div>)}
						</div>)}
						<MarkdownArtifact content={draft.markdown} singleDollarMath />
					</div>
				</section>
			</div>
		</section>
	);
}

function LayoutSheet({ id, record, onRecord, layout, setLayout }: RecordProps & {
	layout: SheetLayout; setLayout: (layout: SheetLayout) => void;
}) {
	const [running, setRunning] = useState(false);
	const [error, setError] = useState("");
	const [paperOverride, setPaperOverride] = useState<Paper>();
	const paper = paperOverride ?? record.paper;
	const draft = record.draft!;
	const limit = record.limit;
	const [width, height] = webPapers[paper.paperSize];
	const maxColumns = maxColumnsForWidth(layout.orientation === "portrait" ? width : height);
	const sameLayout = layout.orientation === record.layout.orientation && layout.columns === record.layout.columns
		&& layout.fontSize === record.layout.fontSize && paper.paperSize === record.paper.paperSize
		&& paper.sheetCount === record.paper.sheetCount && paper.printMode === record.paper.printMode;
	const preview = sameLayout ? record.preview : undefined;
	const extra = (preview?.sizes.length ?? 0) - limit;
	const busy = running || record.working;

	async function updatePreview() {
		if (busy || draft.blocked || layout.columns > maxColumns) return;
		setRunning(true);
		setError("");
		try {
			const fresh = await sheetAction(id, "layout", { ...paper, ...layout, version: draft.version });
			onRecord(fresh);
			setLayout(fresh.layout);
			setPaperOverride(undefined);
		}
		catch (failure) { setError(errorText(failure)); }
		finally { setRunning(false); }
	}

	return (
		<section className="sheet-stage">
			<header className="sheet-header">
				<div className="flex flex-wrap items-center gap-3">
					<Button variant="secondary" onClick={() => openStage(id)}>返回内容审阅</Button>
					<h2 className="break-words font-medium">{record.name} · 排版预览</h2>
				</div>
				{preview?.valid && preview.version === record.confirmed
					&& <DownloadPdf id={id} name={record.name} version={preview.version} disabled={busy} />}
			</header>
			<div className="sheet-layout">
				<fieldset className="sheet-controls" disabled={busy}>
					<PaperControls paper={paper} onChange={setPaperOverride} />
					<div className="grid gap-2 text-sm">
						<span>纸张方向</span>
						<SegmentedControl ariaLabel="纸张方向" value={layout.orientation}
							items={orientations.map((value) => ({ value, label: value === "portrait" ? "纵向" : "横向" }))}
							onValueChange={(orientation) => setLayout({ ...layout, orientation })} />
					</div>
					<div className="grid gap-2 text-sm">
						<span>列数</span>
						<SegmentedControl ariaLabel="列数" value={String(layout.columns)}
							items={columnCounts.map((n) => ({ value: String(n), label: n, disabled: n > maxColumns }))}
							onValueChange={(value) => setLayout({ ...layout, columns: Number(value) as SheetLayout["columns"] })} />
						{maxColumns < 8 && <p className="text-[var(--inno-text-muted)]">当前纸型和方向最多 {maxColumns} 列</p>}
					</div>
					<div className="grid gap-2 text-sm">
						<span>字体大小</span>
						<div className="flex items-center gap-3">
							<Button variant="secondary" aria-label="减小字号" disabled={layout.fontSize <= fontRange.min}
								onClick={() => setLayout({ ...layout, fontSize: layout.fontSize - fontRange.step })}>−</Button>
							<output>{layout.fontSize} pt</output>
							<Button variant="secondary" aria-label="增大字号" disabled={layout.fontSize >= fontRange.max}
								onClick={() => setLayout({ ...layout, fontSize: layout.fontSize + fontRange.step })}>+</Button>
						</div>
					</div>
					<Button variant="primary" disabled={draft.blocked || layout.columns > maxColumns} onClick={() => void updatePreview()}>更新预览</Button>
					{busy && <p role="status" className="flex items-center gap-2 text-sm"><Spinner size={16} />正在处理…</p>}
					{preview && <p role="status" className={extra > 0 ? "text-sm text-[var(--inno-warning)]" : "text-sm"}>
						实际 {preview.sizes.length} 页 · 目标最多 {limit} 页{extra > 0 ? ` · 超出 ${extra} 页` : ""}
					</p>}
					{preview?.staleLayout && <p className="text-sm text-[var(--inno-text-muted)]">当前显示上一次排版的预览。</p>}
					<Notice>{error || record.error || (draft.blocked ? "请返回审阅并处理当前草稿" : "")}</Notice>
				</fieldset>
				<div className="sheet-proof">
					{preview && <Suspense fallback={<Spinner size={18} />}>
						<PdfPreview key={preview.version} url={sheetPdf(id, preview.version)} name={record.name ?? "Cheat Sheet"} />
					</Suspense>}
					{!preview && !busy && <p className="p-6 text-sm text-[var(--inno-text-muted)]">点击「更新预览」生成当前设置的 PDF。</p>}
				</div>
			</div>
		</section>
	);
}

function GeneratingSheet({ record, running, error, onRetry }: {
	record: SheetRecord; running: boolean; error: string; onRetry: () => void;
}) {
	const progress = record.generation;
	const markdown = progress && progress.phase !== "excerpt" ? progress.markdown : "";
	const status = record.phase === "read" ? "正在读取资料…"
		: progress?.phase === "excerpt" ? `已摘录 ${progress.completed}/${progress.total} 批资料`
		: progress?.phase === "check" ? "正在核对出处并保存…" : "正在生成 Markdown 初稿…";
	return <section className="sheet-stage">
		<header className="sheet-header">
			<div><h2 className="break-words font-medium">{record.name}</h2><p className="text-sm text-[var(--inno-text-muted)]">{summary(record.paper)}</p></div>
			<div className="flex flex-wrap gap-2">
				<Button variant="secondary" onClick={() => openStage()}>新建</Button>
				{!running && <Button variant="primary" onClick={onRetry}>{record.gaps.length ? "按已读资料生成" : "重试生成"}</Button>}
			</div>
		</header>
		<section className="sheet-markdown flex-1">
			<header className="sheet-panel-title flex flex-wrap justify-between gap-2">
				<h3>Markdown 预览</h3>
				<span role="status" className="flex items-center gap-2 text-[var(--inno-text-muted)]">
					{running ? <><Spinner size={16} />{status}</> : "初稿待生成"}
				</span>
			</header>
			<div className="sheet-content">
				<Notice>{error}</Notice>
				{!running && record.gaps.length > 0 && <ul className="list-disc space-y-1 pl-5 text-sm text-[var(--inno-warning)]">
					{record.gaps.map((gap, index) => <li key={index}>{gap}</li>)}
				</ul>}
				{running && markdown && <>
					<p className="mb-3 text-sm text-[var(--inno-text-muted)]">生成中的预览，出处核对后会保存初稿。</p>
					<MarkdownArtifact content={markdown} streaming singleDollarMath />
				</>}
			</div>
		</section>
	</section>;
}

function UploadingSheet({ record, uploads, running, error, onUpload, onContinue }: {
	record: SheetRecord; uploads: NonNullable<SheetRecord["uploads"]>; running: boolean; error: string;
	onUpload: (slot: number, file: File) => void; onContinue: () => void;
}) {
	const [selectionError, setSelectionError] = useState("");
	const input = useRef<HTMLInputElement>(null);
	const selectedSlot = useRef<number>(undefined);
	const count = uploads.filter(({ received }) => received).length;

	return <section className="sheet-stage">
		<header className="sheet-header">
			<div><h2 className="break-words font-medium">{record.name}</h2><p className="text-sm text-[var(--inno-text-muted)]">{summary(record.paper)}</p></div>
			<Button variant="secondary" onClick={() => openStage()}>新建</Button>
		</header>
		<div className="sheet-create">
			<p role="status">{running && <Spinner size={16} />} 已上传 {count}/{uploads.length} 份</p>
			<input ref={input} type="file" accept={sourceLimits.extensions.join(",")} hidden onChange={(event) => {
				const file = event.target.files?.[0];
				event.target.value = "";
				const slot = uploads.find(({ slot }) => slot === selectedSlot.current);
				if (!file || !slot || running) return;
				if (file.name !== slot.name || file.size !== slot.size) {
					setSelectionError(`请选择原文件 ${slot.name}（${sourceSize(slot.size)}）`);
				} else {
					setSelectionError("");
					onUpload(slot.slot, file);
				}
			}} />
			<ul aria-label="上传文件" className="divide-y divide-[var(--inno-border)]">
				{uploads.map(({ slot, name, size, received }) => <li key={slot} className="flex items-center justify-between gap-3 py-2">
					<div className="min-w-0 break-all">
						<p>{name}</p>
						<p className="text-sm text-[var(--inno-text-muted)]">{sourceSize(size)} · {received ? "已上传" : "待上传"}</p>
					</div>
					{!received && <Button variant="secondary" size="xs" className="shrink-0" disabled={running}
						aria-label={`补传 ${name}`} onClick={() => { selectedSlot.current = slot; input.current?.click(); }}>补传</Button>}
				</li>)}
			</ul>
			{!running && count === uploads.length && <Button variant="primary" onClick={onContinue}>继续生成</Button>}
			<Notice>{selectionError || error}</Notice>
		</div>
	</section>;
}

function SavedSheet({ id, stage, initial, onPrepared }: {
	id: string; stage: string; initial?: PendingSheet; onPrepared: (prepared: PreparedSheet, files: File[]) => void;
}) {
	const [record, setRecord] = useState<SheetRecord | undefined>(initial?.record);
	const [request, setRequest] = useState<PendingSheet["result"] | undefined>(initial?.result);
	const [generationError, setGenerationError] = useState("");
	const [selectedLayout, setSelectedLayout] = useState<SheetLayout>();
	const [error, setError] = useState("");
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		const controller = new AbortController();
		async function load() {
			try {
				const fresh = await getSheet(id, controller.signal);
				if (controller.signal.aborted) return;
				receive(fresh);
			} catch (failure) {
				if (!controller.signal.aborted) setError(errorText(failure));
			}
		}
		void load();
		return () => controller.abort();
	}, [id, attempt]);

	useEffect(() => {
		if (!request) return;
		let active = true;
		void request.then((result) => {
			if (!active) return;
			if (result.record) receive(result.record);
			if (result.error) setGenerationError(result.error);
			setRequest(undefined);
		});
		return () => { active = false; };
	}, [request]);

	const generating = Boolean(request) || Boolean(record?.working);
	useEffect(() => {
		if (!generating) return;
		const controller = new AbortController();
		const retry = setInterval(() => {
			void getSheet(id, controller.signal).then((fresh) => {
				if (!controller.signal.aborted) receive(fresh);
			}).catch(() => { /* Keep retrying the authoritative record after reconnection. */ });
		}, 1000);
		return () => { controller.abort(); clearInterval(retry); };
	}, [id, generating]);

	function receive(fresh: SheetRecord) {
		setRecord((previous) => {
			if (previous && previous.revision > fresh.revision) return previous;
			const previousUploads = previous?.uploads;
			if (previous?.revision === fresh.revision && previousUploads && fresh.uploads) {
				// Polls can arrive out of order. A completed file stays completed in this upload plan.
				return { ...fresh, uploads: fresh.uploads.map((file, i) => ({
					...file, received: file.received || previousUploads[i].received,
				})) };
			}
			return fresh;
		});
	}

	function run(operation: () => Promise<SheetRecord>) {
		setGenerationError("");
		setRequest(runSheetRequest(id, operation));
	}

	function retryGeneration() {
		run(() => sheetAction(id, "generate", {}));
	}

	if (error && !record) return <div className="space-y-3 p-5"><Notice>{error}</Notice>
		<Button variant="secondary" onClick={() => { setError(""); setAttempt(attempt + 1); }}>重试</Button>{" "}
		<Button variant="secondary" onClick={() => openStage()}>新建</Button></div>;
	if (!record) return <div className="p-5" role="status"><Spinner size={18} />正在读取制作记录…</div>;
	if (record.uploads) return <UploadingSheet record={record} uploads={record.uploads} running={generating}
		error={generationError || record.error || ""} onContinue={retryGeneration} onUpload={(slot, file) => run(async () => {
			await uploadSheetSource(id, slot, file);
			return getSheet(id);
		})} />;
	if (!record.draft) {
		if (!record.sourceCount && !generating && record.phase !== "read" && record.gaps.length > 0) {
			return <CreateSheet initial={{ id, record }} onPrepared={onPrepared} />;
		}
		return <GeneratingSheet record={record} running={generating} error={generationError || (generating ? "" : record.error ?? "")}
			onRetry={retryGeneration} />;
	}
	return stage === "layout"
		? <LayoutSheet id={id} record={record} onRecord={receive}
			layout={selectedLayout ?? record.layout} setLayout={setSelectedLayout} />
		: <ReviewSheet id={id} record={record} onRecord={receive} />;
}

export default function CheatSheetPage() {
	const [location, setLocation] = useState(locationState);
	const [pending, setPending] = useState<PendingSheet>();
	useEffect(() => {
		const update = () => setLocation(locationState());
		window.addEventListener("popstate", update);
		window.addEventListener(NAVIGATION_HISTORY_CHANGE_EVENT, update);
		return () => {
			window.removeEventListener("popstate", update);
			window.removeEventListener(NAVIGATION_HISTORY_CHANGE_EVENT, update);
		};
	}, []);
	function prepare({ id, record }: PreparedSheet, files: File[]) {
		setPending({ id, record, result: runSheetRequest(id, async () => {
			for (const [slot, file] of files.entries()) await uploadSheetSource(id, slot, file);
			return getSheet(id);
		}) });
		openStage(id);
	}
	return location.id ? <SavedSheet key={location.id} id={location.id} stage={location.stage}
		initial={pending?.id === location.id ? pending : undefined} onPrepared={prepare} /> : <CreateSheet onPrepared={prepare} />;
}
