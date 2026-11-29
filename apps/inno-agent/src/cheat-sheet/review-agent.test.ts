import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { reviewTurn } from "./review-agent.js";
import type { CheatSheetWorkflow } from "./workflow.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...await importOriginal<typeof import("@earendil-works/pi-coding-agent")>(),
	createAgentSession: vi.fn(),
}));
vi.mock("./model.js", async (importOriginal) => ({
	...await importOriginal<typeof import("./model.js")>(),
	openContentModel: vi.fn(async () => ({ model: {}, runtime: {} })),
}));
vi.mock("./workflow.js", () => ({ worker: vi.fn(async () => undefined) }));

it("keeps long review turns open and reports its deadline if the SDK abort rejects the prompt", async () => {
	const dir = await mkdtemp(join(tmpdir(), "cheat-review-timeout-"));
	vi.useFakeTimers();
	try {
		let started!: () => void;
		const promptStarted = new Promise<void>((resolve) => { started = resolve; });
		let rejectPrompt!: (error: Error) => void;
		const prompt = vi.fn(() => new Promise<void>((_resolve, reject) => {
			rejectPrompt = reject;
			started();
		}));
		const unsubscribe = vi.fn();
		const session = {
			prompt,
			abort: vi.fn(async () => rejectPrompt(new Error("Aborted"))),
			subscribe: vi.fn(() => unsubscribe),
			messages: [],
			dispose: vi.fn(),
		};
		vi.mocked(createAgentSession).mockResolvedValue({ session } as unknown as Awaited<ReturnType<typeof createAgentSession>>);
		const result = expect(reviewTurn({
			dir, file: join(dir, "review.json"), configDir: dir, workflow: {} as CheatSheetWorkflow,
			config: { defaultProvider: "fixture", defaultModel: "fixture", providers: {} },
			input: "调整草稿", version: "v1", emit: vi.fn(),
		})).rejects.toMatchObject({ code: "REVIEW_TIMEOUT", status: 504 });
		await promptStarted;
		await vi.advanceTimersByTimeAsync(150_000);
		expect(session.abort).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(20 * 60_000 - 150_000);
		await result;
		expect(session.abort).toHaveBeenCalledOnce();
		expect(unsubscribe).toHaveBeenCalledOnce();
		expect(session.dispose).toHaveBeenCalledOnce();
	} finally {
		vi.useRealTimers();
		await rm(dir, { recursive: true, force: true });
	}
});
