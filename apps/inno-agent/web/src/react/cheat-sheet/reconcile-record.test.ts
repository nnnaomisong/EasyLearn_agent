import { describe, expect, it } from "vitest";
import { reconcileInputs, reconcileOmissions } from "./reconcile-record.js";

describe("reconciling a refreshed Cheat Sheet page", () => {
	const inputs = { scope: "AVL", settings: { font: "sans", columns: 2 } };
	const previous = { inputs, revision: 3, draft: { version: "a" }, printOmissions: [], gapsAccepted: false };
	const next = { ...previous, revision: 4, inputs: { ...inputs, settings: { ...inputs.settings, font: "serif" } }, printOmissions: [0] };

	it("adopts saved format while preserving unrelated local changes", () => {
		expect(reconcileInputs(inputs, inputs, next.inputs)).toEqual(next.inputs);
		const edited = { scope: "Local scope", settings: { ...inputs.settings, columns: 3 } };
		expect(reconcileInputs(edited, inputs, next.inputs)).toEqual({ scope: "Local scope", settings: { font: "serif", columns: 3 } });
	});

	it("adopts remote omissions and discards local indices on a new draft only", () => {
		expect(reconcileOmissions([], previous, next)).toEqual([0]);
		expect(reconcileOmissions([1], previous, next)).toEqual([1]);
		expect(reconcileOmissions([1], previous, { ...next, draft: { version: "b" } })).toEqual([0]);
	});
});
