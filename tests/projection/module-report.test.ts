import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { outlineLines } from "../../src/display/outline.ts";
import type { EffectiveDeclaration, Json, SuppliedToolResult } from "../../src/presentation.ts";
import { compileProjection } from "../../src/projection/index.ts";

const declaration: EffectiveDeclaration = { description: "Return a source module report.", input: { kind: "json", schema: {
	type: "object", required: ["path"], properties: {
		path: { type: "string", description: "Source file, e.g. src/app.ts." },
		maxRefsPerSymbol: { type: "number", description: "Cap on who-uses-this entries per symbol." },
	},
} } };
const projection = compileProjection(declaration);
const request = projection.request({ path: "src/math.ts" });
const theme = { bold: (text: string) => text } as Theme;

function reported(value: Json, suffix = "", isError = false): SuppliedToolResult {
	return { content: [{ kind: "text", text: JSON.stringify(value) + suffix }], isError };
}

test("module reports show symbols, references and unavailable analysis without transport data", () => {
	assert.equal(request.kind, "code.module-report");
	const original = reported({ available: true, staleness: "fresh", path: "src/math.ts", language: "jsts",
		summary: { symbols: 2, exports: 2 }, api: [
			{ name: "add", kind: "function", startLine: 3, endLine: 8, exported: true, signature: "(a: number)",
				usedBy: [{ file: "src/app.ts", line: 2 }], custom: "keep this" },
			{ name: "Calculator", kind: "class", startLine: 10, endLine: 17,
				members: [{ name: "calculate", kind: "method", startLine: 11, endLine: 16, signature: "(values: number[])" }] },
		], internal: [], callGraph: { available: false, reason: "stale", coverage: { complete: false } },
		provenance: { symbols: "syntax", callGraph: "none" } }, "\n\nproducer footer");
	const view = projection.result(original, request);
	const group = view.parts.find(part => part.kind === "code-outline");
	assert.ok(group?.kind === "code-outline");
	assert.equal(group.path, "src/math.ts");
	assert.equal(group.section, "API");
	const first = group.items[0];
	assert.ok(first?.kind === "symbol");
	assert.deepEqual(first.range, { firstLine1: 3, lastLine1: 8 });
	assert.equal(first.detail, "(a: number)");
	const klass = group.items[1];
	assert.ok(klass?.kind === "symbol" && klass.children[0]?.kind === "symbol");
	assert.deepEqual(klass.children[0].range, { firstLine1: 11, lastLine1: 16 });
	const rendered = outlineLines(group, 120, theme, "/home").join("\n");
	assert.match(rendered, /L3–8 function add\(a: number\)[\s\S]*Used by src\/app\.ts:2[\s\S]*L10–17 class Calculator[\s\S]*L11–16 method calculate/);
	assert.doesNotMatch(JSON.stringify(view.parts), /custom|keep this|provenance/);
	assert.ok(view.parts.some(part => part.kind === "notice" && part.text.includes("stale")));
	assert.ok(view.parts.some(part => part.kind === "text" && part.text === "\n\nproducer footer"));
});

test("incomplete, unavailable and unrecognized reports preserve their actual evidence", () => {
	const missing = projection.result(reported({ available: false, reason: "index not ready" }), request);
	assert.ok(missing.parts.some(p => p.kind === "notice" && p.text.includes("index not ready")));
	const output = reported({ available: false, staleness: "unavailable", path: "src/missing.ts", api: [], internal: [],
		semantic: { source: "none", references: false }, error: "source missing" }, "\nproducer failure", true);
	const view = projection.result(output, request);
	assert.ok(view.parts.some(part => part.kind === "notice" && part.text.includes("unavailable")));
	assert.ok(!view.parts.some(part => part.kind === "code-outline"));
	assert.ok(view.parts.some(part => part.kind === "notice" && part.text === "source missing"));
	assert.ok(view.parts.some(part => part.kind === "text" && part.text === "\nproducer failure"));
	const unrelated = reported({ path: "src/math.ts", api: "not a symbol list", warning: "unknown format" });
	assert.deepEqual(projection.result(unrelated, request).parts, [{ kind: "original-content" }]);
});

test("a missing module path or availability, and a broken range, do not hide valid symbols", () => {
	const view = projection.result(reported({ api: [
		{ name: "wrong", kind: "variable", startLine: 7, endLine: 2, warning: "line information incomplete" },
		{ unfamiliar: "raw record" }, { name: "another", members: "unknown children" },
	] }), request);
	const group = view.parts.find(part => part.kind === "code-outline");
	assert.ok(group?.kind === "code-outline");
	const first = group.items[0];
	assert.ok(first?.kind === "symbol");
	assert.deepEqual(first.range, { firstLine1: 7 });
	const rendered = outlineLines(group, 120, theme, "/home").join(" ");
	assert.match(rendered, /API.*L7.*wrong.*line information incomplete.*another/);
	assert.doesNotMatch(rendered, /undefined|raw record|unknown children|endLine/);
});
