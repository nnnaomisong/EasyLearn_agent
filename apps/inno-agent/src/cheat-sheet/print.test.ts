import { describe, expect, it } from "vitest";
import { checkPdf, pageLimit, printHtml } from "./print.js";
import { defaultSettings } from "./workflow.js";

describe("Cheat Sheet print", () => {
	const a4 = { width: 594.96, height: 841.92 };

	it("checks page count and every page's orientation and paper size", () => {
		expect(checkPdf([], defaultSettings)).toBe(false);
		expect(checkPdf([a4], defaultSettings)).toBe(true);
		expect(checkPdf([a4, a4], defaultSettings)).toBe(false);
		const duplex = { ...defaultSettings, duplex: true };
		expect(pageLimit(duplex)).toBe(2);
		expect(checkPdf([a4, a4], duplex)).toBe(true);
		expect(checkPdf([a4, { width: 612, height: 792 }], duplex)).toBe(false);
		expect(checkPdf([a4], { ...defaultSettings, landscape: true })).toBe(false);
		expect(checkPdf([{ width: a4.height, height: a4.width }], { ...defaultSettings, landscape: true })).toBe(true);
	});

	it("prints tables and text without following remote assets or executing Markdown HTML", () => {
		const html = printHtml(
			"## 公式\n\n| θ | sin θ |\n| - | - |\n| π/6 | 1/2 |\n\n<script>alert(1)</script>\n\n![image](https://example.org/x) [label](https://example.org/y)",
			{ ...defaultSettings, columns: 2 }, 9,
		);
		expect(html).toContain("columns: 2");
		expect(html).toContain("<table>");
		expect(html).toContain("π/6");
		expect(html).toContain("&lt;script&gt;");
		expect(html).toContain("label");
		expect(html).not.toContain("https://example.org");
		expect(html).not.toContain("<script>");
	});

	it("renders inline, display, and table formulas as printable MathML", () => {
		const html = printHtml([
			"中文 $x^2+y_1=1$，价格为 \\$5。",
			String.raw`$$\frac{x_1}{\sqrt{y}}$$`,
			"| 中文 | 公式 |\n|---|---|\n" + String.raw`| 面积 | \(\pi r^2\) |`,
		].join("\n\n"), { ...defaultSettings, columns: 2 }, 11);
		expect(html.match(/<math\b/g)).toHaveLength(3);
		expect(html).toContain("<msup>");
		expect(html).toContain("<msub>");
		expect(html).toContain("<mfrac>");
		expect(html).toContain("<msqrt>");
		expect(html).toContain("价格为 $5");
		expect(html).not.toContain(String.raw`\frac`);
		expect(html).not.toContain("$x^2");
	});

	it.each(["未闭合 $x^2", String.raw`$$\frac{1}{}+\badcommand$$`, "$$ \n未闭合"])
		("rejects an unprintable formula in %s", (content) => {
			expect(() => printHtml(content, defaultSettings, 11)).toThrow("公式无法排版");
		});

	it("marks malformed Web formulas as literal text while keeping the rest printable", () => {
		const html = printHtml(["正常公式 $x^2$。", String.raw`$$\badcommand{1}$$`, "未闭合 $x<2", "后续正文"].join("\n\n"),
			defaultSettings, 11, { annotateInvalidMath: true });
		expect(html).toContain("<msup>");
		expect(html.match(/公式待核对/g)).toHaveLength(2);
		expect(html).toContain(String.raw`$$\badcommand{1}$$`);
		expect(html).toContain("$x&lt;2");
		expect(html).toContain("后续正文");
	});
});
