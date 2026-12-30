import assert from "node:assert/strict";
import test from "node:test";
import type { Json, SuppliedToolResult } from "../../src/presentation.ts";
import { compileProjection } from "../../src/projection/index.ts";
import { rankedSearchLines } from "../../src/display/ranked-search.ts";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

const projection = compileProjection({ description: "Find files by identifier.", input: { kind: "json", schema: {
	type: "object", required: ["query"], properties: {
		query: { type: "string", description: "Identifier-ish query" },
		lang: { type: "string", description: "Restrict hits to one language" },
		paths: { type: "array", items: { type: "string" } },
		limit: { type: "number" },
	},
} } });
const request = projection.request({ query: "add", limit: 2 });

function sample() {
	const payload = { available: true, query: "add", coverage: { files: 4, truncated: true }, results: [
		{ file: "src/app.ts", score: 1.089231283737057, hits: 2, startLine: 1, endLine: 3,
			annotations: { fanIn: 0 }, suggestedNext: { tool: "module_report", path: "src/app.ts" } },
		{ file: "src/app.ts", score: 0.5, hits: 1, startLine: 6, endLine: 6, future: { kind: "extra" } },
	], futureCoverage: "retained" };
	const summary = ["Top 2 file(s) for \"add\":", "  1. src/app.ts (score 1.09, 2 hit(s), line 1)",
		"  2. src/app.ts (score 0.50, 1 hit(s), line 6)", "Index covers 4 files (capped — results may be incomplete)."].join("\n");
	const footer = "\n\nproducer footer";
	const result: SuppliedToolResult = { content: [{ kind: "text", text: `${summary}\n\n${JSON.stringify(payload)}${footer}` }],
		isError: false, details: { available: true, query: "add", count: 2, coverage: payload.coverage } };
	return { payload, result, footer };
}

test("ranked search shows matches, order, coverage and trailing output without machine annotations", () => {
	const { payload, result, footer } = sample();
	const view = projection.result(result, request);
	const part = view.parts[0];
	assert.equal(part?.kind, "ranked-files");
	if (part?.kind !== "ranked-files") return;
	assert.deepEqual(part.items.map(item => [item.path, item.score, item.hits, item.firstLine1, item.lastLine1]),
		payload.results.map(item => [item.file, item.score, item.hits, item.startLine, item.endLine]));
	assert.deepEqual(part.coverage, { files: 4, truncated: true });
	assert.deepEqual(view.parts[1], { kind: "text", text: footer });
	assert.equal(result.content[0]?.kind === "text" && result.content[0].text.includes(JSON.stringify(payload)), true);

	const lines = rankedSearchLines(part, 120, { bold: (value: string) => value } as Theme, "/home/user").join("\n");
	assert.match(lines, /src\/app\.ts.*L1–3.*score 1\.09/);
	assert.match(lines, /src\/app\.ts.*L6/);
	assert.match(lines, /results may be incomplete/);
	assert.doesNotMatch(lines, /suggestedNext|annotations|future/);
	const details = { ...(result.details as Record<string, Json>), warning: "incidental" };
	assert.deepEqual(projection.result({ ...result, details, structuredContent: { debug: true } }, request), view);
	assert.ok(rankedSearchLines(part, 24, { bold: (value: string) => value } as Theme, "/home/user")
		.every(line => visibleWidth(line) <= 24));
});

test("each reported file keeps its own facts when another field or channel is absent", () => {
	const { result, payload, footer } = sample();
	const original = result.content[0];
	assert.ok(original?.kind === "text");
	const hits = payload.results.map(hit => Object.entries(hit));
	for (const field of ["file", "hits", "score", "startLine", "endLine"]) {
		const partial = { results: [Object.fromEntries(hits[0]!.filter(([key]) => key !== field)), payload.results[1]] };
		const text = original.text.replace(JSON.stringify(payload), JSON.stringify(partial));
		const view = projection.result({ content: [{ kind: "text", text }, { kind: "text", text: "independent" }], isError: false }, request);
		const part = view.parts[0];
		assert.ok(part?.kind === "ranked-files", field);
		assert.equal(part.items[0]?.path, "src/app.ts");
		assert.equal(part.items[0]?.firstLine1, 1);
		if (field === "endLine") assert.equal(part.items[0]?.lastLine1, undefined);
		assert.equal(part.items[1]?.firstLine1, 6);
		assert.deepEqual(view.parts.slice(1), [{ kind: "text", text: footer }, { kind: "original-content", indexes: [1] }]);
	}
	const uneven = original.text.replace("2 hit(s), line 1", "line 1");
	const kept = projection.result({ content: [{ kind: "text", text: uneven }], isError: false }, request).parts;
	assert.ok(kept.some(p => p.kind === "ranked-files" && p.items.some(hit => hit.firstLine1 === 6)));
	assert.ok(kept.some(p => p.kind === "text" && p.text.includes("line 1") && !p.text.includes("annotations")));
	const text = JSON.stringify({ results: [{ file: "a.ts", hits: 0, debug: true }, {}, { file: "b.ts", startLine: 5 }] });
	const part = projection.result({ content: [{ kind: "text", text }], isError: false }, request).parts[0];
	assert.ok(part?.kind === "ranked-files");
	const shown = rankedSearchLines(part, 120, { bold: (s: string) => s } as Theme, "").join("\n");
	assert.match(shown, /1\. a\.ts \(0 hit\(s\)\)[\s\S]*3\. b\.ts \(L5\)/);
	assert.doesNotMatch(shown, /undefined|NaN|score|debug|Index covers|Top 2/);
});

test("ranked results without a text copy still show files and real zero values", () => {
	const report = { results: [{ file: "src/a.ts", score: 0, debug: true }] };
	const view = projection.result({ content: [], isError: false, structuredContent: report }, request);
	const part = view.parts.find(p => p.kind === "ranked-files");
	assert.ok(part);
	assert.deepEqual(part.items, [{ rank: 1, path: "src/a.ts", score: 0 }]);
});

test("search phrasing does not hide a usable payload or reveal annotations", () => {
	const { result, payload } = sample();
	const report = { ...payload, query: "ADD" };
	const text = "Best files for ADD:\nOnly local files included\n\n" + JSON.stringify(report, null, 2) + "\nfooter";
	const view = projection.result({ ...result, content: [{ kind: "text", text }] }, request);
	const part = view.parts.find(p => p.kind === "ranked-files");
	assert.equal(part?.query, "ADD");
	assert.equal(part?.items.length, 2);
	assert.ok(view.parts.some(p => p.kind === "text" && p.text.includes("Only local files included")));
	assert.ok(view.parts.some(p => p.kind === "text" && p.text.includes("footer")));
	assert.ok(!view.parts.some(p => p.kind === "original-content"));
	const empty = projection.result({ content: [], details: { results: [] }, isError: false }, request);
	assert.ok(empty.parts.some(p => p.kind === "text" && p.text.includes("No matches")));
});

test("a ranked search failure is not a successful lookup with zero matches", () => {
	for (const report of [{ results: [], available: false, reason: "index offline" },
		{ results: [], error: { message: "index offline" } }]) {
		const parts = projection.result({ content: [{ kind: "text", text: JSON.stringify(report) }], isError: false }, request).parts;
		assert.ok(parts.some(p => p.kind === "notice" && p.text.includes("index offline")));
		assert.ok(!parts.some(p => p.kind === "text" && p.text === "No matches"));
	}
	const failed = projection.result({ content: [], isError: true, details: { results: [] } }, request);
	assert.ok(!failed.parts.some(p => p.kind === "text" && p.text === "No matches"));
});

test("a shorter ranked payload does not consume a file found only in the text summary", () => {
	const { result, payload } = sample();
	const original = result.content[0];
	assert.ok(original?.kind === "text");
	const text = original.text.replace(JSON.stringify(payload), JSON.stringify({ results: [payload.results[0]] }));
	const parts = projection.result({ content: [{ kind: "text", text }], isError: false }, request).parts;
	assert.ok(parts.some(p => p.kind === "ranked-files" && p.items[0]?.firstLine1 === 1));
	assert.ok(parts.some(p => p.kind === "text" && p.text.includes("line 6") || p.kind === "ranked-files" && p.items.some(hit => hit.firstLine1 === 6)));
});

test("cut-off data stays readable, and reported hits keep the producer query", () => {
	const { result } = sample();
	const original = result.content[0];
	assert.ok(original?.kind === "text");
	const text = original.text.slice(0, original.text.indexOf("\n\n{") + 5);
	assert.deepEqual(projection.result({ ...result, content: [{ kind: "text", text }] }, request).parts, [{ kind: "original-content" }]);
	const other = projection.result(result, projection.request({ query: "other" }));
	assert.equal(other.parts.find(p => p.kind === "ranked-files")?.query, "add");
});
