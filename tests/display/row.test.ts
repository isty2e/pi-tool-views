import assert from "node:assert/strict";
import test from "node:test";
import { CallPreparations } from "../../src/host/prepared.ts";
import { keybindings } from "../host/render-context.ts";
import { clickControl } from "./controls.ts";
import { createRequire } from "node:module";
import { createEditToolDefinition, initTheme, type Theme, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { effectiveDeclaration } from "../../src/host/result.ts";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { ToolViewRow } from "../../src/display/row.ts";
import { InspectionMenu } from "../../src/display/inspection.ts";
import type { LocalChoices, RenderContext, RowServices } from "../../src/display/row.ts";
import { defaults } from "../../src/settings/model.ts";
import type { Settings } from "../../src/settings/model.ts";
import type { Json, RequestView, ResultView, SuppliedToolResult } from "../../src/presentation.ts";
import { clipRows, locationText, previewJson, safeText } from "../../src/display/text.ts";
import { titleFacts } from "../title.ts";
import { getToolViewParts } from "../../src/composition.ts";
import { compileProjection } from "../../src/projection/index.ts";
import { buildDiffPresentation } from "../../src/diff/index.ts";
import { renderToolDiff } from "../../src/display/diff.ts";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

const theme = { fg: (_name: string, value: string) => value, bg: (_name: string, value: string) => value,
  bold: (value: string) => value } as Theme;

function context(args: unknown = {}): RenderContext {
  return { ...keybindings, args, state: {}, toolCallId: "test", cwd: "/fixture", argsComplete: true, executionStarted: true,
    isPartial: false, isError: false, durationMs: 10, expanded: true, showImages: true, outputPad: 1,
    lastComponent: undefined, invalidate() {} };
}

function fixture(request: RequestView = { kind: "program.javascript", source: "first();\nsecond();" }, native?: ToolRenderers) {
  let settings: Settings = { ...defaults };
  let comparisons = 0;
  let projections = 0;
  const choices = new Map<string, LocalChoices>();
  const services: RowServices = {
    settings: () => settings, initialSettings: () => defaults, home: "/fixture", now: () => 100,
    choices,
    compile: () => ({ request: () => { projections++; return request; }, result: result => ({ parts: [{ kind: "original-content" }] }) }),
    compare: (_request, result) => { comparisons++; return { units: request.kind === "change.patch"
      ? [{ scope: { kind: "call" }, origin: "request", sections: [{ kind: "raw", sources: [{ text: request.text }] }] }] : [],
      applicationReports: [], context: result?.parts.filter(part => part.kind !== "diff") ?? [] }; },
    renderDiff: () => ["supplied diff"],
  };
  const args = request.kind === "program.javascript" ? { code: request.source } : { input: "requested patch" };
  const ctx = context(args);
  let invalidations = 0;
  ctx.invalidate = () => { invalidations++; };
  const row = new ToolViewRow("some_tool", "test", ctx, theme, services, native);
  row.parts.admitNested({ identity: "owner/child", arguments: args, complete: true });
  return { row, ctx, args, services, setSettings(value: Partial<Settings>) { settings = { ...settings, ...value }; },
    get counts() { return { comparisons, projections, invalidations }; } };
}

test("remounts keep the first visibility choice and only siblings follow a toggle", () => {
  const f = fixture();
  const services = { ...f.services, initialSettings: () => ({ ...defaults, codeInitiallyVisible: true }) };
  function mount(identity: string) {
    const row = new ToolViewRow("some_tool", "test", context(f.args), theme, services, undefined);
    row.parts.admitNested({ identity, arguments: f.args, complete: true });
    return row;
  }
  const visible = (row: ToolViewRow) => row.callComponent.render(80).some(line => line.includes("second();"));
  const peer = mount("owner/child");
  const other = mount("other/child");
  assert.equal(visible(peer), false);
  assert.equal(visible(other), true);

  peer.toggle("codeSource");
  assert.equal(visible(f.row), true);
  f.row.toggle("codeSource");
  assert.equal(visible(peer), false);
  assert.equal(visible(other), true);
});

test("source, arguments and output controls are independent of host expansion", () => {
  const f = fixture();
  const result: SuppliedToolResult = { content: [{ kind: "text", text: Array.from({ length: 30 }, (_, i) => `result ${i}`).join("\n") }], isError: false };
  f.row.parts.admitNested({ identity: "owner/child", arguments: f.args, complete: true, result });
  let call = f.row.callComponent.render(80);
  assert.ok(!call.some(line => line.includes("second();")));
  clickControl(f.row, "call", "codeSource");
  call = f.row.callComponent.render(80);
  assert.ok(call.some(line => line.includes("second();")));

  let output = f.row.resultComponent.render(80);
  assert.ok(!output.includes("result 20"));
  clickControl(f.row, "result", "resultFull");
  output = f.row.resultComponent.render(80);
  assert.ok(output.includes("result 20"));
  assert.ok(f.row.callComponent.render(80).some(line => line.includes("second();")));
  clickControl(f.row, "result", "resultFull");
  assert.ok(!f.row.resultComponent.render(80).includes("result 20"));
  assert.equal(f.ctx.expanded, true);
});

test("interpreted cards use semantic content, while generic calls retain argument inspection", () => {
  const known = fixture({ kind: "change.replacements", requestedEdits: [{ path: "module.ts", oldText: "before", newText: "after" }] });
  const call = known.row.callComponent.render(100).join("\n");
  assert.ok(call.includes("module.ts"));
  assert.ok(!call.includes(JSON.stringify(known.args)));
  assert.ok(!known.row.render("call", 100).buttons.some(button => button.choice === "argsFull"));
  assert.ok(known.row.inspectionLines("arguments", 100).join("\n").includes("requested patch"));

  const generic = fixture({ kind: "uninterpreted" });
  const value = "opaque value ".repeat(80);
  generic.row.parts.admitNested({ identity: "owner/child", arguments: { value }, complete: true });
  const preview = generic.row.callComponent.render(60);
  assert.ok(preview.some(line => line.includes("opaque value")));
  clickControl(generic.row, "call", "argsFull", 60);
  assert.ok(generic.row.callComponent.render(60).length > preview.length);
  assert.ok(generic.row.inspectionLines("arguments", 2000).join("\n").includes(value));
});

test("read range and source numbering reflect admitted request facts and the shared setting", () => {
  const args = { path: "module.ts", offset: 11, limit: 2 };
  const f = fixture();
  const services: RowServices = { ...f.services, compile: compileProjection };
  const row = new ToolViewRow("read", "read-call", context(args), theme, services, undefined);
  row.parts.admitNested({ identity: "owner/read", arguments: args, complete: true, declaration: {
    description: "Read the contents of a file.", input: { kind: "json", schema: {
      type: "object", required: ["path"], properties: {
        path: { type: "string", description: "Path to the file to read." },
        offset: { type: "number", description: "Line number to start reading from (1-indexed)." },
        limit: { type: "number", description: "Maximum number of lines to read." },
      },
    } },
  }, result: { isError: false, content: [{ kind: "text", text: "const first = 1;\nconst second = 2;\n\n[6 more lines in file. Use offset=13 to continue.]" }] } });

  const plain = (lines: readonly string[]) => lines.map(stripTerminalSequences);
  assert.ok(plain(row.callComponent.render(100)).some(line => line.includes("module.ts (L11–12)")));
  const numbered = plain(row.resultComponent.render(100));
  assert.ok(numbered.some(line => /^11 const first/.test(line)));
  assert.ok(numbered.some(line => /^12 const second/.test(line)));
  assert.ok(numbered.includes("Continuation available."));
  assert.ok(row.inspectionLines("result", 200).map(stripTerminalSequences).join("\n").includes("offset=13"));

  f.setSettings({ lineNumbers: false });
  const unnumbered = plain(row.resultComponent.render(100));
  assert.ok(unnumbered.includes("const first = 1;"));
  assert.ok(!unnumbered.some(line => /^11 /.test(line)));
  assert.ok(plain(row.callComponent.render(100)).some(line => line.includes("(L11–12)")));
  row.retire();
});

test("source style isolation preserves an enabled card backdrop through the final padding cell", async () => {
  const { Terminal } = createRequire(import.meta.url)("@xterm/headless") as typeof import("@xterm/headless");
  const f = fixture();
  const background = "\x1b[48;2;34;51;68m";
  const painted = { fg: theme.fg, bg: (_key: string, text: string) => background + text + "\x1b[49m", getBgAnsi: () => background } as unknown as Theme;
  const row = new ToolViewRow("script", "backdrop-call", context(f.args), painted, f.services, undefined);
  row.parts.admitNested({ identity: "owner/backdrop", arguments: f.args, complete: true,
    declaration: { description: "Execute JavaScript.", input: { kind: "json", schema: { type: "object" } } } });
  f.setSettings({ backdrop: true });
  clickControl(row, "call", "codeSource");
  const lines = row.callComponent.render(80);
  const sourceRow = lines.findIndex(line => stripTerminalSequences(line).includes("first();"));
  assert.ok(sourceRow >= 0);
  const terminal = new Terminal({ cols: 80, rows: lines.length + 2, allowProposedApi: true });
  try {
    await new Promise<void>(resolve => terminal.write(lines.join("\r\n"), resolve));
    assert.equal(terminal.buffer.active.getLine(sourceRow)!.getCell(0)!.getBgColor(), 0x223344);
    assert.equal(terminal.buffer.active.getLine(sourceRow)!.getCell(79)!.getBgColor(), 0x223344);
  } finally { terminal.dispose(); row.retire(); }
});

test("pure redraw and width changes reuse semantic facts; changed snapshots rebuild them", () => {
  const f = fixture();
  f.row.callComponent.render(80);
  const before = f.counts;
  f.row.callComponent.render(30);
  f.row.resultComponent.render(80);
  f.row.layout({ ...f.ctx, expanded: false }, theme);
  f.row.callComponent.render(70);
  assert.deepEqual(f.counts, before);
  f.row.parts.admitNested({ identity: "owner/child", arguments: f.args, complete: true,
    result: { content: [{ kind: "text", text: "new final result" }], isError: false } });
  assert.ok(f.row.resultComponent.render(80).includes("new final result"));
  assert.equal(f.counts.projections, before.projections + 1);
});

test("inspection follows title settings and only adds JSON to general cards", () => {
  const command = "echo shell-command";
  const f = fixture({ kind: "shell.launch", command });
  f.row.parts.admitNested({ identity: "owner/child", arguments: { command, cwd: "/shell-only" }, complete: true });
  const raw = new ToolViewRow("other", "raw", context(), theme, { ...f.services, compile: compileProjection }, undefined);
  const input = { command: "general-command" };
  raw.publish({ kind: "ordinary", input, argsComplete: true, executionStarted: true,
    isPartial: false, isError: false, durationMs: 42,
    result: { isError: false, content: [{ kind: "text", text: "result-only" }] } }, 0);
  raw.toggle("argsFull");
  const menu = new InspectionMenu([f.row, raw], theme, () => {}, () => {}, () => 12);
  const list = () => menu.render(80).map(stripTerminalSequences).join("\n");
  const initial = list();
  assert.match(initial, /Running echo shell-command/);
  assert.match(initial, /Called other 42ms \{"command":"general-command"\}/);
  assert.doesNotMatch(initial, /result-only|shell-only/);

  f.setSettings({ commandPreview: false, titleMode: "tool", showDuration: false });
  const updated = list();
  assert.match(updated, /some_tool/);
  assert.doesNotMatch(updated, /shell-command|shell-only|42ms/);
  assert.match(updated, /other \{"command":"general-command"\}/);
  assert.ok(raw.callComponent.render(80).some(line => line.includes("Collapse arguments")));

  f.row.parts.withdraw();
  raw.retire();
  assert.doesNotMatch(list(), /some_tool|general-command/);
});

test("inspection keeps both ends of a long JSON string even before later fields", () => {
  const directory = "/workspaces/frontend-monorepo/packages/home-dashboard/src/display/";
  const files = ["row.ts", "inspection.ts"];
  const rows = files.map(file => {
    const { row } = fixture({ kind: "uninterpreted" });
    row.parts.admitNested({ identity: "owner/child", arguments: { path: directory + file, offset: 10 }, complete: true });
    return row;
  });
  const menu = new InspectionMenu(rows, theme, () => {}, () => {}, () => 12);
  const list = menu.render(80).map(stripTerminalSequences);
  for (const [index, file] of files.entries()) {
    const line = list[index + 1]!;
    assert.ok(visibleWidth(line) <= 80);
    assert.match(line, /"path":"\/workspaces\/.*…/);
    assert.ok(line.includes(file), line);
  }

  menu.handleInput("\x1b[B");
  menu.handleInput("\r");
  assert.ok(menu.render(140).map(stripTerminalSequences).join("\n").includes(directory + "inspection.ts"));
});

test("inspection samples the actual string ends with JSON escaping and terminal widths", () => {
  const { row } = fixture({ kind: "uninterpreted" });
  const value = '한글"' + "가".repeat(20_000) + "\n완료";
  row.parts.admitNested({ identity: "owner/child", arguments: { labels: [value] }, complete: true });
  const menu = new InspectionMenu([row], theme, () => {}, () => {}, () => 12);
  const line = stripTerminalSequences(menu.render(70)[1]!);
  assert.ok(visibleWidth(line) <= 70);
  assert.match(line, /한글\\".*….*\\n완료"/);
});

test("read-only inspection exposes full data without changing card choices or admitting an incomplete source", () => {
  const f = fixture();
  f.row.parts.admitNested({ identity: "owner/child", arguments: f.args, complete: true,
    result: { content: [{ kind: "text", text: Array.from({ length: 30 }, (_, index) => `result ${index}`).join("\n") }], isError: false } });
  assert.ok(f.row.inspectionLines("result", 80).map(stripTerminalSequences).includes("result 29"));
  assert.ok(!f.row.resultComponent.render(80).includes("result 29"));
  assert.ok(f.row.inspectionLines("source", 80).some(line => line.includes("second();")));
  assert.ok(!f.row.callComponent.render(80).some(line => line.includes("second();")));
  f.row.parts.withdraw();
  assert.deepEqual(f.row.inspectionLines("result", 80), ["This card is no longer active."]);

  const args = { value: "previous argument" };
  const row = new ToolViewRow("raw", "same-id", context(args), theme, { ...f.services, compile: compileProjection }, undefined);
  const ordinary = { kind: "ordinary" as const, input: args, result: undefined,
    argsComplete: true, executionStarted: true, isPartial: true, isError: false, durationMs: undefined };
  row.publish(ordinary, 0);
  assert.ok(row.inspectionLines("arguments", 80).some(line => line.includes("previous argument")));
  assert.ok(row.inspectionLines("source", 80).some(line => line.includes("No source or diff")));
  row.publish({ ...ordinary, input: null }, 0);
  assert.match(row.inspectionSummary(80), / null$/);
  row.publish({ ...ordinary, input: undefined, result: { content: [], isError: false } }, 0);
  assert.deepEqual(row.inspectionLines("arguments", 80), ["Arguments are unavailable."]);
  assert.match(row.inspectionSummary(80), /Arguments unavailable/);
  row.retire();
  assert.deepEqual(row.inspectionLines("arguments", 80), ["This card is no longer active."]);
});

test("composition supplies one source control and withdrawals remove child-specific data", () => {
  const f = fixture();
  const parts = getToolViewParts(f.row.callComponent)!;
  assert.ok(parts);
  assert.deepEqual(f.row.render("source", 80).buttons.map(button => button.choice), ["codeSource"]);
  clickControl(f.row, "source", "codeSource");
  assert.ok(parts.source.render(80).some(line => line.includes("second();")));
  assert.ok(!f.row.render("header", 80).buttons.some(button => button.choice === "codeSource"));
  parts.withdraw();
  assert.deepEqual(parts.source.render(80), []);
  assert.deepEqual(parts.header.render(80), []);
  assert.deepEqual(parts.result.render(80), []);
});

test("a composition capability cannot migrate to another invocation or act after retirement", () => {
  const f = fixture();
  const card = f.row.callComponent;
  const folded = card.render(80);
  assert.ok(!folded.some(line => line.includes("second();")));
  const click = clickControl(f.row, "call", "codeSource");
  assert.ok(card.render(80).some(line => line.includes("second();")));
  clickControl(f.row, "call", "codeSource");
  assert.deepEqual(card.render(80), folded);
  assert.equal(f.row.parts.admitNested({ identity: "another-invocation", arguments: { value: "not owned" }, complete: true }), false);
  const count = f.counts.invalidations;
  assert.equal(card.handleMouse(click), undefined);
  assert.equal(f.counts.invalidations, count);
  assert.deepEqual(f.row.callComponent.render(80), []);
  f.row.retire();
  assert.equal(f.row.parts.admitNested({ identity: "owner/child", arguments: f.args, complete: true }), false);
});

test("an owning snapshot preserves explicit null input and does not borrow an absent result", () => {
  let received: unknown = "not called";
  const f = fixture({ kind: "change.patch", text: "requested patch", format: "unconfirmed" }, {
    renderShell: "self", renderCall(args, _theme, context) {
      received = args;
      assert.equal(args, context.args);
      return { render: () => ["Native"], invalidate() {} };
    },
  });
  f.row.parts.admitNested({ identity: "owner/child", arguments: f.args, complete: true,
    result: { content: [{ kind: "text", text: "stale body" }], isError: false } });
  f.row.parts.admitNested({ identity: "owner/child", arguments: null, complete: true });
  assert.deepEqual(f.row.inspectionLines("arguments", 80).map(stripTerminalSequences), ["null"]);
  assert.deepEqual(f.row.inspectionLines("result", 80), ["No result has been supplied to this card."]);
  f.setSettings({ diffMode: "native" });
  assert.match(f.row.inspectionSummary(80), /Applying patch/);
  assert.equal(received, "not called");
  f.row.callComponent.render(80);
  assert.equal(received, null);
});

test("bottom rule is omitted before native images but explicit post-media part remains usable", () => {
  const f = fixture();
  f.setSettings({ horizontalRules: "both" });
  f.row.parts.admitNested({ identity: "owner/child", arguments: f.args, complete: true,
    result: { content: [{ kind: "text", text: "caption" }, { kind: "image", data: "synthetic", mimeType: "image/png" }], isError: false } });
  assert.equal(f.row.callComponent.render(20).filter(line => /^─+$/.test(line)).length, 1);
  assert.equal(f.row.resultComponent.render(20).filter(line => /^─+$/.test(line)).length, 0);
  assert.equal(f.row.parts.bottom.render(20).filter(line => /^─+$/.test(line)).length, 1);
});

test("preview budgets include the marker and never discard the full-output choice", () => {
  const rows = Array.from({ length: 20 }, (_, index) => String(index));
  const clipped = clipRows(rows, 12, "head-tail");
  assert.equal(clipped.lines.length, 12);
  assert.deepEqual(clipped.lines.slice(0, 6), rows.slice(0, 6));
  assert.deepEqual(clipped.lines.slice(-5), rows.slice(-5));
  assert.deepEqual(clipRows(rows, 0, "head").lines, []);
  assert.deepEqual(clipRows(rows, null, "head").lines, rows);
  assert.equal(safeText("\x1b[31mred\x1b[0m\x1b[2J\x1b]52;c;secret\x07"), "\x1b[31mred\x1b[0m");
});

function sessionSnapshot(name: "stream" | "exec_command" = "stream") {
  const row = new ToolViewRow(name, "test", context(), theme, { ...fixture().services, compile: compileProjection }, undefined);
  const declaration = name === "exec_command" ? { description: "Run a command", input: { kind: "json", schema: {
    type: "object", required: ["cmd"], properties: { cmd: { type: "string" } },
  } } } as const : { description: "Interact with a shell process", input: { kind: "json", schema: {
    type: "object", required: ["session_id"], properties: {
      session_id: { type: "number" }, chars: { type: "string" }, yield_time_ms: { type: ["number", "null"] },
      terminate: { type: "boolean", description: "Stop; omit other options" },
    },
  } } } as const;
  const paint = (args: Json, complete: boolean, result?: SuppliedToolResult) => {
    row.parts.admitNested({ identity: "owner/session", arguments: args, declaration, complete, ...(result ? { result } : {}) });
    return row.callComponent.render(100).map(stripTerminalSequences).join(" ");
  };
  const body = () => row.resultComponent.render(100).map(stripTerminalSequences).join(" ");
  return { row, paint, body };
}

test("a rejected launch keeps its call error without claiming a process", () => {
  const { paint, body } = sessionSnapshot("exec_command");
  const header = paint({ cmd: 123 }, true, { content: [], isError: true,
    details: { failure_message: "invalid cmd", output: "UNBOUND", running: true, cmd: "PRIVATE" } });
  assert.match(header, /Call failed/);
  assert.match(body(), /invalid cmd/);
  assert.doesNotMatch(header + body(), /UNBOUND|PRIVATE|still running/);

  for (const content of [[], [{ kind: "text", text: "" }]] as const) {
    paint({ cmd: 123 }, true, { content, isError: true, details: "call refused", structuredContent: { output: null } });
    assert.match(body(), /call refused/);
  }
});

test("plain error details and a separate warning both reach the card", () => {
  const { paint, body } = sessionSnapshot("exec_command");
  const failure = { content: [], isError: true, details: "call refused" };
  paint({ cmd: 123 }, true, { ...failure, structuredContent: { warning: "rate limited" } });
  assert.match(body(), /call refused/);
  assert.match(body(), /rate limited/);

  paint({ cmd: 123 }, true, { ...failure, structuredContent: { failure_message: "call refused" } });
  assert.equal(body().match(/call refused/g)?.length, 1);
});

test("call diagnostics follow the requested session even when the action is unknown", () => {
  const { paint, body } = sessionSnapshot();
  const args = { session_id: 2, terminate: true, chars: "ambiguous" };
  const header = paint(args, true, { content: [], isError: true,
    details: { failure_message: "unknown option", error: "bad arg" } });
  assert.match(header, /Shell session failed/);
  assert.match(body(), /unknown option/);
  assert.match(body(), /bad arg/);

  const foreign = { sessionId: 99, error: "wrong session" };
  const local = { session_id: 2, message: "local error", output: "UNBOUND", running: true, chars: "PRIVATE" };
  for (const [details, structuredContent] of [[local, foreign], [foreign, local], [{ message: "local error" }, foreign]] as const) {
    const title = paint(args, true, { content: [], isError: true, details, structuredContent });
    assert.match(body(), /local error/);
    assert.doesNotMatch(title + body(), /wrong session|UNBOUND|PRIVATE|still running/);
  }

  paint(args, true, { content: [], isError: true, details: { ...local, sessionId: 99 } });
  assert.doesNotMatch(body(), /local error|UNBOUND|PRIVATE/);
});

test("only local reports can fail a session call, but every session ID constrains receipts", () => {
  const { paint, body } = sessionSnapshot();
  const poll = { session_id: 2 };
  const local = { ...poll, output: "LOCAL OUTPUT", message: "local note" };
  const foreign = { sessionId: 99, failure_message: "foreign failure" };
  for (const [details, structuredContent] of [[local, foreign], [foreign, local]] as const) {
    const title = paint(poll, true, { content: [], isError: false, details, structuredContent });
    assert.match(title, /Checked output session 2/);
    assert.match(body(), /local note/);
    assert.doesNotMatch(body(), /LOCAL OUTPUT|foreign failure/);
  }

  const title = paint(poll, true, { content: [], isError: false, details: foreign,
    structuredContent: { failureMessage: "local rejection" } });
  assert.match(title, /Output check failed/);
  assert.match(body(), /local rejection/);
  assert.doesNotMatch(body(), /foreign failure/);
});

test("a full-output save error is neither a command failure nor extra copies of the producer notice", () => {
  const { paint, body } = sessionSnapshot("exec_command");
  const args = { cmd: "seq 10000" };
  const details = { truncation: { truncated: true }, fullOutputError: "ENOSPC" };
  const structuredContent = { full_output_error: "ENOSPC", exit_code: 0, output: "1\n2", truncated: true };
  const text = "1\n2\n\n[Showing lines 9999-10000 of 10000 (50KB limit). Could not save the full output: ENOSPC]";
  const header = paint(args, true, { content: [{ kind: "text", text }], isError: false, details, structuredContent });
  assert.match(header, /Ran/);
  assert.equal(body().match(/ENOSPC/g)?.length, 1);

  paint(args, true, { content: [{ kind: "text", text: "command printed ENOSPC" }], isError: false, details, structuredContent });
  assert.match(body(), /command printed ENOSPC/);
  assert.equal(body().match(/ENOSPC/g)?.length, 2);

  paint(args, true, { content: [], isError: false, details, structuredContent: { ...structuredContent, full_output_error: "EIO" } });
  assert.match(body(), /ENOSPC/);
  assert.match(body(), /EIO/);
});

test("session diagnostics merge repeated reports without discarding distinct values", () => {
  const { paint, body } = sessionSnapshot();
  const poll = { session_id: 2 };
  const details = { ...poll, output: "", warnings: ["slow pty"], diagnostics: { count: 0, retry: false } };
  paint(poll, true, { content: [], isError: false, details,
    structuredContent: { ...details, warnings: ["slow pty"], diagnostics: { retry: false, count: 0 } } });
  assert.equal(body().match(/slow pty/g)?.length, 1);
  assert.doesNotMatch(body(), /retry|count/);

  paint(poll, true, { content: [], isError: false, details, structuredContent: { warnings: ["lost", "lost"] } });
  assert.equal(body().match(/slow pty/g)?.length, 1);
  assert.equal(body().match(/lost/g)?.length, 2);
});

test("process details survive unknown and failed output without exposing inputs or other sessions", () => {
  const { paint, body, row } = sessionSnapshot();
  const poll = { session_id: 2 };
  paint(poll, true, { content: [], isError: false, details: { ...poll, output: null,
    message: "PTY closed unexpectedly", command: "HIDDEN", chars: "HIDDEN", chunk_id: "transport-only" } });
  assert.match(body(), /PTY closed unexpectedly/);
  assert.doesNotMatch(body(), /HIDDEN|transport-only/);

  paint(poll, true, { content: [], isError: true, details: { ...poll, output: "", code: "EPIPE" },
    structuredContent: { retryable: false, attempts: 0 } });
  assert.match(body(), /EPIPE/);
  assert.doesNotMatch(body(), /retryable|attempts/);
  assert.match(row.inspectionLines("result", 100).map(stripTerminalSequences).join(" "), /retryable[\s\S]*false/);

  paint(poll, true, { content: [], isError: false, details: { session_id: 99, message: "other session" } });
  assert.doesNotMatch(body(), /other session/);
  assert.match(row.inspectionLines("result", 100).map(stripTerminalSequences).join(" "), /other session/);
});

test("session snapshots distinguish requests from final stop receipts without previewing input", () => {
  const { row, paint, body } = sessionSnapshot();
  const stop = { session_id: 2, terminate: true };
  const reply = (details: Record<string, string | boolean | number | null>) => ({ content: [], isError: false, details });
  const sent = reply({ termination: "requested" });

  const poll = { session_id: 2 };
  assert.match(paint(poll, true, reply({ output: " ", session_id: 2 })), /Received output.*still running/);
  assert.match(paint({ ...poll, chars: null }, true, reply({ output: "hello" })), /Received output/);
  assert.match(row.inspectionLines("arguments", 100).map(stripTerminalSequences).join(" "), /"chars": null/);
  assert.match(paint(poll, true, reply({ output: "", exit_code: 0 })), /No new output/);
  assert.match(paint(poll, true, reply({ exit_code: 0 })), /Checked output/);
  for (const delivery of [
    { ...reply({ output: "response" }), content: [{ kind: "text" as const, text: "" }] },
    { ...reply({}), structuredContent: { output: "response" } },
    { ...reply({ output: "response" }), content: [{ kind: "text" as const, text: "response" }] },
  ]) {
    assert.match(paint(poll, true, delivery), /Received output/);
    assert.equal(body().match(/response/g)?.length, 1);
  }
  for (const [first, second] of [[{ session_id: 2, output: "hello", note: "second note" }, { output: null, warning: "first warning" }],
    [{ output: null, warning: "first warning" }, { session_id: 2, output: "hello", note: "second note" }]] as const) {
    assert.match(paint(poll, true, { ...reply(first), structuredContent: second }), /Received output.*still running/);
    const rendered = body();
    assert.equal(rendered.match(/hello/g)?.length, 1);
    assert.match(rendered, /first warning/);
    assert.match(rendered, /second note/);
  }
  const delivery = { ...reply({ session_id: 2, output: "untrusted", note: "same call" }), structuredContent: { output: "other text" } };
  assert.match(paint(poll, true, delivery), /Checked output session 2/);
  assert.match(body(), /same call/);
  assert.doesNotMatch(body(), /untrusted|other text/);
  assert.match(paint(poll, true, { ...delivery, structuredContent: { output: "other text", running: true } }), /still running/);
  assert.match(paint(poll, true, { ...reply({ session_id: 2, output: "available" }), structuredContent: { output: 23 } }), /Received output/);
  assert.match(body(), /available/);
  assert.match(paint(poll, true, reply({ session_id: 2, output: null, reason: "PTY closed", exit_code: 1 })), /Checked output.*exit 1/);
  assert.match(body(), /PTY closed/);
  assert.match(paint(poll, true, reply({ output: "", note: "buffer drained" })), /No new output/);
  assert.match(body(), /buffer drained/);
  paint(poll, true, { ...reply({ output: "do not repeat", warning: "some warning" }),
    content: [{ kind: "text", text: "do not repeat" }], structuredContent: { warning: "some warning" } });
  assert.equal(body().match(/some warning/g)?.length, 1);
  assert.equal(body().match(/do not repeat/g)?.length, 1);
  paint(poll, true, reply({ output: "private", reason: "wrong session", sessionId: 99 }));
  assert.doesNotMatch(body(), /wrong session|private|buffer drained|some warning/);
  assert.match(paint(poll, true, reply({ output: "tail text", truncated: true, full_output_path: "capture.log" })), /Received output/);
  assert.match(body(), /tail text.*Full output: capture\.log/);
  assert.equal(row.inspectionLines("result", 100).join(" ").match(/tail text/g)?.length, 1);
  assert.match(paint(poll, true, reply({ output: "", failure_message: "process unavailable" })), /Output check failed/);
  assert.match(body(), /process unavailable/);
  assert.match(paint(poll, true, { ...reply({ output: "stale" }), structuredContent: { output: "other" } }), /Checked output/);
  assert.doesNotMatch(body(), /stale|other/);
  assert.match(row.inspectionLines("result", 100).map(stripTerminalSequences).join(" "), /stale/);
  assert.match(paint(poll, true, { ...reply({ output: "failed" }), isError: true }), /Output check failed/);
  assert.match(paint({ ...poll, chars: "x" }, true, reply({ output: "reply" })), /Sent input/);

  const foreign = { ...reply({ sessionId: 42, output: "", exitCode: 7 }), content: [{ kind: "text" as const, text: "original reply" }] };
  assert.match(paint(poll, true, foreign), /Checked output session 2/);
  assert.ok(row.resultComponent.render(100).map(stripTerminalSequences).includes("original reply"));
  assert.match(paint(poll, true, { ...foreign, isError: true }), /Output check failed/);
  assert.match(paint(poll, true, reply({ session_id: 42, output: "out" })), /Checked output session 2/);
  assert.doesNotMatch(body(), /out/);
  assert.match(paint(poll, true, reply({ session_id: 2, sessionId: 42, output: "" })), /Checked output session 2/);
  assert.match(paint({ ...poll, chars: "a" }, true, { ...foreign, structuredContent: { session_id: 2 } }), /Sent input session 2/);
  assert.match(paint(poll, true, reply({ sessionId: 2, output: "", exitCode: 7 })), /No new output.*exit 7/);

  assert.match(paint({ session_id: 2 }, false), /Shell session/);
  assert.match(paint(stop, true), /Requesting stop/);
  assert.match(paint(stop, true, sent), /Stop requested/);
  assert.match(paint(stop, true, reply({ termination: "already-exited" })), /Already exited/);
  assert.match(paint(stop, true, reply({ termination: "already-exited", session_id: null, exit_code: 1 })), /✓ Already exited.*exit 1/);
  assert.match(paint(stop, true, reply({ session_id: null, sessionId: 42, exit_code: 1 })), /Stop request session 2/);
  assert.match(paint(stop, true, reply({ termination: "requested", session_id: 42, running: true })), /Stop request session 2/);
  assert.match(paint(stop, true, { ...sent, structuredContent: { termination: "already-exited" } }), /Stop request session/);
  assert.match(paint(stop, true, { ...sent, isError: true }), /Stop request failed/);
  assert.match(paint({ ...stop, yield_time_ms: null }, true, { ...sent, isError: true }), /Stop request failed/);
  assert.match(paint(stop, true, reply({ session_id: 42, running: true, failure_message: "failed" })), /Stop request session 2/);
  assert.match(paint(stop, true, reply({ session_id: 2, failure_message: "stop refused" })), /Stop request failed/);
  assert.match(body(), /stop refused/);
  assert.match(paint({ session_id: 2, chars: "a" }, true, reply({ running: true })), /Sent input.*still running/);
  const conflict = paint({ ...stop, chars: "PRIVATE" }, true, reply({ termination: "requested", session_id: 42, running: true }));
  assert.match(conflict, /Shell session/);
  assert.doesNotMatch(conflict, /PRIVATE|Stop requested|still running/);
});

test("the title, backdrop and receipt visibility follow the same scoped reports", () => {
  const request: RequestView = { kind: "change.replacements", requestedEdits: [{ path: "a", oldText: "x", newText: "y" }] };
  const f = fixture(request);
  f.setSettings({ backdrop: true });
  const colors = new Set<string>();
  const painted = { ...theme, bg: (key: string, text: string) => { colors.add(key); return text; } } as Theme;
  const render = (view: ResultView) => {
    colors.clear();
    const row = new ToolViewRow("edit", "test", context(), painted, { ...f.services,
      compile: () => ({ request: () => request, result: () => view }), compare: buildDiffPresentation,
    }, undefined);
    row.parts.admitNested({ identity: "owner/edit", arguments: {}, complete: true, result: { content: [], isError: false } });
    const header = row.callComponent.render(100).map(stripTerminalSequences).join(" ");
    const body = row.resultComponent.render(100).map(stripTerminalSequences).join(" ");
    row.retire();
    return { header, body };
  };
  const receipt = { kind: "text", text: "Edited a.", role: "receipt" } as const;
  const done = { kind: "changes", changes: [], application: { scope: { kind: "call" }, outcome: "reported-complete" } } as const;
  const failed = { kind: "changes", changes: [], application: { scope: { kind: "call" }, outcome: "reported-failure" } } as const;
  const clean = render({ parts: [receipt, done, done] });
  assert.match(clean.header, /✓/);
  assert.ok(colors.has("toolSuccessBg"));
  assert.doesNotMatch(clean.body, /Edited a\./);
  for (const scope of [{ kind: "call" }, { kind: "file", path: "a" }] as const) {
    const { header, body } = render({ parts: [receipt, done, { ...failed, application: { ...failed.application, scope } }] });
    assert.match(header, /!/);
    assert.ok(colors.has("toolPendingBg") && !colors.has("toolSuccessBg"));
    assert.match(body, /Edited a\./);
    assert.match(body, /Failed/);
    assert.match(body, /Completed/);
  }
});

test("titles distinguish partial application, active processes and nonzero normal returns", () => {
  const request: RequestView = { kind: "shell.launch", command: "command" };
  const active: ResultView = { parts: [{ kind: "original-content" }], process: { state: "active", sessionId: 2 } };
  assert.equal(titleFacts("tool", request, active, true, true, false, false, true).state, "active");
  const failed: ResultView = { parts: [{ kind: "original-content" }], process: { state: "exited", exitCode: 2 } };
  assert.equal(titleFacts("tool", request, failed, true, true, false, false, true).state, "error");
  const edit: RequestView = { kind: "change.replacements", requestedEdits: [{ path: "a", oldText: "x", newText: "y" }] };
  const partial: ResultView = { parts: [{ kind: "changes", changes: [], application: { scope: { kind: "call" }, outcome: "reported-partial" } }] };
  assert.equal(titleFacts("tool", edit, partial, true, true, false, false, true).state, "partial");
  const fileFailure: ResultView = { parts: [{ kind: "changes", changes: [], application: { scope: { kind: "file", path: "a" }, outcome: "reported-failure" } }] };
  const scoped = titleFacts("tool", edit, fileFailure, true, true, false, false, true);
  assert.equal(scoped.state, "unconfirmed");
  assert.equal(scoped.warning, true);
});

test("completed fetch coverage is distinct from in-progress, full, empty and host-error outcomes", () => {
  const request: RequestView = { kind: "web.fetch", targets: { kind: "multiple", urls: ["https://a.test", "https://b.test"] } };
  const partial: ResultView = { parts: [{ kind: "original-content" }], targetCoverage: { kind: "fetch", completedTargets: 1, attemptedTargets: 2 } };
  const facts = (view: ResultView, complete = true, isError = false) => titleFacts("fetch", request, view, true, complete, isError, false, true);
  assert.equal(facts(partial).state, "partial");
  assert.equal(facts(partial).label, "Fetched 1/2 targets");
  assert.equal(facts(partial, false).state, "running", "unfinished contributors are normal while the tool is still running");
  assert.equal(facts(partial, true, true).state, "error");
  assert.equal(facts(partial, true, true).label, "Fetch failed");
  assert.equal(facts({ ...partial, targetCoverage: { kind: "fetch", completedTargets: 0, attemptedTargets: 2 } }).label, "Fetched 0/2 targets");
  assert.equal(facts({ ...partial, targetCoverage: { kind: "fetch", completedTargets: 2, attemptedTargets: 2 } }).state, "complete");
  assert.equal(facts({ ...partial, targetCoverage: { kind: "fetch", completedTargets: 0, attemptedTargets: 0 } }).state, "complete");
});

test("reported outcome and diagnostic coverage drive titles independently of host success", () => {
  const process: ResultView = { parts: [{ kind: "original-content" }], process: { state: "active", sessionId: 2 }, reportedFailure: true };
  assert.equal(titleFacts("execute", { kind: "shell.launch", command: "run" }, process, true, true, false, false, true).state, "error");
  const diagnostics: ResultView = { parts: [{ kind: "original-content" }], targetCoverage: { kind: "diagnostics", completedTargets: 0, attemptedTargets: 1 } };
  const facts = titleFacts("check", { kind: "code.diagnostics" }, diagnostics, true, true, false, false, true);
  assert.equal(facts.state, "partial");
  assert.equal(facts.label, "Checked 0/1 diagnostic targets");
  assert.equal(titleFacts("check", { kind: "code.diagnostics" }, diagnostics, true, false, false, false, true).state, "running");
  assert.equal(titleFacts("check", { kind: "code.diagnostics" }, { parts: [{ kind: "original-content" }] }, true, true, false, false, true).label, "Diagnostics");
  assert.equal(titleFacts("image", { kind: "image.synthesize", prompt: "sample", referenceRequests: [] },
    { parts: [{ kind: "original-content" }] }, true, true, false, false, true).label, "Image generation");
});

test("source title uses returned symbol and range rather than the requested locator", () => {
  const request: RequestView = { kind: "source.enclosing", path: "src/math.ts", line1: 6 };
  const view: ResultView = { parts: [{ kind: "source", path: "src/math.ts", source: {
    text: "function add() {}", firstLine1: 3,
  } }], sourceSelection: { path: "src/math.ts", symbol: { kind: "function", name: "add" },
    range: { firstLine1: 3, lastLine1: 8 } } };
  assert.equal(titleFacts("read_enclosing", request, undefined, true, false, false, false, true).target, "src/math.ts");
  assert.equal(titleFacts("read_enclosing", request, view, true, true, false, false, true).target, "src/math.ts (function add; L3–8)");
  assert.equal(titleFacts("read_enclosing", request, view, true, true, false, true, true).label, "read_enclosing");
  const multiple: ResultView = { parts: [view.parts[0]!, view.parts[0]!] };
  assert.equal(titleFacts("read_enclosing", request, multiple, true, true, false, false, true).target, "src/math.ts");
  const partial: ResultView = { parts: [{ kind: "source", path: "src/math.ts", source: { text: "slice", firstLine1: 3 } }],
    sourceSelection: { path: "src/math.ts", symbol: { kind: "function", name: "add" }, range: { firstLine1: 3, lastLine1: 8 },
      partial: true, enclosingRange: { firstLine1: 1, lastLine1: 20 } } };
  assert.equal(titleFacts("read_enclosing", request, partial, true, true, false, false, true).target,
    "src/math.ts (function add; L3–8; partial of L1–20)");
});

test("failed reads retain known request targets without fabricating symbol kind or returned range", () => {
  const fail = (request: RequestView, actualName = false) => titleFacts("read_tool", request, undefined, true, true, true, actualName, true);
  assert.equal(fail({ kind: "source.symbol", path: "src/math.ts", symbol: "add" }).target, "src/math.ts (add)");
  assert.equal(fail({ kind: "source.symbol", path: "src/math.ts", symbol: "add", kindFilter: "function" }).target,
    "src/math.ts (function add)");
  assert.equal(fail({ kind: "source.enclosing", path: "src/math.ts", line1: 6 }).target, "src/math.ts (L6)");
  assert.equal(fail({ kind: "source.enclosing", path: "src/math.ts", line1: -1 }).target, "src/math.ts");
  assert.equal(fail({ kind: "source.lines", path: "src/math.ts", firstLine1: 3, lineLimit: 6 }).target, "src/math.ts (requested L3–8)");
  assert.equal(fail({ kind: "source.lines", path: "src/math.ts", lineLimit: 6 }).target, "src/math.ts (requested up to 6 lines)");
  assert.equal(fail({ kind: "source.lines", path: "src/math.ts" }).target, "src/math.ts");
  assert.equal(fail({ kind: "source.lines", path: "src/math.ts", firstLine1: 1.5 }).target, "src/math.ts");
  assert.equal(fail({ kind: "source.lines", path: "src/math.ts", firstLine1: Number.MAX_SAFE_INTEGER, lineLimit: 3 }).target,
    `src/math.ts (requested L${Number.MAX_SAFE_INTEGER}–; up to 3 lines)`);
  const selection: ResultView = { parts: [{ kind: "original-content" }], sourceSelection: {
    path: "src/math.ts", symbol: { name: "add", kind: "function" }, range: { firstLine1: 3, lastLine1: 8 },
  } };
  assert.equal(titleFacts("read_tool", { kind: "source.enclosing", path: "src/math.ts", line1: 6 }, selection,
    true, true, true, false, true).target, "src/math.ts (function add; L3–8)");
  assert.equal(titleFacts("read_tool", { kind: "source.enclosing", path: "src/math.ts", line1: 6 }, selection,
    true, true, false, false, true).target, "src/math.ts (function add; selected L3–8)");
  assert.equal(fail({ kind: "source.symbol", path: "src/math.ts", symbol: "add" }, true).label, "read_tool");
  const pending = titleFacts("read_tool", { kind: "source.symbol", path: "src/math.ts", symbol: "add" }, undefined,
    true, false, false, false, true);
  assert.equal(pending.target, "src/math.ts");
  const reportedKind: ResultView = { parts: [{ kind: "original-content" }], sourceSelection: {
    path: "src/math.ts", symbol: { kind: "function" }, range: { lastLine1: 8 },
  } };
  assert.equal(titleFacts("read_tool", { kind: "source.symbol", path: "src/math.ts", symbol: "add" }, reportedKind,
    true, true, true, false, true).target, "src/math.ts (function; requested add; L–8)");
  assert.equal(titleFacts("read_tool", { kind: "source.symbol", path: "src/math.ts", symbol: "missing" }, selection,
    true, true, true, false, true).target, "src/math.ts (function add; requested missing; L3–8)");
});

test("failed source results show supplied selections and replace them when the result changes", () => {
  const args = { path: "src/math.ts", line: 6, maxLines: 2 };
  const f = fixture();
  f.setSettings({ horizontalRules: "none", resultRows: null });
  const row = new ToolViewRow("read_enclosing", "failed-source", context(args), theme,
    { ...f.services, compile: compileProjection }, undefined);
  const declaration = { description: "Read the enclosing symbol", input: { kind: "json" as const, schema: {
    type: "object", required: ["path", "line"], properties: {
      path: { type: "string", description: "Absolute or workspace-relative path to the source file." },
      line: { type: "number", description: "1-based line number inside the desired symbol/callback." },
      maxLines: { type: "number", description: "Optional maximum body size to return." },
    },
  } } };
  const error = "Enclosing function spans 6 lines, above maxLines 2";
  const details = { found: false, line: 6, name: "add", kind: "function", startLine: 3, endLine: 8,
    selection: { strategy: "oversize-outline", source: "tree-sitter", confidence: "medium" } };
  row.parts.admitNested({ identity: "owner/failed-source", arguments: args, complete: true, declaration,
    result: { isError: true, content: [{ kind: "text", text: error }], details } });
  let header = row.callComponent.render(100).map(stripTerminalSequences)[0]!;
  assert.ok(header.includes("× Read failed src/math.ts (function add; L3–8)"));
  assert.ok(row.resultComponent.render(100).map(stripTerminalSequences).includes(error));
  assert.ok(row.inspectionLines("arguments", 100).map(stripTerminalSequences).join("\n").includes('"line": 6'));
  for (const width of [1, 12, 30, 60]) assert.ok(visibleWidth(row.callComponent.render(width)[0]!) <= width);
  const corroborated = { found: false, line: 6, name: "add", kind: "function", startLine: 3, endLine: 8,
    enclosingStartLine: 3, enclosingEndLine: 8, error };
  row.parts.admitNested({ identity: "owner/failed-source", arguments: args, complete: true, declaration,
    result: { isError: true, content: [{ kind: "text", text: error }], details: corroborated } });
  assert.ok(row.callComponent.render(100).map(stripTerminalSequences)[0]?.includes("× Read failed src/math.ts (function add; L3–8)"));
  assert.ok(row.resultComponent.render(100).map(stripTerminalSequences).includes(error));
  assert.ok(row.inspectionLines("result", 200).map(stripTerminalSequences).join("\n").includes(error));
  row.parts.admitNested({ identity: "owner/failed-source", arguments: args, complete: true, declaration,
    result: { isError: true, content: [{ kind: "text", text: "no enclosing symbol" }], details: { found: false, line: 6 } } });
  header = row.callComponent.render(100).map(stripTerminalSequences)[0]!;
  assert.ok(header.includes("× Read failed src/math.ts (L6)"));
  assert.ok(!header.includes("function add"));
  assert.ok(row.resultComponent.render(100).map(stripTerminalSequences).includes("no enclosing symbol"));
  row.parts.withdraw();
  assert.deepEqual(row.callComponent.render(100), []);
});

test("located source updates the real Read title and follows it without a blank line", () => {
  const args = { path: "src/math.ts", line: 4 };
  const f = fixture();
  f.setSettings({ horizontalRules: "none", resultRows: null });
  const services: RowServices = { ...f.services, compile: compileProjection };
  const row = new ToolViewRow("read_enclosing", "source-call", context(args), theme, services, undefined);
  const declaration = { description: "Read the enclosing symbol", input: { kind: "json" as const, schema: {
    type: "object", required: ["path", "line"], properties: {
      path: { type: "string", description: "Absolute or workspace-relative path to the source file." },
      line: { type: "number", description: "1-based line number inside the desired symbol/callback." },
      maxLines: { type: "number", description: "Optional maximum body size to return." },
    },
  } } };
  const body = "function add  math.ts:3-4\n\nexport function add() {\n  return 1;\n\nresult ok\nusage tokens=9 elapsed-ms=0 bytes=80 truncated=false";
  const result: SuppliedToolResult = { isError: false, content: [{ kind: "text", text: body }],
    details: { found: true, kind: "function", name: "add", startLine: 3, endLine: 4 } };
  row.parts.admitNested({ identity: "owner/source", arguments: args, complete: true, declaration });
  assert.ok(row.callComponent.render(100).map(stripTerminalSequences)[0]?.includes("src/math.ts"));
  assert.ok(!row.callComponent.render(100).map(stripTerminalSequences)[0]?.includes("function add"));
  row.parts.admitNested({ identity: "owner/source", arguments: args, complete: true, declaration, result });
  const call = row.callComponent.render(100).map(stripTerminalSequences);
  const output = row.resultComponent.render(100).map(stripTerminalSequences);
  assert.ok(call[0]?.includes("Read src/math.ts (function add; L3–4)"));
  assert.ok(output[0]?.startsWith("3 export function add"));
  assert.ok(!output.some(line => line.includes("function add  math.ts")));
  assert.ok(!output.some(line => line.includes("result ok")));
  assert.ok(row.inspectionLines("result", 200).map(stripTerminalSequences).join("\n").includes(body));
  for (const width of [1, 12, 30, 60]) {
    for (const line of [...row.callComponent.render(width), ...row.resultComponent.render(width)]) assert.ok(visibleWidth(line) <= width);
  }
  row.parts.admitNested({ identity: "owner/source", arguments: args, complete: true, declaration,
    result: { isError: true, content: [{ kind: "text", text: "original failure" }] } });
  assert.ok(!row.callComponent.render(100).map(stripTerminalSequences)[0]?.includes("function add"));
  assert.ok(row.resultComponent.render(100).map(stripTerminalSequences).includes("original failure"));
  row.parts.withdraw();
  assert.deepEqual(row.callComponent.render(100), []);
});

test("failed enclosing reads show the error and reported nested outline", () => {
  const args = { path: "src/math.ts", line: 10, maxLines: 2 };
  const f = fixture();
  f.setSettings({ horizontalRules: "none", resultRows: null });
  const row = new ToolViewRow("read_enclosing", "source-outline", context(args), theme,
    { ...f.services, compile: compileProjection }, undefined);
  const declaration = { description: "Read the enclosing symbol", input: { kind: "json" as const, schema: {
    type: "object", required: ["path", "line"], properties: {
      path: { type: "string", description: "Absolute or workspace-relative path to the source file." },
      line: { type: "number", description: "1-based line number inside the desired symbol/callback." },
      maxLines: { type: "number", description: "Optional maximum body size to return." },
    },
  } } };
  const error = "Enclosing class spans 8 lines, above maxLines 2";
  const outline = [{ name: "calculate", kind: "method", startLine: 11, endLine: 16, signature: "(values: number[])",
    parentChain: ["Calculator"], read: { path: "/fixture/src/math.ts", offset: 11, limit: 6 } }];
  const body = `Could not read: ${error}\n\nNested outline:\n${JSON.stringify(outline)}`;
  const details = { found: false, line: 10, name: "Calculator", kind: "class", startLine: 10, endLine: 17,
    selection: { strategy: "oversize-outline" }, error, outline };
  row.parts.admitNested({ identity: "owner/source-outline", arguments: args, complete: true, declaration,
    result: { isError: true, content: [{ kind: "text", text: body }], details } });
  const header = row.callComponent.render(120).map(stripTerminalSequences).join("\n");
  const output = row.resultComponent.render(120).map(stripTerminalSequences).join("\n");
  assert.match(header, /× Read failed.*Calculator.*L10–17/);
  assert.match(output, /Enclosing class spans[\s\S]*Nested outline:[\s\S]*src\/math\.ts[\s\S]*L11–16 method calculate/);
  assert.ok(!output.includes(JSON.stringify(outline)));
  assert.ok(row.inspectionLines("result", 500).map(stripTerminalSequences).join("\n").includes(body));
  row.parts.admitNested({ identity: "owner/source-outline", arguments: args, complete: true, declaration,
    result: { isError: true, content: [{ kind: "text", text: "new failure" }], details: { found: false, line: 10 } } });
  assert.ok(!row.resultComponent.render(120).map(stripTerminalSequences).join("\n").includes("calculate"));
  row.parts.withdraw();
  assert.deepEqual(row.callComponent.render(120), []);
});

test("source warnings from result metadata appear before the code and retire on result update", () => {
  const args = { path: "src/math.ts", line: 3 };
  const f = fixture();
  f.setSettings({ horizontalRules: "none", resultRows: null });
  const row = new ToolViewRow("read_enclosing", "source-warning", context(args), theme,
    { ...f.services, compile: compileProjection }, undefined);
  const declaration = { description: "Read the enclosing symbol", input: { kind: "json" as const, schema: {
    type: "object", required: ["path", "line"], properties: {
      path: { type: "string", description: "Absolute or workspace-relative path to the source file." },
      line: { type: "number", description: "1-based line number inside the desired symbol/callback." },
      maxLines: { type: "number", description: "Optional maximum body size to return." },
    },
  } } };
  const body = "function add  math.ts:3-3\n\nfunction add() {}";
  const details = { found: true, kind: "function", name: "add", line: 3, startLine: 3, endLine: 3,
    warnings: ["Callback extraction failed: parser unavailable"] };
  row.parts.admitNested({ identity: "owner/source-warning", arguments: args, complete: true, declaration,
    result: { isError: false, content: [{ kind: "text", text: body }], details } });
  let output = row.resultComponent.render(120).map(stripTerminalSequences).join("\n");
  assert.match(output, /Warning: Callback extraction failed: parser unavailable[\s\S]*3 function add\(\) \{\}/);
  assert.ok(row.inspectionLines("result", 500).map(stripTerminalSequences).join("\n").includes(body));
  row.parts.admitNested({ identity: "owner/source-warning", arguments: args, complete: true, declaration,
    result: { isError: false, content: [{ kind: "text", text: body }], details: { ...details, warnings: [] } } });
  output = row.resultComponent.render(120).map(stripTerminalSequences).join("\n");
  assert.ok(!output.includes("Callback extraction failed"));
  assert.ok(output.includes("3 function add() {}"));
  row.retire();
});

function projectedCard(name: string, args: Json, declaration?: ReturnType<typeof effectiveDeclaration>, native?: ToolRenderers) {
  const f = fixture();
  f.setSettings({ diffMode: "unified", horizontalRules: "none", resultRows: null });
  const row = new ToolViewRow(name, "reported", context(args), theme,
    { ...f.services, compile: compileProjection, compare: buildDiffPresentation, renderDiff: renderToolDiff }, native);
  const submit = (result: SuppliedToolResult) => {
    row.parts.admitNested({ identity: "owner/result", arguments: args, complete: true, ...(declaration && { declaration }), result });
    return row.parts.result.render(120).map(stripTerminalSequences).join("\n");
  };
  const inspect = () => row.inspectionLines("result", 120).map(stripTerminalSequences).join("\n");
  return { row, submit, inspect, setSettings: f.setSettings };
}

test("an independent diff stays visible for an unknown tool; opaque blocks remain inspectable", () => {
  const { row, submit, inspect } = projectedCard("git_status", { root: "src" });
  const body = submit({ content: [{ kind: "text", text: "local work" }, { kind: "other", value: { internalId: 382 } }],
    details: { diff: "-1 before\n+1 after", status: "success" }, isError: false });
  const card = row.callComponent.render(120).map(stripTerminalSequences).join(" ") + body;
  assert.match(card, /Called git_status/);
  assert.match(card, /before[\s\S]*after/);
  assert.match(card, /local work/);
  assert.doesNotMatch(card, /internalId|Applied patch/);
  assert.match(inspect(), /internalId/);
  row.retire();
});

test("a patch survives missing declarations and optional controls without claiming it was applied", () => {
  const patch = "*** Begin Patch\n*** Update File: config.ts\n@@\n-old\n+new\n*** End Patch";
  const weak = effectiveDeclaration({ description: "", parameters: { type: "object", required: ["patch"],
    properties: { patch: { type: "string" }, dry_run: { type: "boolean" } } } });
  for (const [args, schema, expected] of [
    [{ input: "\n" + patch + "\n\n", debug: true }, undefined, /Patch request/],
    [{ patch, dry_run: true, cwd: "." }, weak, /Previewed changes/],
  ] as const) {
    const { row, submit } = projectedCard("apply_patch", args, schema);
    const paint = () => row.callComponent.render(120).map(stripTerminalSequences).join("\n");
    submit({ content: [], isError: false });
    assert.match(paint(), expected);
    assert.match(paint(), /config\.ts[\s\S]*old[\s\S]*new/);
    assert.doesNotMatch(paint(), /Called apply_patch|Begin Patch|debug|Applied patch|✓ Patch request/);
    assert.match(row.inspectionLines("arguments", 130).join("\n"), /Begin Patch/);
    submit({ content: [], isError: false, details: { status: "failed" } });
    assert.match(paint(), /× (Patch|Preview) failed/);
    row.retire();
  }
});

test("a matching write receipt never replaces a reported diff or cancels an independent error", () => {
  const { row, submit, inspect } = projectedCard("write", { path: "a.ts", content: "requested" });
  const text = "Successfully wrote 8 bytes to a.ts";
  const diff = "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-before\n+actual";
  const paint = (details: Json) => {
    const body = submit({ content: [{ kind: "text", text }], isError: false, details, structuredContent: { diff } });
    const card = row.callComponent.render(120).map(stripTerminalSequences).join("\n");
    assert.match(card, /before[\s\S]*actual/);
    assert.doesNotMatch(card, /requested/);
    return { card, body };
  };
  for (const details of [{ error: "disk full" }, { error: { message: "disk full" } },
    { result: { error: { message: "disk full" } } }, { failure_message: "disk full" }] as const) {
    const { card, body } = paint(details);
    assert.match(card, /× Write failed a\.ts/);
    assert.ok(body.includes(text));
    assert.equal(body.match(/disk full/g)?.length, 1);
  }
  const success = paint({ errors: [], error: null, debug: true });
  assert.match(success.card, /✓ Wrote a\.ts/);
  assert.equal(success.body, "");
  assert.ok(inspect().includes(text));
  for (const parts of [[diff, text], [text, diff]]) {
    const body = submit({ content: parts.map(text => ({ kind: "text", text })), isError: false, details: { diff } });
    assert.equal(body, "");
  }
  row.retire();
});

test("the result distinguishes preview paths, skipped changes and diagnostics from a failed write", () => {
  const { row, submit } = projectedCard("write", { path: "a.ts", content: "requested" });
  const skipped = submit({ content: [], isError: false, details: { applied: false, reason: "up to date", warning: "skipped" } });
  assert.match(skipped, /skipped/);
  assert.match(skipped, /up to date/);
  const preview = submit({ content: [], isError: false, details: { preview: true, addedFiles: ["a.ts", "b.ts"] },
    structuredContent: { updatedFiles: ["a.ts"] } });
  assert.match(preview, /Preview: add b\.ts/);
  assert.doesNotMatch(preview, /Preview: add a\.ts/);
  const diagnostic = submit({ content: [], isError: false, details: { applied: true, errors: [{ message: "TS2322" }] } });
  assert.match(diagnostic, /TS2322/);
  assert.match(row.callComponent.render(120).map(stripTerminalSequences).join("\n"), /✓ Wrote a\.ts/);
  row.retire();
});

test("independent diff channels contribute every reported file once, including after a channel swap", () => {
  const input = "*** Begin Patch\n*** Update File: a.ts\n@@\n-before\n+requestedA\n*** Update File: b.ts\n@@\n-before\n+requestedB\n*** End Patch";
  const a = "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-before\n+actualA";
  const b = "--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n-before\n+actualB";
  const both = a + "\n" + b;
  const { row, submit } = projectedCard("apply_patch", { input });
  const render = (details: Json, structuredContent: Json, echo: string) => {
    const body = submit({ content: [{ kind: "text", text: echo }], isError: false, details, structuredContent });
    return row.callComponent.render(120).map(stripTerminalSequences).join("\n") + "\n" + body;
  };
  const mirror = { changes: [{ path: "a.ts", displayDiff: "-1 before\n+1 actualA" }] };
  for (const [details, structured] of [[{ diff: a }, { diff: b }], [{ result: { diff: a } }, { diff: b, result: { diff: a } }],
    [{ diff: a }, { patch: both }], [{ diff: a, patch: b }, {}], [{ result: mirror, diff: b }, { result: mirror }]] as const) {
    const echo = "result" in details && details.result === mirror ? b : a;
    for (const card of [render(details, structured, echo), render(structured, details, echo)]) {
      assert.match(card, /✓ Applied patch/);
      assert.doesNotMatch(card, /requested[AB]/);
      assert.equal(card.match(/actualA/g)?.length, 1);
      assert.equal(card.match(/actualB/g)?.length, 1);
    }
  }
  const malformed = submit({ content: [], isError: false, details: { diff: both }, structuredContent: { diff: "unavailable" } });
  const card = row.callComponent.render(120).map(stripTerminalSequences).join("\n") + malformed;
  assert.match(card, /✓ Applied patch[\s\S]*actualA[\s\S]*actualB/);
  row.retire();
});

test("an edit preview does not require an intact body and never absorbs a contrary receipt", () => {
  for (const [name, args, receipt] of [
    ["apply_patch", { dry_run: true }, "Applied patch"],
    ["write", { path: "out.ts", dryRun: true }, "Successfully wrote to out.ts"],
    ["edit", { path: "out.ts", apply: false }, "Edited out.ts."],
    ["apply_patch", { input: "*** Begin Patch\n*** Delete File: out.ts\n*** End Patch", dry_run: true }, "Applied patch successfully"],
    ["write", { path: "out.ts", content: "", apply: false }, "Successfully wrote to out.ts"],
  ] as const) {
    const { row, submit } = projectedCard(name, args);
    const title = () => row.parts.header.render(120).map(stripTerminalSequences).join(" ");
    const body = submit({ content: [{ kind: "text", text: receipt }], isError: false, details: { status: "success" } });
    assert.match(title(), /Previewed changes/);
    if ("path" in args) assert.match(title(), /out\.ts/);
    assert.ok(body.includes(receipt));
    submit({ content: [], isError: false, details: { applied: true } });
    assert.match(title(), /Applied patch|Wrote|Updated/);
    row.retire();
  }
});

test("a patch receipt can identify a completed edit when only the result survived", () => {
  const { row, submit, inspect } = projectedCard("apply_patch", {});
  for (const text of ["Applied patch", "Applied patch successfully"]) {
    const body = submit({ content: [{ kind: "text", text }], isError: false });
    const title = row.callComponent.render(120).map(stripTerminalSequences).join("\n");
    assert.match(title, /✓ Applied patch/);
    assert.doesNotMatch(body, /Applied patch/);
    assert.ok(inspect().includes(text));
  }
  row.retire();
});

test("patch targets and file outcomes agree across the header, operation rows and result", () => {
  const patch = "*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n*** Update File: b.ts\n@@\n-c\n+d\n*** End Patch";
  const { row, submit } = projectedCard("apply_patch", { input: patch });
  const card = (details: Json, text = "") => {
    const output = submit({ content: text ? [{ kind: "text", text }] : [], isError: false, details });
    return row.callComponent.render(120).map(stripTerminalSequences).join("\n") + "\n" + output;
  };
  for (const result of [card({ status: "success" }), card({ applied: true }),
    card({ committedPaths: ["a.ts", "b.ts"] }), card({ files: [{ path: "a.ts", applied: true }, { path: "b.ts", status: "applied" }] }),
    card({}, "Success. Updated the following files:\nM a.ts\nM b.ts")]) {
    assert.match(result, /✓ Applied patch/);
    assert.doesNotMatch(result, / · preview|Completed/);
  }
  const ack = card({ status: "success" }, "Applied patch");
  assert.equal(ack.match(/Applied patch/g)?.length, 1);
  assert.match(ack, /✓ Applied patch/);
  assert.match(row.inspectionLines("result", 120).map(stripTerminalSequences).join("\n"), /Applied patch/);
  assert.match(card({ status: "success" }, "Applied patch\nWarning: check b.ts"), /Warning: check b\.ts/);
  assert.match(card({ status: "failed" }, "Applied patch"), /Patch failed[\s\S]*Applied patch/);
  assert.match(card({ status: "success", changedFiles: [] }, "Applied patch"), /No changes[\s\S]*Applied patch/);
  const mixed = card({ files: [{ path: "a.ts", applied: true }, { path: "b.ts", applied: false }] });
  assert.match(mixed, /Partial patch result/);
  assert.match(mixed, /Edit a\.ts · applied/);
  assert.match(mixed, /Edit b\.ts · not applied/);
  assert.doesNotMatch(mixed, / · preview/);
  for (const result of [card({ status: "success", applied: false }), card({ status: "success", changedFiles: [] }),
    card({}, "OK"), card({}, "Unable to apply\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b")]) {
    assert.doesNotMatch(result, /✓ Applied patch/);
  }
  row.retire();
});

test("a returned diff confirms only the file or files the producer actually reports", () => {
  const input = "*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n*** End Patch";
  const diff = "-1 old\n+1 new";
  const updated = (path: string) => ({ path, displayDiff: diff });
  const changes = [updated("a.ts")];
  const paint = (input: string, details: Json, dry_run = false) => {
    const { row, submit } = projectedCard("apply_patch", { input, dry_run });
    const body = submit({ content: [], isError: false, details });
    const card = row.callComponent.render(120).map(stripTerminalSequences).join("\n");
    row.retire();
    return card + "\n" + body;
  };
  assert.match(paint(input, { diff }), /✓ Applied patch a\.ts/);
  assert.match(paint(input, { diff, preview: true }), /Previewed changes a\.ts/);
  assert.match(paint(input, { diff }, true), /Previewed changes/);
  assert.match(paint(input, { diff, applied: false }), /Patch not applied/);
  assert.match(paint(input, { status: "success", result: { changedFiles: [] } }), /No changes/);
  assert.match(paint(input, { status: "success", result: { changedFiles: [] } }, true), /Previewed changes/);
  assert.match(paint(input, { diff: "unable to compare" }), /Patch request/);
  assert.match(paint(input, { result: { files: [{ path: "a.ts", error: "busy" }] } }), /Patch failed[\s\S]*busy/);
  assert.match(paint(input, { result: { status: "failed", diff } }), /Patch failed/);
  const two = input.replace("*** End Patch", "*** Add File: b.ts\n+b\n*** End Patch");
  const partial = paint(two, { changes });
  assert.match(partial, /Patch request[\s\S]*Edit a\.ts · applied/);
  assert.doesNotMatch(partial, /b\.ts ·|preview/);
  assert.match(paint(two, { diff }), /Patch request/);
  assert.match(paint(two, { files: [{ path: "a.ts", applied: true }] }), /Patch request/);
  assert.match(paint(two, { changes: [...changes, updated("b.ts")] }), /✓ Applied patch/);
  assert.match(paint(two, { status: "success", changes }), /✓ Applied patch/);
  assert.match(paint(two, { status: "success", result: { changedFiles: ["src/a.ts"] } }), /✓ Applied patch/);
  assert.match(paint(two, { status: "success", changes }, true), /Previewed changes/);
  assert.match(paint(two, { status: "success", changes, files: [{ path: "b.ts", applied: false }] }), /Partial patch result/);
  const moved = input.replace("\n@@", "\n*** Move to: dst.ts\n@@");
  assert.match(paint(moved, { changedFiles: ["dst.ts"] }), /✓ Applied patch/);
  assert.match(paint(moved, { changes: [updated("dst.ts")] }), /✓ Applied patch/);
  assert.match(paint(moved, { changes: [updated("other/dst.ts")] }), /Patch request/);
});

test("known tools do not advertise unfinished arguments as a raw JSON preview", () => {
  const { row } = projectedCard("write", { path: "partial" });
  row.publish({ kind: "ordinary", argsComplete: false, input: { path: "partial", content: "stream" },
    executionStarted: false, isPartial: true, isError: false, result: undefined, durationMs: undefined }, 1);
  const card = row.callComponent.render(120).map(stripTerminalSequences).join("\n");
  assert.match(card, /Preparing write/);
  assert.match(card, /Preparing write partial/);
  assert.doesNotMatch(card, /"path"|stream|content/);
  assert.doesNotMatch(row.inspectionSummary(100), /"path"|stream/);
  row.retire();
});

test("shell calls with no process report differ from contradictory or failed reports", () => {
  for (const [name, args] of [["exec_command", { cmd: "run" }], ["bash", { command: "run" }]] as const) {
    const { row, submit } = projectedCard(name, args);
    const show = (details: Json, structuredContent?: Json) => {
      submit({ isError: false, content: [{ kind: "text", text: "ok" }], details,
        ...(structuredContent && { structuredContent }) });
      return row.callComponent.render(120).map(stripTerminalSequences).join("\n");
    };
    assert.match(show({}), /✓ Ran run/);
    assert.match(show({ status: "completed" }), /✓ Ran run/);
    assert.match(show({ session_id: 41 }), /• Ran run/);
    assert.match(show({ session_id: 41, output: "ok", status: "yielded" }), /• Ran run/);
    assert.match(show({ session_id: 41, output: "ok", status: "success" }), /• Ran run/);
    assert.match(show({ session_id: 41, status: "completed" }), /✓ Ran run/);
    assert.match(show({ session_id: 41, status: "completed", state: "other" }), /• Ran run/);
    assert.match(show({ session_id: 41, output: "ok" }), /Started run/);
    assert.match(show({ running: false }), /• Ran run/);
    assert.match(show({ running: true, exit_code: 0 }), /• Ran run/);
    assert.match(show({ exit_code: 0 }, { exitCode: 1 }), /• Ran run/);
    assert.match(show({ status: "failed" }), /× Run failed/);
    assert.match(show({ exit_code: 7 }), /× Run failed.*exit 7/);
    row.retire();
  }
});

test("an interrupted command stays a preview, never a complete source", () => {
  for (const [name, input] of [["exec_command", { cmd: "npm tes" }], ["bash", { command: "npm tes" }]] as const) {
    const { row } = projectedCard(name, input);
    row.publish({ kind: "ordinary", argsComplete: false, input, executionStarted: true, isPartial: false,
      isError: true, result: { isError: true, content: [] }, durationMs: undefined }, 1);
    const card = row.callComponent.render(120).map(stripTerminalSequences).join("\n");
    assert.match(card, /× Run failed npm tes…/);
    assert.equal(card.match(/npm tes/g)?.length, 1);
    row.retire();
  }
});

test("write errors outrank Pi completion and explicit confirmation is distinct from a request", () => {
  const { row, submit } = projectedCard("write", { path: "saved.ts", content: "value" },
    effectiveDeclaration({ description: "", parameters: { type: "object", required: ["path", "content"],
      properties: { path: { type: "string" }, content: { type: "string" } } } }));
  const title = () => row.parts.header.render(120).map(stripTerminalSequences).join(" ");
  submit({ content: [], isError: false });
  assert.match(title(), /Write request saved\.ts/);
  const body = submit({ content: [], isError: false, details: { error: "Disk full", internalId: 87 } });
  assert.match(title(), /× Write failed saved\.ts/);
  assert.match(body, /Disk full/);
  assert.doesNotMatch(body, /internalId/);
  submit({ content: [], isError: false, details: { applied: true } });
  assert.match(title(), /✓ Wrote saved\.ts/);
  submit({ content: [{ kind: "text", text: "Successfully wrote 42 bytes to saved.ts" }], isError: false });
  assert.match(title(), /✓ Wrote saved\.ts/);
  const partial = submit({ content: [], isError: false, details: { files: [
    { path: "saved.ts", applied: true }, { path: "backup.ts", error: "offline" },
  ] } });
  assert.match(title(), /Partial write result/);
  assert.match(partial, /Failed: backup.ts — offline/);
  row.retire();
});

test("unusable display options cannot erase an identifiable command or its reported exit", () => {
  const declaration = effectiveDeclaration({ description: "", parameters: { type: "object", required: ["cmd"],
    properties: { cmd: { type: "string" }, rows: { type: "integer" }, yield_time_ms: { type: "number" } } } });
  for (const [args, schema] of [[{ cmd: "build", rows: "24" }, declaration],
    [{ cmd: "build", yield_time_ms: -1 }, declaration], [{ cmd: "build" }, undefined]] as const) {
    const { row, submit } = projectedCard("exec_command", args, schema);
    const body = submit({ content: [], isError: false, details: { exit_code: 1, output: "missing input" } });
    assert.match(row.parts.header.render(120).map(stripTerminalSequences).join(" "), /× Run failed build · exit 1/);
    assert.match(body, /missing input/);
    row.retire();
  }
});

test("a native call without a native result leaves the application outcome in the body", () => {
  const args = { path: "config.ts", edits: [{ oldText: "old", newText: "new" }] };
  const { row, submit, setSettings } = projectedCard("edit", args, effectiveDeclaration(createEditToolDefinition("/fixture")), {
    renderCall: () => ({ render: () => ["native header"], invalidate() {} }),
  });
  try {
    submit({ content: [], isError: false, details: { diff: "-1 old\n+1 new", status: "partial" } });
    const header = () => row.callComponent.render(120).map(stripTerminalSequences).join("\n");
    const body = () => row.parts.result.render(120).map(stripTerminalSequences).join("\n");
    for (const diffMode of ["unified", "native", "unified"] as const) {
      setSettings({ diffMode });
      if (diffMode === "native") {
        assert.match(header(), /native header/);
        assert.match(body(), /Partially applied/);
      } else {
        assert.match(header(), /Partial edit result/);
        assert.doesNotMatch(body(), /Partially applied/);
      }
    }
  } finally { row.retire(); }
});

test("an edit shows its change once and keeps incidental details in inspection", () => {
  const args = { path: "config.ts", edits: [{ oldText: "old", newText: "new" }] };
  const { row, submit, inspect, setSettings } = projectedCard("edit", args, effectiveDeclaration(createEditToolDefinition("/fixture")));
  const details = { diff: "-1 old\n+1 new", backupPath: "config.ts.bak", debug: false };
  setSettings({ resultRows: 1 });
  for (const metadata of [details, { ...details, warning: "formatter unavailable" }]) {
    assert.equal(submit({ content: [], details: metadata, isError: false }), "");
    assert.match(row.parts.source.render(120).map(stripTerminalSequences).join("\n"), /old[\s\S]*new/);
    assert.match(inspect(), /config\.ts\.bak[\s\S]*false/);
    assert.match(row.parts.header.render(120).map(stripTerminalSequences).join(" "), /✓ Updated config\.ts/);
  }
  setSettings({ resultRows: null });
  const patch = "*** Begin Patch\n*** Update File: config.ts\n@@\n-old\n+new\n*** End Patch";
  for (const text of [details.diff, patch]) {
    const body = submit({ content: [{ kind: "text", text }], isError: false, details: { ...details, patch } });
    assert.match(row.parts.source.render(120).map(stripTerminalSequences).join("\n"), /old[\s\S]*new/);
    assert.doesNotMatch(body, /old|new|Begin Patch/);
  }
  const unified = "--- a/config.ts\n+++ b/config.ts\n@@ -1 +1 @@\n-old\n+new";
  const otherLine = "--- a/config.ts\n+++ b/config.ts\n@@ -9 +9 @@\n-old\n+new";
  assert.match(submit({ content: [{ kind: "text", text: details.diff }], isError: false, details: { ...details, patch: otherLine } }), /-1 old/);
  assert.match(submit({ content: [{ kind: "text", text: "Note:\n" + details.diff }], isError: false, details: { ...details, patch: unified } }), /Note:[\s\S]*old/);
  assert.equal(submit({ content: [{ kind: "text", text: unified }], isError: false, details: { ...details, patch: unified } }), "");
  submit({ content: [], isError: false, details: { diff: unified } });
  const common = row.parts.source.render(120).map(stripTerminalSequences).join("\n");
  assert.match(common, /old[\s\S]*new/);
  assert.doesNotMatch(common, /--- a\/config|\+\+\+ b\/config/);
  const competing = submit({ content: [{ kind: "text", text: details.diff }], isError: false,
    details: { ...details, patch: "--- a/config.ts\n+++ b/config.ts\n@@ -1 +1 @@\n-ONE\n+TWO" } });
  assert.match(row.parts.source.render(120).map(stripTerminalSequences).join("\n"), /ONE[\s\S]*TWO/);
  assert.match(competing, /old[\s\S]*new/);
  assert.doesNotMatch(competing, /backupPath|debug/);
  const partial = submit({ content: [], isError: false, details: { ...details, status: "partial", reason: "second edit failed" } });
  assert.match(partial, /second edit failed/);
  assert.doesNotMatch(partial, /backupPath|debug/);
  assert.doesNotMatch(partial, /Partially applied/);
  setSettings({ titleMode: "tool" });
  assert.match(row.parts.result.render(120).map(stripTerminalSequences).join("\n"), /Partially applied/);
  setSettings({ titleMode: "action" });
  assert.equal(submit({ content: [{ kind: "text", text: "Edited config.ts." }], isError: false,
    details: { ...details, warning: "formatter unavailable" } }), "");
  row.retire();
});

test("an unrecognized tool keeps actual JSON output and bodyless failure explanations, not private details", () => {
  const { row, submit, inspect } = projectedCard("custom", {});
  const details = { debug: false, internalId: 382, warning: "background task" };
  for (const value of [details, [details], false, 0, null]) {
    assert.equal(submit({ content: [], isError: false, details: value }), "");
    assert.ok(inspect().includes(value && typeof value === "object" ? "internalId" : String(value)));
  }
  const text = JSON.stringify(details);
  assert.equal(submit({ content: [{ kind: "text", text }], isError: false, details }), text);
  assert.equal(submit({ content: [], isError: true, details: { ...details, error: { message: "Access denied" } } }), "Access denied");
  row.retire();
});

test("commands show output and failures without interpreting spare fields as output", () => {
  const { paint, body, row } = sessionSnapshot("exec_command");
  const details = { output: "done", debug: false, internalId: 382, warning: "unrelated", note: "chatter" };
  paint({ cmd: "run" }, true, { content: [], details, isError: false, structuredContent: { extra: ["omitted"] } });
  assert.equal(body().trim(), "done");
  assert.match(row.inspectionLines("result", 120).map(stripTerminalSequences).join("\n"), /chatter[\s\S]*omitted/);
  paint({ cmd: "run" }, true, { content: [], details: { stderr: "bad flag", exit_code: 1, debug: false }, isError: false });
  assert.match(body(), /bad flag/);
  assert.doesNotMatch(body(), /debug/);
  paint({ cmd: "run" }, true, { content: [{ kind: "text", text: "hello\n" }],
    details: { stdout: "hello", stderr: "bad flag" }, isError: false });
  assert.equal(body().match(/hello/g)?.length, 1);
  assert.match(body(), /hello.*bad flag/);
  paint({ cmd: "run" }, true, { content: [{ kind: "text", text: "part…\nwarn\n" }],
    details: { stdout: "part and hidden output", stderr: "warn", truncated: true }, isError: false });
  assert.doesNotMatch(body(), /hidden output/);
  assert.equal(body().match(/warn/g)?.length, 1);
  row.retire();
});

test("explicit result inspection preserves metadata without adding JSON or image bytes to ordinary cards", () => {
  const f = fixture();
  const result: SuppliedToolResult = { content: [{ kind: "text", text: "Supplied output" }, { kind: "image", data: "image-data-bytes", mimeType: "image/png" }],
    details: { metadataOnlyValue: 14 }, structuredContent: { type: "image", data: "image-data-bytes", note: "Image note" }, isError: false };
  f.row.parts.admitNested({ identity: "owner/child", arguments: f.args, complete: true, result });
  const inspection = f.row.inspectionLines("result", 100).map(stripTerminalSequences).join("\n");
  assert.ok(inspection.includes("Supplied output"));
  assert.ok(inspection.includes('"metadataOnlyValue": 14'));
  assert.ok(inspection.includes("Image note"));
  assert.ok(!inspection.includes("image-data-bytes"));
  assert.ok(!f.row.resultComponent.render(100).join("\n").includes("metadataOnlyValue"));
});

test("raw result inspection does not leak producer color into following UI", async () => {
  const f = fixture();
  f.row.parts.admitNested({ identity: "owner/child", arguments: f.args, complete: true,
    result: { content: [{ kind: "text", text: "\x1b[31mproducer output" }], isError: false } });
  const { Terminal } = createRequire(import.meta.url)("@xterm/headless");
  const terminal = new Terminal({ cols: 80, rows: 8, allowProposedApi: true });
  try {
    await new Promise<void>(resolve => terminal.write(f.row.inspectionLines("result", 80).join("\r\n") + "\r\nfooter", resolve));
    const cell = terminal.buffer.active.getLine(terminal.buffer.active.cursorY)?.getCell(0);
    assert.equal(cell?.getChars(), "f");
    assert.equal(cell?.isFgDefault(), true);
  } finally { terminal.dispose(); }
});

test("a cell repaints recorded activity independently of the output window", () => {
  const f = fixture();
  f.setSettings({ resultRows: 2 });
  const services = { ...f.services, compile: compileProjection };
  const args = { cell_id: "cell" };
  let colors = { success: 32 };
  const palette = { ...theme, get colors() { return colors; },
    bg: (_role: string, value: string) => `\x1b[48;2;80;90;100m${value}\x1b[49m`,
    fg: (role: string, value: string) => role === "success" ? `\x1b[${colors.success}m${value}\x1b[39m` : value } as unknown as Theme;
  const row = new ToolViewRow("wait", "test", context(args), palette, services, undefined);
  const source = { key: "session/wait/0", entryId: "wait", ordinal: 0, eligible: true, declaration: undefined,
    call: { type: "toolCall", id: "test", name: "wait", arguments: args }, resultEntryId: "saved" } as const;
  const child = { key: "child", parentKey: source.key, rootParentId: "test", id: "nested", name: "exec_command",
    settled: true, arguments: { cmd: "cat 한글.ts" }, declaration: { description: "Run shell commands",
      input: { kind: "json", schema: { type: "object", required: ["cmd"],
        properties: { cmd: { type: "string", description: "Shell command to execute" } } } } } } as const;
  const prepared = new CallPreparations(services).capture(source, () => ({
    isError: false, content: [{ kind: "text", text: "first\nsecond\nlast" }],
    details: { codeMode: true, cellId: "cell", status: "result", statusPrefix: false,
      traces: [{ nativeCallIds: ["nested"], name: "exec_command", status: "done", result: { details: { exit_code: 0 } } }] },
    recorded: { complete: true, calls: [child] },
  }));
  const frame = { kind: "attributed", invocation: { kind: "direct", source }, input: args, result: prepared.result,
    argsComplete: true, executionStarted: true, isPartial: false, isError: false, durationMs: undefined } as const;
  row.publish(frame, 0, prepared);
  const result = row.parts.result;
  const paint = () => result.render(80);
  const initial = paint();
  assert.match(initial[0]!, /\x1b\[32m.*Ran.*한글/);
  assert.deepEqual(paint(), initial);
  assert.ok(visibleWidth(result.render(7)[0]!) <= 7);
  assert.deepEqual(paint(), initial);

  colors = { success: 36 };
  assert.match(paint()[0]!, /\x1b\[36m/);
  f.setSettings({ commandPreview: false });
  assert.doesNotMatch(paint()[0]!, /한글/);
  f.setSettings({ titleMode: "tool" });
  const preview = paint();
  assert.match(preview[0]!, /exec_command/);

  f.setSettings({ backdrop: true });
  const inline = row.callComponent.render(80);
  assert.ok(inline.some(line => line.includes("\x1b[48;2;80;90;100m") && line.includes("exec_command")));
  clickControl(row, "call", "resultFull");
  f.setSettings({ backdrop: false });
  const full = paint();
  assert.match(full.join(" "), /exec_command.*first second last/);
  clickControl(row, "result-body", "resultFull");
  assert.deepEqual(paint(), preview);

  row.publish({ ...frame, result: { isError: true, content: [{ kind: "text", text: "failed" }] }, isError: true }, 1);
  assert.deepEqual(paint().map(stripTerminalSequences), ["failed"]);
});

test("streaming output renders without final metadata and replaces the previous snapshot", () => {
  const args = { command: "long-running-command" };
  const f = fixture();
  const ctx = { ...context(args), isPartial: true };
  const row = new ToolViewRow("execute", "stream", ctx, theme,
    { ...f.services, compile: compileProjection }, undefined);
  const source = { key: "session/entry/0", entryId: "entry", ordinal: 0, eligible: true,
    call: { type: "toolCall", id: "stream", name: "execute", arguments: args },
    resultEntryId: undefined, declaration: {
      description: "Execute a shell command.", input: { kind: "json", schema: {
        type: "object", required: ["command"], properties: {
          command: { type: "string", description: "Shell command to execute." },
          tty: { type: "boolean" },
        },
      } },
    } } as const;
  const plain = (lines: readonly string[]) => lines.map(stripTerminalSequences).join("\n");
  const publish = (result: SuppliedToolResult, isPartial: boolean) => row.publish({
    kind: "attributed", invocation: { kind: "direct", source }, input: args, result, argsComplete: true,
    executionStarted: true, isPartial, isError: false, durationMs: undefined,
  }, 0);

  publish({ content: [{ kind: "text", text: "first wave" }], isError: false }, true);
  assert.ok(plain(row.resultComponent.render(100)).includes("first wave"));
  assert.ok(plain(row.callComponent.render(100)).includes("Running"));

  publish({ content: [{ kind: "text", text: "second wave" }], isError: false }, true);
  const current = plain(row.resultComponent.render(100));
  assert.ok(current.includes("second wave"));
  assert.ok(!current.includes("first wave"), "the renderer must not concatenate superseded snapshots");

  publish({ content: [{ kind: "text", text: "final failure" }], details: { exit_code: 7 }, isError: false }, false);
  assert.ok(plain(row.callComponent.render(100)).includes("Run failed"));
  assert.ok(plain(row.resultComponent.render(100)).includes("final failure"));
  assert.ok(!plain(row.resultComponent.render(100)).includes("second wave"));
  row.retire();
});

test("an unreadable committed result never promotes an earlier partial payload", () => {
  const args = { command: "sample" };
  const ctx = { ...context(args), isPartial: true };
  const row = new ToolViewRow("execute", "call", ctx, theme, fixture().services, undefined);
  const source = { key: "session/entry/0", entryId: "entry", ordinal: 0, eligible: true, declaration: undefined,
    call: { type: "toolCall", id: "call", name: "execute", arguments: args }, resultEntryId: undefined } as const;
  const previous = { kind: "attributed", invocation: { kind: "direct", source }, input: args,
    result: { content: [{ kind: "text", text: "partial payload" }], isError: false },
    argsComplete: true, executionStarted: true, isPartial: true, isError: false, durationMs: undefined } as const;
  row.publish(previous, 0);
  assert.ok(row.resultComponent.render(80).some(line => line.includes("partial payload")));

  row.publish({ ...previous, isPartial: false, result: undefined }, 1);
  assert.ok(!row.resultComponent.render(80).some(line => line.includes("partial payload")));
});

test("a returned persistent process is not titled as exited when its exit code is absent", () => {
  const args = { cmd: "node interactive.js", tty: true };
  const f = fixture();
  const row = new ToolViewRow("execute", "persistent", context(args), theme,
    { ...f.services, compile: compileProjection }, undefined);
  const snapshot = { identity: "owner/persistent", arguments: args, complete: true, declaration: {
    description: "Run shell commands; may return session_id", input: { kind: "json" as const, schema: {
      type: "object", required: ["cmd"], properties: {
        cmd: { type: "string", description: "Shell command; do not quote the entire command" },
        tty: { type: "boolean", description: "Keep stdin open for input or interruption" },
      },
    } },
  } };
  row.parts.admitNested({ ...snapshot, result: { isError: false,
    content: [{ kind: "text", text: "Session 41 still running.\nOutput:\nready for input\n" }],
    details: { output: "ready for input\n", session_id: 41 },
  } });
  const active = row.callComponent.render(100).map(stripTerminalSequences).join("\n");
  assert.ok(active.includes("Started"));
  assert.ok(!active.includes("✓"), "a completed tool invocation did not establish process exit");
  assert.ok(row.resultComponent.render(100).map(stripTerminalSequences).join("\n").includes("ready for input"));

  row.parts.admitNested({ ...snapshot, result: { isError: false,
    content: [{ kind: "text", text: "done" }], details: { output: "done", session_id: 41, exit_code: 0 },
  } });
  const exited = row.callComponent.render(100).map(stripTerminalSequences).join("\n");
  assert.ok(exited.includes("✓ Ran"));
  assert.ok(!exited.includes("Started"));
  row.retire();
});

test("a search advisory does not prevent structured rows from rendering alongside its original text", () => {
  const args = { pattern: "export", path: "schema.ts" };
  const f = fixture();
  const row = new ToolViewRow("search", "mixed-search", context(args), theme,
    { ...f.services, compile: compileProjection }, undefined);
  row.parts.admitNested({ identity: "owner/search", arguments: args, complete: true, declaration: {
    description: "Search file contents.", input: { kind: "json", schema: {
      type: "object", required: ["pattern"], properties: {
        pattern: { type: "string", description: "Search pattern (literal text or regex)." },
        path: { type: "string", description: "Path constraint on repository paths." },
        caseSensitive: { type: "boolean", description: "Force case-sensitive matching." },
      },
    } },
  }, result: { isError: false, details: { matchLimitReached: 4 }, content: [{ kind: "text", text:
    "schema.ts:3:export type Schema = JsonObject;\nschema.ts-4-\n\n[4 matches limit reached. Use limit=8 for more, or refine pattern]",
  }] } });
  const lines = row.resultComponent.render(120).map(stripTerminalSequences);
  assert.ok(lines.includes("schema.ts"));
  assert.ok(lines.some(line => line.startsWith("› 3 export type Schema")));
  assert.ok(lines.includes("Result limit reached."));
  assert.ok(row.inspectionLines("result", 200).map(stripTerminalSequences).join("\n").includes("4 matches limit reached"));
  assert.ok(!lines.some(line => line.includes("schema.ts:3:")));
  f.setSettings({ lineNumbers: false });
  assert.ok(row.resultComponent.render(120).map(stripTerminalSequences).includes("› export type Schema = JsonObject;"));
  row.retire();
});

test("one-row argument previews bound long strings and do not mutate the full input", () => {
  const input = { code: "x".repeat(2_000_000), other: [false, null] };
  const preview = previewJson(input, 160);
  assert.equal(preview.clipped, true);
  assert.ok(preview.text.length <= 161);
  assert.equal(input.code.length, 2_000_000);
  assert.deepEqual(previewJson({ value: "actual" }, 100), { text: '{"value":"actual"}', clipped: false });
});

test("reported zero-based positions display one-based coordinates without changing column units", () => {
  assert.equal(locationText({ target: { kind: "file", path: "source.ts" }, line: 0, indexBase: 0, character: 2, characterUnit: "utf16" }),
    "source.ts:1:3 (UTF-16 column)");
  assert.equal(locationText({ target: { kind: "uri", uri: "custom:source" }, line: 4, indexBase: 1, characterUnit: "unreported" }), "custom:source:4");
});

test("Native uses owner arguments in both positions and retains delegate-owned previous components", () => {
  const received: unknown[] = [];
  const previous = { render: () => ["native"], invalidate() {} };
  const native: ToolRenderers = { renderShell: "self", renderCall: (args, _theme, context) => {
    received.push({ args, contextArgs: context.args, previous: context.lastComponent });
    return previous;
  } };
  const f = fixture({ kind: "change.patch", text: "patch", format: "codex" }, native);
  f.setSettings({ diffMode: "native" });
  f.row.parts.admitNested({ identity: "owner/child", arguments: { input: "SAFE" }, complete: true });
  f.row.callComponent.render(80);
  f.row.parts.admitNested({ identity: "owner/child", arguments: { input: "SAFE2" }, complete: true });
  f.row.callComponent.render(80);
  assert.deepEqual(received, [
    { args: { input: "SAFE" }, contextArgs: { input: "SAFE" }, previous: undefined },
    { args: { input: "SAFE2" }, contextArgs: { input: "SAFE2" }, previous },
  ]);
  assert.deepEqual(f.ctx.args, f.args);
});

test("Native reads only the active frame and cannot reuse a withdrawn delegate", () => {
  const calls: { args: unknown; context: RenderContext }[] = [];
  const results: { partial: boolean; context: RenderContext }[] = [];
  let clicks = 0;
  const native: ToolRenderers = {
    renderShell: "self",
    renderCall(args, _theme, ctx) {
      calls.push({ args, context: ctx });
      return { render: () => ["native call"], invalidate() {}, handleMouse() { clicks++; return { handled: true }; } };
    },
    renderResult(value, options, _theme, ctx) {
      if (value.details && typeof value.details === "object") Object.assign(value.details, { note: "native" });
      results.push({ partial: options.isPartial, context: ctx });
      return { render: () => ["native body"], invalidate() {} };
    },
  };
  const f = fixture({ kind: "change.patch", text: "patch", format: "codex" }, native);
  f.setSettings({ diffMode: "native" });
  const { row } = f;
  const before = row.callComponent.render(80);
  const y = before.indexOf("native call");
  assert.ok(y >= 0);
  const click: TuiMouseEvent = { type: "click", button: "left", x: 0, y, screenX: 0, screenY: y,
    width: 80, height: before.length, shift: false, ctrl: false, alt: false };
  row.callComponent.handleMouse(click);
  assert.equal(clicks, 1);
  const first = calls[0]!.context;
  assert.equal(first.isPartial, true);
  assert.equal(first.durationMs, undefined);
  assert.notEqual(first.state, f.ctx.state);

  const snapshot = { identity: "owner/child", arguments: null, complete: true,
    result: { content: [], isError: true, durationMs: 0, details: { note: "original" } } };
  row.parts.admitNested(snapshot);
  row.callComponent.render(80);
  row.resultComponent.render(80);
  assert.equal(snapshot.result.details.note, "original");
  assert.equal(calls[1]!.args, null);
  assert.ok(calls[1]!.context.lastComponent);
  for (const ctx of [calls[1]!.context, results[0]!.context]) {
    assert.equal(ctx.args, null);
    assert.equal(ctx.isError, true);
    assert.equal(ctx.argsComplete, true);
    assert.equal(ctx.isPartial, false);
    assert.equal(ctx.durationMs, 0);
    assert.equal(ctx.state, first.state);
  }
  assert.equal(results[0]!.partial, false);
  row.parts.withdraw();
  row.parts.admitNested(snapshot);
  const count = f.counts.invalidations;
  first.invalidate();
  assert.equal(f.counts.invalidations, count);
  assert.equal(row.callComponent.handleMouse(click), undefined);
  assert.equal(clicks, 1);
  row.callComponent.render(80);
  row.resultComponent.render(80);
  assert.notEqual(calls[2]!.context.state, first.state);
  assert.equal(calls[2]!.context.lastComponent, undefined);
  assert.equal(results[1]!.context.lastComponent, undefined);
});

test("omitting a snapshot result revokes its Native component and shared data", () => {
  const native: ToolRenderers = {
    renderShell: "self",
    renderCall(_args, _theme, ctx) {
      return { render: () => [String(ctx.state.body ?? "request")], invalidate() {} };
    },
    renderResult(value, _options, _theme, ctx) {
      const first = value.content[0];
      const text = first?.type === "text" ? first.text : "";
      ctx.state.body = text;
      return ctx.lastComponent ?? { render: () => [text], invalidate() {} };
    },
  };
  const { row, args, setSettings } = fixture({ kind: "change.patch", text: "patch", format: "codex" }, native);
  setSettings({ diffMode: "native" });
  const snapshot = { identity: "owner/child", arguments: args, complete: true };
  const supply = (text: string) => row.parts.admitNested({ ...snapshot,
    result: { content: [{ kind: "text", text }], isError: false } });
  supply("previous");
  assert.deepEqual(row.resultComponent.render(80), ["previous"]);
  row.parts.admitNested(snapshot);
  assert.deepEqual(row.callComponent.render(80), ["request"]);
  assert.deepEqual(row.resultComponent.render(80), []);
  supply("replacement");
  assert.deepEqual(row.resultComponent.render(80), ["replacement"]);
});

test("host invalidation refreshes retained Native components and isolates a failed delegate", () => {
  let generation = 1;
  let calls = 0;
  const native: ToolRenderers = {
    renderShell: "self",
    renderCall: (_args, _theme, ctx) => {
      if (ctx.lastComponent) return ctx.lastComponent;
      calls++;
      let paint = generation;
      return { render: () => ["call " + paint], invalidate() { paint = generation; ctx.invalidate(); } };
    },
    renderResult: (_result, _options, _theme, ctx) => {
      const text = "result " + generation;
      return ctx.lastComponent ?? { render: () => [text], invalidate() { throw new Error("unavailable"); } };
    },
  };
  const { row, args, ctx, setSettings } = fixture({ kind: "change.patch", text: "patch", format: "codex" }, native);
  setSettings({ diffMode: "native" });
  row.parts.admitNested({ identity: "owner/child", arguments: args, complete: true, result: { content: [], isError: false } });
  ctx.invalidate = () => row.callComponent.invalidate();
  const draw = () => [...row.callComponent.render(80), ...row.resultComponent.render(80)];
  try {
    assert.deepEqual(draw(), ["call 1", "result 1"]);
    generation++;
    row.parts.header.invalidate();
    generation++;
    row.parts.result.invalidate();
    assert.deepEqual(draw(), ["call 3", "result 3"]);
    assert.equal(calls, 1);

    row.parts.withdraw();
    generation++;
    row.parts.header.invalidate();
    assert.deepEqual(draw(), []);
    row.parts.admitNested({ identity: "owner/child", arguments: args, complete: true, result: { content: [], isError: false } });
    assert.deepEqual(draw(), ["call 4", "result 4"]);
  } finally { row.retire(); }
});

test("outline cards show symbols while result inspection retains the complete supplied data", () => {
  const f = fixture();
  const args = { paths: ["src"] };
  const row = new ToolViewRow("outline", "outline-call", context(args), theme,
    { ...f.services, compile: compileProjection }, undefined);
  const text = JSON.stringify({ outline: [{ path: "src/a.ts", items: [{ name: "run", symbolType: "function" }] }] }) + "\nsource footer";
  row.parts.admitNested({ identity: "owner/outline", arguments: args, complete: true, declaration: {
    description: "Inspect source structure.", input: { kind: "json", schema: {
      type: "object", required: ["paths"], properties: {
        paths: { type: "array", items: { type: "string" }, description: "Files or directories to outline." },
        lang: { type: "string", enum: ["typescript"] },
      },
    } },
  }, result: { content: [{ kind: "text", text }], details: { syntaxOnly: true, other: "retained detail" }, isError: false } });

  const visible = row.resultComponent.render(120).map(stripTerminalSequences).join("\n");
  assert.match(visible, /src\/a\.ts[\s\S]*function run[\s\S]*source footer/);
  assert.ok(!visible.includes('"symbolType"'));
  const inspection = row.inspectionLines("result", 1000).map(stripTerminalSequences).join("\n");
  assert.ok(inspection.includes(text));
  assert.ok(inspection.includes("retained detail"));
  row.retire();
});

test("module reports display symbols and graph availability without discarding the original result", () => {
  const f = fixture();
  const args = { path: "src/a.ts" };
  const row = new ToolViewRow("report", "report-call", context(args), theme,
    { ...f.services, compile: compileProjection }, undefined);
  const text = JSON.stringify({ available: true, staleness: "fresh", path: "src/a.ts",
    api: [{ name: "run", kind: "function", startLine: 3, endLine: 5, signature: "()" }],
    callGraph: { available: false, reason: "stale" } });
  row.parts.admitNested({ identity: "owner/report", arguments: args, complete: true, declaration: {
    description: "Inspect a module.", input: { kind: "json", schema: {
      type: "object", required: ["path"], properties: {
        path: { type: "string", description: "Source file, e.g. src/a.ts." },
        maxRefsPerSymbol: { type: "number", description: "Cap on who-uses-this entries per symbol." },
      },
    } },
  }, result: { content: [{ kind: "text", text }], isError: false } });

  const visible = row.resultComponent.render(120).map(stripTerminalSequences).join("\n");
  assert.match(visible, /src\/a\.ts[\s\S]*L3–5 function run\(\)[\s\S]*Call graph unavailable: stale/);
  assert.doesNotMatch(visible, /callGraph|available: false|staleness/);
  assert.ok(row.inspectionLines("result", 1000).map(stripTerminalSequences).join("\n").includes(text));
  row.retire();
});

test("navigation cards group reported locations and retain the original producer result", () => {
  const f = fixture();
  const args = { operation: "references", path: "/workspace/a.ts", line: 3 };
  const row = new ToolViewRow("navigation", "navigation-call", context(args), theme,
    { ...f.services, compile: compileProjection }, undefined);
  const uri = "file:///workspace/a.ts";
  const raw = (line: number) => ({ uri, range: { start: { line, character: 2 }, end: { line, character: 5 } } });
  const reported = (line: number) => ({ uri, filePath: "/workspace/a.ts", range: {
    start: { line: line + 1, character: 3 }, end: { line: line + 1, character: 6 },
  } });
  const text = JSON.stringify({ operation: "references", ok: true, status: "success", resultCount: 2,
    result: [raw(2), raw(5)], locations: [reported(2), reported(5)] });
  row.parts.admitNested({ identity: "owner/navigation", arguments: args, complete: true, declaration: {
    description: "Navigate code.", input: { kind: "json", schema: { type: "object", required: ["operation"], properties: {
      operation: { type: "string", description: "LSP operation to perform." },
      path: { type: "string", description: "Target file path." },
      line: { type: "number", description: "1-based line number." },
    } } },
  }, result: { content: [{ kind: "text", text }], isError: false } });

  const visible = row.resultComponent.render(120).map(stripTerminalSequences).join("\n");
  assert.match(visible, /\/workspace\/a\.ts[\s\S]*L3:3–3:6[\s\S]*L6:3–6:6/);
  assert.equal(visible.split("/workspace/a.ts").length - 1, 1);
  assert.ok(row.inspectionLines("result", 1000).map(stripTerminalSequences).join("\n").includes(text));
  row.retire();
});

test("located edits display the supplied anchor and unknown before content as an Edit", () => {
  const f = fixture();
  f.setSettings({ horizontalRules: "none", resultRows: null, diffMode: "unified" });
  const args = { path: "src/math.ts", edits: [{ op: "replace", pos: "9#KT", lines: ["console.log('hello');"] }] };
  const row = new ToolViewRow("edit", "located-edit", context(args), theme,
    { ...f.services, compile: compileProjection, compare: buildDiffPresentation, renderDiff: renderToolDiff }, undefined);
  const declaration = { description: "Edit anchored lines", input: { kind: "json" as const, schema: {
    type: "object", required: ["path", "edits"], properties: { path: { type: "string" }, edits: { type: "array", items: {
      anyOf: [{ type: "object", required: ["op", "pos", "lines"], properties: {
        op: { type: "string", enum: ["replace"] }, pos: { type: "string", description: "Start anchor" },
        lines: { type: "array", items: { type: "string" } },
      } }],
    } } },
  } } };
  row.parts.admitNested({ identity: "owner/located", arguments: args, complete: true, declaration });
  const body = [...row.callComponent.render(120), ...row.resultComponent.render(120)].map(stripTerminalSequences).join("\n");
  assert.match(body, /(?:Updating|Updated).*src\/math\.ts/);
  assert.match(body, /9#KT\s+-\s+…[\s\S]*9\s+\+\s+console\.log\('hello'\);/);
  assert.equal(body.split("9#KT").length - 1, 1);
  row.parts.admitNested({ identity: "owner/located", arguments: args, complete: true, declaration,
    result: { isError: true, content: [{ kind: "text", text: "stale anchor" }] } });
  assert.ok(row.resultComponent.render(120).map(stripTerminalSequences).join("\n").includes("stale anchor"));
  assert.ok(row.inspectionLines("arguments", 500).map(stripTerminalSequences).join("\n").includes("9#KT"));
  row.retire();
});

test("ranked search cards present result facts and keep the original result inspectable", () => {
  const f = fixture();
  const args = { query: "add" };
  const row = new ToolViewRow("symbol_search", "symbol-search-call", context(args), theme,
    { ...f.services, compile: compileProjection }, undefined);
  const payload = { available: true, query: "add", coverage: { files: 4, truncated: false }, results: [
    { file: "src/app.ts", score: 1.089231283737057, hits: 2, startLine: 3, endLine: 5, annotations: { fanIn: 1 } },
  ] };
  const text = `Top 1 file(s) for "add":\n  1. src/app.ts (score 1.09, 2 hit(s), line 3)\nIndex covers 4 files.\n\n${JSON.stringify(payload)}`;
  row.parts.admitNested({ identity: "owner/search", arguments: args, complete: true, declaration: {
    description: "Find files by identifier.", input: { kind: "json", schema: { type: "object", required: ["query"], properties: {
      query: { type: "string", description: "Identifier-ish query" },
      lang: { type: "string", description: "Restrict hits to one language" },
      paths: { type: "array", items: { type: "string" } },
    } } },
  }, result: { content: [{ kind: "text", text }], isError: false,
    details: { available: true, query: "add", count: 1, coverage: payload.coverage } } });

  const visible = row.resultComponent.render(120).map(stripTerminalSequences).join("\n");
  assert.match(visible, /src\/app\.ts.*L3–5.*2 hit\(s\).*score 1\.09/);
  assert.ok(!visible.includes("1.089231283737057"));
  assert.match(visible, /Index covers 4 files/);
  assert.ok(!visible.includes(JSON.stringify(payload)));
  assert.ok(row.inspectionLines("result", 1000).map(stripTerminalSequences).join("\n").includes(text));
  row.parts.admitNested({ identity: "owner/search", arguments: args, complete: true,
    result: { content: [{ kind: "text", text: "Index is still building" }], isError: true } });
  const updated = row.resultComponent.render(120).map(stripTerminalSequences).join("\n");
  assert.ok(updated.includes("Index is still building"));
  assert.ok(!updated.includes("src/app.ts"));
  row.retire();
});

test("grouped search results retain pagination without inserting a blank line before locations", () => {
  const f = fixture();
  const args = { lang: "typescript", pattern: "call($X)", paths: ["src"] };
  const row = new ToolViewRow("search", "search-call", context(args), theme,
    { ...f.services, compile: compileProjection }, undefined);
  const text = "1 file, 1 match:\nsrc/a.ts (1): L4:2\n\n(Use skip=1 for the next page.)";
  row.parts.admitNested({ identity: "owner/search", arguments: args, complete: true, declaration: {
    description: "Search source syntax.", input: { kind: "json", schema: { type: "object", properties: {
      lang: { type: "string", enum: ["typescript"] }, pattern: { type: "string", description: "AST pattern." },
      validateOnly: { type: "boolean" }, paths: { type: "array", items: { type: "string" } },
    } } },
  }, result: { content: [{ kind: "text", text }], isError: false,
    details: { groupByFile: true, matchCount: 1, hasMore: true, matchLocations: [{ file: "src/a.ts", line: 4 }] } } });

  const visible = row.resultComponent.render(120).map(stripTerminalSequences).join("\n");
  assert.match(visible, /1 file, 1 match:\nsrc\/a\.ts[^\n]*\n  L4:2\n\n\(Use skip=1 for the next page\.\)/);
  assert.ok(row.inspectionLines("result", 1000).map(stripTerminalSequences).join("\n").includes(text));
  row.retire();
});

test("structural rewrites show request templates without asserting that files changed", () => {
  const request: RequestView = { kind: "change.structural", language: "typescript", pattern: "console.log($MSG)",
    rewrite: "console.info($MSG)", paths: ["src/a.ts"], constraints: {}, intent: "apply" };
  const f = fixture(request);
  f.row.parts.admitNested({ identity: "owner/child", arguments: f.args, complete: true,
    result: { content: [{ kind: "text", text: "[NOT APPLIED] No matches found." }], details: { applied: true, matchCount: 0 }, isError: false } });
  const call = f.row.callComponent.render(120).map(stripTerminalSequences).join("\n");
  const result = f.row.resultComponent.render(120).map(stripTerminalSequences).join("\n");
  assert.match(call, /Processed rewrite src\/a\.ts[\s\S]*Pattern[\s\S]*console\.log\(\$MSG\)[\s\S]*Replacement template[\s\S]*console\.info\(\$MSG\)/);
  assert.ok(!call.includes("Rewrote code"));
  assert.equal(result.split("\n")[0], "");
  assert.ok(result.includes("[NOT APPLIED] No matches found."));
  assert.ok(f.row.inspectionLines("result", 1000).map(stripTerminalSequences).join("\n").includes("matchCount"));
  const preview: RequestView = { ...request, intent: "preview" };
  const title = titleFacts("tool", preview, undefined, true, true, false, false, true);
  assert.equal(title.label, "Previewed changes");
  assert.equal(title.target, "src/a.ts");
  f.row.retire();
});

test("structural search presents its selector and scope without treating it as file content", () => {
  const request: RequestView = { kind: "search.ast", language: "typescript", selector: { kind: "structural",
    pattern: "call($X)", constraints: { nodeKind: "call_expression", contains: { relation: "child", kind: "identifier" } } },
    paths: ["src", "test"] };
  const f = fixture(request);
  const call = f.row.callComponent.render(120).map(stripTerminalSequences).join("\n");
  assert.match(call, /Pattern[\s\S]*call\(\$X\)[\s\S]*Constraints[\s\S]*nodeKind:[\s\S]*call_expression[\s\S]*child[\s\S]*identifier[\s\S]*Paths: src, test/);
  f.row.retire();
});

test("hover cards display reported code and location while preserving the original result", () => {
  const f = fixture();
  const args = { operation: "hover", path: "/workspace/a.ts", line: 3 };
  const row = new ToolViewRow("hover", "hover-call", context(args), theme,
    { ...f.services, compile: compileProjection }, undefined);
  const text = JSON.stringify({ operation: "hover", ok: true, status: "success", filePath: "/workspace/a.ts", resultCount: 1,
    result: { contents: { kind: "markdown", value: "\n```typescript\nfunction add(a: number): number\n```\n" },
      range: { start: { line: 2, character: 4 }, end: { line: 2, character: 7 } } } });
  row.parts.admitNested({ identity: "owner/hover", arguments: args, complete: true, declaration: {
    description: "Navigate code.", input: { kind: "json", schema: { type: "object", properties: {
      operation: { type: "string", description: "LSP operation to perform." },
      path: { type: "string", description: "Target file path." }, line: { type: "number" },
    } } },
  }, result: { content: [{ kind: "text", text }], isError: false } });

  const visible = row.resultComponent.render(120).map(stripTerminalSequences).join("\n");
  assert.match(visible, /function add\(a: number\): number[\s\S]*\/workspace\/a\.ts[\s\S]*L3:5–3:8/);
  assert.ok(!visible.includes("```"));
  assert.ok(!visible.includes('"contents"'));
  assert.ok(row.inspectionLines("result", 1000).map(stripTerminalSequences).join("\n").includes(text));
  row.retire();
});

test("reported edit keeps its diff and warnings without the model-facing anchor list", () => {
  const f = fixture();
  f.setSettings({ horizontalRules: "none", resultRows: null, diffMode: "split" });
  const args = { path: "src/math.ts", edits: [{ op: "replace", pos: "3#WB", lines: ["new"] }] };
  const declaration = { description: "Edit anchored lines", input: { kind: "json" as const, schema: {
    type: "object", required: ["path", "edits"], properties: { path: { type: "string" }, edits: { type: "array", items: {
      anyOf: [{ type: "object", required: ["op", "pos", "lines"], properties: {
        op: { type: "string", enum: ["replace"] }, pos: { type: "string", description: "Start anchor" },
        lines: { type: "array", items: { type: "string" } },
      } }],
    } } },
  } } };
  const original = "--- Anchors 1-4 ---\n1#WY:before\n2#HJ:\n3#MP:new\n4#HQ:after\n\nWarnings:\nchanged elsewhere";
  const result: SuppliedToolResult = { content: [{ kind: "text", text: original }], isError: false,
    details: { classification: "applied", diff: "  1#WY:before\n  2#HJ:\n- 3    old\n+ 3#MP:new\n  4#HQ:after" } };
  const row = new ToolViewRow("edit", "anchor-output", context(args), theme,
    { ...f.services, compile: compileProjection, compare: buildDiffPresentation, renderDiff: renderToolDiff }, undefined);
  row.parts.admitNested({ identity: "owner/anchor", arguments: args, complete: true, declaration, result });

  for (const [settings, divider] of [
    [{ diffMode: "split", diffContext: 3, lineNumbers: true }, "│"],
    [{ diffSplitDivider: "ascii" }, "|"],
    [{ diffSplitDivider: "band" }, undefined],
    [{ diffSplitDivider: "line" }, "│"],
    [{ diffMode: "unified", diffContext: 0, lineNumbers: false }, undefined],
  ] as const) {
    f.setSettings(settings);
    const displayed = [...row.callComponent.render(120), ...row.resultComponent.render(120)].map(stripTerminalSequences).join("\n");
    const inspected = row.inspectionLines("source", 120).map(stripTerminalSequences).join("\n");
    for (const output of [displayed, inspected]) {
      assert.equal(output.includes("│"), divider === "│");
      assert.equal(output.includes("|"), divider === "|");
    }
    assert.ok(displayed.includes("old") && displayed.includes("new"));
    assert.ok(displayed.includes("Warnings:") && displayed.includes("changed elsewhere"));
    assert.ok(!displayed.includes("--- Anchors 1-4 ---"));
  }
  assert.ok(row.inspectionLines("result", 1000).map(stripTerminalSequences).join("\n").includes(original));
  row.retire();
});

test("transfer requests show anchor intent and retain genuine failure output", () => {
  const f = fixture();
  f.setSettings({ horizontalRules: "none", resultRows: null, diffMode: "unified" });
  const args = { path: "example.ts", source_from: "abcde", source_to: "fghij", anchor: "klmno", direction: "after" };
  const declaration = { description: "Duplicate a range of lines at another anchor.", input: { kind: "json" as const, schema: {
    type: "object", required: ["source_from", "source_to", "anchor", "direction"], properties: { path: { type: "string" },
      source_from: { type: "string", description: "5-char anchor of the FIRST source line." },
      source_to: { type: "string", description: "5-char anchor of the LAST source line." },
      anchor: { type: "string", description: "5-char anchor of the destination line" },
      direction: { type: "string", description: "after places the block below the anchor line, before above it" },
    },
  } } };
  const row = new ToolViewRow("copy", "transfer", context(args), theme,
    { ...f.services, compile: compileProjection, compare: buildDiffPresentation, renderDiff: renderToolDiff }, undefined);
  row.parts.admitNested({ identity: "owner/transfer", arguments: args, complete: true, declaration });
  const preview = row.callComponent.render(120).map(stripTerminalSequences).join("\n");
  assert.match(preview, /Copy abcde–fghij → after klmno · supplied path example\.ts/);
  assert.ok(!preview.includes("+ copied content"));
  const result: SuppliedToolResult = { content: [{ kind: "text", text: "Source anchor no longer valid" }], isError: true };
  row.parts.admitNested({ identity: "owner/transfer", arguments: args, complete: true, declaration, result });
  assert.ok(row.resultComponent.render(120).map(stripTerminalSequences).join("\n").includes("Source anchor no longer valid"));
  assert.ok(row.inspectionLines("arguments", 500).map(stripTerminalSequences).join("\n").includes("abcde"));
  assert.ok(row.inspectionLines("result", 500).map(stripTerminalSequences).join("\n").includes("Source anchor no longer valid"));
  row.retire();
});

test("recognized settled edit receipts are hidden but qualified summaries and uncertain outcomes remain", () => {
  const f = fixture();
  f.setSettings({ horizontalRules: "none", resultRows: null, diffMode: "unified" });
  const args = { path: "src/app.ts", edits: [{ set_line: { anchor: "1:abc", new_text: "new" } }] };
  const declaration = { description: "Edit anchored lines", input: { kind: "json" as const, schema: {
    type: "object", required: ["path"], properties: { path: { type: "string" }, edits: { type: "array", items: { anyOf: [
      { type: "object", properties: { set_line: { type: "object", properties: {
        anchor: { type: "string", description: "Fresh LINE:HASH anchor" }, new_text: { type: "string" },
      } } } },
    ] } } },
  } } };
  const text = "[Context hygiene] earlier read is stale\n\n---\nEdited src/app.ts (1 change, +1 -0 line)\n\nWarnings:\nretained warning";
  const numbered = " 1 old\n+2 new";
  const patch = "Index: src/app.ts\n==========\n--- src/app.ts\n+++ src/app.ts\n@@ -1 +1,2 @@\n old\n+new\n";
  const details = { diff: numbered, patch, diffData: { version: 1, entries: [], stats: { added: 1, removed: 0 } },
    ptcValue: { ok: true, tool: "edit", summary: "Updated src/app.ts", diff: numbered }, contextHygiene: { schemaVersion: 1, classification: "mutation" } };
  const result: SuppliedToolResult = { content: [{ kind: "text", text }], details, isError: false };
  const row = new ToolViewRow("edit", "receipt", context(args), theme,
    { ...f.services, compile: compileProjection, compare: buildDiffPresentation, renderDiff: renderToolDiff }, undefined);
  row.parts.admitNested({ identity: "owner/receipt", arguments: args, complete: true, declaration, result });

  const call = row.callComponent.render(120).map(stripTerminalSequences).join("\n");
  const body = row.resultComponent.render(120).map(stripTerminalSequences).join("\n");
  assert.ok(call.includes("new") && call.includes("old"));
  assert.ok(body.includes("[Context hygiene] earlier read is stale") && body.includes("retained warning"));
  assert.ok(!body.includes("Edited src/app.ts") && !body.includes("---"));
  assert.ok(row.inspectionLines("result", 1000).map(stripTerminalSequences).join("\n").includes(text));
  assert.ok(!row.parts.result.render(120).map(stripTerminalSequences).join("\n").includes("Edited src/app.ts"));

  const qualified = { ...result, content: [{ kind: "text" as const, text: text.replace("(1 change, +1 -0 line)", "(1 change, +1 -0 line) [semantic: moved]") }] };
  row.parts.admitNested({ identity: "owner/receipt", arguments: args, complete: true, declaration, result: qualified });
  assert.ok(row.resultComponent.render(120).map(stripTerminalSequences).join("\n").includes("[semantic: moved]"));
  const retained: SuppliedToolResult[] = [
    { ...result, isError: true },
    { ...result, details: { ...details, truncated: true } },
    { ...result, details: { ...details, ptcValue: { ...details.ptcValue, summary: "Updated another.ts" } } },
    { ...result, details: { ...details, diffData: { ...details.diffData, stats: { added: 2, removed: 0 } } } },
    { ...result, content: [{ kind: "text", text: text.replace("+1 -0 line)", "+2 -0 lines)") }], details: { ...details, diffData: { ...details.diffData, stats: { added: 2, removed: 0 } } } },
    { ...result, details: { ...details, patch: "not a patch", diff: "not a diff", ptcValue: { ...details.ptcValue, diff: "not a diff" } } },
  ];
  for (const uncertain of retained) {
    row.parts.admitNested({ identity: "owner/receipt", arguments: args, complete: true, declaration, result: uncertain });
    assert.ok(row.resultComponent.render(120).map(stripTerminalSequences).join("\n").includes("Edited src/app.ts"));
    assert.ok(row.resultComponent.render(120).map(stripTerminalSequences).join("\n").includes("retained warning"));
  }

  row.retire();
});

test("inline Native settlement keeps both interactive regions but expires old publications", () => {
  for (const wrapped of [false, true]) {
    const f = fixture({ kind: "change.patch", text: "requested", format: "codex" });
    f.setSettings({ diffMode: "native", horizontalRules: "both" });
    const contexts: RenderContext[] = [];
    const clicks: string[] = [];
    function slot(name: string, ctx: RenderContext) {
      contexts.push(ctx);
      return { render: () => [name], invalidate() {},
        handleMouse(event: TuiMouseEvent) {
          clicks.push([name, event.x, event.y, event.height].join(":"));
          return { handled: true };
        } };
    }
    const row = new ToolViewRow("patch", "test", f.ctx, theme, f.services, {
      ...(wrapped ? {} : { renderShell: "self" as const }),
      renderCall: (_args, _theme, ctx) => slot("native-call", ctx),
      renderResult: (_result, _options, _theme, ctx) => slot("native-result", ctx),
    });
    const call = row.callComponent;
    const source = { key: "session/entry/0", entryId: "entry", ordinal: 0, eligible: true, declaration: undefined,
      call: { type: "toolCall", id: "test", name: "patch", arguments: f.args }, resultEntryId: "saved" } as const;
    const initial = { kind: "attributed", invocation: { kind: "direct", source }, input: f.args, result: undefined,
      argsComplete: true, executionStarted: true, isPartial: true, isError: false, durationMs: undefined } as const;
    row.publish(initial, 0);
    call.render(80);
    const original = contexts[0]!;
    row.publish({ kind: "hidden" }, 0, undefined, true);
    call.invalidate();
    assert.deepEqual(call.render(80), []);

    const prepared = new CallPreparations(f.services).capture(source, () => ({ content: [], isError: false, durationMs: 0 }));
    const final = { ...initial, result: prepared.result, durationMs: 0, isPartial: false };
    row.publish(final, 0, prepared);
    for (const width of [80, 55]) {
      const lines = call.render(width).map(stripTerminalSequences);
      assert.ok(lines.some(line => line.includes("native-result")));
      const x = wrapped ? 1 : 0;
      for (const y of lines.keys()) {
        for (const column of [x, width, ...(wrapped ? [0] : [])]) {
          call.handleMouse({ type: "click", button: "left", x: column, y, screenX: column, screenY: y,
            width, height: lines.length, shift: false, ctrl: false, alt: false });
        }
      }
      assert.deepEqual(clicks.splice(0), ["native-call:0:0:1", "native-result:0:0:1"]);
    }
    const count = f.counts.invalidations;
    original.invalidate();
    assert.equal(f.counts.invalidations, count);
    assert.ok(contexts[1]!.lastComponent);
    assert.equal(contexts[1]!.state, original.state);
    assert.equal(contexts[2]!.state, original.state);
    assert.equal(contexts[2]!.durationMs, 0);
    row.publish({ ...final, durationMs: 1 }, 0, prepared);
    call.render(80);
    assert.ok(contexts.at(-1)!.lastComponent);
    row.publish(initial, 1);
    call.render(80);
    assert.notEqual(contexts.at(-1)!.state, original.state);
    assert.equal(contexts.at(-1)!.lastComponent, undefined);
  }
});

test("a source preview and its promoted layout belong to one placement and publication", () => {
  initTheme("dark", false);
  const f = fixture({ kind: "source.lines", path: "a.ts" });
  f.setSettings({ resultRows: 4, lineNumbers: true });
  const services: RowServices = { ...f.services, compile: () => ({
    request: () => ({ kind: "source.lines", path: "a.ts" }),
    result: result => {
      const first = result.content[0];
      assert.ok(first?.kind === "text");
      return { parts: [{ kind: "source", path: "a.ts", source: { text: first.text, firstLine1: 1 } }] };
    },
  }) };
  const body = (name: string): SuppliedToolResult => ({ isError: false, content: [
    { kind: "text", text: Array.from({ length: 64 }, (_, i) => `const ${name}${i} = ${i};`).join("\n") },
  ] });
  let colors = {}, dim = 31;
  const facade = { ...theme, get colors() { return colors; },
    fg: (role: string, value: string) => role === "dim" && value ? `\x1b[${dim}m${value}\x1b[39m` : value } as unknown as Theme;
  const row = new ToolViewRow("read", "test", f.ctx, facade, services, undefined);
  const peer = new ToolViewRow("read", "test", f.ctx, theme, services, undefined);
  const source = { key: "session/read/0", entryId: "entry", ordinal: 0, eligible: true, declaration: undefined,
    call: { type: "toolCall", id: "test", name: "read", arguments: f.args }, resultEntryId: "saved" } as const;
  const prepared = new CallPreparations(services).capture(source, () => body("old"));
  const frame = { kind: "attributed", invocation: { kind: "direct", source }, input: f.args, result: prepared.result,
    argsComplete: true, executionStarted: true, isPartial: false, isError: false, durationMs: undefined } as const;
  row.publish(frame, 0, prepared);
  peer.publish(frame, 0, prepared);
  const parts = getToolViewParts(row.callComponent)!;
  const render = (width: number) => parts.result.render(width).map(stripTerminalSequences).join("\n");
  assert.match(render(80), /old0/);
  assert.ok(parts.result.render(80)[0]!.includes("\x1b[31m"));
  colors = {};
  dim = 32;
  assert.ok(parts.result.render(80)[0]!.includes("\x1b[32m"));
  dim = 33;
  row.callComponent.invalidate();
  assert.ok(parts.result.render(80)[0]!.includes("\x1b[33m"));
  f.setSettings({ lineNumbers: false });
  assert.match(render(80), /^const old0/);
  f.setSettings({ lineNumbers: true });
  assert.match(render(80), /^\s*1 const old0/);
  assert.match(peer.callComponent.render(80).map(stripTerminalSequences).join("\n"), /old0/);

  row.publish({ kind: "hidden" }, 0, undefined, true);
  parts.result.invalidate();
  assert.equal(render(12), "");
  assert.deepEqual(row.inspectionLines("result", 80), ["This card is no longer active."]);
  row.publish({ ...frame, result: body("fixed") }, 0);
  assert.match(render(80), /fixed0/);
  assert.doesNotMatch(render(12), /old/);
  clickControl(row, "result-body", "resultFull");
  assert.match(render(80), /fixed63/);
  assert.doesNotMatch(render(80), /old/);
  assert.match(peer.parts.result.render(80).map(stripTerminalSequences).join("\n"), /old0/);

  const nested = { identity: "owner/read", arguments: f.args, complete: true, result: body("nested") };
  assert.ok(parts.admitNested(nested));
  assert.match(render(80), /nested0/);
  parts.withdraw();
  assert.equal(render(12), "");
  assert.ok(parts.admitNested(nested));
  row.retire();
  assert.equal(parts.admitNested(nested), false);
  assert.equal(render(80), "");
  peer.retire();
  f.row.retire();
});
