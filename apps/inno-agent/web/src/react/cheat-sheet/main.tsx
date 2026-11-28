import { useEffect, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "../../i18n/index.js";
import "../../app.css";
import { Button, Checkbox, Input, Select, SelectContent, SelectOption, SelectTrigger, SelectValue, Textarea, TooltipProvider } from "../ui/index.js";
import PdfPreview from "../office/PdfPreview.js";
import "./sheet.css";
import { reconcileInputs, reconcileOmissions } from "./reconcile-record.js";

type Settings = { paper: string; landscape: boolean; sheets: number; duplex: boolean; columns: number; font: string };
type FileRef = { path: string; name: string; exam: boolean; kind: "workspace" | "upload" };
type State = {
	examIssue?: string;
	examReview?: { evidence: Array<{ field: string; where: string; quote: string }>; issue?: string; reviewSources?: Array<{ where: string; text: string }> };
	inputs: { course?: string; scope: string; selections: FileRef[]; settings: Settings };
	revision: number; gapsAccepted: boolean; busy?: string; error?: { message: string }; gaps: string[]; sourceCount: number; current: boolean;
	reviewed?: string; confirmed?: string; printOmissions: number[];
	candidates?: Array<{ i: number; title: string; detail: string; reason: string }>;
	draft?: { version: string; markdown: string; clarification: string;
		conflicts: Array<{ title: string; selected?: number; options?: Array<{ claim: string; condition: string; where?: string }> }>;
		topics: Array<{ title: string; detail: string }> };
	preview?: { version: string; valid: boolean; sizes: { width: number; height: number }[]; attempts: number[]; fontSize: number; settings: Settings; adjustments?: string[] };
};

const base = "/cheat-api";
async function api<T>(path: string, init?: RequestInit): Promise<T> {
	const response = await fetch(base + path, init);
	const data = await response.json();
	if (!response.ok) throw new Error(data.message ?? "请求失败");
	return data as T;
}

function Choice({ label, value, change, children }: { label: string; value: string; change: (v: string) => void; children: ReactNode }) {
	return <label>{label}<Select value={value} onValueChange={change}>
		<SelectTrigger aria-label={label}><SelectValue placeholder={label} /></SelectTrigger><SelectContent>{children}</SelectContent>
	</Select></label>;
}

function Sheet() {
	const [state, setState] = useState<State>();
	const latest = useRef<State | undefined>(undefined);
	const [inputs, setInputs] = useState<State["inputs"]>();
	const [files, setFiles] = useState<string[]>([]);
	const [picked, setPicked] = useState("");
	const [working, setWorking] = useState(false);
	const [error, setError] = useState("");
	const [instruction, setInstruction] = useState("");
	const [acceptGaps, setAcceptGaps] = useState(false);
	const [omissions, setOmissions] = useState<number[]>([]);
	const [dark, setDark] = useState(false);

	function sync(next: State, submitted = false) {
		const previous = latest.current;
		if (previous && next.revision < previous.revision) return;
		latest.current = next;
		setState(next);
		setInputs((local) => !submitted && local && previous
			? reconcileInputs(local, previous.inputs, next.inputs) : next.inputs);
		setOmissions((local) => !submitted && previous ? reconcileOmissions(local, previous, next) : next.printOmissions);
		setAcceptGaps((local) => !submitted && previous && local !== previous.gapsAccepted ? local : next.gapsAccepted);
	}

	useEffect(() => {
		void api<State>("/state").then((data) => sync(data)).catch((e: Error) => setError(e.message));
		void api<string[]>("/files").then(setFiles).catch((e: Error) => setError(e.message));
	}, []);
	useEffect(() => {
		if (!state?.busy && !working) return;
		let pending = false;
		const timer = window.setInterval(async () => {
			if (pending) return;
			pending = true;
			try { sync(await api<State>("/state")); }
			catch { /* Keep the last complete snapshot until the next poll. */ }
			finally { pending = false; }
		}, 600);
		return () => clearInterval(timer);
	}, [state?.busy, working]);
	useEffect(() => { document.documentElement.dataset.theme = dark ? "dark" : "light"; }, [dark]);

	async function run(fn: () => Promise<void>) {
		setWorking(true);
		setError("");
		try { await fn(); }
		catch (e) { setError((e as Error).message); }
		finally { setWorking(false); }
	}
	function act(action: string, data: object = {}) {
		return run(async () => {
			try {
				const next = await api<State>("/action", {
					method: "POST", headers: { "X-Cheat-Sheet": "1", "Content-Type": "application/json" },
					body: JSON.stringify({ action, ...data }),
				});
				sync(next, action === "read" || action === "layout");
				if (action === "revise") setInstruction("");
			} catch (e) {
				sync(await api<State>("/state"));
				throw e;
			}
		});
	}
	function include(file: FileRef) {
		setInputs((old) => old && { ...old, selections: [...old.selections, file] });
	}
	function upload(chosen: FileList | null, exam: boolean) {
		if (!chosen?.length) return;
		const selected = Array.from(chosen);
		void run(async () => {
			for (const file of selected) {
				const saved = await api<FileRef>(`/upload?name=${encodeURIComponent(file.name)}`, {
					method: "POST", headers: { "X-Cheat-Sheet": "1" }, body: file,
				});
				include({ ...saved, exam });
			}
		});
	}
	function settings(patch: Partial<Settings>) {
		setInputs((old) => old && { ...old, settings: { ...old.settings, ...patch } });
	}

	if (!state || !inputs) return <main className="sheet-shell" role="status">{error || "正在读取制作记录…"}</main>;
	const { draft, preview } = state;
	const busy = working || !!state.busy;
	const layoutDirty = JSON.stringify(inputs.settings) !== JSON.stringify(state.inputs.settings);
	const printingDirty = layoutDirty || JSON.stringify(omissions) !== JSON.stringify(state.printOmissions);
	const inputDirty = inputs.course !== state.inputs.course || inputs.scope !== state.inputs.scope
		|| JSON.stringify(inputs.selections) !== JSON.stringify(state.inputs.selections);
	const canLayout = !busy && !!draft && !draft.clarification && draft.conflicts.every(({ selected }) => selected !== undefined) && !state.examReview?.issue && !inputDirty;
	const pdf = preview && `${base}/pdf?version=${preview.version}`;
	const confirmed = preview && state.current && !printingDirty && !inputDirty && state.confirmed === preview.version;

	return <main className="sheet-shell">
		<header className="sheet-row"><h1>Cheat Sheet 制作</h1><Button onClick={() => setDark(!dark)}>{dark ? "浅色" : "深色"}</Button></header>
		{(busy || error || state.error) && <p role={error || state.error ? "alert" : "status"} className="sheet-status">
			{error || (busy ? ({ read: "正在读取课件…", model: "正在生成草稿…", print: "正在排版和验页…" }[state.busy ?? ""] ?? "正在处理…") : state.error?.message)}
		</p>}
		<div className="sheet-columns">
			<div className="sheet-stack">
				<section className="sheet-panel">
					<h2>课件与考试要求</h2>
					<fieldset disabled={busy}>
						<label>上传课件<Input type="file" accept=".pdf,.pptx,.docx" multiple onChange={(e) => upload(e.target.files, false)} /></label>
						{files.length > 0 && <div className="sheet-row">
							<Choice label="工作区文件" value={picked} change={setPicked}>{files.map((f) => <SelectOption key={f} value={f} label={f} />)}</Choice>
							<Button disabled={!picked || inputs.selections.some((f) => f.kind === "workspace" && f.path === picked)}
								onClick={() => include({ path: picked, name: picked, kind: "workspace", exam: false })}>加入课件</Button>
						</div>}
						<label>考试要求附件<Input type="file" accept=".pdf,.pptx,.docx" onChange={(e) => upload(e.target.files, true)} /></label>
						{inputs.selections.map((f, i) => <div className="sheet-row" key={f.kind + f.path}>
							<span>{f.name}{f.exam ? "（考试要求）" : ""}</span>
							<Button aria-label={`移除 ${f.name}`} onClick={() => setInputs({ ...inputs, selections: inputs.selections.filter((_, index) => index !== i) })}>移除</Button>
						</div>)}
						<label>课程（用于匹配学情与 Wiki）<Input value={inputs.course ?? ""} onChange={(e) => setInputs({ ...inputs, course: e.target.value })} /></label>
						<label>考试范围与限制<Textarea rows={3} value={inputs.scope} onChange={(e) => setInputs({ ...inputs, scope: e.target.value })} /></label>
						<Button disabled={busy || !inputs.selections.some((f) => !f.exam)} onClick={() => void act("read", inputs)}>读取课件</Button>
					</fieldset>
					{state.sourceCount > 0 && <p>可读资料位置 {state.sourceCount} 处</p>}
					{state.gaps.length > 0 && <><ul>{state.gaps.map((gap) => <li key={gap}>{gap}</li>)}</ul>
						<label><Checkbox checked={acceptGaps} onChange={(e) => setAcceptGaps(e.target.checked)} /> 使用已读资料继续</label></>}
					{!draft && <Button disabled={busy || inputDirty || !state.sourceCount || (!!state.gaps.length && !acceptGaps)}
						onClick={() => void act("generate", { acceptGaps })}>生成 Markdown</Button>}
				</section>
				<section className="sheet-panel">
					<h2>打印设置</h2>
					<fieldset disabled={busy}>
						<div className="sheet-row">
							<Choice label="纸型" value={inputs.settings.paper} change={(paper) => settings({ paper })}>
								{["A4", "A3", "Letter"].map((paper) => <SelectOption key={paper} value={paper} label={paper} />)}
							</Choice>
							<Choice label="方向" value={String(inputs.settings.landscape)} change={(v) => settings({ landscape: v === "true" })}>
								<SelectOption value="false" label="竖版" /><SelectOption value="true" label="横版" />
							</Choice>
							<Choice label="字体" value={inputs.settings.font} change={(font) => settings({ font })}>
								<SelectOption value="sans" label="黑体" /><SelectOption value="serif" label="宋体" />
							</Choice>
						</div>
						<div className="sheet-row">
							<label>最多纸张<Input type="number" min={1} max={20} value={inputs.settings.sheets} onChange={(e) => settings({ sheets: Number(e.target.value) })} /></label>
							<label>分栏<Input type="number" min={0} max={8} value={inputs.settings.columns} onChange={(e) => settings({ columns: Number(e.target.value) })} /></label>
							<label><Checkbox checked={inputs.settings.duplex} onChange={(e) => settings({ duplex: e.target.checked })} /> 允许双面</label>
						</div>
						<p>0 栏为自动选择。最多 {inputs.settings.sheets * (inputs.settings.duplex ? 2 : 1)} 页。</p>
					</fieldset>
				</section>
			</div>
			<div className="sheet-stack">
				{draft && <section className="sheet-panel">
					<h2>Markdown 草稿</h2>
					{state.examIssue && <p role="status">{state.examIssue}</p>}
					{state.examReview?.evidence.length ? <ul aria-label="考试打印依据">{state.examReview.evidence.map(({ field, where, quote }) =>
						<li key={field}>{where} · {quote}</li>)}</ul> : null}
					{state.examReview?.reviewSources?.map(({ where, text }, index) => <details key={index}>
						<summary>{where}</summary><pre className="sheet-markdown">{text}</pre>
					</details>)}
					<pre tabIndex={0} className="sheet-markdown">{draft.markdown}</pre>
					{draft.conflicts.map((conflict, index) => conflict.options && conflict.selected !== 2 && <fieldset key={index} disabled={busy || inputDirty}>
						<legend>{conflict.title}的课件口径</legend>
						{conflict.options.map((option, i) => <div className="sheet-row" key={i}>
							<span>{option.claim} · {option.condition} · {option.where}</span>
							<Button aria-pressed={conflict.selected === i}
								onClick={() => void act("chooseConflict", { version: draft.version, index, option: i })}>采用说法 {i + 1}</Button>
						</div>)}
					</fieldset>)}
					<label>改稿要求<Textarea rows={2} value={instruction} onChange={(e) => setInstruction(e.target.value)} /></label>
					<div className="sheet-row">
						<Button disabled={busy || inputDirty || !instruction.trim()} onClick={() => void act("revise", { version: draft.version, instruction })}>提交改稿</Button>
						<Button disabled={!canLayout} onClick={() => void act("layout", { version: draft.version, settings: inputs.settings, omissions })}>
							{state.reviewed === draft.version ? "重新排版" : "确认草稿并排版"}</Button>
					</div>
				</section>}
				{preview && <section className="sheet-panel">
					<h2>PDF {state.current && !printingDirty && !inputDirty ? "预览" : "旧版参考"}</h2>
					<p>{preview.sizes.length} 页 · {preview.fontSize} pt · {preview.valid ? "通过验页" : "未通过验页"}{preview.attempts.length > 1 && ` · 试排页数 ${preview.attempts.join(" → ")}`}</p>
					{preview.adjustments?.length ? <p>{preview.adjustments.join(" · ")}</p> : null}
					{!!state.candidates?.length && draft && <fieldset disabled={!canLayout}>
						<legend>打印版附加条目</legend>
						{state.candidates.map((candidate) => <div key={candidate.i}>
							<label>
								<Checkbox checked={omissions.includes(candidate.i)} onChange={(e) => {
									const next = e.target.checked ? [...omissions, candidate.i] : omissions.filter((i) => i !== candidate.i);
									void act("layout", { version: draft.version, settings: inputs.settings, omissions: next });
								}} />
								移出 {candidate.title} 的附加说明
							</label>
							<p>建议依据 · {candidate.reason}</p>
							<pre className="sheet-markdown">{candidate.detail}</pre>
						</div>)}
					</fieldset>}
					{layoutDirty && <Button disabled={busy} onClick={() => settings(preview.settings)}>恢复预览版式</Button>}
					<div className="sheet-pdf"><PdfPreview url={pdf!} name="Cheat Sheet" /></div>
					<div className="sheet-row">
						<Button disabled={busy || printingDirty || inputDirty || !state.current || !preview.valid || !!confirmed}
							onClick={() => void act("confirm", { version: preview.version })}>确认此 PDF</Button>
						{confirmed && <a href={pdf + "&download=1"}>下载确认版 PDF</a>}
					</div>
				</section>}
			</div>
		</div>
	</main>;
}

createRoot(document.getElementById("cheat-root")!).render(<TooltipProvider delayDuration={450} skipDelayDuration={250}><Sheet /></TooltipProvider>);
