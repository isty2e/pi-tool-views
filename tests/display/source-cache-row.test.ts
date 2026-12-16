import assert from "node:assert/strict";
import test from "node:test";
import { keybindings } from "../host/render-context.ts";
import { highlightCode, initTheme } from "@earendil-works/pi-coding-agent";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences } from "@earendil-works/pi-tui";
import { getToolViewParts } from "../../src/composition.ts";
import { buildDiffPresentation } from "../../src/diff/index.ts";
import { renderToolDiff } from "../../src/display/diff.ts";
import { DiffSyntaxPool } from "../../src/display/diff-syntax.ts";
import { ToolViewRow } from "../../src/display/row.ts";
import { sourceLines } from "../../src/display/text.ts";
import { compileProjection } from "../../src/projection/index.ts";
import type { RenderContext, RowServices } from "../../src/display/row.ts";
import type { Json, RequestView } from "../../src/presentation.ts";
import { defaults } from "../../src/settings/model.ts";

initTheme("light", false);
const theme = { fg: (_role: string, value: string) => value, bg: (_role: string, value: string) => value,
  bold: (value: string) => value } as Theme;
const plain = (lines: readonly string[]) => lines.map(stripTerminalSequences).join("\n");

function fixture(request: () => RequestView, args: Json = { value: "input" }, diffSyntax = new DiffSyntaxPool()) {
  let now = 100;
  let settings = { ...defaults, codeInitiallyVisible: true, shellSourceInitiallyVisible: true };
  const context: RenderContext = { ...keybindings, toolCallId: "source-cache", args, state: {}, cwd: "/fixture", expanded: true, isPartial: true,
    argsComplete: true, executionStarted: true, isError: false, durationMs: undefined, showImages: false, outputPad: 0, lastComponent: undefined, invalidate() {} };
  const services: RowServices = {
    settings: () => settings, initialSettings: () => settings, home: "/fixture",
    choices: new Map(),
    compile: () => ({ request, result: () => ({ parts: [{ kind: "original-content" }] }) }),
    compare: (input, result, options) => buildDiffPresentation(input, result, { ...options, timeoutMs: 500 }),
    renderDiff: renderToolDiff,
    diffSyntax, now: () => now,
  };
  const row = new ToolViewRow("source", "source-cache", context, theme, services, undefined);
  row.parts.admitNested({ identity: "owned/source", arguments: args, complete: true });
  return { row, args, context, advance() { now = 500; }, settings(value: typeof settings) { settings = value; } };
}

test("composed diff parts and inspection share syntax until a palette change or host invalidation", () => {
  let calls = 0;
  const pool = new DiffSyntaxPool(undefined, (code, language) => {
    calls++;
    return highlightCode(code, language);
  });
  const request = (): RequestView => ({ kind: "change.replacements", requestedEdits: [
    { path: "a.ts", oldText: "const 이름 = 42;", newText: "const 이름 = 123;" },
  ] });
  const cached = fixture(request, {}, pool);
  const fresh = fixture(request, {}, new DiffSyntaxPool(0));
  const parts = getToolViewParts(cached.row.callComponent)!;
  const composed = new Container();
  composed.addChild(parts.header);
  composed.addChild(parts.source);
  let palette = {};
  const proxy = { ...theme, get colors() { return palette; } } as Theme;
  const compare = (width: number) => {
    assert.deepEqual(composed.render(width), fresh.row.callComponent.render(width));
    assert.deepEqual(cached.row.inspectionLines("source", width), fresh.row.inspectionLines("source", width));
  };
  try {
    cached.row.layout({ ...cached.context, invalidate: () => composed.invalidate() }, proxy);
    fresh.row.layout(fresh.context, proxy);
    compare(110);
    const first = calls;
    assert.ok(first > 0);
    compare(110);
    cached.row.invalidate();
    compare(110);
    assert.equal(calls, first);

    for (const f of [cached, fresh]) f.settings({ ...defaults, lineNumbers: false, diffEmphasisGap: 0 });
    compare(32);
    assert.equal(calls, first);

    initTheme("dark", false);
    palette = {};
    compare(80);
    assert.equal(calls, first * 2);
    initTheme("light", false);
    parts.header.invalidate();
    fresh.row.callComponent.invalidate();
    compare(80);
    assert.equal(calls, first * 3);
  } finally { cached.row.retire(); fresh.row.retire(); initTheme("light", false); }
});

test("changing diff context frees space for the replacement streams before resizing", () => {
  const lines = Array.from({ length: 15 }, (_, i) => String(i).padEnd(100, "x"));
  const request = (): RequestView => ({ kind: "change.replacements", requestedEdits: [
    { path: "a.ts", oldText: lines.join("\n"), newText: lines.with(7, "changed").join("\n") },
  ] });
  // Either context fits, but the two sets of highlighted lines do not fit together.
  let paints = 0;
  const pool = new DiffSyntaxPool(12 * 1024, code => {
    paints++;
    return code.split("\n").map(line => "\x1b[34m" + line + "\x1b[39m");
  });
  const f = fixture(request, {}, pool);
  try {
    f.settings({ ...defaults, diffContext: 3 });
    const original = f.row.callComponent.render(110);
    f.settings({ ...defaults, diffContext: 5 });
    assert.notDeepEqual(f.row.callComponent.render(110), original);
    const filled = paints;
    assert.ok(filled > 0);
    f.row.inspectionLines("source", 80);
    f.row.callComponent.render(72);
    assert.equal(paints, filled);
  } finally { f.row.retire(); }
});

test("the card and inspector use Bash colors only for compatible explicit or default interpreters", () => {
  const command = 'echo "$HOME"';
  const bash = { default: "/bin/bash" }, fish = { default: "/bin/fish" };
  for (const [facets, shell, bashSyntax] of [
    [fish, null, false], [bash, null, true], [bash, "/bin/fish", false],
    [fish, "/bin/bash", true], [fish, "/bin/zsh", true],
    [{ const: "/bin/fish" }, null, false], [{ enum: ["pwsh", "fish"] }, null, false],
    [{ enum: ["/bin/bash", "/bin/zsh"] }, null, true],
  ] as const) {
    const launch = compileProjection({ description: "", input: { kind: "json", schema: { type: "object", required: ["cmd"],
      properties: { cmd: { type: "string" }, shell: { anyOf: [{ type: "string", ...facets }, { type: "null" }] } },
    } } }, "exec_command");
    const args = { cmd: command, shell };
    const { row } = fixture(() => launch.request(args), args);
    try {
      const expected = sourceLines({ text: command, firstLine1: 1, ...(bashSyntax ? { language: "bash" } : {}) },
        undefined, 80, defaults.lineNumbers, theme);
      assert.deepEqual(row.inspectionLines("source", 80), expected);
      assert.deepEqual(getToolViewParts(row.callComponent)!.source.render(80).slice(-expected.length), expected);
    } finally { row.retire(); }
  }
});

test("owned-source variants refresh value/layout while timing and source controls remain live", () => {
  for (const initial of [
    { kind: "program.javascript", source: "const before = 1;" }, { kind: "program.typescript", source: "const before: number = 1;" },
    { kind: "shell.launch", command: "echo before" }, { kind: "change.write", path: "a.ts", content: "const before = 1;" },
    { kind: "code.ast-dump", source: "const before = 1;", language: "javascript" },
  ] satisfies RequestView[]) {
    let request: RequestView = initial;
    const f = fixture(() => request);
    const first = f.row.callComponent.render(80);
    assert.ok(plain(first).includes("before"));
    const source = f.row.inspectionLines("source", 80);
    f.advance();
    const later = f.row.callComponent.render(80);
    assert.ok(plain(later).includes("400ms"));
    assert.deepEqual(f.row.inspectionLines("source", 80), source);
    if (request.kind === "shell.launch") request = { ...request, command: "echo after" };
    else if (request.kind === "change.write") request = { ...request, content: "const after = 2;" };
    else if (request.kind === "program.javascript" || request.kind === "program.typescript" || request.kind === "code.ast-dump") request = { ...request, source: "const after = 2;" };
    f.row.markDirty();
    assert.ok(plain(f.row.callComponent.render(40)).includes("after"));
    f.settings({ ...defaults, codeInitiallyVisible: true, shellSourceInitiallyVisible: true, lineNumbers: false });
    assert.ok(plain(f.row.inspectionLines("source", 40)).includes("after"));
    f.row.retire();
    assert.deepEqual(f.row.callComponent.render(80), []);
    assert.ok(!plain(f.row.inspectionLines("source", 80)).includes("after"));
  }
});

test("same-object prepared arguments refresh expanded JSON without resetting its choice", () => {
  const args = { value: "before ".repeat(30) };
  const f = fixture(() => ({ kind: "uninterpreted" }), args);
  const call = f.row.render("call", 60);
  const expand = call.buttons.find(button => plain([call.lines[button.y]!]).includes("Show full arguments"))!;
  assert.ok(expand);
  f.row.callComponent.render(60);
  f.row.callComponent.handleMouse({ type: "click", button: "left", x: expand.x, y: expand.y, screenX: expand.x, screenY: expand.y,
    width: 60, height: call.lines.length, shift: false, ctrl: false, alt: false });
  assert.ok(plain(f.row.callComponent.render(60)).includes("before"));
  args.value = "after ".repeat(30);
  f.row.parts.admitNested({ identity: "owned/source", arguments: args, complete: true });
  const updated = plain(f.row.callComponent.render(60));
  assert.ok(updated.includes("after") && !updated.includes("before"));
  assert.ok(plain(f.row.inspectionLines("arguments", 60)).includes("after"));
  assert.ok(updated.includes("Collapse arguments"));
  f.row.retire();
});

test("only a synchronous timer redraw can skip host syntax invalidation", async () => {
  const f = fixture(() => ({ kind: "program.javascript", source: "const value = 123;" }));
  try {
    f.row.layout({ ...f.context, invalidate: () => f.row.callComponent.invalidate() }, theme);
    const initial = f.row.inspectionLines("source", 80);
    f.advance();
    f.row.invalidate();
    assert.strictEqual(f.row.inspectionLines("source", 72), initial);

    // Change the SDK highlighter behind the unchanged row theme.
    f.row.layout({ ...f.context, invalidate: () => queueMicrotask(() => f.row.parts.source.invalidate()) }, theme);
    f.row.invalidate();
    initTheme("dark", false);
    await Promise.resolve();
    const updated = f.row.inspectionLines("source", 72);
    assert.equal(plain(updated), plain(initial));
    assert.notDeepEqual(updated, initial);
    assert.ok(f.row.callComponent.render(80).includes(updated[0]!));
  } finally { f.row.retire(); initTheme("light", false); }
});

test("source and inspection repaint after palette replacement behind a stable theme facade", () => {
  const f = fixture(() => ({ kind: "program.javascript", source: "const value = 123;" }));
  let colors: Readonly<{ revision: number }> = Object.freeze({ revision: 1 });
  const facade = { ...theme, get colors() { return colors; }, getColorMode: () => "truecolor" } as unknown as Theme;
  try {
    f.row.layout(f.context, facade);
    const light = f.row.inspectionLines("source", 80);
    f.row.callComponent.render(80);
    initTheme("dark", false);
    colors = Object.freeze({ revision: 2 });
    f.row.layout(f.context, facade);
    const dark = f.row.inspectionLines("source", 80);
    assert.equal(plain(light), plain(dark));
    assert.notDeepEqual(light, dark);
    assert.ok(f.row.callComponent.render(80).includes(dark[0]!));
  } finally { f.row.retire(); initTheme("light", false); }
});
