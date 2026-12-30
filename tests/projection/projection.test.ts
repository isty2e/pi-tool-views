import assert from "node:assert/strict";
import test from "node:test";
import type { EffectiveDeclaration, Json, JsonObject, SuppliedToolResult } from "../../src/presentation.ts";
import { compileProjection } from "../../src/projection/index.ts";
import { projectCell } from "../../src/projection/code-cell.ts";
import { titleFacts } from "../title.ts";

type Schema = Record<string, unknown>;

function declaration(
	schema: Schema,
	options: Partial<Pick<EffectiveDeclaration, "description" | "outputSchema" | "sampling">> = {},
): EffectiveDeclaration {
	return {
		description: options.description ?? "A declared tool operation.",
		input: { kind: "json", schema: schema as Json },
		...(options.outputSchema === undefined ? {} : { outputSchema: options.outputSchema }),
		...(options.sampling === undefined ? {} : { sampling: options.sampling }),
	};
}

function stringField(description: string, required = false): Schema {
	return { type: "string", description, ...(required ? { required: true } : {}) };
}

function result(content: SuppliedToolResult["content"], overrides: Partial<SuppliedToolResult> = {}): SuppliedToolResult {
	return { content, isError: false, ...overrides };
}

test("reported symbol ranges normalize source without dropping warnings or producer footer", () => {
	const projection = compileProjection(declaration({ type: "object", required: ["path", "line"], properties: {
		path: stringField("Absolute or workspace-relative path to the source file."),
		line: { type: "number", description: "1-based line number inside the desired symbol/callback." },
		maxLines: { type: "number", description: "Optional maximum body size to return." },
	} }));
	const request = projection.request({ path: "src/math.ts", line: 6 });
	assert.equal(request.kind, "source.enclosing");
	const warning = "Warning: read coverage recording failed; the returned body may not satisfy the edit guard.\n\n";
	const prefix = "function add  math.ts:3-6\n\n" + warning;
	const body = "export function add() {\n\n  return 1;\n}";
	const footer = "\n\nresult ok\nusage tokens=50 elapsed-ms=0 bytes=199 truncated=false";
	const supplied = result([{ kind: "text", text: prefix + body + footer }], {
		details: { found: true, name: "add", kind: "function", startLine: 3, endLine: 6, partial: true, readRecorded: false },
	});
	const actual = projection.result(supplied, request);
	assert.deepEqual(actual.parts, [
		{ kind: "text", text: warning },
		{ kind: "source", path: "src/math.ts", source: { text: body, firstLine1: 3 } },
		{ kind: "text", text: "\n\nresult ok\n", role: "receipt" },
		{ kind: "text", text: footer.slice("\n\nresult ok\n".length), role: "usage" },
	]);
	assert.deepEqual(actual.sourceSelection, { path: "src/math.ts", symbol: { kind: "function", name: "add" },
		range: { firstLine1: 3, lastLine1: 6 }, partial: true });
	assert.equal(supplied.content[0]?.kind === "text" && supplied.content[0].text, prefix + body + footer);
	assert.deepEqual(supplied.details, { found: true, name: "add", kind: "function", startLine: 3, endLine: 6, partial: true, readRecorded: false });
});

test("unknown, conflicting, failed and truncated symbol bodies retain the original output", () => {
	const projection = compileProjection(declaration({ type: "object", required: ["path", "line"], properties: {
		path: stringField("Absolute or workspace-relative path to the source file."),
		line: { type: "number", description: "1-based line number inside the desired symbol/callback." },
		maxLines: { type: "number", description: "Optional maximum body size to return." },
	} }));
	const request = projection.request({ path: "src/math.ts", line: 4 });
	const text = "function add  math.ts:3-4\n\nfirst\nsecond\n\nresult ok\nusage tokens=1 elapsed-ms=0 bytes=1 truncated=false";
	for (const overrides of [
		{ details: { found: true, name: "add", kind: "function", startLine: 0, endLine: 4 } },
		{ details: { found: true, name: "add", kind: "function", startLine: 3, endLine: 5 } },
		{ details: { found: false, name: "add", kind: "function", startLine: 3, endLine: 4 } },
		{ details: { found: true, name: "add", kind: "function", startLine: 3, endLine: 4 }, isError: true },
	]) assert.deepEqual(projection.result(result([{ kind: "text", text }], overrides), request).parts, [{ kind: "original-content" }]);
	const truncated = text.replace("truncated=false", "truncated=true");
	assert.deepEqual(projection.result(result([{ kind: "text", text: truncated }], {
		details: { found: true, name: "add", kind: "function", startLine: 3, endLine: 4 },
	}), request).parts, [{ kind: "original-content" }]);
	const misleadingPrefix = "function add  math.ts:3-4\n\nfirst source line\n\nsecond\nthird\n\nresult ok\nusage tokens=1 elapsed-ms=0 bytes=1 truncated=false";
	const details = { found: true, name: "add", kind: "function", startLine: 3, endLine: 4 };
	assert.deepEqual(projection.result(result([{ kind: "text", text: misleadingPrefix }], { details }), request).parts,
		[{ kind: "original-content" }]);
	const malformedFooter = text.replace("tokens=1", "tokens=unknown");
	assert.deepEqual(projection.result(result([{ kind: "text", text: malformedFooter }], { details }), request).parts,
		[{ kind: "original-content" }]);
	const otherSymbol = text.replace("function add  ", "function additional  ");
	assert.deepEqual(projection.result(result([{ kind: "text", text: otherSymbol }], { details }), request).parts,
		[{ kind: "original-content" }]);
});

test("symbol reads use the returned range rather than the requested symbol and preserve the returned source", () => {
	const projection = compileProjection(declaration({ type: "object", required: ["path", "symbol"], properties: {
		path: stringField("Absolute or workspace-relative path to the source file."),
		symbol: stringField("Exact symbol name or callback handle to read."),
	} }));
	const request = projection.request({ path: "src/math.ts", symbol: "Calculator.calculate" });
	assert.equal(request.kind, "source.symbol");
	const text = "method calculate  math.ts:11-12\n\ncalculate() {\n  return 1;\n\nresult ok\nusage tokens=50 elapsed-ms=0 bytes=199 truncated=false";
	const output = projection.result(result([{ kind: "text", text }], {
		details: { found: true, name: "calculate", kind: "method", startLine: 11, endLine: 12 },
	}), request);
	const source = output.parts.find(part => part.kind === "source");
	assert.ok(source?.kind === "source");
	assert.deepEqual(source.source, { text: "calculate() {\n  return 1;", firstLine1: 11 });
	assert.deepEqual(output.sourceSelection, { path: "src/math.ts", symbol: { kind: "method", name: "calculate" },
		range: { firstLine1: 11, lastLine1: 12 } });
});

test("symbol reads retain only an explicitly declared and supplied symbol kind filter", () => {
	const schema = { type: "object", required: ["path", "symbol"], properties: {
		path: stringField("Absolute or workspace-relative path to the source file."),
		symbol: stringField("Exact symbol name or callback handle to read."),
		kind: stringField("Optional kind filter, e.g. function, interface, or class."),
	} };
	const projection = compileProjection(declaration(schema));
	assert.deepEqual(projection.request({ path: "src/math.ts", symbol: "add", kind: "function" }),
		{ kind: "source.symbol", path: "src/math.ts", symbol: "add", kindFilter: "function" });
	assert.deepEqual(projection.request({ path: "src/math.ts", symbol: "add" }),
		{ kind: "source.symbol", path: "src/math.ts", symbol: "add" });
	const unrelated = { ...schema, properties: { ...schema.properties, kind: stringField("Output encoding kind.") } };
	assert.deepEqual(compileProjection(declaration(unrelated)).request({ path: "src/math.ts", symbol: "add", kind: "function" }),
		{ kind: "source.symbol", path: "src/math.ts", symbol: "add" });
});

test("partial source preserves enclosing range and ambiguity that cannot be folded into the title", () => {
	const projection = compileProjection(declaration({ type: "object", required: ["path", "line"], properties: {
		path: stringField("Absolute or workspace-relative path to the source file."),
		line: { type: "number", description: "1-based line number inside the desired symbol/callback." },
		maxLines: { type: "number", description: "Optional maximum body size to return." },
	} }));
	const request = projection.request({ path: "src/math.ts", line: 6 });
	const details = { found: true, name: "add", kind: "function", startLine: 3, endLine: 4,
		partial: true, enclosingStartLine: 1, enclosingEndLine: 20 };
	const footer = "\n\nresult ok\nusage tokens=1 elapsed-ms=0 bytes=1 truncated=false";
	const output = projection.result(result([{ kind: "text", text: "function add  math.ts:3-4 (partial of 1-20)\n\nfirst\nsecond" + footer }], { details }), request);
	assert.deepEqual(output.parts, [
		{ kind: "source", path: "src/math.ts", source: { text: "first\nsecond", firstLine1: 3 } },
		{ kind: "text", text: "\n\nresult ok\n", role: "receipt" },
		{ kind: "text", text: footer.slice("\n\nresult ok\n".length), role: "usage" },
	]);
	assert.deepEqual(output.sourceSelection, { path: "src/math.ts", symbol: { kind: "function", name: "add" },
		range: { firstLine1: 3, lastLine1: 4 }, partial: true, enclosingRange: { firstLine1: 1, lastLine1: 20 } });
	const ambiguous = "function add (2 matches — returned first)  math.ts:3-4\n\nfirst\nsecond" + footer;
	const view = projection.result(result([{ kind: "text", text: ambiguous }], { details }), request);
	assert.ok(view.parts.some(part => part.kind === "text" && part.text.includes("2 matches")));
	const invalidEnclosing = projection.result(result([{ kind: "text", text: "function add  math.ts:3-4 (partial of 8-20)\n\nfirst\nsecond" + footer }],
		{ details: { ...details, enclosingStartLine: 8 } }), request);
	assert.ok(invalidEnclosing.parts.some(part => part.kind === "text" && part.text.includes("partial of 8-20")));
});

test("failed enclosing reads retain independently reported selection without inventing a source body", () => {
	const projection = compileProjection(declaration({ type: "object", required: ["path", "line"], properties: {
		path: stringField("Absolute or workspace-relative path to the source file."),
		line: { type: "number", description: "1-based line number inside the desired symbol/callback." },
		maxLines: { type: "number", description: "Optional maximum body size to return." },
	} }));
	const request = projection.request({ path: "src/math.ts", line: 6, maxLines: 2 });
	const details = { found: false, line: 6, name: "add", kind: "function", startLine: 3, endLine: 8,
		selection: { strategy: "oversize-outline", source: "tree-sitter", confidence: "medium" } };
	const text = "Enclosing function exceeds the maximum body size";
	const view = projection.result(result([{ kind: "text", text }], { isError: true, details }), request);
	assert.deepEqual(view.parts, [{ kind: "original-content" }]);
	assert.deepEqual(view.sourceSelection, { path: "src/math.ts", symbol: { name: "add", kind: "function" },
		range: { firstLine1: 3, lastLine1: 8 } });
	assert.equal(projection.result(result([{ kind: "text", text }], { isError: true,
		details: { ...details, line: 9 } }), request).sourceSelection, undefined);
	const wrongRange = projection.request({ path: "src/math.ts", line: 9 });
	assert.equal(projection.result(result([{ kind: "text", text }], { isError: true,
		details: { ...details, line: 9 } }), wrongRange).sourceSelection, undefined);
	assert.equal(projection.result(result([{ kind: "text", text }], { isError: true,
		details: { found: false, name: "candidate", startLine: 1, endLine: 2 } }), request).sourceSelection, undefined);
	const partial = projection.result(result([{ kind: "text", text }], { isError: true,
		details: { found: false, selection: { strategy: "candidate" }, name: "add" } }), request);
	assert.deepEqual(partial.sourceSelection, { path: "src/math.ts", symbol: { name: "add" } });
	const withoutBody = projection.result(result([{ kind: "text", text: "Unrecognized source representation" }], {
		details: { found: true, name: "add", kind: "function", startLine: 3, endLine: 8 },
	}), request);
	assert.deepEqual(withoutBody.parts, [{ kind: "original-content" }]);
	assert.deepEqual(withoutBody.sourceSelection, { path: "src/math.ts", symbol: { name: "add", kind: "function" },
		range: { firstLine1: 3, lastLine1: 8 } });
});

test("native read limits preserve source and a separately supplied continuation notice", () => {
	const projection = compileProjection(declaration({ type: "object", required: ["path"], properties: {
		path: stringField("Path to the file to read."),
		offset: { type: "number", description: "Line number to start reading from (1-indexed)." },
		limit: { type: "number", description: "Maximum number of lines to read." },
	} }, { description: "Read the contents of a file." }));
	const request = projection.request({ path: "module.ts", offset: 11, limit: 2 });
	const body = "const first = 1;\nconst second = 2;";
	const notice = "\n\n[6 more lines in file. Use offset=13 to continue.]";
	const supplied = result([{ kind: "text", text: body + notice }]);
	assert.deepEqual(projection.result(supplied, request).parts, [
		{ kind: "source", path: "module.ts", source: { text: body, firstLine1: 11 } },
		{ kind: "coverage", reason: "continuation", producerText: notice },
	]);
	assert.deepEqual(projection.result(supplied).parts, [{ kind: "original-content" }]);
	assert.deepEqual(projection.result(supplied, { kind: "uninterpreted" }).parts, [{ kind: "original-content" }]);
	const wrongOffset = result([{ kind: "text", text: body + notice.replace("offset=13", "offset=14") }]);
	assert.deepEqual(projection.result(wrongOffset, request).parts, [{ kind: "original-content" }]);
	assert.deepEqual(projection.result({ ...supplied, isError: true }, request).parts, [{ kind: "original-content" }]);

	for (const args of [{ path: "module.ts", offset: 11, limit: 20 }, { path: "module.ts", offset: 11 }]) {
		assert.deepEqual(projection.result(supplied, projection.request(args)).parts,
			[{ kind: "source", path: "module.ts", source: { text: body + notice, firstLine1: 11 } }], "footer-like file contents must remain source");
	}
	const truncated = result([{ kind: "text", text: body + "\n\n[Showing lines 11-12. Use offset=13 to continue.]" }],
		{ details: { truncation: { content: body, truncated: true } } });
	assert.deepEqual(projection.result(truncated, request).parts[0], { kind: "source", path: "module.ts", source: { text: body, firstLine1: 11 } });
	assert.equal(projection.result(truncated, request).parts[1]?.kind, "notice");
	const missingMetadata = result(truncated.content);
	assert.deepEqual(projection.result(missingMetadata, request).parts, [{ kind: "original-content" }],
		"a truncation notice without its source-boundary metadata cannot invent file line positions");
});

test("unknown and ambiguous declarations preserve request and supplied result", () => {
	const unknown = compileProjection(declaration({
		type: "object",
		required: ["value"],
		properties: { value: { type: "string", description: "Unrelated free-form value." } },
	}));
	assert.deepEqual(unknown.request({ value: "text" }), { kind: "uninterpreted" });
	assert.deepEqual(unknown.result(result([{ kind: "text", text: "body" }, { kind: "image", data: "x", mimeType: "image/test" }])), {
		parts: [{ kind: "original-content" }],
	});
	assert.deepEqual(compileProjection(undefined).request({}), { kind: "uninterpreted" });

	const conflictingPatchAndEdit = compileProjection(declaration({
		type: "object",
		required: ["path", "oldText", "newText", "patch"],
		properties: {
			path: { type: "string", description: "File path." },
			oldText: { type: "string", description: "Old text." },
			newText: { type: "string", description: "New text." },
			patch: { type: "string", description: "Codex-style patch payload." },
		},
	}));
	assert.deepEqual(conflictingPatchAndEdit.request({ path: "a", oldText: "x", newText: "y", patch: "patch" }), { kind: "uninterpreted" });
});

test("source and file-write requests preserve declared units and source data", () => {
	const read = compileProjection(declaration({
		type: "object",
		required: ["sourceFile"],
		properties: {
			sourceFile: { type: "string", description: "Path to the file to read (relative or absolute)." },
			startAt: { type: "number", description: "Line number to start reading from (1-indexed)." },
			lineCount: { type: "number", description: "Maximum number of lines to read." },
			newOptionalFlag: { type: "boolean", description: "Unrelated optional setting." },
		},
	}));
	assert.deepEqual(read.request({ sourceFile: "src/a.ts", startAt: 14, lineCount: 8, newOptionalFlag: true }), {
		kind: "source.lines", path: "src/a.ts", firstLine1: 14, lineLimit: 8,
	});
	assert.deepEqual(read.request({ sourceFile: "src/a.ts" }), { kind: "source.lines", path: "src/a.ts" });

	const sourceOutput = compileProjection(declaration({
		type: "object", required: ["path"], properties: {
			path: { type: "string", description: "Path to the file to read." },
			offset: { type: "number", description: "Line number to start reading from (1-indexed)." },
			limit: { type: "number", description: "Maximum number of lines to read." },
		},
	}, { outputSchema: { type: "string" } }));
	assert.deepEqual(sourceOutput.result(result([{ kind: "text", text: "const value = 1;\n" }])), {
		parts: [{ kind: "source", source: { text: "const value = 1;\n" } }],
	});
	const suppliedSource = result([{ kind: "text", text: "const value = 1;\n" }]);
	const unchangedSource = structuredClone(suppliedSource);
	for (const args of [{ path: "module.ts" }, { path: "module.ts", offset: 21 }]) {
		assert.deepEqual(sourceOutput.result(suppliedSource, sourceOutput.request(args)).parts, [
			{ kind: "source", path: "module.ts", source: { text: "const value = 1;\n" } },
		], "an output string schema does not establish actual returned coordinates");
	}
	assert.deepEqual(suppliedSource, unchangedSource, "deriving display context does not mutate the result");
	assert.deepEqual(sourceOutput.result(suppliedSource, { kind: "uninterpreted" }).parts, [
		{ kind: "source", source: { text: "const value = 1;\n" } },
	], "missing request context does not hide source or invent a path or file position");
	assert.deepEqual(sourceOutput.result(result([{ kind: "text", text: "not source" }], { isError: true })), {
		parts: [{ kind: "original-content" }],
	});

	const write = compileProjection(declaration({
		type: "object",
		required: ["path", "content"],
		properties: {
			path: { type: "string", description: "Path to the file to write." },
			content: { type: "string", description: "Content to write to the file." },
		},
	}));
	assert.deepEqual(write.request({ path: "new.txt", content: "exact\ntext" }), {
		kind: "change.write", path: "new.txt", content: "exact\ntext",
	});
	assert.deepEqual(read.request({ sourceFile: "src/a", path: "unrelated" }, "incomplete"), {
		kind: "recorded", action: "read", target: { path: "src/a", partial: false },
	});
	const other = compileProjection(declaration({ type: "object", required: ["destination", "body"], properties: {
		destination: { type: "string", description: "Path to the file to write." },
		body: { type: "string", description: "Content to write to the file." },
	} }));
	assert.deepEqual(other.request({ destination: "new.txt", path: "unrelated" }), {
		kind: "recorded", action: "write", target: { path: "new.txt", partial: false },
	});
});

test("declared edit arrays accept direct, singleton, and one JSON encoding without mutation", () => {
	const editDeclaration = declaration({
		type: "object",
		required: ["path", "edits"],
		properties: {
			path: { type: "string", description: "Path to the file to edit." },
			edits: {
				type: "array",
				description: "One or more targeted replacements.",
				items: {
					type: "object", required: ["oldText", "newText"],
					properties: {
						oldText: { type: "string", description: "Exact old text." },
						newText: { type: "string", description: "Replacement text." },
					},
				},
			},
		},
	});
	const projection = compileProjection(editDeclaration);
	const edit = { oldText: "old", newText: "new" };
	const original = { path: "src/a.ts", edits: [edit] };
	const before = structuredClone(original);
	for (const encoded of [original.edits, edit, JSON.stringify(original.edits), JSON.stringify(edit)]) {
		assert.deepEqual(projection.request({ path: original.path, edits: encoded as Json }), {
			kind: "change.replacements",
			requestedEdits: [{ path: "src/a.ts", oldText: "old", newText: "new" }],
		});
	}
	assert.deepEqual(original, before);
	assert.deepEqual(projection.request({ path: "src/a.ts", edits: [{ oldText: "x" }] }), { kind: "uninterpreted" });
	for (const edits of [[{ oldText: "x" }, edit], JSON.stringify([edit, { newText: "x" }])]) {
		assert.deepEqual(projection.request({ path: original.path, edits }), { kind: "change.replacements", incomplete: true,
			requestedEdits: [{ ...edit, path: original.path }] });
	}
	assert.deepEqual(projection.request({ path: "src/a.ts", edits: "not-json" }), { kind: "uninterpreted" });
	assert.deepEqual(projection.request({ path: "src/a.ts", oldText: "legacy", newText: "alias" }), { kind: "change.replacements",
		requestedEdits: [{ path: "src/a.ts", oldText: "legacy", newText: "alias" }] });

	const compactEdit = compileProjection(declaration({
		type: "object", required: ["path", "edits"], properties: {
			path: { type: "string" },
			edits: { type: "array", items: { type: "object", required: ["oldText", "newText"], properties: {
				oldText: { type: "string" }, newText: { type: "string" },
			} } },
		},
	}));
	assert.deepEqual(compactEdit.request({ path: "src/b.ts", edits: { oldText: "before", newText: "after" } }), {
		kind: "change.replacements", requestedEdits: [{ path: "src/b.ts", oldText: "before", newText: "after" }],
	});

	const groupedEdit = compileProjection(declaration({
		type: "object", required: ["path"], properties: {
			path: { type: "string" },
			oldText: { type: "string" },
			newText: { type: "string" },
			patch: { type: "string", description: "Codex-style patch payload." },
			multi: { type: "array", items: { type: "object", required: ["oldText", "newText"], properties: {
				path: { type: "string" }, oldText: { type: "string" }, newText: { type: "string" },
			} } },
		},
	}));
	assert.deepEqual(groupedEdit.request({ path: "src/c.ts", oldText: "old", newText: "new" }), {
		kind: "change.replacements", requestedEdits: [{ path: "src/c.ts", oldText: "old", newText: "new" }],
	});
	assert.deepEqual(groupedEdit.request({ path: original.path, multi: [edit, { oldText: "x" }] }), {
		kind: "change.replacements", incomplete: true, requestedEdits: [{ ...edit, path: original.path }],
	});
	assert.deepEqual(groupedEdit.request({ path: "src/c.ts", multi: [{ path: "src/d.ts", oldText: "before", newText: "after" }] }), {
		kind: "change.replacements", requestedEdits: [{ path: "src/d.ts", oldText: "before", newText: "after" }],
	});
	assert.deepEqual(groupedEdit.request({ path: "src/c.ts", oldText: "old", newText: "new", multi: [
		{ oldText: "before", newText: "after" }, { path: "src/d.ts", oldText: "other", newText: "updated" },
	] }), { kind: "change.replacements", requestedEdits: [
		{ path: "src/c.ts", oldText: "old", newText: "new" },
		{ path: "src/c.ts", oldText: "before", newText: "after" },
		{ path: "src/d.ts", oldText: "other", newText: "updated" },
	] });
});

test("an unused extension does not obscure a lone patch or select between competing payloads", () => {
	const patch = { type: "string" };
	const compile = (properties: Schema, required = ["patch"]) => compileProjection(declaration({ type: "object", properties, required }));
	const args = { patch: "*** Begin Patch\n*** Delete File: old.txt\n*** End Patch" };
	const tag = { type: ["string", "null"] };
	const extended = compile({ patch, tag });
	assert.deepEqual(extended.request(args), { kind: "change.patch", text: args.patch, format: "unconfirmed" });
	const optional = compile({ patch, note: { type: "string" }, displaySummary: { type: "string" }, cwd: { type: "string" } });
	const raw = Object.freeze({ ...args, note: null, displaySummary: null });
	assert.deepEqual(optional.request(raw), extended.request(args));
	assert.deepEqual(optional.request({ ...raw, cwd: null }), {
		kind: "change.patch", text: args.patch, format: "unconfirmed", fileContext: { kind: "unresolved" },
	});
	for (const input of [{ ...raw, unknown: null }, { ...args, tag: null }, { ...args, tag: "another input" }]) {
		assert.deepEqual(extended.request(input), extended.request(args));
	}
	assert.equal(compile({ patch, tag }, ["patch", "tag"]).request(args).kind, "change.patch");
	assert.equal(extended.request({ ...args, input: "*** Begin Patch\n*** Delete File: other.txt\n*** End Patch" }).kind, "uninterpreted");
	const other = { type: "string", description: "Codex-style patch text" };
	assert.equal(compile({ patch, other }).request(args).kind, "uninterpreted");
});

test("a cell target alone does not displace an independent file operation", () => {
	const cell_id = { type: "string" };
	const read = compileProjection(declaration({ type: "object", required: ["path", "cell_id"],
		properties: { path: stringField("Path to the file to read"), cell_id } }), "read");
	const patch = compileProjection(declaration({ type: "object", required: ["cell_id", "patch"],
		properties: { cell_id, patch: stringField("Raw patch text beginning with *** Begin Patch") } }), "apply_patch");
	const text = "*** Begin Patch\n*** Delete File: old.txt\n*** End Patch";
	assert.deepEqual(read.request({ path: "a.ts", cell_id: "c" }), { kind: "source.lines", path: "a.ts" });
	assert.deepEqual(patch.request({ patch: text, cell_id: "c" }), { kind: "change.patch", text, format: "codex" });
});

test("patch grammar and result diff representations retain one material and provenance", () => {
	const patch = compileProjection(declaration({
		type: "object", required: ["payload"],
		properties: { payload: { type: "string", description: "Codex-style patch text beginning with *** Begin Patch." } },
	}));
	assert.deepEqual(patch.request({ payload: "*** Begin Patch\n*** End Patch" }), {
		kind: "change.patch", text: "*** Begin Patch\n*** End Patch", format: "codex",
	});
	const unified = "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new";
	assert.deepEqual(patch.result(result([{ kind: "text", text: "saved" }], {
		details: { diff: " 1 -old\n 1 +new", patch: unified, preview: true },
	})), {
		effect: "preview",
		parts: [
			{ kind: "diff", representations: { numbered: " 1 -old\n 1 +new", unified }, origin: "preview" },
			{ kind: "original-content" },
		],
	});
	assert.deepEqual(patch.result(result([{ kind: "text", text: unified }, { kind: "text", text: "warning" }], {
		details: { patch: unified, status: "completed", updatedFiles: ["a.txt"] },
	})).parts, [
		{ kind: "diff", representations: { unified }, origin: "reported" },
		{ kind: "changes", changes: [{ path: "a.txt", activity: "updated" }], application: { scope: { kind: "call" }, outcome: "reported-complete" } },
		{ kind: "original-content", indexes: [1] },
	]);
	assert.deepEqual(patch.result(result([{ kind: "text", text: "tool output" }], {
		details: { diff: "-1 old\n+1 new", patch: "an unrecognized patch representation" },
	})), { parts: [{ kind: "diff", origin: "reported", representations: { numbered: "-1 old\n+1 new" } }, { kind: "original-content" }] });
	assert.deepEqual(patch.result(result([], {
		details: { updatedFiles: ["a.txt"], updated: ["a.txt"] },
	})).parts, [
		{ kind: "changes", changes: [{ path: "a.txt", activity: "updated" }] },
		{ kind: "original-content" },
	]);
});

test("shell declarations keep deadlines, waits, process reports, and content capture distinct", () => {
	const seconds = compileProjection(declaration({
		type: "object", required: ["command"],
		properties: {
			command: { type: "string", description: "Shell command to execute." },
			timeout: { type: "number", description: "Maximum timeout in seconds." },
			yield_time_ms: { type: "number", description: "Attachment wait time in milliseconds." },
		},
	}), "bash");
	assert.deepEqual(seconds.request({ command: "echo ok", timeout: 2, yield_time_ms: 450 }), {
		kind: "shell.launch", command: "echo ok", processTimeoutMs: 2000, wait: { milliseconds: 450 },
	});
	const milliseconds = compileProjection(declaration({
		type: "object", required: ["cmd"],
		properties: {
			cmd: { type: "string", description: "Shell command to run." },
			timeout_ms: { type: "number", description: "Maximum runtime in milliseconds." },
		},
	}), "exec_command");
	assert.deepEqual(milliseconds.request({ cmd: "true", timeout_ms: 2, timeout: 900 }), {
		kind: "shell.launch", command: "true", processTimeoutMs: 2,
	});
	assert.deepEqual(seconds.result(result([{ kind: "text", text: "running output" }], { details: { running: true, session_id: 41 } })).process, {
		state: "active", sessionId: 41,
	});
	assert.equal(seconds.result(result([{ kind: "text", text: "still running" }], { details: { running: false } })).process, null);
	assert.deepEqual(seconds.result(result([{ kind: "text", text: "failed output" }], { details: { exit_code: 7 } })).process, {
		state: "exited", exitCode: 7,
	});
	assert.equal(seconds.result(result([{ kind: "text", text: "ambiguous state" }], {
		structuredContent: { running: true, session_id: 41 },
		details: { exit_code: 7 },
	})).process, null);

	const captured = compileProjection(declaration({
		type: "object", required: ["command"], properties: { command: { type: "string", description: "Shell command to execute." } },
	}, { outputSchema: {
		type: "object", properties: { output: { type: "string" }, truncated: { type: "boolean" }, full_output_path: { type: "string" } },
	} }));
	assert.deepEqual(captured.result(result([{ kind: "text", text: "tail" }], {
		details: { output: "tail", truncated: true, full_output_path: "/tmp/captured-output" },
	})).contentCapture, { producerTruncated: true, fullOutputPath: "/tmp/captured-output" });
	assert.deepEqual(captured.result(result([{ kind: "text", text: "tail" }], {
		details: { content_truncated: true, truncation: { truncated: true }, omittedBytes: 12, log_path: "run.log" },
	})).contentCapture, { producerTruncated: true, omittedBytes: 12, logPath: "run.log" });
	assert.equal(captured.result(result([{ kind: "text", text: "other channel" }], {
		structuredContent: { output: "tail", truncated: true, full_output_path: "/tmp/structured-only" },
	})).contentCapture, undefined);
});

test("session output with an omitted exit code retains process continuation without overriding explicit reports", () => {
	const projection = compileProjection(declaration({
		type: "object", required: ["cmd"], properties: {
			cmd: { type: "string", description: "Shell command to run." },
		},
	}), "exec_command");
	const output = "ready for input\n";
	for (const details of [
		{ output, session_id: 41 },
		{ output, session_id: 41, exit_code: null },
		{ output, sessionId: 41 },
		{ output, sessionId: 41, exitCode: null },
	]) {
		assert.deepEqual(projection.result(result([{ kind: "text", text: output }], { details })).process,
			{ state: "active", sessionId: 41 });
	}
	assert.equal(projection.result(result([], { details: { session_id: 41 } })).process, null,
		"a bare identifier is not evidence of a running process");
	for (const extra of [{ running: false }, { status: "finished" }, { exit_code: "unknown" }]) {
		assert.equal(projection.result(result([{ kind: "text", text: output }], {
			details: { output, session_id: 41, ...extra },
		})).process, null, "missing information does not erase explicit contrary or invalid metadata");
	}
	assert.deepEqual(projection.result(result([{ kind: "text", text: "done" }], {
		details: { output: "done", session_id: 41, exit_code: 7 },
	})).process, { state: "exited", exitCode: 7 });
	for (const [details, structuredContent] of [
		[{ output, session_id: 41 }, { exit_code: 7 }],
		[{ exit_code: 7 }, { output, session_id: 41 }],
		[{ output, session_id: 41 }, { exit_code: 7, output: "conflict" }],
	] as const) {
		assert.deepEqual(projection.result(result([], { details, structuredContent })).process, { state: "exited", exitCode: 7 });
	}
	for (const structuredContent of [{ running: false }, { running: true, exit_code: 7 }, { status: "finished" }]) {
		assert.equal(projection.result(result([], { details: { output, session_id: 41 }, structuredContent })).process, null);
	}
});

test("a command needs shell evidence independent of its timeout and compatible with its media type", () => {
	const text = { type: "string" };
	const request = (name: string, fields: Schema, options: JsonObject = {}) => compileProjection(declaration({
		type: "object", required: ["cmd"], properties: { cmd: text, ...fields },
	}), name).request({ cmd: "status", ...options });
	assert.equal(request("execute", {}).kind, "uninterpreted");
	assert.equal(request("execute", { tty: { type: "boolean" } }).kind, "shell.launch");
	assert.equal(request("rpc_call", { timeout_ms: { type: "number" } }, { timeout_ms: 5 }).kind, "uninterpreted");
	assert.equal(request("exec_command", { cmd: { ...text, contentMediaType: "application/sql" } }).kind, "uninterpreted");
});

test("launch controls need known units, compatible declarations and nonnegative values", () => {
	const text = { type: "string" }, number = { type: "number" };
	const launch = (fields: Schema, name: string) => compileProjection(declaration({ type: "object", required: ["command"],
		properties: { command: text, ...fields } }), name);
	const command = "pwd";
	const native = launch({ timeout: number }, "bash");
	assert.deepEqual(native.request({ command, timeout: 0 }), { kind: "shell.launch", command, processTimeoutMs: 0 });
	assert.deepEqual(native.request({ command, timeout: -1 }), { kind: "shell.launch", command });
	const implicit = launch({ timeout: { ...number, minimum: 0, default: -1 } }, "bash");
	assert.deepEqual(implicit.request({ command }), { kind: "shell.launch", command });
	assert.deepEqual(implicit.request(undefined, "recorded"), { kind: "shell.launch", command: null });
	assert.equal(implicit.request({ command, timeout: 1 }).kind, "shell.launch");
	assert.deepEqual(launch({ timeout: text }, "bash").request({ command, timeout: "forever" }), { kind: "shell.launch", command });
	assert.deepEqual(launch({ workdir: text, timeout: number }, "shell_command").request({ command, timeout: 3 }), { kind: "shell.launch", command });

	const compat = launch({ workdir: text, timeout_ms: number }, "shell_command");
	assert.deepEqual(compat.request({ command, timeout: 3 }), { kind: "shell.launch", command });
	assert.deepEqual(compat.request({ command, timeout_ms: -1 }), { kind: "shell.launch", command });
	const run = compileProjection(declaration({ required: ["cmd"], properties: { cmd: text, tty: { type: "boolean" },
		yield_time_ms: number, cols: number, rows: number, on_exit: { ...text, enum: ["none", "wake"] } } }), "exec_command");
	assert.deepEqual(run.request({ cmd: command, tty: true, cols: 80, rows: 24, yield_time_ms: 0, on_exit: "none" }),
		{ kind: "shell.launch", command, pty: true, wait: { milliseconds: 0 } });
	assert.deepEqual(run.request({ cmd: command, max_output_tokens: 100 }), { kind: "shell.launch", command });
	for (const input of [{ yield_time_ms: -1 }, { cols: -1 }, { rows: "24" }, { on_exit: "other" }]) {
		assert.deepEqual(run.request({ cmd: command, ...input }), { kind: "shell.launch", command });
	}
});

test("execution chunks and reported failures preserve liveness separately from call outcome", () => {
	const projection = compileProjection(declaration({ type: "object", required: ["cmd"], properties: {
		cmd: { type: "string", description: "Shell command to run." },
	} }), "exec_command");
	const content = [{ kind: "text" as const, text: "Process running with session ID 41\nOutput:\n" }];
	const chunk = { sessionId: 41, chunkId: "actual-chunk", wallTimeSeconds: 0.2, originalTokenCount: 0 };
	assert.deepEqual(projection.result(result(content, { details: chunk })).process, { state: "active", sessionId: 41 });
	assert.equal(projection.result(result(content, { details: { ...chunk, chunkId: "" } })).process, null);
	assert.equal(projection.result(result(content, { details: { exitCode: 0, exit_code: 7 } })).process, null);
	assert.deepEqual(projection.result(result(content, { details: { ...chunk, signal: "" } })).process, { state: "active", sessionId: 41 });
	assert.equal(projection.result(result(content, { details: { sessionId: 41, chunkId: "identifier-only" } })).process, null);
	const failed = projection.result(result(content, { details: {
		status: "exited", running: false, output: "", failure_message: "process error: spawn failed",
	} }));
	assert.equal(failed.reportedFailure, true);
	assert.equal(failed.process, undefined, "a launch error does not establish an OS process exit");
	const activeFailure = projection.result(result(content, { details: { running: true, sessionId: 41, failure_message: "input rejected" } }));
	assert.equal(activeFailure.reportedFailure, true);
	assert.deepEqual(activeFailure.process, { state: "active", sessionId: 41 });
	assert.equal(projection.result(result(content, { details: { failure_message: " " } })).reportedFailure, undefined);
});

test("explicit web error reports remain failures when the host flag is false", () => {
	const web = compileProjection(declaration({ type: "object", required: ["query"], properties: {
		query: { type: "string", description: "Single search query." },
	} }));
	for (const error of [true, "unsupported_model"]) {
		const supplied = result([{ kind: "text", text: "The producer could not obtain a result." }], { details: { error } });
		assert.equal(web.result(supplied).reportedFailure, true);
		assert.equal(supplied.isError, false, "presentation does not rewrite the producer or host result");
	}
	assert.equal(web.result(result([], { details: { error: false } })).reportedFailure, undefined);
	assert.equal(compileProjection(declaration({ type: "object" })).result(result([], { details: { error: true } })).reportedFailure, undefined);
});

test("diagnostic coverage counts confirmed checks rather than findings or files merely selected", () => {
	const diagnostics = compileProjection(declaration({ type: "object", properties: {
		source: { type: "string", enum: ["session", "lsp"] }, scope: { type: "string", enum: ["paths", "workspace"] },
		mode: { type: "string", enum: ["delta", "all", "full"] }, paths: { type: "array", items: { type: "string" } }, path: { type: "string" },
	} }));
	const request = diagnostics.request({});
	const project = (details: JsonObject) => diagnostics.result(result([{ kind: "text", text: "Original diagnostic report" }], { details }), request);
	assert.deepEqual(project({ filesChecked: 2, outcomeCounts: { clean: 1, findings: 1, failed: 0 } }).targetCoverage,
		{ kind: "diagnostics", completedTargets: 2, attemptedTargets: 2 });
	assert.deepEqual(project({ filesChecked: 2, outcomeCounts: { clean: 0, findings: 1, failed: 1 } }).targetCoverage,
		{ kind: "diagnostics", completedTargets: 1, attemptedTargets: 2 });
	assert.deepEqual(project({ filesChecked: 1, outcomeCounts: { clean: 0, findings: 0, failed: 1 } }).targetCoverage,
		{ kind: "diagnostics", completedTargets: 0, attemptedTargets: 1 });
	assert.deepEqual(project({ filesChecked: 2, outcomeCounts: { clean: 1, findings: 0, debug: false, internalId: 382 } }).targetCoverage,
		{ kind: "diagnostics", completedTargets: 1, attemptedTargets: 2 });
	for (const details of [{ filesChecked: 1 }, { filesChecked: 1, outcomeCounts: { clean: 1, findings: 1 } },
		{ filesChecked: 1, outcomeCounts: { clean: 0, findings: 0, failed: -1 } }]) {
		const view = project(details);
		assert.equal(view.targetCoverage, undefined);
		assert.deepEqual(view.parts, [{ kind: "original-content" }]);
	}
});

test("session input preserves its declared encoding and refuses conflicting forms", () => {
	const session = compileProjection(declaration({
		type: "object", required: ["session_id"],
		properties: {
			session_id: { type: "number", description: "Identifier of the running session." },
			chars: { type: "string", description: "C-style escapes sent to stdin. Use chars_b64 for base64." },
			chars_b64: { type: "string", description: "Raw bytes encoded as base64." },
			yield_time_ms: { type: "number", description: "Attachment wait in milliseconds." },
			yield_until: { type: "string", format: "date-time", description: "Absolute RFC 3339 UTC deadline for an empty poll." },
		},
	}));
	assert.deepEqual(session.request({ session_id: 5, chars: "\\n" }), {
		kind: "session.send", sessionId: 5, input: { encoding: "utf8", text: "\\n" },
	});
	assert.deepEqual(session.request({ session_id: 5, chars_b64: "AA==" }), {
		kind: "session.send", sessionId: 5, input: { encoding: "base64", text: "AA==" },
	});
	assert.deepEqual(session.request({ session_id: 5, chars_b64: "  ", yield_until: "2026-07-21T18:30:00Z" }), {
		kind: "session.poll", sessionId: 5, wait: { untilUtc: "2026-07-21T18:30:00Z" },
	});
	assert.deepEqual(session.request({ session_id: 5, yield_until: "2026-02-29T18:30:00Z" }), { kind: "session.unknown", sessionId: 5 });
	assert.deepEqual(session.request({ session_id: 5, chars: "send", yield_until: "2026-07-21T18:30:00Z" }), { kind: "session.unknown", sessionId: 5 });
});

test("a failed poll may supply output without a delivery receipt or inferred continuation", () => {
	const session = compileProjection(declaration({
		type: "object", required: ["session_id"], properties: { session_id: { type: "number" }, chars: { type: "string" } },
	}));
	const poll = session.request({ session_id: 0 });
	const delivery = { content: [], isError: true, details: { session_id: 0, output: "failure text" } };
	const failed = session.result(delivery, poll);
	assert.equal(failed.output, "failure text");
	assert.equal(failed.outputReceipt, undefined);
	assert.equal(failed.process, undefined);

	const chunk = { ...delivery, details: { session_id: 0, chunkId: "c1", originalTokenCount: 10, wallTimeSeconds: 0.2 } };
	assert.equal(session.result(chunk, poll).process, undefined);
	assert.deepEqual(session.result({ ...chunk, structuredContent: { running: true } }, poll).process,
		{ state: "active", sessionId: 0 });
	assert.deepEqual(session.result({ ...chunk, structuredContent: { exit_code: 7 } }, poll).process,
		{ state: "exited", exitCode: 7 });

	const empty = session.result({ ...delivery, isError: false, details: { session_id: 0, output: "" } }, poll);
	assert.equal(empty.output, "");
	assert.equal(empty.outputReceipt, "empty");
});

test("a session action needs complete and unambiguous values, not a closed list of optional declarations", () => {
	const properties = {
		session_id: { type: "number" }, chars: { type: "string" }, terminate: { type: "boolean" },
		yield_time_ms: { type: "number" }, max_output_tokens: { type: "number" },
	};
	const compile = (extra: Schema = {}, required = ["session_id"]) => compileProjection(declaration({
		type: "object", properties: { ...properties, ...extra }, required,
	}));
	const args = { session_id: 3 };
	for (const extra of [{}, { yield_until: { type: "string", format: "date-time" } },
		{ future: { type: "boolean" }, label: { type: "string", description: "Optional input label" } }]) {
		const session = compile(extra);
		for (const input of [{}, { chars: "", terminate: false }, { yield_time_ms: 0, max_output_tokens: 50 }]) {
			assert.equal(session.request({ ...args, ...input }).kind, "session.poll");
		}
		for (const chars of [" ", "\x03", "hello"]) {
			assert.equal(session.request({ ...args, chars, terminate: false }).kind, "session.send");
		}
		assert.equal(session.request({ ...args, terminate: true }).kind, "session.terminate");
		for (const conflict of [{ yield_time_ms: 0 }, { max_output_tokens: 50 }, { future: false }]) {
			assert.equal(session.request({ ...args, terminate: true, ...conflict }).kind, "session.terminate");
		}
		assert.equal(session.request({ ...args, terminate: true, chars: "go" }).kind, "session.unknown");
		for (const input of [{ chars: 123 }, { terminate: "true" }, { yield_time_ms: "0" }, { session_id: -1 }]) {
			assert.equal(session.request({ ...args, ...input }).kind, "session.unknown");
		}
	}

	const stop = { ...args, terminate: true };
	const summary = { type: ["string", "null"], default: null, description: "[pi-transcript-ui intent] Optional purpose" };
	assert.equal(compile({ displaySummary: summary }).request(args).kind, "session.poll");
	assert.equal(compile({ displaySummary: summary }).request({ ...stop, displaySummary: null }).kind, "session.terminate");
	assert.equal(compile({ displaySummary: { ...summary, description: "[intent] Optional purpose" } }).request({ ...stop, displaySummary: "why" }).kind, "session.terminate");
	assert.equal(compile({ displaySummary: { type: "string" } }).request({ ...stop, displaySummary: "text" }).kind, "session.terminate");
	assert.equal(compile({ terminate: { type: "boolean", default: true } }).request(args).kind, "session.unknown");
	assert.equal(compile({ chars: { type: "string", default: "" } }, ["session_id", "chars"]).request(args).kind, "session.unknown");

	const label = stringField("Display label for stdin history, never sent to the process.");
	assert.equal(compile({ label }).request(args).kind, "session.poll");
	assert.equal(compile({ label }).request({ ...args, label: "history" }).kind, "session.poll");
	assert.deepEqual(compile({ sessionId: { type: "number" } }).request(args), { kind: "session.unknown", sessionId: null });
	assert.equal(compile({ chars: { type: "string", default: "x" } }).request(args).kind, "session.unknown");
	assert.equal(compile({ future: { type: "boolean", default: false } }).request(args).kind, "session.poll");
	assert.equal(compile({ chars: { type: "string", format: "byte" } }).request({ ...args, chars: "QQ==" }).kind, "session.unknown");
	assert.equal(compile({ terminate: { type: "boolean", default: false } }).request(args).kind, "session.poll");
	assert.equal(compile({ chars_b64: { type: "string" } }).request({ ...args, chars: "x", chars_b64: "YQ==" }).kind, "session.unknown");
});

test("unresolved channel alternatives can veto but never establish a session action", () => {
	const field = { type: "string" }, ref = { $ref: "#/$defs/unknown" };
	const project = (extra: Schema) => compileProjection(declaration({ type: "object", required: ["session_id"],
		properties: { session_id: { type: "integer" }, chars: field, ...extra } }));
	const args = { session_id: 2 };
	for (const operator of ["anyOf", "oneOf", "allOf"]) {
		const other = operator === "allOf" ? {} : { type: "null" };
		const option = { [operator]: [ref, other] };
		const competing = project({ data: { ...option, description: "Send input to the process." } });
		assert.equal(competing.request(args).kind, "session.unknown");
		assert.equal(competing.request({ ...args, chars: "text" }).kind, "session.unknown");
		assert.equal(project({ sessionId: { [operator]: [{}, other] } }).request(args).kind, "session.unknown");
		assert.equal(project({ chars_b64: { [operator]: [field, ref] } }).request(args).kind, "session.unknown");
		assert.equal(project({ label: option }).request(args).kind, "session.poll");
		const resolved = { [operator]: [{ $ref: "#/properties/chars" }, other] };
		assert.equal(project({ label: resolved }).request(args).kind, "session.poll");
	}
	const data = { oneOf: [{ allOf: [{ ...ref, description: "Text for stdin." }] }, { type: "null" }] };
	assert.equal(project({ data }).request(args).kind, "session.unknown");
	assert.equal(project({ sessionId: { anyOf: [field, { type: "null" }] } }).request(args).kind, "session.poll");
	for (const field of [{ type: "string" }, { type: "null" }]) {
		const annotation = { description: "Correlation UUID" };
		for (const allOf of [[field, annotation], [annotation, field]]) {
			assert.equal(project({ sessionId: { allOf } }).request(args).kind, "session.poll");
		}
	}
	assert.equal(project({ chars_b64: { allOf: [ref, { type: "null" }] } }).request(args).kind, "session.poll");
	assert.equal(project({ label: { anyOf: [false, field] } }).request(args).kind, "session.poll");
	assert.equal(project({ data: true }).request(args).kind, "session.unknown");
	assert.equal(project({ chars: true }).request(args).kind, "session.unknown");
});

test("continuation receipt requires compatible explicit or inactive controls", () => {
	const cell_id = { type: "string" }, flag = { type: "boolean" }, number = { type: "integer" };
	const details = { codeMode: true, cellId: "c", status: "result", statusPrefix: false };
	const delivery = result([{ kind: "text", text: "body" }], { details });
	function outcome(fields: Schema | undefined, options: JsonObject, required = ["cell_id"], root: Schema = {}) {
		const tool = fields && declaration({ ...root, type: "object", required, properties: { cell_id, ...fields } },
			{ description: "Resume or terminate a yielded script." });
		const input = { cell_id: "c", ...options };
		const request = compileProjection(tool).request(input);
		return projectCell({ declaration: tool, input, request, partial: false }, delivery, undefined, compileProjection)?.outcome;
	}

	const controls = { terminate: flag, yield_time_ms: { ...number, default: 10000, minimum: 0 }, max_tokens: { ...number, default: 100 } };
	assert.equal(outcome(controls, { yield_time_ms: 0, max_tokens: 1, terminate: null }), "received");
	assert.equal(outcome(controls, { terminate: true }), "stop-requested");
	assert.equal(outcome({ ...controls, note: cell_id }, { note: null }), "received");
	assert.equal(outcome({ ...controls, note: cell_id }, { note: "active" }), "received");
	assert.equal(outcome({}, { terminate: true }), undefined);
	assert.equal(outcome(controls, {}, ["cell_id"], { allOf: [{ required: ["other"] }] }), undefined);
	assert.equal(outcome({ cell_id: { ...cell_id, enum: ["other"] } }, {}), undefined);
	assert.equal(outcome({ cell_id: { ...cell_id, format: "uuid" } }, {}), undefined);
	assert.equal(outcome(controls, { future: false }), "received");
	assert.equal(outcome(controls, { yield_time_ms: "0" }), undefined);
	assert.equal(outcome(controls, { max_tokens: -1 }), undefined);
	for (const key of Object.keys(controls)) {
		assert.equal(outcome(controls, {}, ["cell_id", key]), undefined);
		assert.equal(outcome(controls, { [key]: null }, ["cell_id", key]), undefined);
		assert.equal(outcome({ ...controls, [key]: cell_id }, {}), undefined);
	}
	for (const terminate of [{ type: ["boolean", "null"] }, { anyOf: [flag, { type: "null" }] }, { oneOf: [{ type: "null" }, flag] }]) {
		assert.equal(outcome({ terminate }, { terminate: null }, ["cell_id", "terminate"]), "received");
		assert.equal(outcome({ terminate: { ...terminate, default: true } }, { terminate: null }), undefined);
	}
	const implicit = { terminate: { ...flag, default: true } };
	assert.equal(outcome(implicit, {}), undefined);
	assert.equal(outcome(implicit, { terminate: false }), "received");
	for (const terminate of [{ anyOf: [flag, { $ref: "#/$defs/mode" }] },
		{ anyOf: [flag, { type: "null" }], const: false }, { ...flag, if: { const: true }, then: { not: {} } },
		{ oneOf: [{ type: "null", $ref: "#/$defs/mode" }, flag] }, { ...flag, const: false }]) {
		assert.equal(outcome({ terminate }, { terminate: true }), undefined);
	}
	assert.equal(outcome(undefined, { terminate: true }), "stop-requested");
	assert.equal(outcome(undefined, { terminate: null, max_tokens: null }), "received");
	assert.equal(outcome(undefined, { future: true }), "received");
	for (const displaySummary of [null, "waiting"]) assert.equal(outcome(undefined, { displaySummary }), "received");
	assert.equal(outcome({ displaySummary: cell_id }, { displaySummary: "waiting" }), "received");
	assert.equal(outcome(undefined, { displaySummary: false }), "received");
});

test("session actions follow effective arguments without dropping raw or ambiguous input", () => {
	const base = { session_id: { type: "integer" }, chars: { type: "string" }, terminate: { type: "boolean", description: "Stop; omit other options" } };
	const project = (extra: Schema, required = ["session_id"]) => compileProjection(declaration({
		type: "object", properties: { ...base, ...extra }, required,
	}));
	const args = Object.freeze({ session_id: 3, chars: null, terminate: null });
	const session = project({});
	assert.equal(session.request(args).kind, "session.poll");
	assert.equal(session.request({ ...args, chars: "x" }).kind, "session.send");
	assert.equal(session.request({ ...args, terminate: true }).kind, "session.terminate");
	assert.equal(project({}, ["session_id", "chars"]).request(args).kind, "session.unknown");
	const chars = { type: ["string", "null"] };
	for (const terminate of [base.terminate, { anyOf: [base.terminate, { type: "null" }] }, { oneOf: [{ type: "null" }, base.terminate] },
		{ type: "boolean", description: "Pass only the session identifier and this flag." }, { type: "boolean" }]) {
		const strict = project({ chars, terminate });
		assert.equal(strict.request({ ...args, terminate: true }).kind, "session.terminate");
		assert.equal(strict.request({ ...args, chars: "", terminate: true }).kind, "session.unknown");
	}
	for (const extra of [{ data: { description: "Send input to the process" } }, { sessionId: { $ref: "#/$defs/id" } }]) {
		assert.equal(project(extra).request(args).kind, "session.unknown");
	}
	for (const future of [{}, { type: ["string", "null"] }, { $ref: "#/$defs/option" }]) {
		assert.equal(project({ future }).request({ ...args, future: null }).kind, "session.poll");
	}
});

test("control constraints and defaults survive nullable wrappers in both families", () => {
	const id = { type: "integer" }, text = { type: "string" }, flag = { type: "boolean" };
	const wait = { ...id, default: 10000, minimum: 0, examples: [30] };
	const delivery = result([{ kind: "text", text: "body" }], { details: { codeMode: true, cellId: "c", status: "result", statusPrefix: false } });
	function check(controls: Schema, values: JsonObject, expected: "check" | "stop" | "unknown", required: string[] = [], root: Schema = {}) {
		const shell = declaration({ type: "object", required: ["session_id", ...required], ...root,
			properties: { session_id: id, chars: text, ...controls } });
		const request = compileProjection(shell).request({ session_id: 3, ...values });
		const tool = declaration({ type: "object", required: ["cell_id", ...required], ...root,
			properties: { cell_id: text, ...controls } }, { description: "Resume a yielded script." });
		const input = { cell_id: "c", ...values };
		const view = projectCell({ declaration: tool, input, request: compileProjection(tool).request(input), partial: false },
			delivery, undefined, compileProjection);
		assert.deepEqual([request.kind, view?.outcome], { check: ["session.poll", "received"],
			stop: ["session.terminate", "stop-requested"], unknown: ["session.unknown", undefined] }[expected], JSON.stringify({ controls, values }));
	}
	for (const union of ["anyOf", "oneOf"]) {
		const wrap = (field: Schema) => ({ [union]: [field, { type: "null" }], examples: [null] });
		const fields = { yield_time_ms: wrap(wait), terminate: wrap({ ...flag, default: false }) };
		check(fields, { yield_time_ms: null, terminate: null }, "check", Object.keys(fields));
		check(fields, { yield_time_ms: null, terminate: true }, "stop", Object.keys(fields));
		check(fields, { yield_time_ms: null }, "unknown", Object.keys(fields));
		const implicit = { terminate: wrap({ ...flag, default: true }) };
		check(implicit, {}, "unknown");
		check(implicit, { terminate: null }, "unknown");
		check(implicit, { terminate: false }, "check");
		check({ terminate: { ...implicit.terminate, default: false } }, {}, "unknown");
		check({ terminate: wrap({ ...flag, const: false }) }, { terminate: true }, "unknown");
		check({ yield_time_ms: { ...wrap(wait), exclusiveMaximum: 12 } }, { yield_time_ms: 12 }, "unknown");
		check({ future: wrap({ ...flag, default: true }) }, {}, "check");
		const intent = { ...wrap({ ...text, description: "[intent] Label", enum: ["valid"] }), description: "Optional field" };
		check({ displaySummary: intent }, { displaySummary: "valid" }, "check");
		check({ displaySummary: intent }, { displaySummary: "other" }, "check");
		check({ displaySummary: { ...intent, default: 123 } }, {}, "check");
	}
	check({ terminate: { ...flag, const: false } }, { terminate: true }, "unknown");
	check({ terminate: { allOf: [flag, { enum: [false] }] } }, { terminate: false }, "check");
	check({ terminate: { oneOf: [flag, { const: true }] } }, { terminate: true }, "unknown");
	check({ yield_time_ms: wait }, { yield_time_ms: 0.5 }, "unknown");

	for (const container of ["$defs", "definitions"]) {
		const mode = { $ref: `#/${container}/flag` };
		check({ mode }, {}, "check", [], { [container]: { flag } });
		check({ mode }, {}, "check", [], { [container]: { flag: { ...flag, default: true } } });
		check({ mode }, {}, "check", [], { [container]: { flag: mode } });
		check({ mode: { allOf: [mode, { if: flag, then: mode }] } }, {}, "check", [], { [container]: { flag } });
	}

	check({ mode: { $ref: "#/$defs/options/properties/flag" } }, {}, "check", [],
		{ $defs: { options: { type: "object", properties: { flag: { ...flag, default: true } } } } });
	check({ mode: { if: flag, then: { default: true } } }, {}, "check");
	check({ mode: { dependentSchemas: { profile: { default: { enabled: true } } } } }, {}, "check");
	check({ mode: { $ref: "#/properties/terminate" }, terminate: { ...flag, default: true } }, { terminate: false }, "check");
	check({}, {}, "unknown", [], { allOf: [{ required: ["missing"] }] });
});

test("a current recording survives an invalid target constraint but cannot authorize a receipt", () => {
	const input = { cell_id: "c" };
	const recorded = { complete: true, calls: [{ id: "i", name: "child", arguments: {}, declaration: undefined, settled: true }] };
	const details = { codeMode: true, cellId: "c", status: "result", statusPrefix: false };
	const view = (target: Schema, cellId = "c") => {
		const tool = declaration({ required: ["cell_id"], properties: { cell_id: target } });
		return projectCell({ declaration: tool, request: compileProjection(tool).request(input), input, partial: false },
			result([{ kind: "text", text: "body" }], { details: { ...details, cellId } }), recorded, compileProjection);
	};
	for (const target of [{ type: "string" }, { enum: ["c"] }, { const: "c" }]) assert.equal(view(target)?.outcome, "received");
	assert.equal(view({ const: 1 }), undefined);
	for (const target of [{ type: "string", enum: ["other"] }, { enum: ["other"] }, { const: "other" }, { type: "string", minLength: 2 }]) {
		const current = view(target);
		assert.deepEqual(Array.from(current?.activity.keys() ?? [], call => call.name), ["child"]);
		assert.equal(current?.outcome, undefined);
		assert.equal(current?.notice, undefined);
		assert.equal(view(target, "other"), undefined);
	}
	const invalid = declaration({ required: ["cell_id"], properties: { cell_id: { type: "string", const: "other" } } });
	assert.equal(projectCell({ name: "wait", declaration: invalid, input, request: { kind: "uninterpreted" }, partial: true },
		result([], { details: { calls: [] } }), undefined, compileProjection), undefined);
});

test("a missing parent status preserves a matched child exit and a script failure, but not a receipt", () => {
	const input = { code: "example()" };
	const parent = declaration({ required: ["code"], properties: { code: { type: "string" } } });
	const request = compileProjection(parent, "exec").request(input);
	const child = { id: "a", name: "exec_command", settled: true, arguments: { cmd: "build" },
		declaration: declaration({ required: ["cmd"], properties: { cmd: { type: "string" } } }) };
	const trace = { name: child.name, nativeCallIds: [child.id], status: "done", result: { details: { exit_code: 7 } } };
	const view = (extra: JsonObject) => projectCell({ name: "exec", declaration: parent, input, request, partial: false },
		result([], { details: { codeMode: true, cellId: "c", traces: [trace], ...extra } }), { complete: true, calls: [child] }, compileProjection);
	assert.deepEqual(view({})?.activity.get(child)?.report?.process, { state: "exited", exitCode: 7 });
	assert.equal(view({})?.outcome, undefined);
	const resumed = projectCell({ declaration: undefined, input, request: { kind: "uninterpreted" }, partial: false },
		result([], { details: { codeMode: true, cellId: "c", traces: [trace] } }), { complete: true, calls: [child] }, compileProjection);
	assert.deepEqual(resumed?.activity.get(child)?.report?.process, { state: "exited", exitCode: 7 });
	assert.equal(resumed?.outcome, undefined);
	const failed = view({ scriptError: { message: "script stopped", debug: true } });
	assert.equal(failed?.outcome, "failed");
	assert.equal(failed?.notice, "script stopped");
});

function omittedLaunchFixture() {
	const input = { code: "example()" };
	const parent = declaration({ required: ["code"], properties: { code: { type: "string" } } });
	const request = compileProjection(parent, "exec").request(input);
	const text = { type: "string" };
	const schema = { required: ["cmd", "workdir"], properties: { cmd: { ...text, minLength: 3 }, workdir: text, login: { type: "boolean" } } };
	const valid = { cmd: "echo 한글", workdir: "src" };
	const failure = { failure_message: "refused", exit_code: 7 };
	function activity(args: JsonObject | undefined, shape: Schema = schema, preview = false, report: JsonObject = failure) {
		const child = { id: "a", name: "exec_command", declaration: declaration(shape), settled: true, arguments: undefined,
			omittedBytes: Buffer.byteLength(JSON.stringify(args ?? valid)) };
		const trace = { name: child.name, nativeCallIds: [child.id], status: "done", preview,
			...(args === undefined ? {} : { input: args }), result: { details: report } };
		const details = { codeMode: true, cellId: "c", status: "result", traces: [trace] };
		const view = projectCell({ name: "exec", declaration: parent, input, request, partial: false }, result([], { details }),
			{ complete: false, calls: [child] }, compileProjection);
		const entry = view?.activity.get(child);
		assert.ok(entry);
		const { process, reportedFailure, outputReceipt, termination } = entry.report ?? {};
		const outcome = process || reportedFailure || outputReceipt || termination
			? { ...(process && { process }), ...(reportedFailure && { reportedFailure }),
				...(outputReceipt && { outputReceipt }), ...(termination && { termination }) } : undefined;
		return { request: entry.request, outcome };
	}
	return { activity, schema, valid };
}

test("shell results are independent of optional input and declaration constraints", () => {
	const { activity, schema, valid } = omittedLaunchFixture();
	const ordinary = activity(valid);
	assert.deepEqual(ordinary.outcome, { process: { state: "exited", exitCode: 7 }, reportedFailure: true });
	const strict = { ...schema, additionalProperties: false, properties: { ...schema.properties, timeout_ms: { type: "number" } } };
	for (const extra of [{ extra: { note: "caller" } }, { workdir: 5 }, { login: "on" }, { timeout: 5000 }, { timeout_ms: -1 }]) {
		const args = { ...valid, ...extra };
		for (const shape of [schema, strict]) {
			const saved = activity(args, shape, true);
			assert.deepEqual(saved.outcome, ordinary.outcome);
			assert.deepEqual(saved.request, compileProjection(declaration(shape), "exec_command").request(args));
			assert.equal(saved.request.kind === "shell.launch" && saved.request.command, valid.cmd);
		}
	}
	for (const invalid of [{ cmd: "" }, { cmd: [] }, { ...valid, dry_run: true }, { ...valid, command: "other" }]) {
		assert.deepEqual(activity(invalid).outcome, ordinary.outcome);
	}
});

test("opaque interpreter choices can corroborate a launch but cannot select its syntax", () => {
	const { activity, schema, valid } = omittedLaunchFixture();
	const text = { type: "string" };
	const interpreter = (shell: Schema) => ({ ...schema, properties: { ...schema.properties, shell } });
	const bounded = { anyOf: [{ ...text, minLength: 3, pattern: "^/" }, { type: "array", minItems: 1, items: text }] };
	const alternative = { oneOf: [{ ...text, pattern: "^/" }, { ...text, pattern: "^[a-z]" }] };
	const argv = { type: "array", enum: [["bash", "-lc"], ["zsh", "-c"]] };
	const config = { type: "object", const: { name: "bash", login: true } };
	const known = activity(valid);
	for (const [field, shell] of [
		[bounded, "/bin/bash"], [bounded, ["bash"]], [alternative, "/bin/bash"],
		[argv, ["bash", "-lc"]], [config, { login: true, name: "bash" }],
	] as const) {
		const shape = interpreter(field);
		const args = { ...valid, shell };
		const entry = activity(args, shape);
		assert.deepEqual(entry.outcome, known.outcome);
		assert.deepEqual(entry.request, { kind: "shell.launch", command: valid.cmd, cwd: valid.workdir, shell: null });
		assert.deepEqual(compileProjection(declaration(shape), "exec_command").request(args),
			{ kind: "shell.launch", command: valid.cmd, cwd: valid.workdir, shell: null });
	}
	for (const shell of ["/", [], false, {}]) assert.deepEqual(activity({ ...valid, shell }, interpreter(bounded)).outcome, known.outcome);
});

test("an invalid or negative wait drops the wait, not the command or exit", () => {
	const { activity, schema, valid } = omittedLaunchFixture();
	const wait = (minimum: number, defaults: Schema = {}) => ({ ...schema, properties: { ...schema.properties,
		yield_time_ms: { type: "number", minimum, ...defaults } } });
	for (const shape of [wait(-1), wait(0), wait(-1, { default: -1 }), wait(0, { default: -1 })]) {
		assert.deepEqual(activity({ ...valid, yield_time_ms: -1 }, shape), activity(valid));
		assert.deepEqual(activity(valid, shape, true), activity(valid));
	}
	const override = { ...valid, yield_time_ms: 0 };
	const entry = activity(override, wait(-1, { default: -1 }), false, { session_id: 17, output: "" });
	assert.deepEqual(entry.outcome?.process, { state: "active", sessionId: 17 });
	assert.deepEqual(entry.request, { kind: "shell.launch", command: valid.cmd, cwd: valid.workdir, wait: { milliseconds: 0 } });
});

test("recorded child outcomes survive clipped, wrapped, missing and extra input independently", () => {
	const patch = "*** Begin Patch\n*** Update File: alpha.ts\n@@\n-before\n+after\n*** End Patch";
	const command = { cmd: "build project" };
	function entry(name: string, args: Json | undefined, input: Json, details: JsonObject, preview = false, error = false) {
		const child = { id: "id", name, arguments: args, declaration: undefined, settled: true, isError: error,
			...(args === undefined && { omittedBytes: Buffer.byteLength(JSON.stringify(name === "apply_patch" ? { input: patch } : command)) }) };
		const trace = { name, nativeCallIds: ["id"], status: error ? "error" : "done", preview, input, result: { details } };
		const view = projectCell({ name: "exec", declaration: undefined, request: { kind: "program.javascript", source: "x()" },
			input: { code: "x()" }, partial: false }, result([], { details: { codeMode: true, cellId: "c", status: "result", traces: [trace] } }),
			{ complete: false, calls: [child] }, compileProjection);
		const found = view?.activity.get(child);
		assert.ok(found);
		return found;
	}
	const exit = { exit_code: 7 };
	for (const [args, input, preview] of [[command, { ...command, cwd: "/repo" }, false], [command, { cmd: "build…" }, true],
		[undefined, command, true], [undefined, { cmd: [] }, false]] as const) {
		const view = entry("exec_command", args, input, { ...exit, trace_truncated: true }, preview);
		assert.equal(view.header.detail, "exit 7");
		assert.equal(view.header.label, "Run failed");
		if (args || input === command) assert.equal(view.header.target, command.cmd);
	}
	const clipped = entry("exec_command", undefined, { cmd: "bui" }, exit, true);
	assert.equal(clipped.header.target, "bui…");
	assert.equal(clipped.source, undefined);
	assert.equal(clipped.header.detail, "exit 7");
	assert.equal(entry("exec_command", command, { cmd: "other" }, exit).report, undefined);
	assert.equal(entry("write_stdin", { session_id: 7 }, { session_id: 11 }, exit, true).report, undefined);
	for (const [name, preview] of [["apply_patch", { dry_run: true }], ["apply_patch", { input: patch.slice(0, -18), dry_run: true }],
		["write", { path: "a.ts", content: "x", dryRun: true }], ["edit", { path: "a.ts", oldText: "a", newText: "b", apply: false }]] as const) {
		const recorded = entry(name, undefined, preview, { status: "success" }, true);
		assert.equal(recorded.header.label, "Previewed changes");
		assert.equal(recorded.source, undefined);
	}
	const restored = entry("apply_patch", undefined, patch, { status: "failed" }, true, true);
	assert.equal(restored.request.kind, "change.patch");
	assert.equal(restored.header.label, "Patch failed");
	assert.ok(restored.report);
	const write = entry("write", undefined, { path: "a.ts", content: "text…" }, {}, true);
	assert.equal(write.header.target, "(a.ts…)");
	assert.equal(write.header.label, "Write request");
	assert.equal(write.source, undefined);
	const edit = entry("edit", undefined, { path: "a.ts", oldText: "first", newText: "short…" }, {}, true);
	assert.equal(edit.header.target, "(a.ts…)");
	const saved = entry("apply_patch", undefined, patch.slice(0, -18), {}, true);
	assert.equal(saved.header.target, "(alpha.ts…)");
	assert.equal(saved.request.kind, "recorded");
	assert.equal(entry("apply_patch", { input: patch }, patch + "\n", { status: "failed" }).header.state, "error");
	assert.equal(entry("apply_patch", undefined, { input: patch, extra: false }, { diff: "-1 before\n+1 after" }).header.target, "alpha.ts");
	assert.equal(entry("apply_patch", { input: patch }, patch, { diff: "-1 before\n+1 after" }, true).header.label, "Applied patch");
	const active = { session_id: 17, output: "" };
	assert.equal(entry("exec_command", command, command, active, true).header.label, "Started");
	assert.equal(entry("exec_command", command, command, { ...active, trace_truncated: true }, true).header.state, "unconfirmed");
	const more = patch.replace("*** End Patch", "*** Add File: beta.ts\n+b\n*** End Patch");
	const a = "--- a/alpha.ts\n+++ b/alpha.ts\n@@ -1 +1 @@\n-before\n+after";
	const b = "--- /dev/null\n+++ b/beta.ts\n@@ -0,0 +1 @@\n+b";
	assert.equal(entry("apply_patch", more, more, { diff: a, result: { diff: b } }).header.label, "Applied patch");
	assert.equal(entry("apply_patch", more, more, { diff: a, result: { diff: b, error: { message: "disk full" } } }).header.state, "error");
	const changes = [{ path: "alpha.ts", displayDiff: "-1 before\n+1 after" }];
	assert.equal(entry("apply_patch", more, more, { status: "success", changes }).header.label, "Applied patch");
	assert.equal(entry("apply_patch", more, more, { changes }).header.label, "Patch request");
	const move = patch.replace("\n@@", "\n*** Move to: moved.ts\n@@");
	assert.equal(entry("apply_patch", move, move, { changedFiles: ["moved.ts"] }).header.label, "Applied patch");
	const edits = [{ path: "a.ts", oldText: "a", newText: "b" }, { path: "b.ts", oldText: "c", newText: "d" }];
	assert.equal(entry("edit", undefined, { edits }, {}, true).header.target, "(a.ts…)");
	for (const name of ["bash", "exec_command"]) {
		const args = { command: "ls" };
		const call = compileProjection(undefined, name);
		const request = call.request(args);
		assert.equal(entry(name, args, args, {}).header.state, "complete");
		assert.equal(entry(name, args, args, {}, true).header.state, "unconfirmed");
		assert.equal(entry(name, args, args, { running: true, exit_code: 0 }).header.state, "unconfirmed");
		assert.equal(titleFacts(name, request, undefined, true, true, false, false, true).state, "unconfirmed");
		assert.equal(titleFacts(name, request, call.result(result([]), request), true, true, false, false, true).state, "complete");
	}
});


test("a saved Read preview cannot establish how many lines were returned", () => {
	const child = { id: "read", name: "read", arguments: { path: "a.ts", offset: 11 }, declaration: undefined, settled: true };
	const target = (preview: boolean) => {
		const trace = { name: child.name, nativeCallIds: [child.id], status: "done", preview,
			result: { content: [{ type: "text", text: "one\ntwo" }] } };
		const view = projectCell({ name: "exec", declaration: undefined, request: { kind: "program.javascript", source: "x()" },
			input: { code: "x()" }, partial: false }, result([], { details: { codeMode: true, cellId: "c", status: "result", traces: [trace] } }),
			{ complete: true, calls: [child] }, compileProjection);
		return view?.activity.get(child)?.header.target;
	};
	assert.equal(target(false), "a.ts (L11–12)");
	assert.equal(target(true), "a.ts");
});

test("a saved preview retains explicit exits, not inferred receipts or foreign session facts", () => {
	const input = { code: "example()" };
	const parent = declaration({ required: ["code"], properties: { code: { type: "string" } } });
	const request = compileProjection(parent, "exec").request(input);
	const run = { cmd: "build" };
	const launch = { name: "exec_command", arguments: undefined, omittedBytes: Buffer.byteLength(JSON.stringify(run)),
		declaration: declaration({ required: ["cmd"], properties: { cmd: { type: "string" } } }) };
	const poll = { name: "write_stdin", arguments: { session_id: 17 }, declaration: declaration({ required: ["session_id"],
		properties: { session_id: { type: "number" }, chars: { type: "string" } } }) };
	function activity(call: typeof launch | typeof poll, fields: JsonObject, extra: JsonObject = {}, other?: JsonObject) {
		const child = { ...call, id: "a", settled: true };
		const trace = { name: child.name, nativeCallIds: [child.id], status: "done", preview: true, ...extra,
			result: { details: fields, ...(other && { structuredContent: other }) } };
		const details = { codeMode: true, cellId: "c", status: "result", traces: [trace] };
		const view = projectCell({ name: "exec", declaration: parent, input, request, partial: false }, result([], { details }),
			{ complete: false, calls: [child] }, compileProjection);
		const entry = view?.activity.get(child);
		assert.ok(entry);
		const { process, reportedFailure, outputReceipt, termination } = entry.report ?? {};
		assert.equal(outputReceipt, undefined);
		assert.equal(termination, undefined);
		const outcome = process || reportedFailure ? { ...(process && { process }), ...(reportedFailure && { reportedFailure }) } : undefined;
		return { request: entry.request, outcome };
	}

	const failure = { failure_message: "rejected", exit_code: 7, output: "" };
	const failed = { reportedFailure: true };
	const exit = { state: "exited", exitCode: 7 };
	assert.deepEqual(activity(launch, failure).outcome, { ...failed, process: exit });
	const withInput = activity(launch, failure, { input: run });
	assert.deepEqual(withInput.request, { kind: "shell.launch", command: run.cmd });
	assert.deepEqual(withInput.outcome, { ...failed, process: exit });
	const invalid = { cmd: 1234567 };
	assert.equal(Buffer.byteLength(JSON.stringify(invalid)), launch.omittedBytes);
	assert.deepEqual(activity(launch, failure, { input: invalid }).outcome, { ...failed, process: exit });
	assert.deepEqual(activity(launch, { ...failure, session_id: 17 }).outcome, { process: exit });
	assert.deepEqual(activity(launch, failure, { preview: "true" }).outcome, { ...failed, process: exit });

	assert.deepEqual(activity(poll, { session_id: 99 }, {}, { failureMessage: "denied", sessionId: 17 }).outcome, failed);
	assert.deepEqual(activity(poll, failure, {}, { sessionId: 99 }).outcome, failed);
	assert.deepEqual(activity(poll, { ...failure, failure_message: " " }).outcome, { process: exit });
	for (const fields of [{ session_id: 99 }, { sessionId: "17" }, { session_id: 17, sessionId: 99 }]) {
		assert.equal(activity(poll, { ...failure, ...fields }).outcome, undefined);
	}
	assert.deepEqual(activity(poll, { session_id: 17, running: true, output: "" }).outcome, { process: { state: "active", sessionId: 17 } });

	const lost = { ...failure, trace_truncated: true };
	const intact = { session_id: 17, output: "", exit_code: 5 };
	for (const preview of [false, true]) {
		assert.equal(activity(poll, lost, { preview }, intact).outcome, undefined);
		assert.equal(activity(poll, intact, { preview }, lost).outcome, undefined);
		assert.deepEqual(activity(poll, lost, { preview }, { ...intact, failureMessage: "ours" }).outcome, failed);
		assert.equal(activity(poll, lost, { preview }, { ...failure, session_id: 99 }).outcome, undefined);
	}
	const direct = compileProjection(poll.declaration, poll.name);
	const delivered = direct.result(result([], { details: lost }), direct.request(poll.arguments));
	assert.equal(delivered.reportedFailure, true);
	assert.deepEqual(delivered.process, { state: "exited", exitCode: 7 });
});

test("a matched trace supplies an omitted input even when the declaration permits several actions", () => {
	const input = { code: "example()" };
	const parent = declaration({ type: "object", required: ["code"], properties: { code: { type: "string" } } });
	const request = compileProjection(parent, "exec").request(input);
	const text = { type: "string" };
	const item = (properties: JsonObject, required: string[]) => ({ type: "array", items: { type: "object", properties, required } });
	const rewrite = declaration({ required: ["lang", "pattern", "rewrite"], properties: {
		lang: { ...text, enum: ["ts", "js"] }, pattern: stringField("AST pattern to match"), rewrite: text, apply: { type: "boolean" },
	} });
	const open = item({ ref_id: text }, ["ref_id"]);
	const web = declaration({ type: "object", properties: { search_query: item({ q: text }, ["q"]), open, click: open, find: open } });
	const edit = declaration({ properties: { path: text, oldText: text, newText: text, patch: stringField("Codex-style patch"),
		multi: item({ path: text, oldText: text, newText: text }, ["oldText", "newText"]) } });
	const stored = declaration({ required: ["responseId"], properties: { responseId: text, findText: text, offset: { type: "number" } } });
	const fixed = declaration({ required: ["path"], properties: { path: text } }, { description: "View an image from the supplied path." });

	function activity(tool: EffectiveDeclaration, actual: Json, reported: Json) {
		const trace = { name: "tool", status: "done", input: reported, nativeCallIds: ["a"] };
		const details = { codeMode: true, cellId: "c", status: "result", traces: [trace] };
		const child = { id: "a", name: "tool", declaration: tool, settled: true, arguments: undefined,
			omittedBytes: Buffer.byteLength(JSON.stringify(actual)) };
		assert.equal(child.omittedBytes, Buffer.byteLength(JSON.stringify(reported)));
		const view = projectCell({ name: "exec", declaration: parent, input, request, partial: false }, result([], { details }),
			{ complete: false, calls: [child] }, compileProjection);
		return view?.activity.get(child)?.request;
	}

	const common = { lang: "ts", rewrite: "bar" };
	for (const [tool, actual, reported] of [
		[rewrite, { ...common, pattern: "foo1", apply: true }, { ...common, pattern: "foo", apply: false }],
		[web, { open: [{ ref_id: "https://a.ex" }] }, { search_query: [{ q: "abcdefghi" }] }],
		[edit, { path: "a.ts", oldText: "12345", newText: "67890" }, { patch: "*** Begin Patch\n*** End Patch         " }],
		[stored, { responseId: "r", offset: 12345 }, { responseId: "r", findText: "a" }],
	] as const) {
		const projection = compileProjection(tool, "tool");
		assert.notEqual(projection.request(actual).kind, "uninterpreted");
		assert.notEqual(projection.request(reported).kind, "uninterpreted");
		assert.deepEqual(activity(tool, actual, reported), projection.request(reported));
	}
	assert.deepEqual(activity(fixed, { path: "a.png" }, { path: "a.png" }), { kind: "image.view", path: "a.png" });
});

test("structural channels preserve literal values regardless of help text", () => {
	const base = { session_id: { type: "integer" }, chars: { type: "string" } };
	const project = (extra: Schema) => compileProjection(declaration({ required: ["session_id"], properties: { ...base, ...extra } }));
	const args = { session_id: 3 };
	for (const description of ["Base64 is not supported.", "Send input. Encoding: base64.", "입력에 대한 설명", "Optional. Text for stdin.", ""]) {
		const field = { type: "string", description };
		const session = project({ label: field, chars: field, chars_b64: field });
		assert.equal(session.request(args).kind, "session.poll");
		for (const [channel, encoding] of [["chars", "utf8"], ["chars_b64", "base64"]] as const) {
			assert.deepEqual(session.request({ ...args, [channel]: "AA==" }), {
				kind: "session.send", sessionId: 3, input: { encoding, text: "AA==" },
			});
		}
		assert.equal(project({ data: field }).request(args).kind, "session.unknown");
	}
	const encoded = { type: "string", contentEncoding: "base64" };
	assert.equal(project({ chars: encoded }).request({ ...args, chars: "AA==" }).kind, "session.unknown");
	assert.equal(project({ binary: { type: "string" } }).request(args).kind, "session.unknown");
	for (const binary of [encoded, { anyOf: [{ type: "null" }, encoded] }]) {
		assert.deepEqual(project({ binary }).request({ ...args, binary: "AA==" }), {
			kind: "session.send", sessionId: 3, input: { encoding: "base64", text: "AA==" },
		});
	}
});

test("web request projection omits only Pi-omitted nulls in sections, items and options", () => {
	const string = { type: "string" };
	const section = { type: "array", items: { type: "object", required: ["q"], properties: { q: string, recency: { type: "number" } } } };
	const web = compileProjection(declaration({ type: "object", properties: {
		search_query: section, image_query: section, open: section, click: section, find: section,
		response_length: { anyOf: [{ const: "short" }, { const: "long" }] },
		settings: { type: "object", properties: { search_context_size: string } },
	} }));
	const args = { search_query: [Object.freeze({ q: "news", recency: null })], image_query: null,
		settings: { search_context_size: null }, response_length: null };
	const expected = { kind: "web.compound", actions: [{ kind: "search", query: "news" }] };
	assert.deepEqual(web.request(args), expected);
	assert.deepEqual(web.request({ ...args, extra: null }), expected);
});

test("known nullable options can be inactive on a poll, send or stop request", () => {
	const properties = { session_id: { type: "number" }, chars: { type: ["string", "null"] },
		terminate: { anyOf: [{ type: "boolean" }, { type: "null" }] }, yield_time_ms: { type: ["number", "null"] } };
	const session = compileProjection(declaration({ type: "object", properties, required: Object.keys(properties) }));
	const args = { session_id: 2, chars: null, terminate: null, yield_time_ms: null };
	assert.equal(session.request(args).kind, "session.poll");
	assert.equal(session.request({ ...args, chars: "hello" }).kind, "session.send");
	assert.equal(session.request({ ...args, terminate: true }).kind, "session.terminate");
	assert.equal(session.request({ ...args, unknown: null }).kind, "session.poll");
	assert.equal(session.request({ session_id: 2 }).kind, "session.unknown");
	assert.equal(session.result(result([], { details: { running: true, session_id: 2 } })).process, undefined);
});

test("execution needs compatible facets and does not borrow unrelated description hints", () => {
	const text = { type: "string" };
	const tool = (properties: Schema, required: string[], name?: string) => compileProjection(declaration({ type: "object", properties, required }), name);
	const named = tool({ code: text }, ["code"], "exec");
	assert.equal(named.request({ code: "x()" }).kind, "program.javascript");
	assert.equal(named.request({ code: "x()", cmd: "x" }).kind, "uninterpreted");
	assert.equal(tool({ code: text, language: text }, ["code"], "exec").request({ code: "x", language: "sql" }).kind, "uninterpreted");
	assert.equal(tool({ code: text, tracking: text }, ["code", "tracking"], "exec").request({ code: "x", tracking: "y" }).kind, "program.javascript");
	const choice = { anyOf: [{ ...text, enum: ["x"] }, { type: "null" }] };
	assert.equal(tool({ code: choice }, ["code"], "exec").request({ code: "x" }).kind, "uninterpreted");

	const tty = { type: "boolean" }, cmd = { ...text, description: "Shell command to run." };
	for (const branch of [{ type: "null" }, { const: null }, { enum: [null] }]) {
		const source = { anyOf: [text, branch] };
		assert.equal(tool({ code: source }, ["code"], "exec").request({ code: "x" }).kind, "program.javascript");
		assert.equal(tool({ cmd: source, tty }, ["cmd"]).request({ cmd: "x" }).kind, "shell.launch");
	}
	for (const alternative of [text, { $ref: "#/$defs/unknown" }]) {
		const ambiguous = tool({ cmd, tty: { anyOf: [tty, alternative] } }, ["cmd"], "lookup");
		assert.equal(ambiguous.request({ cmd: "x" }).kind, "uninterpreted");
	}
	assert.equal(tool({ cmd, tty }, ["cmd"], "renamed").request({ cmd: "x" }).kind, "shell.launch");
	const strict = tool({ session_id: { type: "integer" }, chars: { anyOf: [text, { type: "null" }],
		description: "Path to the file to read" } }, ["session_id", "chars"]);
	assert.equal(strict.request({ session_id: 3, chars: "x" }).kind, "session.send");
});

test("JavaScript object schemas beat sampling metadata; TypeScript bindings remain literal", () => {
	const javascript = compileProjection(declaration({
		type: "object", required: ["code"], properties: { code: { type: "string", description: "Raw JavaScript source." } },
	}, { description: "Run JavaScript that calls tools.", sampling: { expression: "a transport grammar" } }), "codemode");
	assert.deepEqual(javascript.request({ code: "// @options: {}\nprint(1)" }), {
		kind: "program.javascript", source: "// @options: {}\nprint(1)",
	});
	assert.deepEqual(javascript.request("print(1)"), { kind: "uninterpreted" });
	const inspected = declaration({ type: "object", required: ["code"], properties: { code: { type: "string", description: "Raw JavaScript source." } } },
		{ description: "Inspect JavaScript source without evaluating it." });
	assert.deepEqual(compileProjection(inspected).request({ code: "print(1)" }), { kind: "uninterpreted" });
	assert.deepEqual(compileProjection({ ...inspected, description: "Do not execute JavaScript; store the source." }).request({ code: "print(1)" }), { kind: "uninterpreted" });

	const typescript = compileProjection(declaration({
		type: "object", required: ["code"],
		properties: {
			code: { type: "string", description: "TypeScript code body." },
			strings: { type: "object", additionalProperties: { type: "string" }, description: "Named string constants." },
			resultFormat: { type: "string", enum: ["json", "text"] },
		},
	}, { description: "Execute TypeScript code that calls tools." }));
	assert.deepEqual(typescript.request({ code: "print(π.message)", strings: { message: "a\nb" }, resultFormat: "text" }), {
		kind: "program.typescript", source: "print(π.message)", strings: { message: "a\nb" },
	});
});

test("nullable TypeScript options preserve the source, bindings and recorded activity", () => {
	const code = { type: "string" }, bindings = { type: "object", additionalProperties: code };
	const format = { ...code, enum: ["json", "text", "auto"] };
	const source = "print(π.message)", strings = { message: "a\nb" };
	const expected = { kind: "program.typescript", source };
	for (const union of ["anyOf", "oneOf"]) {
		const properties = { code, strings: { [union]: [bindings, { type: "null" }] },
			resultFormat: { [union]: [{ type: "null" }, format] } };
		const tool = declaration({ type: "object", properties, required: Object.keys(properties) });
		const projection = compileProjection(tool, "codemode");
		const input = Object.freeze({ code: source, strings: null, resultFormat: null });
		const request = projection.request(input);
		assert.deepEqual(request, expected);
		assert.deepEqual(projection.request({ ...input, strings, resultFormat: "text" }), { ...expected, strings });

		for (const partial of [{ ...input, strings: { message: 42 } }, { ...input, resultFormat: "xml" }, { code: source, extra: true }]) {
			assert.deepEqual(projection.request(partial), expected);
		}
		assert.deepEqual(projection.request({ code: source, strings: { ...strings, invalid: 42 } }), { ...expected, strings });

		const view = projectCell({ name: "codemode", declaration: tool, request, input, partial: false }, result([]),
			{ complete: true, calls: [{ id: "1", name: "read", arguments: {}, declaration: undefined, settled: true }] }, compileProjection);
		assert.deepEqual(Array.from(view?.activity.keys() ?? [], call => call.name), ["read"]);
	}

	const program = compileProjection(declaration({ required: ["code"], properties: {
		code: { ...code, contentMediaType: "text/typescript" }, strings: { ...bindings, type: ["object", "null"] },
	} }));
	assert.deepEqual(program.request({ code: source, strings: null }), expected);
	assert.deepEqual(program.request({ code: source, strings: {} }), { ...expected, strings: {} });

	const restricted = compileProjection(declaration({ required: ["code", "resultFormat"], properties: {
		code, strings: bindings, resultFormat: { ...format, type: ["string", "null"] },
	} }));
	assert.deepEqual(restricted.request({ code: source, resultFormat: "json" }), expected);
	assert.deepEqual(restricted.request({ code: source, resultFormat: null }), expected);
});

test("search dialects, excludes, and string queries preserve distinct meanings", () => {
	const fff = compileProjection(declaration({
		type: "object", required: ["searchTerm"],
		properties: {
			searchTerm: { type: "string", description: "Search pattern (literal text or regex)." },
			fileFilter: { type: "string", description: "Path constraint applied to the full repo-relative path." },
			exclude: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }], description: "Exclude paths." },
			caseSensitive: { type: "boolean", description: "Force case-sensitive matching; otherwise smart-case." },
			context: { type: "number", description: "Context lines." },
		},
	}));
	assert.deepEqual(fff.request({ searchTerm: "foo", fileFilter: "src/", exclude: ["a,b", " test/"], caseSensitive: false, context: 2 }), {
		kind: "search.text", query: "foo", dialect: "auto", caseMode: "smart",
		scope: { pathExpression: "src/", exclude: { kind: "list", entries: ["a,b", " test/"] } }, contextLines: 2,
	});
	const declaredCaseMode = compileProjection(declaration({
		type: "object", required: ["pattern", "caseMode"], properties: {
			pattern: { type: "string", description: "Search pattern." },
			path: { type: "string", description: "Path constraint on repository paths." },
			caseMode: { type: "string", enum: ["sensitive", "insensitive", "smart"] },
		},
	}));
	assert.deepEqual(declaredCaseMode.request({ pattern: "foo", caseMode: "insensitive" }), {
		kind: "search.text", query: "foo", dialect: "auto", caseMode: "insensitive", scope: {},
	});
	const conflictingCaseModes = compileProjection(declaration({
		type: "object", properties: {
			pattern: { type: "string", description: "Search pattern." },
			path: { type: "string", description: "Path constraint on repository paths." },
			ignoreCase: { type: "boolean", description: "Case-insensitive matching." },
			caseSensitive: { type: "boolean", description: "Force case-sensitive matching." },
		},
	}));
	assert.deepEqual(conflictingCaseModes.request({ pattern: "foo", ignoreCase: true, caseSensitive: true }), { kind: "uninterpreted" });
	const web = compileProjection(declaration({
		type: "object",
		properties: {
			query: { type: "string", description: "Single search query." },
			queries: { type: "array", items: { type: "string" }, description: "Multiple queries searched concurrently." },
			urls: { type: "array", items: { type: "string" }, description: "Additional URLs to analyze." },
		},
	}));
	assert.deepEqual(web.request({ query: "[\"JSON\"]", queries: ["second", "first"], urls: ["https://a", "https://a"] }), {
		kind: "web.search", input: { kind: "both", query: "[\"JSON\"]", queries: ["second", "first"] },
		contextUrls: ["https://a", "https://a"],
	});
});

test("stored retrieval selectors retain both text and index without guessing opaque targets", () => {
	const stored = compileProjection(declaration({
		type: "object", required: ["responseId"],
		properties: {
			responseId: { type: "string", description: "Stored result reference." },
			query: { type: "string", description: "Select a search query." },
			queryIndex: { type: "integer", description: "Select a query by index." },
			url: { type: "string", description: "Select a URL." },
			urlIndex: { type: "integer", description: "Select a URL by index." },
			offset: { type: "number", description: "Character offset." },
			limit: { type: "number", description: "Maximum characters." },
			findText: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
			findMode: { type: "string", enum: ["exact", "case-insensitive", "fuzzy"] },
		},
	}));
	assert.deepEqual(stored.request({
		responseId: "opaque-id", query: "literal query", queryIndex: 2, url: "https://example.test", urlIndex: 1,
		findText: ["first", "second"], findMode: "fuzzy", offset: 99, limit: 5,
	}), {
		kind: "web.stored-find", responseId: "opaque-id",
		selectors: {
			query: { kind: "both", value: "literal query", index0: 2 },
			url: { kind: "both", value: "https://example.test", index0: 1 },
		}, needles: ["first", "second"], mode: "fuzzy",
	});
	assert.deepEqual(stored.request({ responseId: "opaque-id", findMode: "exact" }), { kind: "uninterpreted" });
	assert.deepEqual(stored.request({ responseId: "opaque-id", offset: 17, limit: 3 }), {
		kind: "web.stored-slice", responseId: "opaque-id", selectors: {}, offsetUtf16: 17, limitUtf16: 3,
	});
});

test("web fetch and claim contracts keep declared target and query alternatives", () => {
	const fetch = compileProjection(declaration({
		type: "object", properties: {
			url: { type: "string", description: "Single URL to fetch." },
			urls: { type: "array", items: { type: "string" }, description: "Multiple URLs (parallel)." },
			mode: { type: "string", enum: ["readable", "raw", "answer"] },
			prompt: { type: "string", description: "Question required by answer mode." },
		},
	}));
	assert.deepEqual(fetch.request({ url: "https://one.test", urls: ["https://two.test", "https://two.test"], mode: "raw" }), {
		kind: "web.fetch", targets: { kind: "both", url: "https://one.test", urls: ["https://two.test", "https://two.test"] }, mode: "raw",
	});

	const sourceCheck = compileProjection(declaration({
		type: "object", required: ["claim"], properties: {
			claim: { type: "string", description: "The assertion to gather web sources for." },
			queries: { type: "array", items: { type: "string" }, description: "Search queries for source verification." },
		},
	}));
	assert.deepEqual(sourceCheck.request({ claim: "claim text", queries: ["query"] }), {
		kind: "web.source-check", claim: "claim text", queries: ["query"],
	});
	assert.deepEqual(sourceCheck.request({ claim: "claim text", queries: "[\"query\"]" }), { kind: "uninterpreted" });

	const urlContext = compileProjection(declaration({
		type: "object", required: ["query", "urls"], properties: {
			query: { type: "string", description: "Question or task to perform on the URLs." },
			urls: { type: "array", items: { type: "string" }, description: "Public URLs to analyze." },
		},
	}));
	assert.deepEqual(urlContext.request({ query: "What changed?", urls: ["https://one.test"] }), {
		kind: "web.url-context", query: "What changed?", urls: ["https://one.test"],
	});
});

test("AST modes, one-based navigation positions, and action lookup preserve intent", () => {
	const ast = compileProjection(declaration({
		type: "object", required: ["lang"],
		properties: {
			dump: { type: "boolean" }, pattern: { type: "string", description: "AST pattern." },
			lang: { type: "string", enum: ["typescript", "python"] },
			paths: { type: "array", items: { type: "string" } },
			selector: { type: "string" }, rule: { type: "string" }, nodeKind: { type: "string" },
			insideKind: { type: "string" }, hasKind: { type: "string" }, hasDescendantKind: { type: "string" },
			follows: { type: "string" }, precedes: { type: "string" }, skip: { type: "number" }, maxMatches: { type: "number" },
			validateOnly: { type: "boolean" },
		},
	}));
	assert.deepEqual(ast.request({ lang: "typescript", dump: true, pattern: "const x = 1", paths: ["ignored.ts"] }), {
		kind: "code.ast-dump", language: "typescript", source: "const x = 1",
	});
	assert.deepEqual(ast.request({ lang: "typescript", validateOnly: true, rule: "id: rule" }), {
		kind: "code.ast-validate", language: "typescript", selector: { kind: "rule", rule: "id: rule" },
	});
	assert.equal(ast.request({ lang: "typescript", validateOnly: "true", pattern: "foo()" }).kind, "code.ast-validate");
	assert.notEqual(ast.request({ lang: "typescript", dump: "unknown", pattern: "foo()" }).kind, "search.ast");

	assert.deepEqual(ast.request({ lang: "typescript", pattern: "foo()", rule: "id: rule" }), { kind: "uninterpreted" });
	const rewrite = compileProjection(declaration({
		type: "object", required: ["lang", "pattern", "rewrite"], properties: {
			lang: { type: "string", enum: ["typescript", "python"] },
			pattern: { type: "string", description: "AST pattern to select." },
			rewrite: { type: "string", description: "Replacement source for matching nodes." },
			nodeKind: { type: "string", description: "Restrict to a node kind." },
			apply: { type: "boolean" },
		},
	}));
	assert.deepEqual(rewrite.request({ lang: "typescript", pattern: "foo()", rewrite: "bar()", nodeKind: "call_expression", apply: true }), {
		kind: "change.structural", language: "typescript", pattern: "foo()", rewrite: "bar()",
		constraints: { nodeKind: "call_expression" }, intent: "apply",
	});

	const lsp = compileProjection(declaration({
		type: "object", required: ["operation"],
		properties: {
			operation: { type: "string", description: "LSP operation to perform." },
			path: { type: "string", description: "Target file path." },
			line: { type: "number", description: "1-based line number." },
			character: { type: "number", description: "1-based character offset." },
			symbol: { type: "string", description: "Symbol for automatic character resolution." },
			endLine: { type: "number" }, endCharacter: { type: "number" },
			newName: { type: "string" }, newFilePath: { type: "string" }, apply: { type: "boolean" },
			command: { type: "string" }, commandArguments: { type: "array", items: {} }, query: { type: "string" },
			callHierarchyItem: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
		},
	}));
	assert.deepEqual(lsp.request({ operation: "hover", path: "src/a.ts", line: 7, character: 0, symbol: "work", endCharacter: 9 }), {
		kind: "code.navigation", operation: "hover", target: {
			path: "src/a.ts", line1: 7, anchor: { kind: "symbol-on-line", symbol: "work" }, end: { character1: 9 },
		},
	});
	assert.deepEqual(lsp.request({ operation: "codeAction", path: "src/a.ts", apply: true }), { kind: "uninterpreted" });
	assert.deepEqual(lsp.request({ operation: "codeAction", path: "src/a.ts", line: 1, apply: true }), {
		kind: "code.actions", target: { path: "src/a.ts", line1: 1, anchor: { kind: "line-start" } },
	});
	assert.deepEqual(lsp.request({ operation: "rename_file", path: "src/old.ts", newFilePath: "src/new.ts", apply: true }), {
		kind: "change.rename-file", path: "src/old.ts", newPath: "src/new.ts", intent: "apply",
	});
	assert.deepEqual(lsp.request({ operation: "incomingCalls", callHierarchyItem: { name: "f" } }), {
		kind: "code.hierarchy", operation: "incomingCalls", target: { kind: "provided-item", item: { name: "f" } },
	});
	assert.deepEqual(lsp.request({ operation: "executeCommand", command: "server.command", commandArguments: [1, "two"] }), {
		kind: "code.command", command: "server.command", arguments: [1, "two"], intent: "preview",
	});

	const diagnostics = compileProjection(declaration({
		type: "object", properties: {
			source: { type: "string", enum: ["session", "lsp"] },
			scope: { type: "string", enum: ["paths", "workspace"] },
			mode: { type: "string", enum: ["delta", "all", "full"] },
			paths: { type: "array", items: { type: "string" } },
			path: { type: "string" },
		},
	}));
	assert.deepEqual(diagnostics.request({}), { kind: "code.diagnostics" });
	assert.deepEqual(diagnostics.request({ source: "lsp", scope: "paths", mode: "full", paths: "src/a.ts" }), {
		kind: "code.diagnostics", source: "lsp", scope: "paths", mode: "full", paths: ["src/a.ts"],
	});
});

test("source selectors and bounded code-report operations remain distinct", () => {
	const symbol = compileProjection(declaration({
		type: "object", required: ["path", "symbol"], properties: {
			path: { type: "string", description: "Absolute or workspace-relative path to the source file." },
			symbol: { type: "string", description: "Exact symbol name or callback handle to read." },
		},
	}));
	assert.deepEqual(symbol.request({ path: "src/a.ts", symbol: "render" }), { kind: "source.symbol", path: "src/a.ts", symbol: "render" });

	const enclosing = compileProjection(declaration({
		type: "object", required: ["path", "line"], properties: {
			path: { type: "string", description: "Path to the source file." },
			line: { type: "number", description: "1-based line number inside the desired symbol." },
			maxLines: { type: "number", description: "Optional maximum body size to return." },
		},
	}));
	assert.deepEqual(enclosing.request({ path: "src/a.ts", line: 23, maxLines: 80 }), {
		kind: "source.enclosing", path: "src/a.ts", line1: 23, maxLines: 80,
	});

	const moduleReport = compileProjection(declaration({
		type: "object", required: ["path"], properties: {
			path: { type: "string", description: "Source file, e.g. src/app.ts." },
			maxRefsPerSymbol: { type: "number", description: "Cap on who-uses-this entries per symbol." },
			blastRadius: { type: "boolean", description: "Include the cross-file blast-radius section." },
		},
	}));
	assert.deepEqual(moduleReport.request({ path: "src/app.ts", maxRefsPerSymbol: 5, blastRadius: true }), {
		kind: "code.module-report", path: "src/app.ts",
	});
	const projectReport = compileProjection(declaration({
		type: "object", properties: {
			limit: { type: "number", description: "Scales every ranked section's cap." },
			focus: { type: "string", description: "Task hint used only to rank recommended reads." },
		},
	}));
	assert.deepEqual(projectReport.request({ limit: 4, focus: "test failures" }), { kind: "code.project-report" });
});

test("image references preserve requested inputs", () => {
	const imageView = compileProjection(declaration({
		type: "object", required: ["path"], properties: { path: { type: "string" } },
	}, { description: "View an image from the supplied path." }));
	assert.deepEqual(imageView.request({ path: "image.png" }), { kind: "image.view", path: "image.png" });
	assert.deepEqual(compileProjection(declaration({
		type: "object", properties: { path: { type: "string" } },
	})).request({ path: "unknown" }), { kind: "uninterpreted" });
	const mixedImage = compileProjection(declaration({
		type: "object", properties: {
			path: { type: "string", description: "Path to the local image file to view." },
			prompt: { type: "string", description: "Prompt for image synthesis." },
		referenced_image_paths: { type: "array", items: { type: "string" } },
		},
	}));
	assert.deepEqual(mixedImage.request({ path: "image.png", prompt: "edit", referenced_image_paths: ["other.png"] }), { kind: "uninterpreted" });

	const image = compileProjection(declaration({
		type: "object", properties: {
			prompt: { type: "string", description: "Include the requested prompt." },
			referenced_image_paths: { anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }] },
			num_last_images_to_include: { anyOf: [{ type: "integer" }, { type: "null" }] },
			quality: { type: "string", enum: ["high", "low"] },
		},
	}));
	assert.deepEqual(image.request({ prompt: "edit", referenced_image_paths: ["a.png", "b.png"], num_last_images_to_include: 3, quality: "high" }), {
		kind: "image.synthesize", prompt: "edit",
		referenceRequests: [{ kind: "path", path: "a.png" }, { kind: "path", path: "b.png" }, { kind: "recent", count: 3 }],
	});
});

function compoundWeb(overrides: Schema = {}) {
	const item = (properties: Schema, required: string[] = []): Schema => ({ type: "object", properties, required });
	const text = { type: "string" };
	return compileProjection(declaration({
		type: "object", properties: {
			search_query: { type: "array", items: item({ q: text, domains: { type: "array", items: text } }, ["q"]) },
			image_query: { type: "array", items: item({ q: text }, ["q"]) },
			open: { type: "array", items: item({ ref_id: text, lineno: { type: "number", minimum: 1 } }, ["ref_id"]) },
			click: { type: "array", items: item({ ref_id: text, id: { type: "number" } }, ["ref_id", "id"]) },
			find: { type: "array", items: item({ ref_id: text, pattern: { ...text, minLength: 2 } }, ["ref_id", "pattern"]) },
			finance: { type: "array", items: item({ ticker: text, type: { ...text, enum: ["equity", "fund"] } }, ["ticker", "type"]) },
			news_search: { type: "array", items: item({ q: stringField("query") }, ["q"]) },
			query: { type: "string", description: "Single search query." },
			video_query: { type: "array", items: item({ q: stringField("query") }, ["q"]) },
			settings: { type: "object" }, response_length: { type: "string" },
			...overrides,
		},
	}));
}

test("compound web requests retain independent operations without turning metadata into operations", () => {
	const compound = compoundWeb();
	const quote = { ticker: "ABC", type: "equity" };
	assert.deepEqual(compound.request({
		search_query: [{ q: "first", domains: ["example.test"] }],
		open: { ref_id: "result:2", lineno: 4 },
		finance: [quote],
	}), {
		kind: "web.compound", actions: [
			{ kind: "search", query: "first", domains: ["example.test"] },
			{ kind: "open", reference: "result:2", line: 4 },
			{ kind: "lookup", section: "finance", suppliedArguments: quote },
		],
	});
	assert.deepEqual(compound.request({
		open: [{ ref_id: "page", lineno: 0 }, { ref_id: "other", lineno: 1.5 }],
		click: [{ ref_id: "page", id: -1 }, { ref_id: "page", id: 0 }],
		find: [{ ref_id: "page", pattern: "a" }], finance: [{ ...quote, type: "unknown" }],
	}), {
		kind: "web.compound", actions: [
			{ kind: "open", reference: "page" }, { kind: "open", reference: "other" }, { kind: "click", reference: "page", linkId: 0 },
		],

	});

	const search = { kind: "search", query: "same" }, image = { kind: "image-search", query: "same" };
	const queries = [{ q: "same" }];
	const settings = { response_length: "short", settings: { search_context_size: "medium" } };
	assert.deepEqual(compound.request({ ...settings, search_query: [], image_query: queries }), { kind: "web.compound", actions: [image] });
	assert.deepEqual(compound.request({ ...settings, open: [] }), { kind: "web.compound", actions: [] });
	for (const key of ["news_search", "video_query", "extra"]) {
		const mixed = compound.request({ search_query: queries, image_query: queries, [key]: queries });
		assert.deepEqual(mixed, { kind: "web.compound", actions: [search, image] });
	}
	const incomplete = [{}, ...queries, "bad", { q: " " }, { q: "same", domains: [42] }];
	for (const input of [incomplete, JSON.stringify(incomplete)]) {
		const request = compound.request({ search_query: input, settings: { future: false } });
		assert.equal(request.kind, "web.compound");
		assert.deepEqual(request.actions, [search, search]);
	}
});

test("web entries require a valid target but retain independently supported filters and siblings", () => {
	const q = { type: "string", minLength: 3 };
	const recency = { anyOf: [{ type: "integer", maximum: 3 }, { type: "null" }] };
	const domains = { type: "array", items: { type: "string", minLength: 2 } };
	const section = (fields: Schema) => ({ type: "array", items: { type: "object", required: ["q"],
		properties: { q, ...fields }, additionalProperties: false } });
	const web = compoundWeb({ search_query: section({ recency, domains }), image_query: section({ domains }) });
	const search = { kind: "search", query: "node" };
	const filter = ["example.org"];
	const valid = { q: "node", recency: 3, domains: filter };
	assert.deepEqual(web.request({ search_query: [valid] }), {
		kind: "web.compound", actions: [{ ...search, recencyDays: 3, domains: filter }],
	});
	const entries = [{ q: "pi" }, { ...valid, recency: 5 }, { ...valid, domains: [...filter, "x"] }];
	for (const search_query of [entries, JSON.stringify(entries)]) {
		assert.deepEqual(web.request({ search_query, image_query: [valid] }), {
			kind: "web.compound", actions: [
				{ ...search, domains: filter }, { ...search, recencyDays: 3 },
				{ kind: "image-search", query: "node", domains: filter },
			],
		});
	}
});

test("a bad duration leaves the weather lookup visible even when strict mode requires the key", () => {
	const location = { type: "string" };
	const duration = { type: "integer", minimum: 1, default: 7 };
	const weather = (options: Schema, required = ["location"]) => compoundWeb({
		weather: { type: "array", items: { type: "object", properties: { location, ...options }, required } },
	});
	const ordinary = weather({ duration });
	const strict = weather({ duration: { anyOf: [duration, { type: "null" }] } }, ["location", "duration"]);
	const place = { location: "Seoul" };
	const lookup = (suppliedArguments: JsonObject) => ({ kind: "lookup", section: "weather", suppliedArguments });
	const search_query = [{ q: "travel" }];
	const search = { kind: "search", query: "travel" };
	for (const [web, entry] of [[ordinary, place], [strict, { ...place, duration: null }]] as const) {
		assert.deepEqual(web.request({ search_query, weather: [entry] }), {
			kind: "web.compound", actions: [search, lookup(entry)],
		});
		const invalid = { ...entry, duration: "seven" };
		assert.deepEqual(web.request({ search_query, weather: [invalid] }), {
			kind: "web.compound", actions: [search, lookup(invalid)],
		});
	}
	for (const options of [{ duration: { ...duration, default: 0 } }, { future: { type: "boolean", default: true } }]) {
		assert.deepEqual(weather(options).request({ weather: [place] }), {
			kind: "web.compound", actions: [lookup(place)],
		});
	}
});

test("an unused nullable date does not require interpreting a pattern on its string branch", () => {
	const date = { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" };
	const sports = { type: "array", items: { type: "object", required: ["fn", "league", "date_from"], properties: {
		fn: { type: "string" }, league: { type: "string" }, date_from: { anyOf: [date, { type: "null" }] },
	} } };
	const web = compoundWeb({ sports });
	const empty = { fn: "standings", league: "nba", date_from: null };
	const supplied = { ...empty, date_from: "bad" };
	const lookup = (suppliedArguments: JsonObject) => ({ kind: "lookup", section: "sports", suppliedArguments });
	assert.deepEqual(web.request({ sports: [empty] }), { kind: "web.compound", actions: [lookup(empty)] });
	assert.deepEqual(web.request({ sports: [supplied] }), {
		kind: "web.compound", actions: [lookup(supplied)],
	});
});

test("a nullable modifier is not an identity and an empty crypto market is meaningful", () => {
	const text = { type: "string" };
	const finance = { type: "array", items: { type: "object", required: ["ticker", "type", "market"], properties: {
		ticker: text, type: { ...text, enum: ["crypto", "equity"] }, market: { type: ["string", "null"] },
	} } };
	const web = compoundWeb({ finance });
	const crypto = { ticker: "BTC", type: "crypto", market: "" };
	const badMarket = { ticker: "ABC", type: "equity", market: 123 };
	const lookup = (suppliedArguments: JsonObject) => ({ kind: "lookup", section: "finance", suppliedArguments });
	assert.deepEqual(web.request({ finance: [crypto] }), { kind: "web.compound", actions: [lookup(crypto)] });
	assert.deepEqual(web.request({ finance: [badMarket] }), {
		kind: "web.compound", actions: [lookup(badMarket)],
	});
	assert.deepEqual(web.request({ finance: [{ ...crypto, ticker: "  " }] }), {
		kind: "web.compound", actions: [],
	});
});

test("a blank domain invalidates the filter, not the query or independent links", () => {
	const web = compoundWeb();
	for (const domains of ["", ["example.org", "  "]]) {
		assert.deepEqual(web.request({ search_query: [{ q: "node", domains }], click: [
			{ ref_id: "p", id: -1 }, { ref_id: "p", id: 1.5 }, { ref_id: "p", id: 0 },
		] }), {
			kind: "web.compound", actions: [{ kind: "search", query: "node" }, { kind: "click", reference: "p", linkId: 0 }],

		});
	}
});

test("domain uniqueness applies to a filter, not to the search or its siblings", () => {
	const text = { type: "string" };
	const filter = { type: "array", items: text, uniqueItems: true };
	const items = { type: "object", required: ["q"], properties: { q: text, domains: { anyOf: [filter, { type: "null" }] } } };
	const web = compoundWeb({ search_query: { type: "array", items } });
	const domains = ["pi.org", "pi.org"];
	const entry = { q: "pi", domains };
	const search = { kind: "search", query: "pi" };
	assert.deepEqual(compoundWeb().request({ search_query: [entry] }), { kind: "web.compound", actions: [{ ...search, domains }] });
	assert.deepEqual(web.request({ search_query: [entry, { q: "pi", domains: ["pi.org"] }] }), {
		kind: "web.compound", actions: [search, { ...search, domains: ["pi.org"] }],
	});
});

test("section limits do not truncate valid or repeated actions", () => {
	const items = { type: "object", properties: { q: { type: "string" } }, required: ["q"] };
	const section = { type: "array", items, minItems: 1 };
	const web = compoundWeb({ search_query: { anyOf: [section, { type: "null" }], maxItems: 1 } });
	const one = { q: "equal" }, action = { kind: "search", query: "equal" };
	assert.deepEqual(web.request({ search_query: null }), { kind: "web.compound", actions: [] });
	assert.deepEqual(web.request({ search_query: one }), { kind: "web.compound", actions: [action] });
	assert.deepEqual(web.request({ search_query: [] }), { kind: "web.compound", actions: [] });
	assert.deepEqual(web.request({ search_query: JSON.stringify([one, one]) }), {
		kind: "web.compound", actions: [action, action],
	});
});

test("web formats apply only to their roles; an unsupported modifier does not hide its lookup", () => {
	const text = { type: "string" };
	const section = (properties: Schema) => ({ type: "array", items: { type: "object", properties } });
	const web = compoundWeb({
		open: section({ ref_id: { ...text, format: "uri" } }),
		search_query: section({ q: text, domains: { type: "array", items: { ...text, format: "hostname" } } }),
		weather: section({ location: text, start: { ...text, format: "date" } }),
	});
	const url = "https://example.org/path", query = { q: "node", domains: ["example.org"] };
	const place = { location: "Seoul", start: "2024-02-29" };
	const lookup = (suppliedArguments: JsonObject) => ({ kind: "lookup", section: "weather", suppliedArguments });
	assert.deepEqual(web.request({ search_query: [query], open: [{ ref_id: url }], weather: [place] }), {
		kind: "web.compound", actions: [{ kind: "search", query: "node", domains: query.domains },
			{ kind: "open", reference: url }, lookup(place)],
	});
	const badDate = { ...place, start: "2023-02-29" };
	assert.deepEqual(web.request({ search_query: [{ q: "node", domains: [url] }], open: [{ ref_id: "not a URI" }], weather: [badDate] }), {
		kind: "web.compound", actions: [{ kind: "search", query: "node" }, lookup(badDate)],

	});
});

test("a page reference satisfies its own alternative, including the format and literal constraints", () => {
	const uri = { type: "string", format: "uri" };
	const items = (ref_id: Schema) => ({ type: "object", properties: { ref_id } });
	const open = (ref_id: Schema) => compoundWeb({ open: { type: "array", items: items(ref_id) } })
		.request({ open: [{ ref_id: "https://example.org" }, { ref_id: "doc" }] });
	const page = { kind: "open", reference: "https://example.org" }, doc = { kind: "open", reference: "doc" };
	const text = { type: "string" };
	assert.deepEqual(open({ anyOf: [uri, text] }), { kind: "web.compound", actions: [page, doc] });
	assert.deepEqual(open({ anyOf: [uri, { ...text, const: "other" }] }),
		{ kind: "web.compound", actions: [page] });
	assert.deepEqual(open({ oneOf: [uri, text] }), { kind: "web.compound", actions: [doc] });
});

test("implicit web item options do not change supplied actions", () => {
	const request = (options: Schema, entries: JsonObject[]) => {
		const items = { type: "object", required: ["q"], properties: { q: { type: "string" }, ...options } };
		return compoundWeb({ search_query: { type: "array", items } }).request({ search_query: entries });
	};
	const entry = { q: "node" };
	const search = { kind: "search", query: "node" };
	const expected = { kind: "web.compound", actions: [search] };
	assert.deepEqual(request({ future: { type: "boolean" } }, [entry]), expected);
	assert.deepEqual(request({ future: { type: "boolean", default: true } }, [entry]), expected);
	assert.deepEqual(request({ future: { $ref: "#/$defs/unavailable" } }, [entry]), expected);
	const recency = { anyOf: [{ type: "number", maximum: 3, default: 5 }, { type: "null" }] };
	assert.deepEqual(request({ recency }, [{ ...entry, recency: null }]), expected);
	assert.deepEqual(request({ recency }, [{ ...entry, recency: 2 }]), { ...expected, actions: [{ ...search, recencyDays: 2 }] });

	const domains = { type: "array", items: { type: "string" }, default: "example.org" };
	assert.deepEqual(request({ domains }, [entry]), expected);
	const filtered = { ...expected, actions: [{ ...search, domains: ["example.org"] }] };
	assert.deepEqual(request({ domains: { type: "array" } }, [{ ...entry, domains: ["example.org"] }]), filtered);
	assert.deepEqual(request({ domains }, [{ ...entry, domains: "example.org" }]), filtered);
});

test("invalid display options do not hide a search", () => {
	const section = { type: "array", items: { type: "object", properties: { q: { type: "string" } } } };
	const lengths = { anyOf: ["short", "medium", "long"].map(value => ({ type: "string", const: value })) };
	const size = { type: ["string", "null"], enum: ["low", "medium", "high", null] };
	const request = (args: JsonObject, length: Schema = lengths) => compileProjection(declaration({ type: "object", properties: {
		search_query: section, open: section, click: section, find: section,
		response_length: { anyOf: [length, { type: "null" }] },
		settings: { type: "object", properties: { search_context_size: size } },
	} })).request({ search_query: [{ q: "pi" }], ...args });
	const expected = { kind: "web.compound", actions: [{ kind: "search", query: "pi" }] };
	assert.deepEqual(request({ response_length: "short", settings: { search_context_size: null } }), expected);
	assert.deepEqual(request({ response_length: null, settings: { search_context_size: "high" } }), expected);
	assert.deepEqual(request({ response_length: "longer", settings: { search_context_size: "small" } }),
		expected);
	const invalid = { ...lengths, default: "longer" };
	assert.deepEqual(request({}, invalid), expected);
	assert.deepEqual(request({ response_length: "medium" }, invalid), expected);
});

test("strict settings do not affect supplied search terms", () => {
	const size = { anyOf: [{ type: "string", enum: ["low", "high"] }, { type: "null" }] };
	const settings = { type: "object", properties: { search_context_size: size }, required: ["search_context_size"], default: {} };
	const web = (field: Schema) => compoundWeb({ settings: { anyOf: [field, { type: "null" }] } });
	const projection = web(settings);
	const args = { search_query: [{ q: "pi" }] };
	const expected = { kind: "web.compound", actions: [{ kind: "search", query: "pi" }] };
	assert.deepEqual(projection.request({ ...args, settings: null }), expected);
	assert.deepEqual(projection.request({ ...args, settings: {} }), expected);
	assert.deepEqual(projection.request({ ...args, settings: { search_context_size: null } }), expected);
	assert.deepEqual(web({ ...settings, default: { search_context_size: "unknown" } }).request(args), expected);
	assert.deepEqual(web({ ...settings, properties: { search_context_size: { type: "string" } } }).request(args), expected);
});

test("only web actions become operations", () => {
	const search = { type: ["array", "null"], items: { type: "object", required: ["q", "recency", "domains"], properties: {
		q: { type: "string" }, recency: { type: ["number", "null"] }, domains: { type: ["array", "null"], items: { type: "string" } },
	} } };
	const open = { type: "array", items: { type: "object", properties: { ref_id: { type: "string" }, lineno: { type: ["integer", "null"] } } } };
	const web = compileProjection(declaration({ type: "object", properties: {
		search_query: search, image_query: { ...search, default: [] }, open, click: open, find: open,
		displaySummary: { type: ["string", "null"], description: "[pi-transcript-ui intent]", default: null },
		response_length: { anyOf: [{ type: "string" }, { type: "null" }] },
		settings: { anyOf: [{ type: "null" }, { type: "object", properties: {
			search_context_size: { type: ["string", "null"] },
		} }] },
	} }));
	const args = { search_query: [{ q: "node", recency: null, domains: null }], open: [{ ref_id: "doc", lineno: null }] };
	const expected = { kind: "web.compound", actions: [{ kind: "search", query: "node" }, { kind: "open", reference: "doc" }] };
	assert.deepEqual(web.request(args), expected);
	assert.deepEqual(web.request({ ...args, image_query: null, response_length: null, settings: { search_context_size: null } }), expected);
	assert.deepEqual(web.request({ ...args, future: null }), expected);
	assert.deepEqual(web.request({ search_query: [{ q: "node", recency: null, domains: ["example.org"] }] }),
		{ kind: "web.compound", actions: [{ kind: "search", query: "node", domains: ["example.org"] }] });
});

test("search text decoding retains ambiguous material and coalesces equal overlapping context", () => {
	const search = compileProjection(declaration({
		type: "object", required: ["pattern"], properties: {
			pattern: { type: "string", description: "Search pattern (literal text or regex)." },
			path: { type: "string", description: "Path constraint on repository paths." },
			caseSensitive: { type: "boolean", description: "Force case-sensitive matching." },
		},
	}));
	const text = "src/a.ts-2-before\nsrc/a.ts:3:match\nsrc/a.ts-2-before";
	assert.deepEqual(search.result(result([{ kind: "text", text }])).parts, [{
		kind: "file-matches", groups: [{ path: "src/a.ts", rows: [
			{ kind: "line", text: "before", line1: 2, role: "context" },
			{ kind: "line", text: "match", line1: 3, role: "match" },
		] }],
	}]);
	for (const ambiguous of [
		"Error: Unable to read file:5: fake row",
		"src/a.ts:1:text:2:ambiguous",
		"version-1-file.ts:2:match",
		"notice without a numbered source row",
	]) {
		assert.deepEqual(search.result(result([{ kind: "text", text: ambiguous }])), { parts: [{ kind: "original-content" }] });
	}
	const capture = search.result(result([{ kind: "text", text: "src/a.ts:3:match" }], {
		details: { output: "src/a.ts:3:match", truncated: true, full_output_path: "/tmp/full-search-output" },
	}));
	assert.deepEqual(capture.contentCapture, { producerTruncated: true, fullOutputPath: "/tmp/full-search-output" });
});

test("mixed search output keeps parsed rows and exact unclassified text in original content order", () => {
	const search = compileProjection(declaration({ type: "object", required: ["pattern"], properties: {
		pattern: { type: "string", description: "Search pattern (literal text or regex)." },
		path: { type: "string", description: "Path constraint on repository paths." },
		caseSensitive: { type: "boolean", description: "Force case-sensitive matching." },
	} }));
	const residue = "\r\n[4 matches limit reached. Use limit=8 for more, or refine pattern]\r\n"
		+ "src/a.ts:1:text:2:ambiguous\r\nsrc/a.ts:9:(unable to read file)\r\n";
	const supplied = result([
		{ kind: "text", text: "before the matches" },
		{ kind: "text", text: `src/a.ts:3:match\r\nsrc/a.ts-4-context\r\n${residue}src/b.ts:8:next match` },
		{ kind: "image", data: "image-data", mimeType: "image/test" },
		{ kind: "text", text: "after the matches" },
	]);
	const before = structuredClone(supplied);
	assert.deepEqual(search.result(supplied).parts, [
		{ kind: "original-content", indexes: [0] },
		{ kind: "file-matches", groups: [{ path: "src/a.ts", rows: [
			{ kind: "line", text: "match", line1: 3, role: "match" },
			{ kind: "line", text: "context", line1: 4, role: "context" },
		] }] },
		{ kind: "text", text: residue },
		{ kind: "file-matches", groups: [{ path: "src/b.ts", rows: [
			{ kind: "line", text: "next match", line1: 8, role: "match" },
		] }] },
		{ kind: "original-content", indexes: [2] },
		{ kind: "original-content", indexes: [3] },
	]);
	assert.deepEqual(supplied, before, "partitioning does not mutate or replace the producer's source blocks");
	assert.deepEqual(search.result({ ...supplied, isError: true }).parts, [{ kind: "original-content" }]);
});

test("fetch coverage is a coherent reported result fact rather than inferred from requested URL counts", () => {
	const fetch = compileProjection(declaration({ type: "object", properties: {
		url: { type: "string", description: "Single URL to fetch." },
		urls: { type: "array", items: { type: "string" }, description: "Multiple URLs (parallel)." },
	} }));
	const content = [{ kind: "text" as const, text: "Fetched one resource; another returned HTTP 404." }];
	assert.deepEqual(fetch.result(result(content, { details: { successful: 1, urlCount: 2 } })).targetCoverage,
		{ kind: "fetch", completedTargets: 1, attemptedTargets: 2 });
	assert.deepEqual(fetch.result(result(content, {
		details: { successful: 1, urlCount: 2 }, structuredContent: { successful: 1, urlCount: 2 },
	})).targetCoverage, { kind: "fetch", completedTargets: 1, attemptedTargets: 2 });
	assert.equal(fetch.result(result(content, {
		details: { successful: 1, urlCount: 2 }, structuredContent: { successful: 2, urlCount: 2 },
	})).targetCoverage, undefined);
	for (const details of [{ successful: 1 }, { urlCount: 2 }, { successful: 3, urlCount: 2 },
		{ successful: -1, urlCount: 2 }, { successful: 0.5, urlCount: 2 }, { successful: true, urlCount: 2 }]) {
		const projected = fetch.result(result(content, { details }), fetch.request({ urls: ["https://a.test", "https://b.test"] }));
		assert.equal(projected.targetCoverage, undefined);
		assert.deepEqual(projected.parts, [{ kind: "original-content" }]);
	}
	assert.deepEqual(fetch.result(result(content, { details: { successful: 0, urlCount: 0 } })).targetCoverage,
		{ kind: "fetch", completedTargets: 0, attemptedTargets: 0 });
	const search = compileProjection(declaration({ type: "object", required: ["query"], properties: {
		query: { type: "string", description: "Single search query." },
	} }));
	assert.equal(search.result(result(content, { details: { successful: 1, urlCount: 2 } })).targetCoverage, undefined);
});

test("only a matching freeform grammar accepts raw source text", () => {
	const freeform = compileProjection({
		description: "Run raw JavaScript source.",
		input: { kind: "freeform", grammar: {
			syntax: "lark",
			definition: "start: options_source | plain_source\noptions_source: OPTIONS_LINE NEWLINE SOURCE\nplain_source: SOURCE\nOPTIONS_LINE: /\\/\\/ @options/",
		} },
	}, "codemode");
	assert.deepEqual(freeform.request("print(1)"), { kind: "program.javascript", source: "print(1)" });
	assert.deepEqual(freeform.request({ code: "print(1)" }), { kind: "uninterpreted" });
	const unknownLanguage = compileProjection({ description: "Source program.", input: { kind: "freeform", grammar: {
		syntax: "lark", definition: "start: options_source | plain_source\nSOURCE: /.+/\nOPTIONS_LINE: /@options/",
	} } });
	assert.deepEqual(unknownLanguage.request("print(1)"), { kind: "uninterpreted" });
});
