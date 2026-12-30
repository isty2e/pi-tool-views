import assert from "node:assert/strict";
import test from "node:test";
import { compileProjection } from "../../src/projection/index.ts";
import { toolView } from "../../src/tool-view.ts";
import { titleFacts } from "../title.ts";
import { parseNumbered } from "../../src/diff/formats.ts";
import type { EffectiveDeclaration, Json, RequestView, ResultView, SuppliedToolResult } from "../../src/presentation.ts";

const string = { type: "string" };
const declaration = (properties: Json, required: string[], description = ""): EffectiveDeclaration => ({
  description, input: { kind: "json", schema: { type: "object", properties, required } },
});
const replacement = compileProjection(declaration({ path: string, edits: { type: "array", items: {
  type: "object", required: ["oldText", "newText"], properties: { oldText: string, newText: string, path: string },
} } }, ["path", "edits"]));
const pair = { oldText: "alpha", newText: "beta" };
const top = { oldText: "return 1;", newText: "return 2;" };
const supplied = (text: string, details?: Json): SuppliedToolResult => ({ content: [{ kind: "text", text }], isError: false, ...(details ? { details } : {}) });

test("optional nulls do not erase recorded alternatives or overwrite the saved input", () => {
  const edit = compileProjection(declaration({ path: string, patch: { ...string, description: "Codex-style patch" },
    oldText: string, newText: string, multi: { type: "array", items: { type: "object", required: ["oldText", "newText"],
      properties: { cwd: string, path: string, oldText: string, newText: string } } },
  }, []));
  const input = { path: "file", ...pair, patch: null, multi: null };
  assert.deepEqual(edit.request(input), { kind: "change.replacements", requestedEdits: [{ path: "file", ...pair }] });
  assert.equal(input.patch, null);
  assert.deepEqual(edit.request({ path: "file", multi: [{ path: null, ...pair }] }), edit.request(input));
  assert.deepEqual(edit.request({ path: "file", multi: [{ ...pair, path: null, cwd: null }] }), {
    kind: "change.replacements", requestedEdits: [{ path: "file", ...pair, fileContext: { kind: "unresolved" } }],
  });
  assert.equal(edit.request({ path: "file", multi: JSON.stringify([{ path: null, ...pair }]) }).kind, "uninterpreted");

  const fetch = compileProjection(declaration({ url: { ...string, description: "URL to fetch" },
    urls: { type: "array", items: string },
  }, []));
  const args = { url: "https://example.org" };
  const request = fetch.request({ ...args, urls: null });
  assert.deepEqual(request, { kind: "web.fetch", targets: { kind: "single", ...args } });
  assert.deepEqual(request, fetch.request(args));
});

test("nullable arrays preserve concrete filters, alternatives and null elements, never a missing target", () => {
  const paths = { anyOf: [{ type: "array", items: string }, { type: "null" }] };
  const lang = { ...string, enum: ["typescript"] };
  const ast = compileProjection(declaration({ lang, pattern: string, paths,
    dump: { type: ["boolean", "null"], default: null }, validateOnly: { type: ["boolean", "null"] },
  }, ["lang", "pattern"]));
  const query = { lang: "typescript", pattern: "foo()" };
  const full = ast.request({ ...query, paths: ["src"], validateOnly: null });
  assert.ok(full.kind === "search.ast");
  assert.deepEqual(full.paths, ["src"]);
  assert.deepEqual(ast.request({ ...query, paths: null, dump: null }), ast.request(query));
  assert.equal(ast.request({ ...query, paths: [42] }).kind, "uninterpreted");
  const rewrite = compileProjection(declaration({ lang, pattern: { ...string, description: "AST pattern" },
    rewrite: string, apply: { type: ["boolean", "null"], default: null }, paths,
  }, ["lang", "pattern", "rewrite"])).request({ ...query, rewrite: "bar()", apply: null, paths: [] });
  assert.ok(rewrite.kind === "change.structural");
  assert.equal(rewrite.intent, null);
  assert.deepEqual(rewrite.paths, []);

  const command = compileProjection(declaration({ operation: { ...string, description: "LSP operation" },
    command: string, commandArguments: { type: ["array", "null"], items: {} },
  }, ["operation"]));
  const call = { operation: "executeCommand", command: "organize" };
  const args = command.request({ ...call, commandArguments: [null, false, 0] });
  assert.ok(args.kind === "code.command");
  assert.deepEqual(args.arguments, [null, false, 0]);
  assert.deepEqual(command.request({ ...call, commandArguments: null }), command.request(call));

  const fetch = compileProjection(declaration({ url: { type: ["string", "null"], description: "URL to fetch" }, urls: paths }, []));
  assert.equal(fetch.request({ url: null, urls: null }).kind, "uninterpreted");
  assert.deepEqual(fetch.request({ url: null, urls: ["a"] }), { kind: "web.fetch", targets: { kind: "multiple", urls: ["a"] } });
  const files = compileProjection(declaration({ pattern: { ...string, description: "Fuzzy filename search" },
    path: { ...string, description: "Path constraint" }, exclude: { ...paths, description: "Exclude paths" },
  }, ["pattern"]));
  const search = files.request({ pattern: "index", exclude: null });
  assert.ok(search.kind === "search.files");
  assert.equal(search.scope.exclude, undefined);
  const filtered = files.request({ pattern: "index", exclude: ["dist"] });
  assert.ok(filtered.kind === "search.files");
  assert.deepEqual(filtered.scope.exclude, { kind: "list", entries: ["dist"] });
});

test("nullable declarations still identify a literal search and distinguish empty from missing sources", () => {
  const patterns = { type: ["array", "null"], items: string, description: "Literal patterns" };
  const search = compileProjection(declaration({ patterns, constraints: string }, ["patterns"]));
  assert.deepEqual(search.request({ patterns: ["literal"] }), { kind: "search.literal-any", patterns: ["literal"], scope: {} });
  assert.equal(search.request({ patterns: null }).kind, "uninterpreted");

  const resultItem = { type: "object", properties: { query: string, results: { type: ["array", "null"], items: { type: "object" } } } };
  const web = compileProjection({ ...declaration({ query: { ...string, description: "Single search query" } }, ["query"]),
    outputSchema: { type: "object", properties: { searches: { anyOf: [{ type: "array", items: resultItem }, { type: "null" }] } } },
  });
  const view = web.result(supplied("", { searches: [{ query: "a", results: [] }, { query: "b", results: null }] }));
  assert.deepEqual(view.parts.find(part => part.kind === "query-results")?.items, [{ query: "a", sources: [] }, { query: "b" }]);
});

test("only a known start or a corroborated range can number a native read", () => {
  const read = compileProjection(declaration({ path: { ...string, description: "Path to the file to read" },
    offset: { type: ["integer", "null"], default: 1 }, limit: { type: ["integer", "null"] },
  }, ["path"], "Read the contents of a file. Supports text files and images."));
  const target = (args: Record<string, Json>, result = supplied("three\nfour")) => {
    const request = read.request({ path: "file", ...args });
    return titleFacts("read", request, read.result(result, request), true, true, false, false, true).target;
  };
  assert.equal(target({ limit: null }), "file (L1–2)");
  assert.equal(target({ offset: null }), "file");
  const truncated = { truncation: { content: "three\nfour", truncated: true } };
  const footer = "\n\n[Showing lines 3-4 of 50. Use offset=5 to continue.]";
  assert.equal(target({ offset: null }, supplied("three\nfour" + footer, truncated)), "file (L3–4)");
  assert.equal(target({ offset: null }, supplied("three\nfour" + footer.replace("3-4", "2-4"), truncated)), "file");

  const single = "\n\n[Showing lines 3-3 of 50. Use offset=4 to continue.]";
  const cut = (truncation: Record<string, Json>) => read.result(
    supplied(single, { truncation: { truncated: true, content: "", ...truncation } }),
    read.request({ path: "file", offset: null }),
  );
  for (const result of [cut({}), cut({ outputLines: 0 })]) {
    assert.ok(result.parts.some(part => part.kind === "notice" && part.text === single));
    assert.ok(!result.parts.some(part => part.kind === "source" || part.kind === "coverage"));
  }
  const blank = cut({ outputLines: 1 });
  assert.ok(blank.parts.some(part => part.kind === "source" && part.source.firstLine1 === 3 && part.source.text === ""));
  assert.ok(blank.parts.some(part => part.kind === "coverage" && part.reason === "truncated"));
});

test("a recognized name alone does not establish native numbering for a declared read", () => {
  const read = compileProjection(declaration({ path: string }, [], "Custom read"), "read");
  const request = read.request({ path: "a.ts" });
  assert.equal(request.kind, "source.lines");
  assert.deepEqual(read.result(supplied("1\tline"), request).parts, [{ kind: "original-content" }]);
});

test("a saved action can outlive its arguments without authorizing an effect or a target", () => {
  const patch = compileProjection(declaration({ patch: string }, ["patch"]), "apply_patch");
  const launch = compileProjection(declaration({ cmd: string }, ["cmd"]), "exec_command");
  const label = (request: RequestView) => titleFacts("tool", request, undefined, true, true, false, false, true);

  assert.equal(label(patch.request(undefined, "recorded")).label, "Patch request");
  assert.equal(label(replacement.request(undefined, "recorded")).label, "Edit request");
  assert.deepEqual(label(launch.request(undefined, "recorded")), { state: "unconfirmed", label: "Ran" });
  assert.equal(launch.request(undefined).kind, "uninterpreted");
  assert.deepEqual(compileProjection(undefined, "exec_command").request(undefined, "recorded"), { kind: "shell.launch", command: null });
});

test("a program needs a fixed execution role to survive loss of its entire input", () => {
  const program = (fields: Record<string, Json>) => compileProjection(declaration({ code: string, ...fields }, ["code"]), "codemode");
  const fixed = program({ resultFormat: { ...string, enum: ["text", "json"] } });
  assert.deepEqual(fixed.request(undefined, "recorded"), { kind: "recorded", action: "program" });
  for (const choice of [program({ code: { type: ["string", "null"] } }), program({ dry_run: { type: "boolean" } })]) {
    assert.equal(choice.request({ code: "1+1" }).kind, "program.javascript");
    assert.equal(choice.request(undefined, "recorded").kind, "uninterpreted");
  }
});

test("a shell declaration can identify the family without selecting execution", () => {
  const flag = { type: "boolean" };
  const run = (extra: Record<string, Json>) => compileProjection(declaration({ cmd: string, ...extra }, ["cmd"]), "exec_command");
  const args = { cmd: "build" };
  const fixed = run({ max_output_bytes: { type: "number" }, tty: flag,
    displaySummary: { ...string, description: "[intent] Summary" } });
  assert.deepEqual(fixed.request(undefined, "recorded"), { kind: "shell.launch", command: null });
  assert.equal(fixed.request({ ...args, max_output_bytes: 0 }).kind, "shell.launch");
  for (const extra of [{ dry_run: flag }, { inspect: { ...flag, default: false } }, { mode: string }]) {
    const choice = run(extra);
    assert.equal(choice.request(args).kind, "shell.launch");
    assert.equal(choice.request(undefined, "recorded").kind, "uninterpreted");
  }
  const nullable = run({ cmd: { type: ["string", "null"] } });
  assert.equal(nullable.request(args).kind, "shell.launch");
  assert.equal(nullable.request(undefined, "recorded").kind, "uninterpreted");
});

test("only a permitted, inactive inspection switch establishes a shell launch", () => {
  const flag = { type: "boolean" };
  const shell = (field: Json, required = ["command"]) =>
    compileProjection(declaration({ command: string, timeout: { type: "number" }, inspect: field }, required), "bash");
  const args = { command: "build" };
  for (const choice of [shell({ ...flag, default: true }), shell(flag, ["command", "inspect"])]) {
    assert.equal(choice.request(undefined, "recorded").kind, "uninterpreted");
    assert.equal(choice.request(args).kind, "uninterpreted");
    assert.equal(choice.request({ ...args, inspect: true }).kind, "uninterpreted");
    assert.equal(choice.request({ ...args, inspect: false }).kind, "shell.launch");
  }
  assert.equal(shell({ ...flag, const: true }).request({ ...args, inspect: false }).kind, "uninterpreted");
  assert.equal(shell({ type: ["boolean", "null"] }).request({ ...args, inspect: null }).kind, "uninterpreted");
  assert.equal(shell(flag).request({ ...args, inspect: null }).kind, "shell.launch");
});

test("normal tool payloads keep their action and target with absent or uninformative declarations", () => {
  for (const schema of [undefined, declaration({}, [])]) {
    for (const [name, args, target] of [
      ["grep", { pattern: "needle", debug: true }, "needle"], ["find", { pattern: "*.ts" }, "*.ts"],
      ["ls", { path: "src" }, "src"], ["web_search", { queries: ["node", "bun"] }, "2 operations"],
      ["fetch_content", { url: "https://example.org" }, "https://example.org"], ["view_image", { path: "a.png" }, "a.png"],
    ] as const) {
      const request = compileProjection(schema, name).request(args);
      assert.equal(titleFacts(name, request, undefined, true, true, false, false, true).target, target);
    }
    const read = compileProjection(schema, "read");
    const request = read.request({ path: "a.ts", offset: 8, limit: 2 });
    assert.deepEqual(request, { kind: "source.lines", path: "a.ts", firstLine1: 8, lineLimit: 2 });
    const report = read.result(supplied("first\nsecond"), request);
    assert.equal(report.parts[0].kind, schema ? "original-content" : "source");
    const stop = compileProjection(schema, "write_stdin");
    assert.equal(stop.request({ session_id: 4, terminate: true, reason: "user", yield_time_ms: 0 }).kind, "session.terminate");
    assert.equal(stop.request({ session_id: 4, terminate: true, chars: "y" }).kind, "session.unknown");
  }
});

test("an invocation can supply a display role without a declaration or permission to read files", () => {
  const patch = "*** Begin Patch\n*** Delete File: notes.ts\n*** End Patch";
  const saved = compileProjection(undefined, "apply_patch");
  const weak = compileProjection(declaration({ input: string }, ["input"]), "apply_patch");
  for (const request of [saved.request(patch), saved.request({ input: patch })]) {
    assert.equal(request.kind, "change.patch");
    assert.deepEqual(request.fileContext, { kind: "unresolved" });
  }
  assert.deepEqual(weak.request({ input: patch }), { kind: "change.patch", text: patch, format: "codex" });
  assert.deepEqual(saved.request(undefined, "recorded"), { kind: "recorded", action: "patch" });
  assert.equal(saved.request({}, "recorded").kind, "uninterpreted");
  assert.equal(saved.request({ input: "hello" }).kind, "uninterpreted");
  assert.equal(saved.request({ patch, input: patch + "other" }).kind, "uninterpreted");
  const unknown = compileProjection(undefined, "git_status");
  assert.equal(unknown.request({ input: patch }).kind, "uninterpreted");
  const files = { status: "success", result: { createdFiles: ["new.ts"], changedFiles: ["new.ts", "edited.ts"] } };
  const result = { content: [], isError: false, details: files };
  assert.deepEqual(saved.result(result).parts.find(part => part.kind === "changes")?.changes, [
    { activity: "added", path: "new.ts" }, { activity: "changed", path: "edited.ts" },
  ]);
  assert.deepEqual(unknown.result(result).parts, [{ kind: "original-content" }]);
});

test("saved file reports cannot certify an unknown patch scope or lend one activity to other files", () => {
  const patch = compileProjection(undefined, "apply_patch");
  for (const request of [patch.request(undefined, "recorded"), patch.request({})]) {
    const view = (details: Json, structuredContent?: Json) => {
      const report = patch.result({ content: [], isError: false, details, ...(structuredContent && { structuredContent }) }, request);
      const card = toolView({ name: "apply_patch", request, report, phase: "returned" });
      assert.ok(card.family === "edit");
      return card;
    };
    const created = { createdFiles: ["new.ts"] };
    const both = { changedFiles: ["new.ts", "edited.ts"] };
    const done = { status: "success" };
    const single = view(done, created);
    assert.equal(single.header.target, "new.ts");
    assert.deepEqual(view({ ...done, changedFiles: ["new.ts"] }, created).header, single.header);
    const mixed = view(done, both);
    assert.equal(mixed.effect, "applied");
    assert.notEqual(mixed.header.label, single.header.label);
    for (const more of [{ committedPaths: ["edited.ts"] }, { files: [{ path: "edited.ts", status: "applied" }] },
      { changes: [{ path: "edited.ts", displayDiff: "-1 before\n+1 after" }] }]) {
      const result = view({ ...created, applied: true }, more);
      assert.deepEqual(result.header, mixed.header);
      assert.equal(result.files?.size, 2);
    }
    assert.deepEqual(view({ ...created, ...done }, { committedPaths: ["edited.ts"] }).header, mixed.header);
    const files = view(both);
    assert.equal(files.effect, "unknown");
    assert.equal(files.header.state, "unconfirmed");
    assert.deepEqual(files.files, mixed.files);
    assert.equal(files.header.target, mixed.header.target);
    assert.notEqual(files.header.label, mixed.header.label);
    assert.deepEqual(view(created, { committedPaths: ["edited.ts"] }).header, files.header);
    assert.notEqual(files.header.label, view({ applied: null, ...both }).header.label);
    const added = view(created);
    assert.deepEqual(added.header, { ...single.header, state: "unconfirmed" });
    assert.notEqual(view({ changedFiles: ["new.ts"] }).header.label, view({ updatedFiles: ["new.ts"] }).header.label);
    assert.equal(view({ ...created, applied: null }).effect, "unknown");
    assert.equal(view({ ...created, applied: false }).effect, "not-applied");
    assert.equal(view({ ...created, preview: true }).effect, "preview");
    assert.equal(view({ ...created, status: "failed" }).header.state, "error");
    assert.equal(view(created, { files: [{ path: "edited.ts", status: "failed" }] }).header.state, "partial");
  }
});

test("a missing command retains the call scope; an unusable wait alone cannot hide the command or exit", () => {
  const launch = compileProjection(declaration({ cmd: string, yield_time_ms: { type: "number", minimum: -1, default: -1 } }, ["cmd"]), "exec_command");
  for (const request of [launch.request(undefined, "recorded"), launch.request({ cmd: "build" })]) {
    const title = (details: Json) => titleFacts("exec_command", request,
      launch.result({ content: [], isError: false, details }, request), true, true, false, false, true);
    const report = { exit_code: 7, wall_time_seconds: 1, output: "" };
    assert.deepEqual(title(report), { state: "error", label: "Run failed", detail: "exit 7",
      ...(request.kind === "shell.launch" && request.command && { target: request.command }) });
    assert.equal(title({ ...report, failure_message: "refused" }).state, "error");
  }
});

test("an uninterpreted launch cannot promote rejected output to a running process", () => {
  const launch = compileProjection(declaration({ cmd: string }, ["cmd"]), "exec_command");
  const delivery = { content: [], isError: false, details: { session_id: 17, output: "hello" } };
  const rejected = launch.request({ cmd: 123 });
  const view = launch.result(delivery, rejected);
  assert.deepEqual(launch.result({ ...delivery, details: { exit_code: 2 } }, rejected).process, { state: "exited", exitCode: 2 });
  assert.equal(view.output, null);
  assert.equal(titleFacts("exec_command", rejected, view, true, true, false, false, true).state, "complete");

  const recorded = launch.request(undefined, "recorded");
  assert.deepEqual(launch.result(delivery, recorded).process, { state: "active", sessionId: 17 });
});

test("replacement carriers use the same constructor without simulating execution", () => {
  const expected = { kind: "change.replacements", requestedEdits: [{ path: "a.ts", ...pair }, { path: "a.ts", ...top }] };
  for (const edits of [[pair], pair, JSON.stringify([pair]), JSON.stringify(pair)]) {
    const args = { path: "a.ts", edits, ...top, displaySummary: "two replacements", unrelated: true };
    const before = structuredClone(args);
    assert.deepEqual(replacement.request(args), expected);
    assert.deepEqual(args, before);
  }
  assert.deepEqual(replacement.request({ path: "a.ts", ...pair }), {
    kind: "change.replacements", requestedEdits: [{ path: "a.ts", ...pair }],
  });
  assert.deepEqual(replacement.request({ path: "a.ts", edits: [pair, pair], ...pair }), {
    kind: "change.replacements", requestedEdits: Array.from({ length: 3 }, () => ({ path: "a.ts", ...pair })),
  });
});

test("malformed carriers are not repaired or allowed to erase an independent complete pair", () => {
  assert.deepEqual(replacement.request({ path: "a.ts", edits: [pair, { oldText: 4 }], ...top }), {
    kind: "change.replacements", incomplete: true, requestedEdits: [{ path: "a.ts", ...pair }, { path: "a.ts", ...top }],
  });
  assert.deepEqual(replacement.request({ path: "a.ts", oldText: "x" }), {
    kind: "recorded", action: "edit", target: { path: "a.ts", partial: false },
  });
  assert.deepEqual(replacement.request({ path: "root.ts", edits: [{ path: "other.ts" }], dry_run: true }),
    { kind: "recorded", action: "edit", intent: "preview" });
  assert.deepEqual(compileProjection(undefined, "apply_patch").request({ path: "/workspace", apply: false }),
    { kind: "recorded", action: "patch", intent: "preview" });
  assert.deepEqual(replacement.request({ path: "a.ts", edits: [pair, { oldText: 4 }] }), {
    kind: "change.replacements", incomplete: true, requestedEdits: [{ path: "a.ts", ...pair }],
  });
});

const readDeclaration = declaration({
  path: { ...string, description: "Path to the file to read" },
  offset: { type: "integer", description: "Line number to start reading from (1-indexed)" },
  limit: { type: "integer", description: "Maximum number of lines to read" },
  raw: { type: "boolean", description: "Return plain text without LINE#HASH anchors" },
}, ["path"], "Read a text file. Every line returns as LINE#HASH:content. Set raw: true to return plain file content without prefixes.");

test("numbered anchored reads normalize positions and identifiers but raw mode never strips source", () => {
  const projection = compileProjection(readDeclaration);
  const text = "40#MY:export const x = 1;\n41#QV:  tail\n\n[Showing lines 40-41 of 50. Use offset=42 to continue.]";
  const request = projection.request({ path: "a.ts", offset: 40, limit: 2 });
  const view = projection.result(supplied(text, { snapshotId: "snapshot" }), request);
  assert.deepEqual(view.parts[0], { kind: "source", path: "a.ts", source: {
    text: "export const x = 1;\n  tail", firstLine1: 40, lineIdentifiers: ["MY", "QV"],
  } });
  assert.equal(titleFacts("read", request, view, true, true, false, false, false).target, "a.ts (L40–41)");
  assert.ok(view.parts.some(part => part.kind === "notice" && part.text.includes("offset=42")));
  assert.deepEqual(projection.result(supplied("40#my:literal"), request).parts, [{ kind: "source", path: "a.ts", source: {
    text: "literal", firstLine1: 40, lineIdentifiers: ["my"],
  } }], "identifiers remain opaque and retain their supplied case across read/search/diff");
  for (const raw of [true, null, "false"]) {
    const rawRequest = projection.request({ path: "a.ts", raw });
    assert.ok(rawRequest.kind === "source.lines" && rawRequest.path === "a.ts");
    assert.deepEqual(projection.result(supplied("1#MY:literal source"), rawRequest).parts, [{ kind: "original-content" }]);
  }
  for (const invalid of ["40#MY:a\n42#QV:b", "40#MY:a\nnot annotated", "0#MY:a", "40#MY:a\n41#QV:b\n\n[Showing lines 40-41 of 50. Use offset=99 to continue.]"]) {
    assert.deepEqual(projection.result(supplied(invalid), request).parts, [{ kind: "original-content" }]);
  }
});

test("native reads distinguish omitted and unreadable coordinates from validated numeric strings", () => {
  const read = compileProjection(declaration({
    path: { ...string, description: "Path to the file to read" }, offset: { type: "number" }, limit: { type: "number" },
  }, ["path"], "Read the contents of a file. Supports text files and images."));
  const render = (options: Record<string, Json>, text: string) => {
    const request = read.request({ path: "file", ...options });
    const view = read.result(supplied(text), request);
    return titleFacts("read", request, view, true, true, false, false, true).target;
  };
  assert.equal(render({}, "one\ntwo"), "file (L1–2)");
  assert.equal(render({ offset: "3", limit: "2" }, "three\r\nfour\r\n\n[1 more lines in file. Use offset=5 to continue.]"), "file (L3–4)");
  assert.equal(render({ offset: "unavailable" }, "three\nfour"), "file");
  assert.equal(render({ offset: 17 }, "Read image file [image/bmp]\n[Image omitted: cannot convert.]"), "file");
});

test("read titles prefer actual returned extent and never invent requested endpoints", () => {
  const target = (request: RequestView, view?: ResultView, complete = true, failed = false) =>
    titleFacts("read", request, view, true, complete, failed, false, false).target;
  const request = { kind: "source.lines", path: "a.ts", firstLine1: 40, lineLimit: 200 } as const;
  const view: ResultView = { parts: [{ kind: "source", path: "a.ts", source: { text: "one\ntwo", firstLine1: 40 } }] };
  assert.equal(target(request, view), "a.ts (L40–41)");
  assert.equal(target({ kind: "source.lines", path: "a.ts" }, view), "a.ts (L40–41)");
  assert.equal(target(request, { parts: [{ kind: "source", path: "a.ts", source: { text: "one\ntwo\n", firstLine1: 40 } }] }),
    "a.ts (L40–42)", "an explicitly returned final blank row has the same position in title and body");
  assert.equal(target({ kind: "source.lines", path: "a.ts" }, { parts: [{ kind: "text", text: "opaque" }],
    sourceSelection: { path: "a.ts", range: { lastLine1: 42 } } }), "a.ts (L–42)");
  assert.equal(target(request), "a.ts");
  assert.equal(target(request, undefined, false), "a.ts (requested L40–239)");
  assert.equal(target({ kind: "source.lines", path: "a.ts", lineLimit: 7 }, undefined, false), "a.ts (requested up to 7 lines)");
  assert.equal(target({ kind: "source.lines", path: "a.ts", firstLine1: 40 }, undefined, true, true), "a.ts (requested L40–)");
  for (const [range, label] of [[{ firstLine1: 40 }, "L40–"], [{ lastLine1: 42 }, "L–42"], [{}, ""]] as const) {
    assert.equal(target({ kind: "source.symbol", path: "a.ts", symbol: "x" }, { parts: [{ kind: "text", text: "opaque" }], sourceSelection: { path: "a.ts", range } }),
      label ? `a.ts (selected ${label})` : "a.ts");
  }
});

const searchDeclaration = declaration({
  pattern: { ...string, description: "Search pattern (regex or literal string)" },
  path: { ...string, description: "Directory or file to search" },
  literal: { type: "boolean", description: "Treat the pattern as literal text" },
  context: { type: "number", description: "Number of lines to show before and after each match" },
}, ["pattern"], "Search file contents for a pattern. Returns matching lines with file paths and line numbers.");

test("overlapping search context merges exact supplied rows and promotes matches", () => {
  const projection = compileProjection(searchDeclaration);
  const text = "a.ts-2- before\na.ts:3: hit\na.ts-4- other\na.ts-3- hit\na.ts:4: other\na.ts-5- tail\n\n[2 matches limit reached. Use limit=4 for more, or refine pattern]";
  const view = projection.result(supplied(text, { matchLimitReached: 2 }));
  assert.deepEqual(view.parts[0], { kind: "file-matches", groups: [{ path: "a.ts", rows: [
    { kind: "line", line1: 2, text: "before", role: "context" },
    { kind: "line", line1: 3, text: "hit", role: "match" },
    { kind: "line", line1: 4, text: "other", role: "match" },
    { kind: "line", line1: 5, text: "tail", role: "context" },
  ] }] });
  assert.ok(view.parts.some(part => part.kind === "coverage" && part.reason === "limit"));
  const conflicts = projection.result(supplied("a.ts:3: one\na.ts:3: two\na.ts:10: next\na.ts:3: one"));
  assert.equal(conflicts.parts[0]?.kind, "file-matches");
  assert.ok(JSON.stringify(conflicts).includes("two"));
  assert.equal(JSON.stringify(conflicts).split('"text":"one"').length - 1, 2, "separate regions retain repeated source");
});

test("grouped search keeps annotations, source indentation, cursor and unknown fragments", () => {
  const projection = compileProjection(searchDeclaration);
  const text = 'a.ts  [staged_new in git]\n 3-   before\n 4:   hit\n 3-   before\n\n[Continue with cursor="next"]';
  const view = projection.result(supplied(text, { totalMatched: 1, totalFiles: 2 }));
  assert.deepEqual(view.parts[0], { kind: "file-matches", groups: [{ path: "a.ts", annotation: "[staged_new in git]", rows: [
    { kind: "line", line1: 3, text: "  before", role: "context" }, { kind: "line", line1: 4, text: "  hit", role: "match" },
  ] }] });
  assert.ok(JSON.stringify(view).includes('cursor=\\"next\\"'));
  assert.deepEqual(projection.result(supplied(text)).parts, [{ kind: "original-content" }], "grammar needs its supplied evidence");
  assert.deepEqual(projection.result({ ...supplied(text, { totalMatched: 1, totalFiles: 2 }), isError: true }).parts, [{ kind: "original-content" }]);
});

test("anchored search uses common identifiers without guessing which context row matched", () => {
  const projection = compileProjection({ ...searchDeclaration, description: "Search files using ripgrep. Every matched line returns as LINE#HASH:content." });
  const text = "a.ts:\n3#JP:  return 2;\n---\n1 match in 1 file.";
  const request = projection.request({ pattern: "return" });
  const view = projection.result(supplied(text, { matches: 1, files: 1, truncated: false }), request);
  assert.deepEqual(view.parts[0], { kind: "file-matches", groups: [{ path: "a.ts", rows: [
    { kind: "line", line1: 3, identifier: "JP", text: "  return 2;", role: "match" },
  ] }] });
  const withContext = projection.result(supplied(text, { matches: 1, files: 1, truncated: false }), projection.request({ pattern: "return", context: 1 }));
  assert.ok(JSON.stringify(withContext).includes('"role":"unreported"'));
});

test("listings have paths rather than fabricated source coordinates", () => {
  const projection = compileProjection(declaration({ pattern: { ...string, description: "Glob pattern to match files" },
    path: { ...string, description: "Directory to search in" } }, ["pattern"],
    "Search for files by glob pattern. Returns matching file paths relative to the search directory."));
  const request = projection.request({ pattern: "*.ts" });
  const view = projection.result(supplied("src/a.ts\nsrc/b.ts"), request);
  assert.deepEqual(view.parts, [{ kind: "file-list", entries: [{ path: "src/a.ts" }, { path: "src/b.ts" }] }]);
  assert.deepEqual(projection.result(supplied("No files found matching pattern"), request).parts, [{ kind: "original-content" }]);
});

test("numbered diff derives old context only within a consistent contiguous segment", () => {
  const parsed = parseNumbered(" 1#MY:head\n 2#QV:stable\n-3      old\n+3#JP:new\n+4#VK:added\n 5#SQ:tail");
  const blocks = parsed?.sections.flatMap(section => section.kind === "hunks" ? section.hunks.flatMap(hunk => hunk.blocks) : []) ?? [];
  assert.deepEqual(blocks.filter(block => block.kind === "context").map(block => [block.oldLine1, block.newLine1]), [[1, 1], [2, 2], [4, 5]]);
  assert.ok(blocks.filter(block => block.kind === "context").every(block => !("oldLabel" in block)));
  const separated = parseNumbered(" 1#MY:unknown old\n   ...\n-8      old\n+9#JP:new\n 10#SQ:tail");
  const first = separated?.sections[0];
  assert.ok(first?.kind === "hunks");
  const head = first.hunks[0]?.blocks[0];
  assert.ok(head?.kind === "context");
  assert.equal(head.oldLine1, undefined);
  const implicit = parseNumbered(" 1#MY:unknown old\n+2#QV:added\n+4#JP:added after a gap\n-8      old\n+5#VK:new\n 6#SQ:tail");
  const implicitSection = implicit?.sections[0];
  assert.ok(implicitSection?.kind === "hunks");
  const implicitBlocks = implicitSection.hunks.flatMap(hunk => hunk.blocks);
  const unknown = implicitBlocks[0];
  assert.ok(unknown?.kind === "context");
  assert.equal(unknown.oldLine1, undefined, "an implied after-side gap also interrupts before-position derivation");
  assert.ok(implicitBlocks.some(block => block.kind === "gap"));
});

test("anchor-search summaries keep meaningful counts and truncation coverage separate", () => {
  const projection = compileProjection({ ...searchDeclaration, description: "Search files. Matched rows use LINE#HASH:content." });
  const request = projection.request({ pattern: "x" });
  for (const [matches, files, ending] of [[1, 1, "1 match in 1 file."], [2, 2, "2 matches in 2 files."]] as const) {
    const view = projection.result(supplied(`a.ts:\n3#JP:x\n---\n${ending}`, { matches, files, truncated: false }), request);
    assert.ok(view.parts.some(part => part.kind === "text" && part.text === ending && part.role === undefined));
  }
  const partial = projection.result(supplied("a.ts:\n3#JP:x\n---\n1 match in 1 file. (truncated at 1)", {
    matches: 1, files: 1, truncated: true,
  }), request);
  assert.ok(partial.parts.some(part => part.kind === "text" && part.text.includes("truncated") && !part.role));
  const unknownRequest = projection.result(supplied("a.ts:\n3#JP:x\n---\n1 match in 1 file.", { matches: 1, files: 1, truncated: false }));
  assert.ok(JSON.stringify(unknownRequest).includes('"role":"unreported"'));
});

test("directory and annotated listings preserve real labels and decline partial path data", () => {
  const listing = compileProjection(declaration({ path: { ...string, description: "Directory to list" } }, [],
    "List directory contents. Returns entries sorted alphabetically, with '/' suffix for directories."));
  const request = listing.request({ path: "." });
  assert.deepEqual(listing.result(supplied("src/\na file.ts"), request).parts, [{ kind: "file-list", entries: [
    { path: "src", directory: true }, { path: "a file.ts" },
  ] }]);
  const paged = supplied('src/a.ts  [modified in git]\n\n[2 more matches available. cursor="next" to continue]', {
    totalMatched: 3, totalFiles: 3, hasMore: true,
  });
  const page = listing.result(paged, request);
  assert.deepEqual(page.parts[0], { kind: "file-list", entries: [{ path: "src/a.ts", annotation: "[modified in git]" }] });
  assert.ok(page.parts.some(part => part.kind === "coverage" && part.reason === "continuation"));
  for (const invalid of [
    supplied("src/\npartial", { truncation: { truncated: true } }),
    supplied("src/\n\nWarning: unable to read another directory"),
    { ...paged, isError: true },
  ]) assert.deepEqual(listing.result(invalid, request).parts, [{ kind: "original-content" }]);
});

test("rewrite mode and reported effects are independent of the parameter's stored representation", () => {
  const rewrite = compileProjection(declaration({
    lang: { ...string, enum: ["typescript"] }, pattern: { ...string, description: "AST pattern" },
    rewrite: string, apply: { type: "boolean" },
  }, ["lang", "pattern", "rewrite"]));
  const label = (apply: Json, details: Json) => {
    const request = rewrite.request({ lang: "typescript", pattern: "foo()", rewrite: "bar()", apply });
    const view = rewrite.result(supplied("result", details), request);
    return titleFacts("replace", request, view, true, true, false, false, true).label;
  };
  assert.equal(label("true", { applied: true }), "Processed rewrite");
  assert.equal(label("false", { applied: false }), "Previewed changes");
  assert.equal(label("unknown", {}), "Processed rewrite");
  assert.equal(label(false, { applied: true }), "Processed rewrite");
  const request = rewrite.request({ lang: "typescript", pattern: "foo()", rewrite: "bar()", apply: false });
  const effect = (a: Json, b: Json) => rewrite.result({ ...supplied("", { applied: a }), structuredContent: { applied: b } }, request);
  for (const flag of [true, false]) {
    assert.equal(effect(null, flag).effect, flag ? "applied" : "preview");
    assert.equal(effect(flag, null).effect, flag ? "applied" : "preview");
    assert.equal(effect(flag, !flag).effect, "unknown");
    assert.equal(effect("false", flag).effect, "unknown");
  }
  assert.equal(label(false, { applied: null }), "Processed rewrite");
  assert.equal(label(false, {}), "Previewed changes");
});

test("source footer roles do not demote diagnostics or change original bytes", () => {
  const projection = compileProjection(declaration({
    path: { ...string, description: "Absolute or workspace-relative path to the source file" },
    symbol: { ...string, description: "Exact symbol name or callback handle to read" },
  }, ["path", "symbol"]));
  const request = projection.request({ path: "a.ts", symbol: "x" });
  const body = "const x = 1;";
  const footer = "\n\nresult ok\ndiag severity=warning path=a.ts message=check this\nusage tokens=1 elapsed-ms=0 bytes=12 truncated=false";
  const result = supplied("const x  a.ts:3-3\n\n" + body + footer, { found: true, name: "x", kind: "const", startLine: 3, endLine: 3 });
  const before = structuredClone(result);
  const view = projection.result(result, request);
  const source = view.parts.find(part => part.kind === "source");
  assert.ok(source?.kind === "source" && source.source.text === body);
  assert.ok(view.parts.some(part => part.kind === "notice" && part.severity === "warning" && part.text.includes("check this")));
  assert.equal(view.parts.flatMap(part => part.kind === "text" || part.kind === "notice" ? [part.text] : []).join(""), footer);
  assert.deepEqual(result, before);
});

test("partial effects qualify a failed call without replacing its outcome or its error", () => {
  const request = replacement.request({ path: "a.ts", ...pair });
  const failed = { status: "failed", error: "writer stopped" };
  for (const [details, structuredContent] of [[{ ...failed, partialFailure: true }, {}],
    [failed, { partialFailure: true }], [{ partialFailure: true }, failed]] as const) {
    const view = replacement.result({ ...supplied("Edited a.ts.", details), structuredContent }, request);
    assert.equal(titleFacts("edit", request, view, true, true, false, false, true).state, "error");
    assert.ok(view.parts.some(part => part.kind === "notice" && part.text === "writer stopped"));
    assert.ok(view.parts.some(part => part.kind === "changes" && part.application?.partialEffects));
    assert.ok(view.parts.some(part => part.kind === "original-content"));
  }
  const partial = replacement.result(supplied("Edited a.ts.", { status: "completed", partialFailure: true }), request);
  assert.equal(titleFacts("edit", request, partial, true, true, false, false, true).state, "partial");
  const repeated = replacement.result({ ...supplied("Edited a.ts.", failed), structuredContent: { outcome: "error" } }, request);
  assert.equal(titleFacts("edit", request, repeated, true, true, false, false, true).state, "error");
});

test("a successful host call cannot settle conflicting change reports or hide a later failure", () => {
  const request = replacement.request({ path: "a.ts", ...pair });
  const failed = { status: "failed" }, completed = { outcome: "completed" };
  for (const [details, structuredContent] of [[failed, completed], [completed, failed], [{ ...failed, ...completed }, {}]] as const) {
    const view = replacement.result({ ...supplied("partial write", details), structuredContent }, request);
    const title = titleFacts("edit", request, view, true, true, false, false, true);
    assert.equal(title.warning, true);
    assert.doesNotMatch(title.label, /Updated/);
    assert.equal(title.state, "conflicting");
    assert.equal(titleFacts("edit", request, view, true, true, true, false, true).state, "error");
    const reports = view.parts.flatMap(part => part.kind === "changes" && part.application ? [part.application.outcome] : []);
    assert.deepEqual(new Set(reports), new Set(["reported-complete", "reported-failure"]));
  }
  const view = replacement.result({ ...supplied("partial write", failed),
    structuredContent: { updatedFiles: [], updated: ["a.ts", ""] } }, request);
  assert.deepEqual(view.parts.flatMap(part => part.kind === "changes" ? part.changes : []), [{ path: "a.ts", activity: "updated" }]);
  assert.equal(titleFacts("edit", request, view, true, true, false, false, true).state, "error");
});

test("exact replacement receipts are secondary but mixed warnings and partial outcomes are not", () => {
  const request = replacement.request({ path: "a.ts", ...pair });
  for (const text of ["Edited a.ts.", "Successfully replaced 1 block(s) in a.ts."]) {
    assert.deepEqual(replacement.result(supplied(text), request).parts, [{ kind: "text", text, role: "receipt" }]);
    assert.deepEqual(replacement.result(supplied(text, { status: "partial" }), request).parts, [
      { kind: "changes", changes: [], application: { scope: { kind: "call" }, outcome: "reported-partial" } },
      { kind: "original-content" },
    ]);
    assert.deepEqual(replacement.result({ ...supplied(text), isError: true }, request).parts, [{ kind: "original-content" }]);
  }
  for (const text of ["Edited a.ts.\nWarning: incomplete coverage", "Edited other.ts.", "Successfully replaced 2 block(s) in a.ts."]) {
    assert.deepEqual(replacement.result(supplied(text), request).parts, [{ kind: "original-content" }]);
  }
});
