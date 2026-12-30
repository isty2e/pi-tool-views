import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { locationLines } from "../../src/display/locations.ts";
import { locationText } from "../../src/display/text.ts";
import type { EffectiveDeclaration, Json, SuppliedToolResult } from "../../src/presentation.ts";
import { compileProjection } from "../../src/projection/index.ts";

const declaration: EffectiveDeclaration = { description: "Navigate source code.", input: { kind: "json", schema: {
	type: "object", required: ["operation"], properties: {
		operation: { type: "string", description: "LSP operation to perform." },
		path: { type: "string", description: "Target file path." },
		line: { type: "number", description: "1-based line number." },
	},
} } };
const projection = compileProjection(declaration);
const request = projection.request({ operation: "references", path: "/workspace/a.ts", line: 3 });

function reported(value: Json, suffix = "", isError = false): SuppliedToolResult {
	return { content: [{ kind: "text", text: JSON.stringify(value) + suffix }], isError };
}

const rawA = { uri: "file:///workspace/a.ts", range: { start: { line: 2, character: 16 }, end: { line: 2, character: 19 } } };
const a = { uri: "file:///workspace/a.ts", filePath: "/workspace/a.ts", range: { start: { line: 3, character: 17 }, end: { line: 3, character: 20 } } };
const rawB = { uri: "file:///workspace/b.ts", range: { start: { line: 0, character: 9 }, end: { line: 0, character: 12 } } };
const b = { uri: "file:///workspace/b.ts", filePath: "/workspace/b.ts", range: { start: { line: 1, character: 10 }, end: { line: 1, character: 13 } } };

test("navigation results normalize corroborated one-based UTF-16 ranges without losing order or duplicates", () => {
	assert.equal(request.kind, "code.navigation");
	const root = { operation: "references", ok: true, status: "success", filePath: "/workspace/a.ts", resultCount: 3,
		result: [rawA, rawB, rawA], locations: [{ ...a, debug: false }, { ...b, range: { ...b.range, internalId: 382 } }, a], metadata: { operation: "references", supported: true, resultCount: 3,
			searchReads: [{ file: "/workspace/a.ts", startLine: 3, endLine: 3 }] } };
	const output = reported(root, "\nproducer footer");
	const view = projection.result(output, request);
	const positions = view.parts.flatMap(part => part.kind === "locations" ? part.items : []);
	assert.equal(positions.length, 3);
	assert.deepEqual(positions[0], { target: { kind: "file", path: "/workspace/a.ts" }, line: 3, character: 17,
		indexBase: 1, characterUnit: "utf16", endExclusive: { line: 3, character: 20 } });
	assert.deepEqual(positions[2], positions[0]);
	assert.equal(positions[1]?.target.kind === "file" && positions[1].target.path, "/workspace/b.ts");
	assert.equal(locationText(positions[0]!), "/workspace/a.ts:3:17–3:20 (UTF-16 columns; end exclusive)");
	const displayed = locationLines(positions, 100, { bold: (text: string) => text } as Theme, "/home").join("\n");
	assert.match(displayed, /\/workspace\/a\.ts \(UTF-16 columns; end exclusive\)[\s\S]*L3:17–3:20[\s\S]*\/workspace\/b\.ts[\s\S]*L1:10–1:13[\s\S]*\/workspace\/a\.ts/);
	assert.doesNotMatch(JSON.stringify(view.parts), /internalId|searchReads|debug/);
	assert.ok(view.parts.some(part => part.kind === "text" && part.text === "\nproducer footer"));
	assert.equal(output.content[0]?.kind === "text" && output.content[0].text, JSON.stringify(root) + "\nproducer footer");
});

test("location lists do not need a second copy, complete coordinates, or operation echo", () => {
	const view = projection.result(reported({ locations: [a, { filePath: "b.ts", range: { start: { line: 4 } } }, { filePath: "c.ts" }],
		notes: ["index may be incomplete"] }), request);
	const positions = view.parts.flatMap(part => part.kind === "locations" ? part.items : []);
	assert.deepEqual(positions.map(position => position.line), [3, 4]);
	assert.equal(positions[1]?.endExclusive, undefined);
	assert.equal(positions[1]?.character, undefined);
	assert.ok(view.parts.some(part => part.kind === "text" && part.text === "c.ts"));
	assert.ok(view.parts.some(part => part.kind === "notice" && part.text === "index may be incomplete"));
});

test("a path alone does not displace a location, and an unavailable server gives a reason", () => {
	const view = projection.result(reported({ locations: [{ filePath: a.filePath }], result: [rawA] }), request);
	const first = view.parts.find(part => part.kind === "locations")?.items[0];
	assert.ok(first && locationText(first).includes("a.ts:3:17"));
	const unavailable = projection.result(reported({ status: "unavailable", reason: "no server", locations: [] }), request);
	assert.ok(unavailable.parts.some(p => p.kind === "notice" && p.text.includes("no server")));
});

test("a shorter list that omitted its first entry does not overwrite that entry or duplicate the second", () => {
	const view = projection.result(reported({ operation: "references", result: [rawA, rawB], locations: [b] }), request);
	const lines = view.parts.flatMap(part => part.kind === "locations" ? part.items.map(locationText) : []);
	assert.equal(lines.length, 2);
	assert.match(lines[0]!, /a\.ts:3:17/);
	assert.match(lines[1]!, /b\.ts:1:10/);
});

test("different counts do not invent pairings and explicit failure remains visible", () => {
	const view = projection.result(reported({ operation: "references", ok: false, status: "error", resultCount: 2,
		result: [rawA, rawB], locations: [a], errors: ["reference lookup incomplete"], metadata: { supported: false } }), request);
	assert.equal(view.reportedFailure, true);
	const positions = view.parts.flatMap(part => part.kind === "locations" ? part.items : []);
	assert.equal(positions.length, 2);
	assert.match(locationText(positions[1]!), /b\.ts:1:10/);
	assert.ok(view.parts.some(part => part.kind === "notice" && part.text === "reference lookup incomplete" && part.severity === "error"));
	assert.ok(view.parts.some(part => part.kind === "notice" && part.text.includes("unsupported")));
});

test("empty and unrelated or malformed navigation envelopes do not turn into invented matches", () => {
	const empty = projection.result(reported({ operation: "references", ok: true, status: "empty", resultCount: 0,
		notes: ["No references reported"], hints: ["The index can be incomplete"] }), request);
	assert.ok(!empty.parts.some(part => part.kind === "locations"));
	assert.ok(empty.parts.some(part => part.kind === "notice" && part.text === "The index can be incomplete"));
	const unrelated = reported({ operation: "hover", result: { contents: "source detail" } });
	assert.deepEqual(projection.result(unrelated, request).parts, [{ kind: "original-content" }]);
	const reversed = { ...a, range: { start: { line: 3, character: 17 }, end: { line: 3, character: 10 } } };
	const invalid = projection.result(reported({ operation: "references", status: "success", result: [rawA], locations: [reversed] }), request);
	const position = invalid.parts.find(part => part.kind === "locations")?.items[0];
	assert.equal(position?.line, 3);
	assert.equal(position?.endExclusive, undefined);
});
