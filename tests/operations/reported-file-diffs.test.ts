import assert from "node:assert/strict";
import test from "node:test";
import { buildDiffPresentation, renderDiffPresentation } from "../../src/diff/index.ts";
import { buildOperationPresentation } from "../../src/operations.ts";
import { compileProjection } from "../../src/projection/index.ts";
import { titleFacts } from "../title.ts";
import type { JsonObject } from "../../src/presentation.ts";

const projection = compileProjection({
  description: "Apply a patch to files.",
  input: { kind: "json", schema: { type: "object", required: ["patch"], properties: {
    patch: { type: "string", description: "Codex-style patch beginning with *** Begin Patch." },
  } } },
});

const patch = "*** Begin Patch\n*** Update File: alpha.txt\n@@\n-alpha one\n+alpha changed\n*** Add File: notes/new.txt\n+created\n*** Update File: rename.txt\n*** Move to: moved.txt\n@@\n-old name\n+new name\n*** End Patch";

test("an aggregate covers only its own files and never repeats successful receipts", () => {
  const request = projection.request({ patch });
  const unified = "--- a/alpha.txt\n+++ b/alpha.txt\n@@ -1 +1 @@\n-before\n+after";
  const changes = [{ path: "alpha.txt", displayDiff: "-1 before\n+1 after" },
    { path: "notes/new.txt", displayDiff: "+1 added", debug: false }, { path: "other.txt", displayDiff: "+1 extra" }];
  for (const aggregate of [{ patch: unified }, { diff: unified }, { diff: changes[0]!.displayDiff },
    { diff: changes.map(item => item.displayDiff).join("\r\n\r\n") },
    { diff: changes.map(item => item.displayDiff).join("\n") }]) {
    const result = projection.result({ isError: false, content: [], structuredContent: aggregate,
      details: { changes, committedPaths: changes.map(item => item.path) } }, request);
    const plan = buildDiffPresentation(request, result);
    const items = buildOperationPresentation(request, plan);
    assert.deepEqual(items.items.map(item => item.kind === "edit" && item.diff.units[0]?.origin), ["reported", "reported", "request"]);
    const text = renderDiffPresentation(plan, 110, { layout: "unified" }).join("\n");
    assert.equal(text.match(/after/g)?.length, 1);
    assert.match(text, /added/);
    assert.match(renderDiffPresentation(items.remainder, 110, { layout: "unified" }).join("\n"), /extra/);
    assert.ok(!result.parts.some(part => part.kind === "notice" && part.text.startsWith("Applied:")));
  }
  const preview = projection.result({ isError: false, content: [], structuredContent: { patch: unified, preview: true },
    details: { changes: [{ path: "alpha.txt", displayDiff: "+1 actual" }] } }, request);
  const shown = renderDiffPresentation(buildDiffPresentation(request, preview), 110, { layout: "unified" }).join("\n");
  assert.match(shown, /actual/);
  assert.doesNotMatch(shown, /after/);
});

test("only matching reports share a display; coordinates, independent changes and repetitions survive", () => {
  const request = projection.request({ patch });
  const unified = "--- a/alpha.txt\n+++ b/alpha.txt\n@@ -1 +1 @@\n-before\n+after";
  const numbered = "-1 before\n+1 after";
  const file = { path: "alpha.txt", displayDiff: numbered };
  const render = (details: JsonObject, structuredContent: JsonObject) => {
    const result = projection.result({ content: [], isError: false, details, structuredContent }, request);
    return renderDiffPresentation(buildDiffPresentation(request, result), 110, { layout: "unified" }).join("\n");
  };
  for (const [a, b] of [[{ diff: unified }, { diff: numbered }], [{ diff: unified }, { changes: [file] }],
    [{ diff: unified }, { result: { diff: unified } }]] as const) {
    for (const text of [render(a, b), render(b, a)]) assert.equal(text.match(/after/g)?.length, 1);
  }
  assert.equal(render({ diff: unified }, { diff: unified.replace("-1 +1", "-9 +9") }).match(/after/g)?.length, 2);
  assert.equal(render({ changes: [file] }, { result: { changes: [file, file] } }).match(/after/g)?.length, 2);
  assert.match(render({ patch: unified, diff: "+1 independent" }, {}), /independent/);
  const preview = render({ preview: true, result: { diff: unified } }, { diff: unified.replace("+after", "+actual") });
  assert.match(preview, /actual/);
  assert.doesNotMatch(preview, /after/);
});

test("Pi context gaps, shifted context numbers and alternative formats do not duplicate edits", () => {
  const request = projection.request({ patch });
  const unified = "--- alpha.txt\n+++ alpha.txt\n@@ -9,3 +9,4 @@\n nine\n-before\n+after\n+added\n eleven";
  const display = "    ...\n  9 nine\n-10 before\n+10 after\n+11 added\n 11 eleven\n    ...";
  const removed = "--- alpha.txt\n+++ alpha.txt\n@@ -9,5 +9,4 @@\n nine\n-gone\n eleven\n-before\n+after\n tail";
  const shifted = " 9 nine\n-10 gone\n 11 eleven\n-12 before\n+11 after\n 13 tail";
  const emptyEnd = "--- alpha.txt\n+++ alpha.txt\n@@ -1 +1 @@\n-before\n\\ No newline at end of file\n+after\n\\ No newline at end of file";
  const short = "-1 before\n+1 after";
  for (const [details, structuredContent] of [[{ patch: unified, diff: display }, {}], [{ patch: unified }, { diff: display }],
    [{ patch: removed, diff: shifted }, {}], [{ patch: removed }, { diff: shifted }],
    [{ changes: [{ path: "alpha.txt", displayDiff: display }] }, { patch: unified }],
    [{ diff: short, patch: emptyEnd }, {}], [{ diff: short }, { patch: emptyEnd }],
    [{ diff: short }, { patch: "@@ -1 +1 @@\n-before\n+after" }]] as const) {
    const result = projection.result({ content: [], isError: false, details, structuredContent }, request);
    const text = renderDiffPresentation(buildDiffPresentation(request, result), 110, { layout: "unified" }).join("\n");
    assert.equal(text.match(/after/g)?.length, 1);
  }
  const truncated = projection.result({ content: [], isError: false, details: { patch: "@@ -1 +1 @@\n-before" } }, request);
  const incomplete = buildDiffPresentation(request, truncated);
  assert.equal(incomplete.units[0]?.sections[0]?.kind, "raw");
});

test("a path reported by one channel and detailed by the other is unambiguous", () => {
  const request = projection.request({ patch });
  const path = "alpha.txt";
  const report = projection.result({ content: [], isError: false, details: { changes: [{ path }] },
    structuredContent: { changes: [{ path, displayDiff: "-1 before\n+1 result" }] } }, request);
  const item = buildOperationPresentation(request, buildDiffPresentation(request, report)).items[0];
  assert.equal(item?.kind === "edit" && item.diff.units[0]?.origin, "reported");
});

test("adjacent numbered files in an aggregate retain their paths without a second copy", () => {
  const request = projection.request({ patch });
  const changes = [{ path: "alpha.txt", displayDiff: "+1 first" }, { path: "notes/new.txt", displayDiff: "+2 second" }];
  const render = (diff: string) => {
    const result = projection.result({ content: [], isError: false, details: { diff, changes } }, request);
    return renderDiffPresentation(buildDiffPresentation(request, result), 110, { layout: "unified" }).join("\n");
  };
  const text = render(changes.map(item => item.displayDiff).join("\n"));
  assert.equal(text.match(/first/g)?.length, 1);
  assert.equal(text.match(/second/g)?.length, 1);
  assert.match(text, /notes\/new.txt/);
  assert.match(render("+1 first\n+2 other"), /other/);
  const separate = render("--- a/alpha.txt\n+++ b/alpha.txt\n@@ -0,0 +1 @@\n+other");
  assert.match(separate, /other/);
  assert.match(separate, /first/);
});

test("a numbered report without a path does not detach an independent file result", () => {
  const request = projection.request({ patch });
  const result = projection.result({ isError: false, content: [], details: { diff: "-1 before\n+1 unscoped",
    changes: [{ path: "notes/new.txt", displayDiff: "+1 other" }] } }, request);
  const ops = buildOperationPresentation(request, buildDiffPresentation(request, result));
  assert.equal(ops.items[1]?.kind === "edit" && ops.items[1].diff.units[0]?.origin, "reported");
  assert.match(renderDiffPresentation(ops.remainder, 110, { layout: "unified" }).join("\n"), /unscoped/);
});

test("a completed preview is not confirmation of a different channel’s actual changes", () => {
  const request = projection.request({ patch });
  const partial = { diff: "--- a/alpha.txt\n+++ b/alpha.txt\n@@ -1 +1 @@\n-before\n+actual" };
  const preview = { preview: true, status: "completed", updatedFiles: ["notes/new.txt", "moved.txt"] };
  for (const [details, structuredContent] of [[preview, partial], [partial, { preview: true, result: preview }]] as const) {
    const report = projection.result({ content: [], isError: false, details, structuredContent }, request);
    assert.notEqual(titleFacts("patch", request, report, true, true, false, false, true).label, "Applied patch");
    assert.equal(report.fileOutcomes?.has("moved.txt") ?? false, false);
    assert.match(renderDiffPresentation(buildDiffPresentation(request, report), 110, { layout: "unified" }).join("\n"), /actual/);
  }
  const title = (details: JsonObject, structuredContent: JsonObject) => {
    const report = projection.result({ content: [], isError: false, details, structuredContent }, request);
    return titleFacts("patch", request, report, true, true, false, false, true).label;
  };
  for (const fields of [{ applied: false }, { applied: true }, { changedFiles: [] }, { status: "completed" }]) {
    assert.equal(title({ preview: true, ...fields }, partial), "Patch request");
  }
  assert.equal(title({ changedFiles: [] }, partial), "Patch request");
  assert.equal(title({ preview: true, diff: "+1 suggested" }, { status: "completed", updatedFiles: ["alpha.txt"] }), "Applied patch");
  assert.equal(title({ preview: true, status: "failed" }, {}), "Preview failed");
});

test("request previews and producer previews do not claim a change was applied", () => {
  const title = (args: JsonObject, details: JsonObject) => {
    const request = projection.request({ patch, ...args });
    const view = projection.result({ isError: false, content: [], details }, request);
    return titleFacts("patch", request, view, true, true, false, false, true).label;
  };
  assert.equal(title({ dry_run: true }, {}), "Previewed changes");
  assert.equal(title({}, { preview: true, diff: "+1 hello" }), "Previewed changes");
  assert.equal(title({}, { preview: true }), "Previewed changes");
  assert.equal(title({}, { changes: [{ path: "alpha.txt", preview: true, displayDiff: "+1 x" }] }), "Previewed changes");
  assert.notEqual(title({ dry_run: true }, { applied: true }), "Previewed changes");
  assert.notEqual(title({}, { applied: false }), "Applied patch");
});

test("per-file failures do not depend on a success receipt or committed path list", () => {
  const request = projection.request({ patch });
  const failed = { path: "notes/new.txt", status: "failed", error: "read only" };
  for (const field of ["files", "instructions", "changes"]) {
    const project = (data: JsonObject) => projection.result({ content: [], isError: false,
      details: data, structuredContent: data }, request);
    const one = project({ [field]: [failed], applied: true });
    assert.equal(titleFacts("apply_patch", request, one, true, true, false, false, true).state, "error");
    assert.deepEqual(one.parts.filter(p => p.kind === "notice").map(p => p.text), ["Failed: notes/new.txt — read only"]);
    const mixed = project({ [field]: [{ path: "alpha.txt", applied: true }, failed, { path: "b", applied: false }], status: "completed" });
    assert.equal(titleFacts("apply_patch", request, mixed, true, true, false, false, true).state, "partial");
    assert.ok(mixed.parts.some(p => p.kind === "notice" && p.text === "Not applied: b"));
    assert.ok(mixed.parts.some(p => p.kind === "notice" && p.text === "Applied: alpha.txt"));
    const partial = project({ [field]: [{ path: "b", status: "partial" }] });
    assert.equal(titleFacts("apply_patch", request, partial, true, true, false, false, true).state, "partial");
    const preview = project({ [field]: [{ ...failed, preview: true }] });
    assert.ok(!preview.parts.some(p => p.kind === "notice" && p.text.includes("Failed:")));
  }
});

test("missing fields in one change do not suppress its diff or the next one", () => {
  const request = projection.request({ patch });
  const result = projection.result({ isError: false, content: [], structuredContent: { changes: [] }, details: { changes: [
    { path: "alpha.txt", displayDiff: "-1 old\n+1 first" }, { debug: false },
    { path: "notes/new.txt", kind: "add", displayDiff: "+1 second", moveTo: null },
  ] } }, request);
  const items = buildOperationPresentation(request, buildDiffPresentation(request, result)).items;
  for (const item of items.slice(0, 2)) assert.ok(item.kind === "edit" && item.diff.units[0]?.origin === "reported");
});

test("reported file diffs supply numbered split views for their matching requested operations", () => {
  const request = projection.request({ patch });
  const supplied = { content: [{ kind: "text" as const, text: "Updated files" }], isError: false, details: {
    status: "completed", changes: [
      { kind: "update", path: "alpha.txt", displayDiff: "-1 alpha one\n+1 alpha changed\n 2 beta two\n   ..." },
      { kind: "add", path: "notes/new.txt", displayDiff: "+1 created" },
      { kind: "update", path: "rename.txt", moveTo: "moved.txt", displayDiff: "-1 old name\n+1 new name" },
    ],
  } };
  const result = projection.result(supplied, request);
  const plan = buildDiffPresentation(request, result);
  const operations = buildOperationPresentation(request, plan);
  assert.equal(operations.items.length, 3);
  for (const item of operations.items) {
    assert.equal(item.kind, "edit");
    if (item.kind !== "edit") continue;
    assert.equal(item.diff.units[0]?.origin, "reported");
  }
  const first = operations.items[0];
  assert.equal(first?.kind, "edit");
  if (first?.kind === "edit") {
    const lines = renderDiffPresentation(first.diff, 100, { layout: "split" });
    assert.ok(lines.some(line => /\b1\s+-\s+alpha one/.test(line) && /\b1\s+\+\s+alpha changed/.test(line)));
    assert.ok(lines.includes("…"));
  }
  assert.deepEqual(supplied.details.changes[0]?.displayDiff, "-1 alpha one\n+1 alpha changed\n 2 beta two\n   ...");
});

test("partial results retain the reported change and the original failure", () => {
  const request = projection.request({ patch });
  const supplied = { content: [{ kind: "text" as const, text: "Could not write notes/new.txt" }], isError: true, details: {
    status: "failed", changes: [{ kind: "update", path: "alpha.txt", displayDiff: "-1 alpha one\n+1 alpha changed" }],
    error: "Could not write notes/new.txt",
  } };
  const result = projection.result(supplied, request);
  const operations = buildOperationPresentation(request, buildDiffPresentation(request, result));
  assert.equal(operations.items[0]?.kind === "edit" && operations.items[0].diff.units[0]?.origin, "reported");
  assert.equal(operations.items[1]?.kind === "edit" && operations.items[1].diff.units[0]?.origin, "request");
  assert.ok(result.parts.some(part => part.kind === "original-content"));
});

test("ambiguous repeated file reports stay in the result without blocking other files", () => {
  const request = projection.request({ patch });
  const result = projection.result({ content: [{ kind: "text", text: "Changes reported" }], isError: false, details: {
    changes: [
      { kind: "update", path: "alpha.txt", preview: true, displayDiff: "-1 alpha one\n+1 first" },
      { kind: "update", path: "alpha.txt", displayDiff: "-1 first\n+1 second" },
      { kind: "add", path: "notes/new.txt", displayDiff: "+1 created" },
    ],
  } }, request);
  const operations = buildOperationPresentation(request, buildDiffPresentation(request, result));
  assert.equal(operations.items[0]?.kind === "edit" && operations.items[0].diff.units[0]?.origin, "request");
  assert.equal(operations.items[1]?.kind === "edit" && operations.items[1].diff.units[0]?.origin, "reported");
  const lines = renderDiffPresentation(operations.remainder, 100, { layout: "split" }).join("\n");
  assert.ok(lines.includes("first"));
  assert.ok(lines.includes("second"));
  assert.deepEqual(operations.remainder.units.filter(unit => unit.scope.kind === "file" && unit.scope.path === "alpha.txt")
    .map(unit => unit.origin), ["producer-preview", "reported"]);
});

test("a malformed duplicate and conflicting move cannot be attributed to an operation", () => {
  const request = projection.request({ patch });
  const result = projection.result({ content: [{ kind: "text", text: "Report" }], isError: false, details: {
    changes: [
      { kind: "update", path: "alpha.txt", displayDiff: "-1 alpha one\n+1 first" },
      { kind: "update", path: "alpha.txt", displayDiff: 42 },
      { kind: "update", path: "rename.txt", moveTo: "other.txt", displayDiff: "-1 old name\n+1 new name" },
    ],
  } }, request);
  const operations = buildOperationPresentation(request, buildDiffPresentation(request, result));
  assert.equal(operations.items[0]?.kind === "edit" && operations.items[0].diff.units[0]?.origin, "request");
  assert.equal(operations.items[2]?.kind === "edit" && operations.items[2].diff.units[0]?.origin, "request");
  const lines = renderDiffPresentation(operations.remainder, 100, { layout: "unified" }).join("\n");
  assert.ok(lines.includes("first"));
  assert.ok(lines.includes("other.txt"));
});

test("a reported preview and later missing result do not become applied changes", () => {
  const request = projection.request({ patch });
  const result = projection.result({ content: [{ kind: "text", text: "Preview" }], isError: false, details: {
    changes: [{ kind: "update", path: "alpha.txt", preview: true, displayDiff: "-1 alpha one\n+1 proposed" }],
  } }, request);
  const operations = buildOperationPresentation(request, buildDiffPresentation(request, result));
  assert.equal(operations.items[0]?.kind === "edit" && operations.items[0].diff.units[0]?.origin, "producer-preview");
  const replacement = projection.result({ content: [{ kind: "text", text: "No details" }], isError: false }, request);
  const next = buildOperationPresentation(request, buildDiffPresentation(request, replacement));
  assert.equal(next.items[0]?.kind === "edit" && next.items[0].diff.units[0]?.origin, "request");
});
