import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { compareUnrefined, keybindings } from "./render-context.ts";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, Theme, ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { ToolViewsRuntime } from "../../src/host/runtime.ts";
import { InvocationContinuity } from "../../src/host/invocation-continuity.ts";
import type { InspectionMenu } from "../../src/display/inspection.ts";
import { compositionParts, type RenderContext, type RowComponent } from "../../src/display/row.ts";
import { compileProjection } from "../../src/projection/index.ts";
import { buildDiffPresentation } from "../../src/diff/index.ts";
import { renderToolDiff } from "../../src/display/diff.ts";

const theme = { fg: (_name: string, value: string) => value, bg: (_name: string, value: string) => value, bold: (value: string) => value } as Theme;
function assistant(call: ToolCall): AssistantMessage {
  return { role: "assistant", content: [call], api: "anthropic-messages", provider: "test", model: "test", stopReason: "toolUse", timestamp: 1,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}

const readDeclaration = { role: "system" as const, content: "", timestamp: 1, toolsAdded: [{ name: "read", description: "Read the contents of a file.",
  parameters: { type: "object", required: ["path"], properties: { path: { type: "string", description: "Path to the file to read" } } } }] };

async function nestedSession(compile = compileProjection, compare = buildDiffPresentation) {
  const root = await mkdtemp(join(tmpdir(), "tool-views-nested-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  const manager = SessionManager.inMemory(root);
  const handlers = new Map<string, (event: unknown, context: ExtensionContext) => unknown>();
  let resolver: ToolRendererResolver | undefined;
  let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
  const api = { on(name: string, handler: (event: unknown, context: ExtensionContext) => unknown) { handlers.set(name, handler); return () => handlers.delete(name); },
    registerToolRenderer(value: ToolRendererResolver) { resolver = value; },
    registerCommand(_name: string, value: typeof command) { command = value; } } as unknown as ExtensionAPI;
  const ctx = { cwd: root, hasUI: false, ui: {}, sessionManager: manager } as unknown as ExtensionContext;
  const runtime = new ToolViewsRuntime(api, { compile, compare, renderDiff: renderToolDiff });
  runtime.install();
  const emit = (name: string, event: unknown, context = ctx) => handlers.get(name)?.(event, context);
  const close = async () => {
    runtime.dispose();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  };
  assert.ok(resolver && command);
  return { root, manager, emit, resolver, command, close };
}

test("native child callbacks use the parent declaration and retain the current result", async t => {
  const { root, manager, emit, resolver, close } = await nestedSession();
  try {
    emit("session_start", {});
    manager.appendMessage(readDeclaration);
    const directArgs = { path: "direct.ts" };
    manager.appendMessage(assistant({ type: "toolCall", id: "unmounted", name: "read", arguments: directArgs }));
    const rootCall: ToolCall = { type: "toolCall", id: "parent", name: "codemode", arguments: { code: "read" } };
    manager.appendMessage(assistant({ ...rootCall, id: "other" }));
    manager.appendMessage({ role: "toolResult", toolCallId: "other", toolName: "codemode", isError: false, timestamp: 1,
      content: [], nestedCalls: { complete: true, calls: [
        { id: "shared", name: "read", arguments: { path: "other.ts" }, status: "ok" },
        { id: "interim", name: "read", arguments: { path: "other.ts" }, status: "ok" },
      ] } });
    emit("message_start", { message: assistant(rootCall) });
    manager.appendMessage(assistant(rootCall));
    emit("message_end", { message: assistant(rootCall) });
    emit("tool_execution_start", { toolCallId: "parent", toolName: "codemode" });
    emit("tool_execution_start", { parentToolCallId: "parent", toolCallId: "wrong-child", toolName: "read", args: { path: "wrong.ts" } });
    const wrongArgs = { path: "wrong.ts" };
    const wrongContext: RenderContext = { ...keybindings, args: wrongArgs, state: {}, toolCallId: "wrong-child", cwd: root, argsComplete: false,
      executionStarted: false, isPartial: false, isError: false, durationMs: undefined, expanded: true, showImages: true, outputPad: 1, lastComponent: undefined, invalidate() {} };
    const wrongRenderer = resolver("read", () => undefined)!;
    wrongRenderer.renderCall!(wrongArgs, theme, wrongContext);
    const wrongResult = wrongRenderer.renderResult!({ content: [{ type: "text", text: "WRONG_MARKER" }], details: undefined },
      { expanded: true, isPartial: false }, theme, wrongContext);
    assert.ok(wrongResult.render(100).map(stripTerminalSequences).join("\n").includes("WRONG_MARKER"));
    emit("tool_execution_end", { parentToolCallId: "parent", toolCallId: "wrong-child", toolName: "other", isError: false, result: {} });
    assert.ok(!wrongResult.render(100).map(stripTerminalSequences).join("\n").includes("WRONG_MARKER"));
    emit("tool_execution_start", { parentToolCallId: "parent", toolCallId: "actual-child", toolName: "read", args: { path: "src/a.ts" } });

    const args = { path: "src/a.ts" }, state = {};
    let reenter = false, reentries = 0;
    const context: RenderContext = { ...keybindings, args, state, toolCallId: "actual-child", cwd: root, argsComplete: false, executionStarted: false,
      isPartial: false, isError: false, durationMs: 1, expanded: true, showImages: true, outputPad: 1, lastComponent: undefined,
      invalidate() {
        if (!reenter) return;
        if (++reentries > 2) throw new Error("recursive renderer invalidation");
        renderer.renderResult!(supplied, { expanded: true, isPartial: false }, theme, context);
      } };
    const renderer = resolver("read", () => undefined)!;
    const call = renderer.renderCall!(args, theme, context);
    const supplied = { content: [{ type: "text" as const, text: "const actual = 1;" }], details: undefined };
    const result = renderer.renderResult!(supplied, { expanded: true, isPartial: false }, theme, context);
    assert.ok(!call.render(100).map(stripTerminalSequences).join("\n").includes("Read src/a.ts"));
    emit("tool_execution_update", { parentToolCallId: "parent", toolCallId: "actual-child", toolName: "read", args,
      partialResult: { content: [{ type: "text", text: "new partial" }] } });
    assert.ok(!result.render(100).map(stripTerminalSequences).join("\n").includes("const actual = 1;"));
    renderer.renderResult!(supplied, { expanded: true, isPartial: false }, theme, context);
    emit("tool_execution_end", { parentToolCallId: "parent", toolCallId: "actual-child", toolName: "read", isError: false, result: supplied });
    assert.match(result.render(100).map(stripTerminalSequences).join("\n"), /const actual = 1;/);
    renderer.renderResult!(supplied, { expanded: true, isPartial: false }, theme, context);
    assert.ok(call.render(100).map(stripTerminalSequences).join("\n").includes("Read src/a.ts"));
    assert.ok(result.render(100).map(stripTerminalSequences).join("\n").includes("1 const actual = 1;"));

    const parentResult = manager.appendMessage({ role: "toolResult", toolCallId: "parent", toolName: "codemode", isError: false, timestamp: 2,
      content: [{ type: "text", text: "parent result, not child result" }], nestedCalls: { complete: false, calls: [] } });
    emit("turn_end", {});
    const visible = result.render(100).map(stripTerminalSequences).join("\n");
    assert.ok(visible.includes("const actual = 1;"));
    assert.ok(!visible.includes("parent result, not child result"));
    const entry = manager.getEntry(parentResult);
    assert.ok(entry?.type === "message");
    const branches = t.mock.method(manager, "getBranch");
    entry.message = { role: "toolResult", toolCallId: "parent", toolName: "codemode", isError: false, timestamp: 2,
      content: [{ type: "text", text: "parent result" }], nestedCalls: { complete: true,
        calls: [{ id: "actual-child", name: "read", arguments: { path: "src/a.ts" }, status: "ok" }] } };
    emit("message_end", { message: entry.message });
    emit("turn_end", {});
    renderer.renderResult!(supplied, { expanded: true, isPartial: false }, theme, context);
    assert.ok(call.render(100).map(stripTerminalSequences).join("\n").includes("Read src/a.ts"));
    entry.message = { role: "toolResult", toolCallId: "parent", toolName: "codemode", isError: false, timestamp: 3,
      content: [{ type: "text", text: "replaced" }], nestedCalls: { complete: true,
        calls: [{ id: "actual-child", name: "read", arguments: { path: "src/a.ts" }, status: "ok" }] } };
    reenter = true;
    emit("message_end", { message: entry.message });
    assert.ok(reentries > 0);
    assert.doesNotThrow(() => renderer.renderResult!(supplied, { expanded: true, isPartial: false }, theme, context));
    reenter = false;
    assert.ok(!result.render(100).map(stripTerminalSequences).join("\n").includes("const actual = 1;"));
    const lateContext = { ...context, state: {} };
    const late = renderer.renderResult!(supplied, { expanded: true, isPartial: false }, theme, lateContext);
    assert.deepEqual(late.render(100), []);

    // A later message_end hook may replace the stored message after our callback.
    entry.message = { ...entry.message, nestedCalls: { complete: true,
      calls: [{ id: "actual-child", name: "read", arguments: { path: "late.ts" }, status: "ok" },
        { id: "shared", name: "read", arguments: { path: "first.ts" }, status: "ok" },
        { id: "unmounted", name: "read", arguments: { path: "first.ts" }, status: "ok" }] } };
    emit("turn_end", {});
    assert.match(call.render(100).map(stripTerminalSequences).join("\n"), /late\.ts/);
    assert.equal(branches.mock.callCount(), 0, "stable recorded parents do not need complete branch reads");
    assert.ok(!late.render(100).map(stripTerminalSequences).join("\n").includes("const actual = 1;"));
    renderer.renderResult!(supplied, { expanded: true, isPartial: false }, theme, lateContext);
    assert.doesNotMatch(late.render(100).map(stripTerminalSequences).join("\n"), /const actual = 1/);
    assert.ok(!result.render(100).map(stripTerminalSequences).join("\n").includes("const actual = 1;"));
    renderer.renderResult!({ content: [{ type: "text", text: "const refreshed = 2;" }], details: undefined }, { expanded: true, isPartial: false }, theme, context);
    assert.doesNotMatch(result.render(100).map(stripTerminalSequences).join("\n"), /const refreshed/);

    // A child not yet mounted can disappear from the intermediate parent record.
    const previousParent = entry.message;
    entry.message = { ...previousParent, nestedCalls: { complete: false, calls: [
      { id: "interim", name: "read", arguments: { path: "interim.ts" }, status: "ok" },
    ] } };
    emit("message_end", { message: entry.message });
    const delayed = { ...context, state: {}, toolCallId: "unmounted", args: { path: "first.ts" } };
    const delayedCall = renderer.renderCall!(delayed.args, theme, delayed);
    const delayedResult = renderer.renderResult!(supplied, { expanded: true, isPartial: false }, theme, delayed);
    assert.deepEqual(delayedCall.render(100), []);
    assert.deepEqual(delayedResult.render(100), []);
    const direct = renderer.renderCall!(directArgs, theme, { ...delayed, args: directArgs, state: {} });
    assert.match(direct.render(100).join("\n"), /direct\.ts/);

    // Another parent shares an ID with the old record and one with the intermediate record.
    const ambiguous = ["shared", "interim"].map(toolCallId => renderer.renderResult!(supplied,
      { expanded: true, isPartial: false }, theme, { ...delayed, toolCallId, state: {} }));
    for (const child of ambiguous) assert.deepEqual(child.render(100), []);

    entry.message = { ...previousParent, nestedCalls: { complete: true, calls: [
      { id: "actual-child", name: "read", arguments: { path: "late.ts" }, status: "ok" },
      { id: "unmounted", name: "read", arguments: { path: "last.ts" }, status: "ok" },
    ] } };
    emit("agent_end", {});
    for (const child of ambiguous) assert.doesNotMatch(child.render(100).join("\n"), /const actual/);
    assert.match(delayedCall.render(100).join("\n"), /last\.ts/);
    assert.doesNotMatch(delayedResult.render(100).join("\n"), /const actual/);
    renderer.renderResult!(supplied, { expanded: true, isPartial: false }, theme, delayed);
    assert.doesNotMatch(delayedResult.render(100).join("\n"), /const actual/);

    entry.message = { role: "toolResult", toolCallId: "parent", toolName: "codemode", isError: false, timestamp: 3,
      content: [{ type: "text", text: "redacted" }] };
    emit("message_end", { message: entry.message });
    assert.deepEqual(result.render(100), []);
    emit("agent_end", {});
    assert.deepEqual(result.render(100), []);
  } finally { await close(); }
});

test("unavailable session evidence withdraws an already bound child", async () => {
  const { root, manager, emit, resolver, close } = await nestedSession();
  try {
    emit("session_start", {});
    manager.appendMessage(readDeclaration);
    const rootCall: ToolCall = { type: "toolCall", id: "parent", name: "codemode", arguments: { code: "read" } };
    emit("message_start", { message: assistant(rootCall) }); manager.appendMessage(assistant(rootCall));
    emit("tool_execution_start", { toolCallId: "parent", toolName: "codemode" });
    emit("tool_execution_start", { parentToolCallId: "parent", toolCallId: "child", toolName: "read", args: { path: "secret.ts" } });
    emit("tool_execution_end", { parentToolCallId: "parent", toolCallId: "child", toolName: "read", isError: false, result: {} });
    const args = { path: "secret.ts" };
    const context: RenderContext = { ...keybindings, args, state: {}, toolCallId: "child", cwd: root, argsComplete: false, executionStarted: false,
      isPartial: false, isError: false, durationMs: 1, expanded: true, showImages: true, outputPad: 1, lastComponent: undefined, invalidate() {} };
    const renderer = resolver("read", () => undefined)!;
    renderer.renderCall!(args, theme, context);
    const result = renderer.renderResult!({ content: [{ type: "text", text: "PRIVATE_MARKER" }], details: undefined }, { expanded: true, isPartial: false }, theme, context);
    assert.ok(result.render(100).map(stripTerminalSequences).join("\n").includes("PRIVATE_MARKER"));
    emit("session_tree", {}, { cwd: root, sessionManager: { getSessionId: () => undefined } } as unknown as ExtensionContext);
    assert.ok(!result.render(100).map(stripTerminalSequences).join("\n").includes("PRIVATE_MARKER"));
  } finally { await close(); }
});

function parentResult(parent: string, id?: string, path?: string): ToolResultMessage {
  return { role: "toolResult", toolCallId: parent, toolName: "codemode", isError: false, timestamp: 2, content: [],
    ...(id ? { nestedCalls: { complete: path !== undefined, calls: [
      { id, name: "read", arguments: { path: path ?? "intermediate.ts" }, status: "ok" },
    ] } } : {}) };
}

async function recordedSession(t: TestContext) {
  const { manager, root, resolver, emit, command, close } = await nestedSession();
  t.after(close);
  const fork = manager.appendMessage(readDeclaration);
  function add(parent: string, id: string, path: string) {
    manager.appendMessage(assistant({ type: "toolCall", id: parent, name: "codemode", arguments: {} }));
    const entry = manager.getEntry(manager.appendMessage(parentResult(parent, id, path)));
    assert.ok(entry?.type === "message");
    return entry;
  }

  function runChild() {
    const message = assistant({ type: "toolCall", id: "parent", name: "codemode", arguments: {} });
    emit("message_start", { message });
    const slot = manager.appendMessage(message);
    emit("message_end", { message });
    emit("tool_execution_start", { toolCallId: "parent", toolName: "codemode" });
    const child = { parentToolCallId: "parent", toolCallId: "child", toolName: "read" };
    emit("tool_execution_start", { ...child, args: { path: "first.ts" } });
    emit("tool_execution_end", { ...child, result: {}, isError: false });
    return slot;
  }

  const renderer = resolver("read", () => undefined)!;
  function mount(toolCallId: string, input: string | { path: string }, text: string, synchronous = false) {
    const args = typeof input === "string" ? { path: input } : input;
    let last: Component | undefined;
    let content = [{ type: "text" as const, text }];
    const context: RenderContext = { ...keybindings, args, state: {}, toolCallId, cwd: root, argsComplete: false, executionStarted: false,
      isPartial: false, isError: false, durationMs: 1, expanded: true, showImages: false, outputPad: 1, lastComponent: undefined,
      invalidate() { if (synchronous) redraw([...content]); } };
    const call = renderer.renderCall!(context.args, theme, context);
    function redraw(payload = content, phase: "ok" | "error" | "partial" = "ok") {
      const isPartial = phase === "partial";
      last = renderer.renderResult!({ content: payload, details: undefined }, { expanded: true, isPartial }, theme,
        { ...context, lastComponent: last, isPartial, isError: phase === "error" });
    }
    redraw();
    return {
      call,
      paint: () => [...call.render(100), ...last!.render(100)].map(stripTerminalSequences).join("\n"),
      deliver(value: string) { content = [{ type: "text", text: value }]; redraw(); },
      redraw,
    };
  }

  async function inspector() {
    let menu: InspectionMenu | undefined;
    await command.handler("inspect", { hasUI: true, cwd: root, sessionManager: manager, ui: {
      custom(make: (tui: { requestRender(): void }, theme: Theme) => InspectionMenu) {
        menu = make({ requestRender() {} }, theme);
      },
    } } as unknown as ExtensionCommandContext);
    assert.ok(menu);
    return menu;
  }

  async function inspect(view: "arguments" | "result" = "arguments") {
    const menu = await inspector();
    menu.handleInput("\r");
    if (view === "result") menu.handleInput("\x1b[D");
    return () => menu.render(100).map(stripTerminalSequences).join("\n");
  }
  return { manager, fork, emit, add, mount, inspect, inspector, runChild };
}

test("inspection lists rebuilt occurrences once without merging namesakes or local results", async t => {
  const { manager, emit, add, mount, inspector } = await recordedSession(t);
  const inputs = [{ path: "same.ts" }, { path: "same.ts" }];
  for (const args of inputs) {
    manager.appendMessage(assistant({ type: "toolCall", id: "reused", name: "read", arguments: args }));
    manager.appendMessage({ role: "toolResult", toolCallId: "reused", toolName: "read", isError: false,
      content: [{ type: "text", text: "STORED" }], timestamp: 2 });
  }
  add("parent", "child", "child.ts");
  emit("session_start", { reason: "resume" });

  const rebuild = () => inputs.map(args => mount("reused", args, "IGNORED"));
  const previous = rebuild();
  const first = mount("child", "child.ts", "FIRST");
  const second = mount("child", "child.ts", "SECOND");
  emit("session_compact", {});
  const current = rebuild();
  const menu = await inspector();
  const paint = () => menu.render(100).map(stripTerminalSequences).join("\n");
  const list = paint();
  assert.equal(list.match(/\d+\. /g)?.length, 4);
  assert.deepEqual(list.match(/(?:same|child)\.ts/g)?.sort(), ["child.ts", "child.ts", "same.ts", "same.ts"]);
  assert.doesNotMatch(list, /STORED|FIRST|SECOND/);
  const results: string[] = [];
  for (let i = 0; i < 4; i++) {
    menu.handleInput("\r");
    menu.handleInput("\x1b[D");
    results.push(paint().match(/STORED|FIRST|SECOND/)![0]);
    menu.handleInput("\x1b");
    menu.handleInput("\x1b[B");
  }
  assert.deepEqual(results.sort(), ["FIRST", "SECOND", "STORED", "STORED"]);

  // Keep both generations reachable. Selection must not depend on collection.
  for (const card of [...previous, ...current]) assert.match(card.paint(), /STORED/);
  assert.match(first.paint(), /FIRST/);
  assert.match(second.paint(), /SECOND/);
});

test("session attachment restores early slots without waiting for a second renderer callback", async t => {
  const { manager, emit, resolver, root, close } = await nestedSession();
  t.after(close);
  manager.appendMessage(readDeclaration);
  const renderer = resolver("read", () => undefined)!;
  const cards: Component[] = [];
  const paint = () => cards.flatMap(card => card.render(100)).map(stripTerminalSequences).join("\n");
  const notifications: string[] = [];

  for (const path of ["first.ts", "second.ts"]) {
    const args = { path };
    manager.appendMessage(assistant({ type: "toolCall", id: "shared", name: "read", arguments: args }));
    manager.appendMessage({ role: "toolResult", toolCallId: "shared", toolName: "read", isError: false,
      content: [{ type: "text", text: "SAVED_" + path }], timestamp: 2 });

    const context: RenderContext = { ...keybindings, args, state: {}, toolCallId: "shared", cwd: root, argsComplete: true,
      executionStarted: true, isPartial: false, isError: false, durationMs: undefined, expanded: true, showImages: false,
      outputPad: 1, lastComponent: undefined, invalidate() { notifications.push(paint()); } };
    if (path === "first.ts") {
      cards.push(renderer.renderCall!(args, theme, context));
    } else {
      cards.push(renderer.renderResult!({ content: [{ type: "text", text: "CALLBACK" }], details: undefined },
        { expanded: true, isPartial: false }, theme, context));
      renderer.renderCall!({ ...args }, theme, { ...context, args: { ...args } });
    }
  }

  const branches = t.mock.method(manager, "getBranch");
  emit("session_start", { reason: "resume" });
  assert.match(paint(), /SAVED_first\.ts[\s\S]*SAVED_second\.ts/);
  assert.doesNotMatch(paint(), /CALLBACK/);
  assert.ok(notifications.length > 0);
  for (const frame of notifications) assert.equal(frame, paint());
  assert.equal(branches.mock.callCount(), 1);

  emit("session_start", { reason: "resume" });
  assert.equal(paint(), "");
});

test("early copied, nested and externally owned cards keep separate evidence at resume", async t => {
  const { manager, add, mount, emit, inspect } = await recordedSession(t);
  manager.appendMessage(assistant({ type: "toolCall", id: "copy", name: "read", arguments: { path: "copy.ts" } }));
  manager.appendMessage({ role: "toolResult", toolCallId: "copy", toolName: "read", isError: false,
    content: [{ type: "text", text: "NOT_LINKED" }], timestamp: 2 });
  add("parent", "child", "child.ts");

  const copied = mount("copy", "copy.ts", "SUPPLIED", true);
  const child = mount("child", "child.ts", "CHILD_BODY", true);
  const owned = mount("child", "child.ts", "IGNORED");
  const parts = (owned.call as RowComponent)[compositionParts];
  assert.ok(parts.admitNested({ identity: "explicit", arguments: { path: "owner.ts" }, complete: true }));
  const withdrawn = mount("child", "child.ts", "WITHDRAWN");
  (withdrawn.call as RowComponent)[compositionParts].withdraw();

  emit("session_start", { reason: "resume" });
  assert.match(copied.paint(), /copy\.ts[\s\S]*SUPPLIED/);
  assert.doesNotMatch(copied.paint(), /Read copy\.ts|NOT_LINKED/);
  assert.match(child.paint(), /Read child\.ts[\s\S]*CHILD_BODY/);
  assert.match(owned.paint(), /owner\.ts/);
  assert.doesNotMatch(owned.paint(), /IGNORED|child\.ts/);
  assert.equal(withdrawn.paint(), "");
  const menu = await inspect("result");
  assert.match(menu(), /SUPPLIED/);

  emit("session_start", { reason: "new" });
  copied.redraw();
  assert.equal(copied.paint(), "");
  assert.doesNotMatch(menu(), /SUPPLIED/);
  assert.ok(!parts.admitNested({ identity: "explicit", arguments: null, complete: true }));
});

test("reload conflicts apply before an early child can publish its callback", async t => {
  const { add, emit, mount } = await recordedSession(t);
  add("parent", "child", "saved.ts");
  const early = mount("child", "saved.ts", "PRIOR_BODY");
  assert.doesNotMatch(early.paint(), /PRIOR_BODY/);
  emit("session_start", { reason: "reload" });
  assert.match(early.paint(), /Read saved\.ts/);
  early.redraw();
  assert.doesNotMatch(early.paint(), /PRIOR_BODY/);
});

test("an early result freezes values while reload checks its original array identity", async t => {
  const { manager, emit, mount } = await recordedSession(t);
  const content = [{ type: "text" as const, text: "OLD_PAYLOAD" }];
  const prior = await nestedSession();
  try {
    const ctx = { cwd: prior.root, sessionManager: manager } as unknown as ExtensionContext;
    prior.emit("session_start", {}, ctx);
    prior.emit("tool_execution_end", { toolCallId: "other", toolName: "read", isError: false, result: { content } }, ctx);
    prior.emit("session_shutdown", { reason: "reload" });
  } finally { await prior.close(); }

  const reused = mount("unlinked", "unlinked.ts", "first");
  content[0]!.text = "CHANGED_PAYLOAD";
  reused.redraw(content);
  const independent = mount("another", "copy.ts", "second");
  const copy = structuredClone(content);
  independent.redraw(copy);
  copy[0]!.text = "MUTATED_AFTER_CALLBACK";

  emit("session_start", { reason: "reload" });
  assert.match(reused.paint(), /unlinked\.ts/);
  assert.doesNotMatch(reused.paint(), /CHANGED_PAYLOAD|OLD_PAYLOAD/);
  assert.match(independent.paint(), /CHANGED_PAYLOAD/);
  assert.doesNotMatch(independent.paint(), /MUTATED_AFTER_CALLBACK/);
});

test("standalone cells show each round's recorded calls and keep cumulative traces out of output", async t => {
  const { root, manager, emit, resolver, close } = await nestedSession();
  t.after(close);
  const string = { type: "string" };
  const queries = { type: "array", items: { type: "object", properties: { q: string }, required: ["q"] } };
  manager.appendMessage({ ...readDeclaration, toolsAdded: [
    { name: "exec", description: "JavaScript computation/tool calls; source ONLY, NO JSON/fences",
      parameters: { type: "object", properties: { code: string }, required: ["code"] } },
    { name: "web_run", description: "Browse", parameters: { type: "object", properties: {
      search_query: queries, image_query: queries, open: queries, click: queries, find: queries,
    } } },
    { name: "exec_command", description: "", parameters: { type: "object", properties: { cmd: string }, required: ["cmd"] } },
    { name: "run_or_inspect", description: "", parameters: { type: "object", required: ["cmd"],
      properties: { cmd: string, tty: { type: "boolean" }, dry_run: { type: "boolean" } } } },
    { name: "write_stdin", description: "Shell", parameters: { type: "object", required: ["session_id"],
      properties: { session_id: { type: "number" }, chars: string } } },
  ] });
  const web = (id: string, q: string) => ({ id, name: "web_run", status: "ok" as const,
    arguments: { search_query: [{ q }], image_query: [{ q }] } });
  const old = web("a", "earlier"), first = web("b", "current"), second = web("c", "current");
  const poll = { id: "d", name: "write_stdin", status: "ok" as const, arguments: { session_id: 5 } };
  const trace = (child: typeof poll | typeof old) => ({
    id: "trace-" + child.id, nativeCallIds: [child.id], name: child.name, status: "done", input: child.arguments,
    result: { content: [{ type: "text", text: "TRACE_BODY" }], details: { output: "trace only" } },
  });
  let nextId = 0;
  function record(args: ToolCall["arguments"], status: string, content: string[],
    nestedCalls?: ToolResultMessage["nestedCalls"], extra: Record<string, unknown> = {}) {
    const call: ToolCall = { type: "toolCall", id: "round" + nextId++, name: "code" in args ? "exec" : "wait", arguments: args };
    manager.appendMessage(assistant(call));
    const result: ToolResultMessage = { role: "toolResult", toolCallId: call.id, toolName: call.name, isError: !!extra.scriptError, timestamp: 2,
      content: content.map(text => ({ type: "text" as const, text })), ...(nestedCalls ? { nestedCalls } : {}),
      details: { codeMode: true, cellId: "cell", status, statusPrefix: status !== "result", traces: [trace(old)], ...extra } };
    manager.appendMessage(result);
    return { call, result };
  }
  const resume = { cell_id: "cell" };
  const initial = record({ code: "example()" }, "yielded", ["YIELD_NOTICE", "FIRST_OUTPUT"], { complete: true, calls: [old] });
  const followUp = record(resume, "result", ["CURRENT_OUTPUT"], { complete: false, calls: [first, poll, second] },
    { traces: [trace(second), trace(old), trace(poll)] });
  const yieldOnly = record(resume, "yielded", ["YIELD_NOTICE"]);
  const placeholder = record(resume, "result", ["OK"], undefined, { statusPrefix: true });
  const stopped = record({ ...resume, terminate: true }, "terminated", ["STOP_NOTICE"]);
  const mismatched = record(resume, "result", ["UNRELATED_OUTPUT"], { complete: true, calls: [old] }, { cellId: "different" });
  const conflictingProgram = record({ code: "example()" }, "result", ["UNRELATED_OUTPUT"], { complete: true, calls: [old] }, { cell_id: "other" });
  const conflict = record(resume, "result", ["ONLY_OUTPUT"], { complete: true, calls: [poll] },
    { traces: [trace(poll), { ...trace(poll), id: "duplicate" }] });
  const failed = record(resume, "result", ["FAILURE", "PARTIAL_OUTPUT"], undefined, { scriptError: "failure", statusPrefix: true });
  const duplicate = record(resume, "result", ["FAILURE_SUMMARY"], { complete: true, calls: [first, first, second] }, { nestedFailureSummary: true });
  const raced = record({ ...resume, terminate: true }, "result", ["RACED_OUTPUT"]);
  const secondPoll = { ...poll, id: "e", arguments: { session_id: 6 } };
  const input = { cmd: "build" };
  const launch = { name: "exec_command", status: "ok" as const, argumentsBytes: Buffer.byteLength(JSON.stringify(input)) };
  const commandTrace = { name: launch.name, status: "done", input, result: { details: { exit_code: 7, output: "PRIVATE_BODY" } } };
  const launches = record(resume, "result", ["BODY"], { complete: false, calls: [
    { ...launch, id: "no-trace" }, { ...launch, id: "exited" }, { ...launch, id: "preview" },
    { ...launch, id: "exit-only" },
    { name: launch.name, id: "running", status: "ok", arguments: { cmd: "job" } },
  ] }, { traces: [
    { ...commandTrace, nativeCallIds: ["exited"] },
    { name: launch.name, status: "done", nativeCallIds: ["exit-only"], result: { details: { exit_code: 2 } } },
    { ...commandTrace, nativeCallIds: ["preview"], preview: true },
    { ...commandTrace, nativeCallIds: ["running"], input: { cmd: "job" }, result: { details: { session_id: 17, output: "" } } },
  ] });

  // Both inputs have the same recorded byte count but select different actions.
  const inspect = { cmd: "check", dry_run: true }, execute = { cmd: "make", dry_run: false };
  const choice = { name: "run_or_inspect", status: "ok" as const, argumentsBytes: Buffer.byteLength(JSON.stringify(inspect)) };
  const choices = record(resume, "result", ["BODY"], { complete: false, calls: [
    { ...choice, id: "unknown" }, { ...choice, id: "inspect" }, { ...choice, id: "execute" },
    { name: choice.name, id: "retained", status: "ok", arguments: execute },
  ] }, { traces: [
    { ...commandTrace, name: choice.name, nativeCallIds: ["inspect"], input: inspect },
    { ...commandTrace, name: choice.name, nativeCallIds: ["execute"], input: execute },
    { ...commandTrace, name: choice.name, nativeCallIds: ["retained"], input: execute },
  ] });

  const invalid = { cmd: [] };
  const contradicted = record(resume, "result", ["BODY"], { complete: false, calls: [
    { ...launch, id: "bad-input", argumentsBytes: Buffer.byteLength(JSON.stringify(invalid)) },
  ] }, { traces: [{ ...commandTrace, nativeCallIds: ["bad-input"], input: invalid }] });
  const retainedPoll = record(resume, "result", ["BODY"], { complete: true, calls: [poll] }, { traces: [
    { name: poll.name, status: "done", nativeCallIds: [poll.id], result: { details: { output: "" } } },
  ] });
  const failures = record(resume, "result", ["BODY"], { complete: false, calls: [
    { ...launch, id: "failed", status: "error" }, { ...poll, status: "error" },
    { ...launch, id: "disagree", status: "error" }, { ...launch, id: "zero", status: "error" },
    { ...launch, id: "signal", status: "error" },
  ] }, { traces: [
    { ...commandTrace, nativeCallIds: ["failed"], error: "build failed", result: { ...commandTrace.result, isError: true } },
    { ...trace(poll), result: { isError: true, details: { exitCode: 3, output: "", termination: "requested" } } },
    { ...commandTrace, nativeCallIds: ["disagree"], result: { isError: false, details: { exitCode: 11 } } },
    { ...commandTrace, nativeCallIds: ["zero"], result: { isError: true, details: { exitCode: 0 } } },
    { ...commandTrace, nativeCallIds: ["signal"], result: { isError: true, details: { signal: "SIGTERM" } } },
  ] });
  const rawPoll = { ...poll, arguments: { ...poll.arguments, chars: null } };
  const differentInput = record(resume, "result", ["BODY"], { complete: true, calls: [rawPoll] }, { traces: [trace(poll)] });
  const thirdPoll = { ...poll, id: "g", arguments: { session_id: 7 } };
  const receipts = record(resume, "result", ["BODY"], { complete: false, calls: [poll, secondPoll, thirdPoll,
    { id: "f", name: poll.name, status: "ok", argumentsBytes: Buffer.byteLength(JSON.stringify(poll.arguments)) }] }, { traces: [
    { ...trace(poll), result: { details: { output: "data" }, structuredContent: { sessionId: 42 } } },
    { ...trace(thirdPoll), result: { details: { output: "" }, structuredContent: { output: "data" } } },
    { ...trace(secondPoll), result: { structuredContent: { sessionId: 6, output: "" } } },
    { ...trace({ ...poll, id: "f" }), result: { details: { session_id: 5, output: "" } } },
  ] });
  emit("session_start", { reason: "resume" });

  function render({ call, result }: ReturnType<typeof record>, separate = false) {
    const renderer = resolver(call.name, () => undefined)!;
    const context: RenderContext = { ...keybindings, args: call.arguments, state: {}, toolCallId: call.id, cwd: root,
      argsComplete: true, executionStarted: true, isPartial: false, isError: result.isError, durationMs: undefined, expanded: true,
      showImages: false, outputPad: 1, lastComponent: undefined, invalidate() {} };
    const card = renderer.renderCall!(call.arguments, theme, context);
    const paint = (component: Component) => component.render(100).map(stripTerminalSequences).join(" ");
    if (!separate) return paint(card);
    const body = renderer.renderResult!({ content: result.content, details: result.details },
      { expanded: true, isPartial: false }, theme, context);
    assert.doesNotMatch(paint(card), /Search current|CURRENT_OUTPUT/);
    return paint(card) + " " + paint(body);
  }

  assert.match(render(initial), /Ran code.*Search earlier.*Search images earlier.*FIRST_OUTPUT/);
  assert.doesNotMatch(render(initial), /Script · Received output/);
  const current = render(followUp, true);
  assert.equal(current.match(/Search current/g)?.length, 2);
  assert.match(current, /Received output.*Search images current.*Received output.*session 5.*Search images current/);
  assert.equal(current.match(/CURRENT_OUTPUT/g)?.length, 1);
  assert.match(current, /incomplete/i);
  assert.doesNotMatch(current, /earlier|TRACE_BODY/);

  const notice = render(yieldOnly);
  assert.match(notice, /No new output.*YIELD_NOTICE/);
  assert.doesNotMatch(notice, /earlier|TRACE_BODY/);
  assert.match(render(placeholder), /No new output/);
  assert.match(render(stopped), /Script terminated/);
  assert.match(render(raced), /Requested stop.*RACED_OUTPUT/);
  assert.match(render(failed), /Script failed.*PARTIAL_OUTPUT/);

  for (const delivery of [mismatched, conflictingProgram]) {
    const unrelated = render(delivery);
    assert.doesNotMatch(unrelated, /Received output|No new output|earlier/);
    assert.match(unrelated, /UNRELATED_OUTPUT/);
  }
  assert.match(render(conflict), /Checked output.*session 5/);
  assert.match(render(differentInput), /Received output session 5.*BODY/);
  assert.match(render(retainedPoll), /No new output session 5.*BODY/);
  assert.match(render(contradicted), /Run failed · exit 7.*BODY/);
  assert.doesNotMatch(render(contradicted), /PRIVATE_BODY/);
  const failedCalls = render(failures);
  assert.match(failedCalls, /Run failed build · exit 7.*Output check failed session 5 · exit 3/);
  assert.match(failedCalls, /Run failed build · signal SIGTERM/);
  assert.doesNotMatch(failedCalls, /exit (?:0|11)\b|No new output|PRIVATE_BODY|Stop requested/);
  const checks = render(receipts);
  assert.match(checks, /Checked output session 5.*No new output.*session 6.*Checked output session 7.*No new output · still running session 5.*BODY/);

  const actions = render(choices);
  assert.equal(actions.match(/Called run_or_inspect/g)?.length, 2, actions);
  assert.equal(actions.match(/Run failed make · exit 7/g)?.length, 2, actions);
  assert.doesNotMatch(actions, /\bRan\b|Run failed check|PRIVATE_BODY/);

  const commands = render(launches);
  assert.equal(commands.match(/\bRan\b/g)?.length, 1);
  assert.equal(commands.match(/Run failed build · exit 7/g)?.length, 2);
  assert.match(commands, /Run failed · exit 2/);
  assert.match(commands, /Started job/);
  assert.doesNotMatch(commands, /PRIVATE_BODY|Called exec_command/);
  const partial = render(duplicate);
  assert.match(partial, /No new output.*incomplete.*FAILURE_SUMMARY/);
  assert.equal(partial.match(/Search current/g)?.length, 1);
});

test("call-only child titles share recorded outcomes but never borrow results", async t => {
  const compile = t.mock.fn(compileProjection);
  const { root, manager, emit, resolver, close } = await nestedSession(compile);
  t.after(close);
  const string = { type: "string" };
  manager.appendMessage({ ...readDeclaration, toolsAdded: [
    { name: "exec", description: "Run JavaScript that calls tools.",
      parameters: { type: "object", properties: { code: string }, required: ["code"] } },
    { name: "exec_command", description: "Run", parameters: { type: "object", properties: { cmd: string }, required: ["cmd"] } },
    { name: "write_stdin", description: "Shell", parameters: { type: "object", required: ["session_id"],
      properties: { session_id: { type: "number" }, chars: string } } },
  ] });
  const parent: ToolCall = { type: "toolCall", id: "parent", name: "exec", arguments: { code: "example()" } };
  manager.appendMessage(assistant(parent));
  const launch = { id: "run", name: "exec_command", arguments: { cmd: "one" }, status: "ok" as const };
  const poll = (id: number) => ({ id: String(id), name: "write_stdin", arguments: { session_id: id, chars: "" }, status: "ok" as const });
  const failed = poll(31), exited = poll(32), foreign = poll(33), clipped = poll(34);
  const extended = { ...launch, id: "added", arguments: { cmd: "two", session_id: 17 } };
  const uncertain = { ...poll(35), arguments: { session_id: 35, chars: "", cmd: "not a launch" } };
  type Child = typeof launch | typeof failed;
  type Report = Record<string, string | number>;
  const trace = (child: Child, details: Report, structuredContent?: Report) => ({
    nativeCallIds: [child.id], status: "done", name: child.name, input: child.arguments,
    result: { content: [{ type: "text", text: "PRIVATE_TRACE" }], details, ...(structuredContent && { structuredContent }) },
  });
  const details = { codeMode: true, cellId: "cell", status: "result", traces: [
    trace(launch, { failure_message: "REJECTED" }),
    trace(extended, { failure_message: "REJECTED" }),
    trace(uncertain, { session_id: 35, failure_message: "REJECTED", exit_code: 9 }),
    trace(failed, { session_id: 31, output: "" }, { failureMessage: "REJECTED" }),
    trace(exited, { session_id: 32, output: "PRIVATE_OUTPUT", exit_code: 11 }),
    trace(foreign, { failureMessage: "FOREIGN", session_id: 77 }),
    { ...trace(clipped, { session_id: 34, failure_message: "REJECTED", exit_code: 9 }), preview: true },
  ] };
  const message: ToolResultMessage = { role: "toolResult", toolCallId: parent.id, toolName: parent.name, timestamp: 2,
    content: [{ type: "text", text: "PARENT_BODY" }], isError: false, details,
    nestedCalls: { complete: true, calls: [launch, failed, exited, foreign, clipped, extended, uncertain] } };
  const entry = manager.getEntry(manager.appendMessage(message));
  assert.ok(entry?.type === "message");
  emit("session_start", { reason: "resume" });

  const paint = (card: Component) => card.render(100).map(stripTerminalSequences).join("\n");
  function mount(child: Child, isError = false) {
    const renderer = resolver(child.name, () => undefined)!;
    const context: RenderContext = { ...keybindings, args: { ...child.arguments }, state: {}, toolCallId: child.id, cwd: root,
      argsComplete: true, executionStarted: true, isPartial: false, isError, durationMs: undefined, expanded: true,
      showImages: false, outputPad: 1, lastComponent: undefined, invalidate() {} };
    const card = renderer.renderCall!(context.args, theme, context);
    return { card, renderer, context };
  }

  const first = mount(launch), second = mount(launch, true);
  const check = mount(failed), output = mount(exited), other = mount(foreign, true), preview = mount(clipped);
  const extra = mount(extended), session = mount(uncertain);
  assert.equal(compile.mock.callCount(), 0);
  for (const { card } of [first, second, check, output, other, preview, extra, session]) {
    assert.doesNotMatch(paint(card), /PRIVATE_|PARENT_BODY|REJECTED|FOREIGN/);
  }
  assert.match(paint(first.card), /× Run failed one/);
  assert.match(paint(second.card), /× Run failed one/);
  assert.match(paint(check.card), /× Output check failed session 31/);
  assert.match(paint(output.card), /× Received output · exit 11 session 32/);
  assert.match(paint(other.card), /✓ Checked output session 33/);
  assert.match(paint(preview.card), /× Output check failed session 34/);
  assert.match(paint(extra.card), /× Run failed two/);
  assert.match(paint(session.card), /× Shell session failed/);
  assert.doesNotMatch(paint(session.card), /exit 9|Output check/);

  const body = first.renderer.renderResult!({ content: [{ type: "text", text: "LOCAL_BODY" }], details: undefined },
    { expanded: true, isPartial: false }, theme, first.context);
  assert.match(paint(first.card), /✓ Ran one/);
  assert.match(paint(body), /LOCAL_BODY/);
  assert.match(paint(second.card), /× Run failed one/);
  assert.doesNotMatch(paint(second.card), /LOCAL_BODY/);
  assert.equal(compile.mock.callCount(), 3, "one projection per declaration across recorded activity and child placements");

  emit("message_start", { message });
  assert.equal(paint(second.card), "");
  entry.message = { ...message, details: { ...details, traces: [
    trace(launch, { exit_code: 0 }), trace(failed, { output: "" }),
    trace(exited, { exit_code: 9 }), trace(exited, { exit_code: 10 }),
    { ...trace(foreign, { failure_message: "WRONG" }), input: failed.arguments },
    trace(uncertain, { session_id: 77, failure_message: "FOREIGN", exit_code: 9 }),
  ] } };
  emit("message_end", { message: entry.message });
  emit("turn_end", {});
  assert.match(paint(second.card), /✓ Ran one/);
  assert.match(paint(check.card), /✓ No new output session 31/);
  assert.match(paint(output.card), /✓ Checked output session 32/);
  assert.match(paint(other.card), /✓ Checked output session 33/);
  assert.doesNotMatch(paint(session.card), /failed|exit 9|FOREIGN/);
});

test("standalone replay shows session outcomes and each web request once", async t => {
  const { root, manager, emit, resolver, close } = await nestedSession();
  t.after(close);
  const string = { type: "string" }, number = { type: "number" };
  const section = (properties: Record<string, { type: string }>) => ({
    type: "array", items: { type: "object", properties, required: Object.keys(properties) },
  });
  manager.appendMessage({ ...readDeclaration, toolsAdded: [
    { name: "process", description: "Interact with a shell session", parameters: { type: "object", required: ["session_id"],
      properties: { session_id: number, chars: { ...string, description: "Nonempty input requires tty=true. Omit to read output." }, terminate: { type: "boolean" } } } },
    { name: "browse", description: "Browse the web", parameters: { type: "object", properties: {
      search_query: section({ q: string }), image_query: section({ q: string }), open: section({ ref_id: string }),
      click: section({ ref_id: string, id: number }), find: section({ ref_id: string, pattern: string }),
    } } },
  ] });
  const query = [{ q: "example" }];
  const calls: ToolCall[] = [
    { type: "toolCall", id: "stop", name: "process", arguments: { session_id: 2, terminate: true } },
    { type: "toolCall", id: "image", name: "browse", arguments: { image_query: query } },
    { type: "toolCall", id: "mixed", name: "browse", arguments: { search_query: query, image_query: query,
      open: [{ ref_id: "page" }], click: [{ ref_id: "page", id: 0 }], find: [{ ref_id: "page", pattern: "text" }],
      video_query: [{ q: "not a supported operation" }] } },
  ];
  for (const call of calls) {
    manager.appendMessage(assistant(call));
    manager.appendMessage({ role: "toolResult", toolCallId: call.id, toolName: call.name, isError: false, timestamp: 2,
      content: [{ type: "text", text: "PROVIDER_RESULT" }], details: call.id === "stop" ? { termination: "already-exited" } : {} });
  }
  emit("session_start", { reason: "resume" });

  const cards = calls.map(({ name, id, arguments: args }) => {
    const renderer = resolver(name, () => undefined)!;
    const context: RenderContext = { ...keybindings, args, state: {}, toolCallId: id, cwd: root, argsComplete: true,
      executionStarted: true, isPartial: false, isError: false, durationMs: undefined, expanded: true, showImages: false,
      outputPad: 1, lastComponent: undefined, invalidate() {} };
    const card = renderer.renderCall!(args, theme, context);
    const text = card.render(100).map(stripTerminalSequences).join(" ");
    assert.equal(text.match(/PROVIDER_RESULT/g)?.length, 1, text);
    return text;
  });
  assert.match(cards[0]!, /Already exited/);
  assert.match(cards[1]!, /Search images example/);
  const mixed = cards[2]!;
  for (const action of ["Search example", "Search images example", "Open page", "Open link page · 0", "Find text · page"]) {
    assert.ok(mixed.includes(action), mixed);
  }
  assert.doesNotMatch(mixed, /Other input|video_query|not a supported operation/);
});

test("early Pi calls use the selected project's source visibility on the first frame", async t => {
  const { manager, emit, resolver, root, close } = await nestedSession();
  t.after(close);
  await mkdir(join(root, ".pi"));
  await writeFile(join(root, ".pi", "tool-views.json"), JSON.stringify({ shellSourceInitiallyVisible: true }));
  const args = { command: "echo hello" };
  manager.appendMessage({ ...readDeclaration, toolsAdded: [{ name: "bash", description: "Run a shell command.",
    parameters: { type: "object", required: ["command"], properties: { command: { type: "string", description: "Shell command to execute." } } } }] });
  manager.appendMessage(assistant({ type: "toolCall", id: "run", name: "bash", arguments: args }));
  const renderer = resolver("bash", () => undefined)!;
  const card = renderer.renderCall!(args, theme, { ...keybindings, args, state: {}, toolCallId: "run", cwd: root, argsComplete: true,
    executionStarted: true, isPartial: false, isError: false, durationMs: undefined, expanded: true, showImages: false,
    outputPad: 1, lastComponent: undefined, invalidate() {} });

  emit("session_start", { reason: "resume" });
  assert.match(card.render(100).map(stripTerminalSequences).join("\n"), /Hide command/);
});

test("failed first attachment retries the captured prefix without adopting a later namesake", async t => {
  const { manager, emit, resolver, root, close } = await nestedSession();
  t.after(close);
  manager.appendMessage(readDeclaration);
  const args = { path: "same.ts" };
  const append = (text: string) => {
    manager.appendMessage(assistant({ type: "toolCall", id: "same", name: "read", arguments: args }));
    manager.appendMessage({ role: "toolResult", toolCallId: "same", toolName: "read", isError: false,
      content: [{ type: "text", text }], timestamp: 2 });
  };
  append("ORIGINAL");
  const renderer = resolver("read", () => undefined)!;
  const card = renderer.renderCall!(args, theme, { ...keybindings, args, state: {}, toolCallId: "same", cwd: root, argsComplete: true,
    executionStarted: true, isPartial: false, isError: false, durationMs: undefined, expanded: true, showImages: false,
    outputPad: 1, lastComponent: undefined, invalidate() {} });
  const paint = () => card.render(100).map(stripTerminalSequences).join("\n");
  t.mock.method(manager, "getBranch", () => { throw new Error("offline"); }, { times: 1 });
  emit("session_start", { reason: "resume" });
  assert.doesNotMatch(paint(), /ORIGINAL/);

  append("LATER");
  emit("session_tree", {});
  assert.match(paint(), /ORIGINAL/);
  assert.doesNotMatch(paint(), /LATER/);
});

test("a missing intermediate record cannot end a revision or redirect a late result to another parent", async t => {
  const { add, emit, mount } = await recordedSession(t);
  add("other", "shared", "other.ts");
  const parent = add("parent", "child", "first.ts");
  emit("session_start", {});
  const other = mount("shared", "other.ts", "valid sibling");
  assert.match(other.paint(), /valid sibling/);

  parent.message = parentResult("parent");
  emit("message_end", { message: parent.message });
  parent.message = parentResult("parent", "shared");
  emit("message_end", { message: parent.message });
  assert.match(other.paint(), /valid sibling/);
  const late = mount("shared", "intermediate.ts", "late body");
  assert.equal(late.paint(), "");

  parent.message = parentResult("parent", "child", "final.ts");
  emit("turn_end", {});
  late.redraw();
  assert.equal(late.paint(), "");
  assert.match(other.paint(), /valid sibling/);
});

test("an announced child is paused even before the updated parent record is visible", async t => {
  const { add, emit, mount } = await recordedSession(t);
  add("other", "shared", "other.ts");
  add("parent", "child", "first.ts");
  emit("session_start", {});
  emit("message_end", { message: parentResult("parent", "shared") });
  const late = mount("shared", "intermediate.ts", "late body");
  assert.equal(late.paint(), "");
  emit("agent_end", {});
  assert.doesNotMatch(late.paint(), /late body/);
});

test("a first partial record may omit an observed child before its card mounts", async t => {
  const { manager, add, emit, mount, runChild } = await recordedSession(t);
  add("other", "child", "other.ts");
  emit("session_start", {});
  runChild();

  const result = manager.appendMessage({ ...parentResult("parent"), nestedCalls: { complete: false, calls: [] } });
  emit("session_tree", {});
  const entry = manager.getEntry(result);
  assert.ok(entry?.type === "message");
  entry.message = parentResult("parent");
  emit("message_end", { message: entry.message });
  const late = mount("child", "first.ts", "late body");
  assert.equal(late.paint(), "");
  emit("agent_end", {});
  assert.equal(late.paint(), "");
});

test("an announced ID cannot override a snapshot or permanently disable an unbound renderer", async t => {
  const { manager, add, emit, mount } = await recordedSession(t);
  manager.appendMessage(assistant({ type: "toolCall", id: "shared", name: "read", arguments: { path: "direct.ts" } }));
  add("parent", "child", "first.ts");
  emit("session_start", {});
  const direct = mount("shared", "direct.ts", "standalone");
  const owned = mount("shared", "callback.ts", "callback");
  const parts = (owned.call as RowComponent)[compositionParts];
  assert.ok(parts.admitNested({ identity: "owner/shared", arguments: { path: "owned.ts" }, complete: true }));

  emit("message_end", { message: parentResult("parent", "shared") });
  assert.match(owned.paint(), /owned\.ts/);
  assert.equal(direct.paint(), "");
  emit("turn_end", {});
  assert.match(owned.paint(), /owned\.ts/);
  direct.deliver("fresh standalone");
  assert.match(direct.paint(), /fresh standalone/);
});

test("tree navigation returns to Pi’s kept history without reopening summarized child results", async t => {
  const { manager, add, emit, mount } = await recordedSession(t);
  const earlier = add("old", "old-child", "earlier.ts");
  const hidden = add("hidden", "hidden-child", "hidden.ts");
  const nested = hidden.message.role === "toolResult" && hidden.message.nestedCalls;
  let reads = 0;
  Object.defineProperty(hidden.message, "nestedCalls", { get() { reads++; return nested; } });
  const kept = manager.appendMessage({ role: "user", content: "still active", timestamp: 3 });
  const edited = add("rev", "revision", "old.ts");
  add("now", "current-child", "current.ts");
  emit("session_start", {});
  const before = mount("current-child", "current.ts", "current body");
  assert.match(before.paint(), /Read current\.ts/);
  assert.ok(reads > 0);
  const tip = manager.appendCompaction("summary", kept, 1);
  emit("session_compact", { compactionEntry: manager.getEntry(tip) });
  emit("message_start", { message: edited.message });
  edited.message = parentResult("rev", "revision", "edited.ts");
  emit("message_end", { message: edited.message });
  emit("turn_end", {});
  const live = mount("hidden-child", "hidden.ts", "visited");
  emit("session_tree", { oldLeafId: tip, newLeafId: tip });
  assert.match(live.paint(), /Read hidden\.ts[\s\S]*visited/);

  manager.branch(earlier.id);
  emit("session_tree", { oldLeafId: tip, newLeafId: earlier.id });
  assert.match(mount("old-child", "earlier.ts", "past").paint(), /Read earlier\.ts[\s\S]*past/);
  assert.equal(before.paint(), "");
  reads = 0;
  manager.branch(tip);
  emit("session_tree", { oldLeafId: earlier.id, newLeafId: tip });
  assert.equal(reads, 0);
  assert.equal(before.paint(), "");
  const revised = mount("revision", "old.ts", "stale").paint();
  assert.match(revised, /edited\.ts/);
  assert.doesNotMatch(revised, /old\.ts|stale/);
  assert.match(mount("current-child", "current.ts", "restored").paint(), /Read current\.ts[\s\S]*restored/);
});

test("a tree move retires summarized children even if the lookup fails before or during the move", async t => {
  for (const failure of ["before", "during", "return"]) {
    const { manager, add, emit, mount } = await recordedSession(t);
    const hidden = add("old", "same", "a.ts");
    const nested = hidden.message.role === "toolResult" && hidden.message.nestedCalls;
    let reads = 0;
    Object.defineProperty(hidden.message, "nestedCalls", { get() { reads++; return nested; } });
    const kept = manager.appendMessage({ role: "user", content: "active", timestamp: 3 });
    add("current", "same", "a.ts");
    emit("session_start", {});
    const tip = manager.appendCompaction("summary", kept, 1);
    emit("session_compact", { compactionEntry: manager.getEntry(tip) });
    const move = (oldLeafId: string, newLeafId: string) => {
      manager.branch(newLeafId);
      emit("session_tree", { oldLeafId, newLeafId });
    };
    if (failure !== "return") move(tip, hidden.id);
    reads = 0;
    t.mock.method(manager, "getLeafId", () => { throw Error("offline"); }, { times: 1 });
    if (failure === "before") emit("agent_end", {});
    if (failure === "return") move(tip, hidden.id);
    move(hidden.id, tip);
    if (failure === "during") emit("agent_end", {});
    assert.equal(reads, 0, failure);
    assert.match(mount("same", "a.ts", "current body").paint(), /Read a\.ts[\s\S]*1 current body/, failure);
  }
});

test("a same-leaf event after an unobserved append keeps mounted children through compaction", async t => {
  const { manager, add, emit, mount } = await recordedSession(t);
  add("old", "child", "old.ts");
  emit("session_start", {});
  const card = mount("child", "old.ts", "live");
  const kept = manager.appendMessage({ role: "user", content: "active", timestamp: 3 });
  const tip = manager.appendCompaction("summary", kept, 1);
  emit("session_tree", { oldLeafId: tip, newLeafId: tip });
  assert.match(card.paint(), /Read old\.ts[\s\S]*live/);
});

test("a checkpoint preserves pending isolation but a different branch can reuse both IDs", async t => {
  const { manager, fork, add, emit, mount } = await recordedSession(t);
  const sibling = add("parent", "child", "other.ts");
  manager.branch(fork);
  const parent = add("parent", "child", "first.ts");
  emit("session_start", {});
  parent.message = parentResult("parent");
  emit("message_end", { message: parent.message });
  const checkpoint = manager.appendCompaction("summary", parent.id, 1);
  emit("session_compact", { compactionEntry: manager.getEntry(checkpoint) });
  const paused = mount("child", "first.ts", "old body");
  assert.equal(paused.paint(), "");

  manager.branch(sibling.id);
  emit("session_tree", { oldLeafId: checkpoint, newLeafId: sibling.id });
  const current = mount("child", "other.ts", "new body");
  assert.match(current.paint(), /Read other\.ts[\s\S]*new body/);
  emit("agent_end", {});
  assert.equal(paused.paint(), "");
});

for (const [failure, retry] of [["session_tree", "turn_end"], ["agent_end", "session_tree"]] as const) {
  test(`an unavailable ${failure} lookup leaves the revision paused until ${retry}`, async t => {
    const { manager, add, emit, mount } = await recordedSession(t);
    const parent = add("parent", "child", "first.ts");
    emit("session_start", {});
    const child = mount("child", "first.ts", "old body");
    parent.message = parentResult("parent");
    emit("message_end", { message: parent.message });
    const late = mount("child", "first.ts", "delayed body");

    t.mock.method(manager, "getLeafId", () => { throw new Error("unavailable"); }, { times: 1 });
    emit(failure, {});
    child.redraw();
    assert.equal(child.paint(), "");
    assert.equal(late.paint(), "");

    parent.message = parentResult("parent", "child", "recovered.ts");
    emit(retry, {});
    for (const card of [child, late]) {
      assert.match(card.paint(), /recovered\.ts/);
      assert.doesNotMatch(card.paint(), /old body|delayed body/);
      card.deliver("recovered body");
      assert.doesNotMatch(card.paint(), /recovered body/);
    }
  });
}

for (const failure of ["message_start", "session_tree"] as const) {
  test(`a failed ${failure} read before the first revision hint cannot authorize a late body`, async t => {
    const { manager, add, emit, mount } = await recordedSession(t);
    const parent = add("parent", "child", "first.ts");
    emit("session_start", {});
    const child = mount("child", "first.ts", "original");
    t.mock.method(manager, "getLeafId", () => { throw new Error("unavailable"); }, { times: 1 });
    const notice = parentResult("parent");
    emit(failure, { message: notice });
    if (failure === "session_tree") emit("message_end", { message: notice });
    const late = mount("child", "first.ts", "disputed");
    assert.equal(child.paint(), "");
    assert.equal(late.paint(), "");

    parent.message = parentResult("parent", "child", "first.ts");
    if (failure === "message_start") emit("message_end", { message: parent.message });
    emit("turn_end", {});
    child.redraw();
    late.redraw();
    assert.match(child.paint(), /first\.ts/);
    assert.doesNotMatch(child.paint() + late.paint(), /original|disputed/);
  });
}

test("repainting a released child does not replay the previous result into its new request", async t => {
  const { add, emit, mount } = await recordedSession(t);
  const parent = add("parent", "child", "first.ts");
  emit("session_start", {});
  parent.message = parentResult("parent");
  emit("message_end", { message: parent.message });
  const child = mount("child", "first.ts", "old body", true);
  parent.message = parentResult("parent", "child", "final.ts");
  emit("agent_end", {});
  assert.match(child.paint(), /final\.ts/);
  assert.doesNotMatch(child.paint(), /old body/);
  await Promise.resolve();
  child.redraw();
  assert.doesNotMatch(child.paint(), /old body/);
  child.deliver("new body");
  assert.doesNotMatch(child.paint(), /new body/);
});

test("paused children disclose no arguments in either an open or a newly opened inspector", async t => {
  const { add, emit, mount, inspect, inspector } = await recordedSession(t);
  const parent = add("parent", "child", "first.ts");
  emit("session_start", {});
  const child = mount("child", "first.ts", "old body");
  const menu = await inspector();
  const open = () => menu.render(100).map(stripTerminalSequences).join("\n");
  assert.match(open(), /first\.ts/);
  menu.handleInput("\r");
  assert.match(open(), /first\.ts/);

  parent.message = parentResult("parent");
  emit("message_end", { message: parent.message });
  assert.equal(child.paint(), "");
  assert.doesNotMatch(open(), /first\.ts/);
  menu.handleInput("\x1b");
  assert.doesNotMatch(open(), /first\.ts/);
  assert.match(open(), /inactive/i);
  assert.doesNotMatch((await inspect())(), /first\.ts/);

  parent.message = parentResult("parent", "child", "final.ts");
  emit("agent_end", {});
  assert.match(open(), /final\.ts/);
  assert.doesNotMatch(open(), /first\.ts/);
});

test("a live child keeps its first partial result but cannot follow a sibling during an ID collision", async t => {
  const { manager, add, emit, mount, runChild } = await recordedSession(t);
  add("ancestor", "peer", "peer.ts");
  emit("session_start", {});
  const slot = runChild();
  const card = mount("child", "first.ts", "live body");
  emit("message_end", { message: parentResult("ancestor", "child") });
  manager.appendMessage({ ...parentResult("parent"), nestedCalls: { complete: false, calls: [] } });
  emit("session_tree", {});
  assert.match(card.paint(), /live body/);

  manager.branch(slot);
  manager.appendMessage(parentResult("parent", "child", "sibling.ts"));
  emit("session_tree", {});
  assert.equal(card.paint(), "");
  emit("turn_end", {});
  assert.equal(card.paint(), "");
  assert.match(mount("child", "sibling.ts", "new body").paint(), /sibling\.ts[\s\S]*new body/);
});

test("settled children skip unrelated events but still receive local results and parent revisions", async t => {
  const { manager, add, mount, emit } = await recordedSession(t);
  const parent = add("parent", "child", "first.ts");
  emit("session_start", {});
  const one = mount("child", "first.ts", "ONE");
  const two = mount("child", "first.ts", "TWO");
  const visits = t.mock.method(InvocationContinuity.prototype, "evidence");

  const message = assistant({ type: "toolCall", name: "other", id: "next", arguments: {} });
  emit("message_start", { message });
  manager.appendMessage(message);
  emit("message_end", { message });
  emit("tool_execution_start", { toolCallId: "next", toolName: "other", args: {} });
  emit("turn_end", {});
  emit("agent_end", {});
  const checkpoint = manager.appendCompaction("summary", parent.id, 100);
  emit("session_compact", { compactionEntry: manager.getEntry(checkpoint) });
  const content = [{ type: "text" as const, text: "ONE" }];
  one.redraw(content);
  two.redraw();
  assert.equal(visits.mock.callCount(), 0);

  content[0]!.text = "REPLACED";
  one.redraw(content);
  assert.match(one.paint(), /REPLACED/);
  assert.match(two.paint(), /TWO/);
  emit("message_start", { message: parentResult("parent") });
  one.redraw(content);
  assert.equal(one.paint() + two.paint(), "");

  parent.message = parentResult("parent", "child", "fixed.ts");
  emit("message_end", { message: parent.message });
  emit("turn_end", {});
  for (const card of [one, two]) {
    assert.match(card.paint(), /fixed\.ts/);
    assert.doesNotMatch(card.paint(), /first\.ts|ONE|REPLACED|TWO/);
  }
});

test("a saved call serialized before its result does not duplicate the body or lose a call-only fallback", async t => {
  const { manager, root, emit, resolver, close } = await nestedSession();
  t.after(close);
  const args = { query: "needle" };
  const content = [{ type: "text" as const, text: "UNIQUE_BODY" }];
  manager.appendMessage(assistant({ type: "toolCall", name: "lookup", id: "saved", arguments: args }));
  manager.appendMessage({ role: "toolResult", toolName: "lookup", toolCallId: "saved", content, timestamp: 2, isError: false });
  emit("session_start", { reason: "resume" });
  const renderer = resolver("lookup", () => undefined)!;
  const paint = (component: Component) => component.render(100).map(stripTerminalSequences).join(" ");

  for (const separate of [true, false]) {
    let redraw = false;
    const context: RenderContext = { ...keybindings, args, state: {}, toolCallId: "saved", cwd: root, argsComplete: true,
      executionStarted: true, isPartial: true, isError: false, durationMs: undefined, expanded: false, showImages: false,
      outputPad: 1, lastComponent: undefined, invalidate() { redraw = true; } };
    const call = renderer.renderCall!(args, theme, context);
    const header = paint(call);
    assert.match(header, /lookup/);
    if (separate) {
      for (const expanded of [false, true]) {
        const options = { expanded, isPartial: false };
        const result = renderer.renderResult!({ content, details: undefined }, options, theme, { ...context, ...options });
        assert.equal((header + paint(result)).match(/UNIQUE_BODY/g)?.length, 1);
      }
    }

    await Promise.resolve();
    assert.equal(redraw, !separate);
    assert.equal(paint(call).includes("UNIQUE_BODY"), !separate);
  }
});

test("unrelated turns skip a saved direct placement but failures and duplicate results still displace it", async t => {
  const { manager, root, emit, resolver, close } = await nestedSession();
  t.after(close);
  manager.appendMessage(readDeclaration);
  const args = { path: "first.ts" };
  manager.appendMessage(assistant({ type: "toolCall", name: "read", id: "history", arguments: args }));
  const saved = { role: "toolResult" as const, toolCallId: "history", toolName: "read",
    content: [{ type: "text" as const, text: "SAVED" }], timestamp: 1, isError: false };
  const pin = manager.appendMessage(saved);
  emit("session_start", {});
  const context: RenderContext = { ...keybindings, args, state: {}, toolCallId: "history", cwd: root, argsComplete: true,
    executionStarted: true, isPartial: false, isError: false, durationMs: undefined, expanded: true, showImages: false,
    outputPad: 1, lastComponent: undefined, invalidate() {} };
  const card = resolver("read", () => undefined)!.renderCall!(args, theme, context);
  const paint = () => card.render(100).map(stripTerminalSequences).join(" ");
  assert.match(paint(), /first\.ts.*SAVED/);

  const visits = t.mock.method(InvocationContinuity.prototype, "evidence");
  const message = assistant({ type: "toolCall", name: "other", id: "next", arguments: {} });
  emit("message_start", { message });
  emit("message_end", { message });
  emit("tool_execution_start", { toolCallId: "next", toolName: "other", args: {} });
  emit("turn_end", {});
  emit("agent_end", {});
  assert.equal(visits.mock.callCount(), 0);

  const broken = { cwd: root, sessionManager: { getSessionId() { throw new Error("unavailable"); } } } as unknown as ExtensionContext;
  emit("turn_end", {}, broken);
  assert.equal(paint(), "");
  emit("turn_end", {});
  assert.match(paint(), /first\.ts.*SAVED/);

  manager.appendMessage({ ...saved, content: [{ type: "text", text: "SECOND" }] });
  emit("turn_end", {});
  assert.equal(paint(), "");
  manager.branch(pin);
  emit("session_tree", {});
  assert.equal(paint(), "");
});

test("a late child alias can displace a saved direct card before its first paint", async t => {
  for (const delivery of ["start", "result", "rewrite"]) {
    const { manager, root, emit, resolver, close } = await nestedSession();
    try {
      manager.appendMessage(readDeclaration);
      const args = { path: "same.ts" };
      const message = assistant({ type: "toolCall", name: "read", id: "alias", arguments: args });
      message.content.push({ type: "toolCall", name: "codemode", id: "parent", arguments: {} });
      emit("session_start", {});
      emit("message_start", { message });
      manager.appendMessage(message);
      manager.appendMessage({ role: "toolResult", toolCallId: "alias", toolName: "read", isError: false, timestamp: 2,
        content: [{ type: "text", text: "DIRECT" }] });
      const prior = delivery === "rewrite" ? manager.getEntry(manager.appendMessage(parentResult("parent"))) : undefined;
      emit("turn_end", {});
      const context: RenderContext = { ...keybindings, args, state: {}, toolCallId: "alias", cwd: root, argsComplete: true,
        executionStarted: true, isPartial: false, isError: false, durationMs: undefined, expanded: true, showImages: false,
        outputPad: 1, lastComponent: undefined, invalidate() {} };
      const card = resolver("read", () => undefined)!.renderCall!(args, theme, context);

      if (delivery === "start") {
        emit("tool_execution_start", { parentToolCallId: "parent", toolCallId: "alias", toolName: "read", args });
      } else {
        const result: ToolResultMessage = { ...parentResult("parent"), nestedCalls: { complete: true, calls: [
          { id: "alias", name: "read", status: "ok", arguments: args },
        ] } };
        if (prior?.type === "message") {
          prior.message = result;
          emit("message_end", { message: result });
        } else manager.appendMessage(result);
        emit("turn_end", {});
      }
      assert.deepEqual(card.render(100), [], delivery);
    } finally { await close(); }
  }
});

test("a byte-only recording preserves only the matching live patch, including late group mounts", async t => {
  const { manager, emit, resolver, root, close } = await nestedSession(compileProjection, compareUnrefined);
  t.after(close);
  const args = { input: "*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n*** End Patch" };
  const child = { parentToolCallId: "parent", toolCallId: "child", toolName: "apply_patch" };
  const msg = assistant({ type: "toolCall", id: "parent", name: "codemode", arguments: {} });
  const saved: ToolResultMessage = { ...parentResult("parent"), nestedCalls: { complete: false, calls: [
    { id: "child", name: child.toolName, status: "ok", argumentsBytes: Buffer.byteLength(JSON.stringify(args)) },
  ] } };
  const renderer = resolver(child.toolName, () => undefined)!;
  function mount(input = args.input, executionStarted = true, durationMs?: number) {
    const copy = { input };
    const context: RenderContext = { ...keybindings, args: copy, state: {}, cwd: root, toolCallId: child.toolCallId,
      expanded: true, argsComplete: true, executionStarted, isPartial: false, isError: false,
      durationMs, showImages: true, outputPad: 1, lastComponent: undefined, invalidate() {} };
    const call = renderer.renderCall!(copy, theme, context);
    return () => call.render(100).map(stripTerminalSequences).join(" ");
  }

  emit("session_start", {});
  manager.appendMessage({ ...readDeclaration, toolsAdded: [{ name: child.toolName, description: "Patch files",
    parameters: { type: "object", required: ["input"], properties: { input: { type: "string", description: "Codex apply_patch text" } } } }] });
  emit("message_start", { message: msg });
  manager.appendMessage(msg);
  emit("message_end", { message: msg });
  emit("tool_execution_start", { toolCallId: "parent", toolName: "codemode", args: {} });
  emit("tool_execution_start", { ...child, args });
  const early = mount();
  emit("tool_execution_end", { ...child, result: { content: [] }, isError: false });
  emit("message_start", { message: saved });
  const entry = manager.getEntry(manager.appendMessage(saved));
  emit("message_end", { message: saved });
  emit("turn_end", {});

  function checkPatch(frame: string, after?: "new" | "bad") {
    assert.deepEqual(frame.match(/[+-] (?:old|new|bad)\b/g) ?? [], after ? ["- old", `+ ${after}`] : [], frame);
    assert.doesNotMatch(frame, /✓|Begin Patch/);
    if (after) assert.match(frame, /^• .*a\.ts/);
  }
  function checkReplay(durationMs?: number) {
    const matched = mount(args.input, false, durationMs)();
    checkPatch(matched, "new");
    const unmatched = mount(args.input.replace("new", "bad"), false, durationMs)();
    checkPatch(unmatched, "bad");
    assert.ok(unmatched.includes(child.toolName));
    assert.ok(!matched.includes(child.toolName));
    return matched;
  }

  emit("message_start", { message: { ...msg, content: [] } });
  const savedFrame = checkReplay();
  const during = mount()();
  checkPatch(during, "new");
  assert.ok(during.includes(child.toolName));
  const next = assistant({ type: "toolCall", id: "next", name: "codemode", arguments: {} });
  emit("message_end", { message: next });
  manager.appendMessage(next);
  emit("tool_execution_start", { toolCallId: "next", toolName: "codemode", args: {} });
  assert.equal(checkReplay(7), savedFrame);
  emit("agent_end", {});

  assert.equal(mount()(), savedFrame);
  assert.equal(early(), savedFrame);
  checkPatch(mount(args.input.replace("new", "bad"))());

  assert.ok(entry?.type === "message");
  entry.message = { ...saved, timestamp: 3 };
  emit("message_end", { message: entry.message });
  emit("turn_end", {});
  checkPatch(mount()());
  emit("session_start", {});
  checkPatch(mount()());
});

test("placements of one stored slot share preparation and paint without reading the branch", async t => {
  const compile = t.mock.fn(compileProjection);
  const { manager, emit, resolver, root, close } = await nestedSession(compile);
  t.after(close);
  manager.appendMessage(readDeclaration);
  let argumentScans = 0;
  const args = new Proxy({ path: "one.ts" }, { ownKeys(target) { argumentScans++; return Reflect.ownKeys(target); } });
  manager.appendMessage(assistant({ type: "toolCall", id: "one", name: "read", arguments: args }));
  let scans = 0;
  const details = new Proxy({ lines: 1 }, { ownKeys(target) { scans++; return Reflect.ownKeys(target); } });
  const content = [{ type: "text" as const, text: "ONE_BODY" }];
  manager.appendMessage({ role: "toolResult", toolCallId: "one", toolName: "read", isError: false,
    details, content, timestamp: 2 });
  emit("session_start", {});
  const getEntry = t.mock.method(manager, "getEntry");
  const getBranch = t.mock.method(manager, "getBranch");
  const renderer = resolver("read", () => undefined)!;
  const context = (): RenderContext => ({ ...keybindings, args, cwd: root, state: {},
    toolCallId: "one", expanded: true, isPartial: false, isError: false, argsComplete: true, executionStarted: true,
    durationMs: 2000, showImages: false, outputPad: 1, lastComponent: undefined, invalidate() {} });
  const mount = () => renderer.renderCall!(args, theme, context());
  const current = context();
  const before = argumentScans;
  const first = renderer.renderCall!(args, theme, current);
  assert.equal(argumentScans - before, 1);
  const baseline = scans;
  assert.ok(baseline > 0);
  const cards = [first, mount(), mount()];
  assert.equal(compile.mock.callCount(), 0);
  args.path = "changed.ts";
  content[0]!.text = "CHANGED_AFTER_PUBLICATION";
  for (const card of cards) for (const width of [80, 100]) {
    const paint = card.render(width).map(stripTerminalSequences).join(" ");
    assert.match(paint, /one\.ts.*ONE_BODY/);
    assert.doesNotMatch(paint, /2\.0s/);
  }
  for (let i = 0; i < 3; i++) {
    const stale = renderer.renderResult!({ content: [{ type: "text", text: "stale" }], details },
      { expanded: true, isPartial: false }, theme, current);
    assert.doesNotMatch(stale.render(100).join(" "), /stale/);
  }
  assert.equal(scans, baseline);
  assert.equal(compile.mock.callCount(), 1);
  assert.equal(getEntry.mock.callCount() + getBranch.mock.callCount(), 0);
});

test("optional child placement never changes the direct card or its next delivery", async () => {
  async function trace(mount: "none" | "before" | "after" | "parts" | "snapshot", collision: boolean) {
    const { root, manager, emit, resolver, close } = await nestedSession();
    try {
      manager.appendMessage(readDeclaration);
      const parent: ToolCall = { type: "toolCall", id: "p", name: "codemode", arguments: {} };
      const direct: ToolCall = { type: "toolCall", id: "direct", name: "read", arguments: { path: "direct.ts" } };
      const message = assistant(parent);
      message.content.push(direct);
      emit("session_start", {});
      emit("agent_start", {});
      emit("message_start", { message });
      manager.appendMessage(message);
      emit("message_end", { message });
      emit("tool_execution_start", { toolCallId: "p", toolName: "codemode", args: parent.arguments });

      const renderer = resolver("read", () => undefined)!;
      function place(id: string, args: unknown) {
        const context: RenderContext = { ...keybindings, args, state: {}, toolCallId: id, cwd: root,
          argsComplete: true, executionStarted: false, isPartial: false, isError: false, durationMs: undefined,
          expanded: true, showImages: false, outputPad: 1, lastComponent: undefined, invalidate() {} };
        const call = renderer.renderCall!(args, theme, context) as RowComponent;
        let body: Component | undefined;
        return {
          call,
          deliver(text: string) {
            body = renderer.renderResult!({ content: [{ type: "text", text }], details: undefined },
              { expanded: true, isPartial: false }, theme, context);
          },
          paint: () => [...call.render(100), ...body?.render(100) ?? []].map(stripTerminalSequences).join(" "),
        };
      }

      const card = place(direct.id, direct.arguments);
      const id = collision ? direct.id : "nested";
      const edge = { toolCallId: id, toolName: "read", parentToolCallId: "p", args: { path: "nested.ts" } };
      let child = mount === "before" ? place(id, edge.args) : undefined;
      emit("tool_execution_start", edge);
      if (mount !== "none") child ??= place(id, edge.args);
      if (mount === "parts") child!.call[compositionParts].source.render(80);
      if (mount === "snapshot") child!.call[compositionParts].admitNested({ identity: "p/n", arguments: { path: "owned.ts" }, complete: true });
      emit("tool_execution_end", { ...edge, result: {}, isError: false });
      child?.deliver("NESTED");
      if (child && !collision && mount !== "snapshot") assert.match(child.paint(), /Read nested\.ts.*NESTED/);
      card.deliver("CALLBACK");
      const before = card.paint();

      if (mount === "snapshot") child!.call[compositionParts].withdraw();
      const saved = manager.appendMessage({ role: "toolResult", toolCallId: direct.id, toolName: "read",
        isError: false, timestamp: 2, content: [{ type: "text", text: "STORED" }] });
      emit("turn_end", { toolResultEntryIds: [saved] });
      const after = card.paint();
      card.deliver("LATE");
      assert.equal(card.paint(), after);
      return { before, after };
    } finally { await close(); }
  }

  for (const collision of [true, false]) {
    const standalone = await trace("none", collision);
    assert.equal(standalone.before.includes("CALLBACK"), !collision);
    assert.match(standalone.after, /Read direct\.ts.*STORED/);
    for (const mount of ["before", "after", "parts", "snapshot"] as const) {
      assert.deepEqual(await trace(mount, collision), standalone, mount);
    }
  }
});

test("a first write follows the current parent without suspending an older namesake", async t => {
  const { manager, add, mount, emit, runChild } = await recordedSession(t);
  add("parent", "previous", "previous.ts");
  emit("session_start", {});
  const older = mount("previous", "previous.ts", "PREVIOUS");
  runChild();
  const current = mount("child", "first.ts", "LIVE");
  const message = parentResult("parent", "child", "first.ts");
  for (const hook of ["message_start", "message_end"]) {
    emit(hook, { message });
    assert.match(current.paint(), /LIVE/);
    assert.match(older.paint(), /PREVIOUS/);
  }
  manager.appendMessage(message);
  emit("tool_execution_start", { toolCallId: "long", toolName: "waiting" });
  assert.match(current.paint(), /LIVE/);
  assert.match(older.paint(), /PREVIOUS/);
});

for (const order of ["before", "between", "after", "incomplete"] as const) {
  test("first summary corrected " + order + " our handlers settles at the next sibling", async t => {
    const { manager, mount, emit, runChild } = await recordedSession(t);
    emit("session_start", {});
    runChild();
    const current = mount("child", "first.ts", "LIVE");
    const message = parentResult("parent", "child", "first.ts");
    const correct = () => { message.nestedCalls!.calls[0]!.arguments = { path: "corrected.ts" }; };
    if (order === "before") correct();
    if (order === "incomplete") message.nestedCalls = { complete: false, calls: [] };
    emit("message_start", { message });
    if (order === "between") correct();
    emit("message_end", { message });
    if (order === "after") correct();

    if (order === "before" || order === "between") assert.equal(current.paint(), "");
    else assert.match(current.paint(), /LIVE/);
    manager.appendMessage(message);
    emit("tool_execution_start", { toolCallId: "long", toolName: "waiting" });
    if (order === "incomplete") {
      assert.match(current.paint(), /first\.ts[\s\S]*LIVE/);
    } else {
      assert.match(current.paint(), /corrected\.ts/);
      current.deliver("unproven");
      assert.doesNotMatch(current.paint(), /first\.ts|LIVE|unproven/);
    }
  });
}

test("releasing one write cannot publish through a different parent's open write", async t => {
  const { add, mount, emit } = await recordedSession(t);
  const first = add("first", "one", "one.ts");
  const second = add("second", "two", "two.ts");
  emit("session_start", {});
  const one = mount("one", "one.ts", "one body");
  emit("message_start", { message: parentResult("first", "shared") });
  emit("message_start", { message: parentResult("second", "shared") });
  const late = mount("shared", "unknown.ts", "disputed");
  assert.equal(late.paint(), "");
  first.message = parentResult("first", "one", "corrected.ts");
  emit("message_end", { message: first.message });
  emit("tool_execution_start", { toolCallId: "next", toolName: "waiting" });
  assert.equal(one.paint(), "", "a sibling start cannot close an existing-entry edit");
  assert.equal(late.paint(), "");

  second.message = parentResult("second", "shared", "restored.ts");
  emit("message_end", { message: second.message });
  emit("turn_end", {});
  assert.match(one.paint(), /corrected\.ts/);
  assert.match(late.paint(), /restored\.ts/);
  assert.doesNotMatch(late.paint(), /disputed/);
});

test("a retry during another announcement cannot publish that intermediate record", async t => {
  const { manager, add, emit, mount } = await recordedSession(t);
  const parent = add("parent", "child", "first.ts");
  emit("session_start", {});
  const child = mount("child", "first.ts", "previous");
  emit("message_end", { message: parent.message });
  t.mock.method(manager, "getLeafId", () => { throw new Error("unavailable"); }, { times: 1 });
  emit("turn_end", {});
  parent.message = parentResult("parent", "child", "intermediate.ts");
  emit("message_end", { message: parent.message });
  assert.equal(child.paint(), "");
  parent.message = parentResult("parent", "child", "confirmed.ts");
  emit("agent_end", {});
  assert.match(child.paint(), /confirmed\.ts/);
  assert.doesNotMatch(child.paint(), /previous|intermediate/);
});

test("an unconsumed delivery cannot cross a correction at first append", async t => {
  const { manager, emit, mount } = await recordedSession(t);
  emit("session_start", {});
  const message = assistant({ type: "toolCall", id: "parent", name: "codemode", arguments: {} });
  emit("message_start", { message });
  manager.appendMessage(message);
  emit("message_end", { message });
  const edge = { parentToolCallId: "parent", toolCallId: "child", toolName: "read" };
  emit("tool_execution_start", { ...edge, args: { path: "first.ts" } });
  const child = mount("child", "first.ts", "previous");
  const content = [{ type: "text" as const, text: "stale delivery" }];
  emit("tool_execution_end", { ...edge, result: { content }, isError: false });
  const notice = parentResult("parent", "child", "first.ts");
  emit("message_start", { message: notice });
  emit("message_end", { message: notice });
  manager.appendMessage(parentResult("parent", "child", "confirmed.ts"));
  emit("turn_end", {});
  child.redraw(content);
  assert.match(child.paint(), /confirmed\.ts/);
  assert.doesNotMatch(child.paint(), /previous|stale delivery/);
});

for (const started of [false, true]) {
  test(`reused parent and child IDs require a current edge (start observed: ${started})`, async t => {
    const { manager, add, mount, emit } = await recordedSession(t);
    const parent = add("parent", "child", "older.ts");
    emit("session_start", {});
    const older = mount("child", "older.ts", "original");
    emit("message_end", { message: parent.message });
    emit("turn_end", {});

    const message = assistant({ type: "toolCall", id: "parent", name: "codemode", arguments: {} });
    emit("message_start", { message });
    manager.appendMessage(message);
    emit("message_end", { message });
    emit("tool_execution_start", { toolCallId: "parent", toolName: "codemode" });
    const edge = { parentToolCallId: "parent", toolCallId: "child", toolName: "read" };
    if (started) emit("tool_execution_start", { ...edge, args: { path: "current.ts" } });
    const current = started ? mount("child", "current.ts", "partial") : undefined;
    if (current) assert.match(current.paint(), /current\.ts[\s\S]*partial/);

    const content = [{ type: "text" as const, text: "new result" }];
    emit("tool_execution_end", { ...edge, result: { content }, isError: false });
    older.redraw(content);
    assert.match(older.paint(), /older\.ts/);
    assert.doesNotMatch(older.paint(), /original|partial|new result/);
    if (current) {
      assert.doesNotMatch(current.paint(), /partial/);
      current.redraw(content);
      assert.match(current.paint(), /current\.ts[\s\S]*new result/);
    }
  });
}

test("a bare end, a reused array or a copy cannot prove execution of a revised request", async t => {
  const { add, mount, emit } = await recordedSession(t);
  const parent = add("parent", "child", "first.ts");
  emit("session_start", {});
  const one = mount("child", "first.ts", "old", true);
  const two = mount("child", "first.ts", "old", true);
  parent.message = parentResult("parent", "child", "changed.ts");
  emit("message_end", { message: parent.message });
  const content = [{ type: "text" as const, text: "verified" }];
  const delivery = { toolCallId: "child", toolName: "read", parentToolCallId: "parent", result: { content }, isError: false };
  emit("tool_execution_end", delivery);
  emit("turn_end", {});
  one.redraw(content);
  assert.doesNotMatch(one.paint(), /verified/);
  emit("tool_execution_end", { ...delivery, parentToolCallId: "other" });
  one.redraw(content);
  assert.doesNotMatch(one.paint(), /verified/);
  emit("tool_execution_end", delivery);
  one.redraw(structuredClone(content));
  two.deliver("unrelated");
  assert.doesNotMatch(one.paint() + two.paint(), /verified|unrelated/);
  one.redraw(content);
  assert.match(one.paint(), /changed\.ts/);
  assert.doesNotMatch(one.paint(), /verified/);
  const fresh = [{ type: "text" as const, text: "bare end" }];
  emit("tool_execution_end", { ...delivery, result: { content: fresh } });
  two.redraw(fresh);
  assert.doesNotMatch(two.paint(), /bare end/);
  one.deliver("replay");
  assert.doesNotMatch(one.paint(), /replay/);
  assert.doesNotMatch(two.paint(), /verified/);
});

test("a consumer can revise a declaration in place when it replaces a nested snapshot", async t => {
  const { emit, mount } = await recordedSession(t);
  emit("session_start", {});
  const card = mount("owned", "item.ts", "local");
  const parts = (card.call as RowComponent)[compositionParts];
  const { description, parameters } = readDeclaration.toolsAdded[0]!;
  const declaration = { description, input: { kind: "json" as const, schema: structuredClone(parameters) } };
  const publish = () => {
    assert.ok(parts.admitNested({ identity: "own", arguments: { path: "item.ts" }, complete: true, declaration,
      result: { content: [], isError: false } }));
    return parts.header.render(100).map(stripTerminalSequences).join("\n");
  };

  assert.match(publish(), /Read item\.ts/);
  declaration.input.schema.properties.path.type = "number";
  const revised = publish();
  assert.match(revised, /item\.ts/);
  assert.doesNotMatch(revised, /Read item\.ts/);
});

test("a late hint cannot reactivate a removed child, but an explicit snapshot can take over", async t => {
  const { add, mount, emit } = await recordedSession(t);
  const parent = add("parent", "child", "first.ts");
  emit("session_start", {});
  emit("message_start", { message: parent.message });
  const late = mount("child", "first.ts", "disputed");
  parent.message = parentResult("parent");
  emit("message_end", { message: parent.message });
  emit("agent_end", {});
  late.deliver("copy");
  assert.equal(late.paint(), "");
  const parts = (late.call as RowComponent)[compositionParts];
  assert.equal(parts.admitNested({ identity: "own", arguments: null, complete: true }), true);
  late.deliver("stale");
  assert.match(late.paint(), /null/);
  assert.doesNotMatch(late.paint(), /first|copy|stale|disputed/);
  parts.withdraw();
  late.redraw();
  assert.equal(late.paint(), "");
  assert.equal(parts.admitNested({ identity: "other", arguments: null, complete: true }), false);
  assert.equal(parts.admitNested({ identity: "own", arguments: { answer: 42 }, complete: true }), true);
  emit("session_start", {});
  assert.equal(parts.admitNested({ identity: "own", arguments: null, complete: true }), false);
});

test("generated child histories keep each delivered body with its own request and branch", async t => {
  const { manager, add, emit, mount } = await recordedSession(t);
  add("ancestor", "peer", "peer.ts");
  const parent = add("parent", "child", "file0.ts");
  assert.ok(parent.parentId);
  manager.branch(parent.parentId);
  const sibling = manager.appendMessage(parentResult("parent", "child", "sibling.ts"));
  manager.branch(parent.parentId);
  const incomplete = manager.appendMessage({ ...parentResult("parent"), nestedCalls: { complete: false, calls: [] } });

  for (let seed = 1; seed <= 64; seed++) {
    let state = Math.imul(seed, 0x9e3779b1);
    const pick = <T>(...items: T[]) => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return items[Math.floor(state / 2 ** 32 * items.length)]!;
    };

    let path = "file0.ts";
    let paused = false, revised = false;
    const lateBinding = seed % 4 === 0;
    parent.message = parentResult("parent", lateBinding ? "other" : "child", path);
    manager.branch(parent.id);
    emit("session_start", {});

    // The model tracks only the last accepted delivery for each mounted card.
    const cards = new Map<ReturnType<typeof mount>, string | undefined>();
    const trace: string[] = [];
    const check = () => {
      for (const [card, body] of cards) {
        const text = card.paint();
        const why = `seed ${seed}, ${trace.join(" → ")}: ${text}`;
        if (paused) assert.equal(text, "", why);
        else {
          const expected = body === undefined ? [path] : [path, body];
          assert.deepEqual(text.match(/\w+\.ts|BODY\d+/g), expected, why);
        }
      }
    };

    for (let i = 0; i < 16; i++) {
      const action = i === 0 ? "mount" : i === 1 && lateBinding ? "announce"
        : pick("announce", "omit", "mount", "deliver", "error", "partial", "redraw", "compact", "turn_end", "agent_end");
      if (action === "turn_end" && pick(true, false)) {
        const omit = pick(true, false);
        trace.push(omit ? "context_edit:omit" : "context_edit:replace");
        manager.appendContextEdit(parent.id, omit ? null : { content: [{ type: "text", text: "redacted" }] });
      }
      trace.push(action);
      const body = `BODY${i}`;
      if (action === "mount") {
        cards.set(mount("child", path, body, pick(true, false)), paused || revised ? undefined : body);
      } else if (action === "deliver") {
        const card = pick(...cards.keys());
        card.deliver(body);
        if (!paused && cards.get(card) !== undefined) cards.set(card, body);
      } else if (action === "error" || action === "partial") {
        // The recorded child succeeded. Neither callback can replace the last accepted body.
        pick(...cards.keys()).redraw([{ type: "text", text: body }], action);
      } else if (action === "redraw") {
        for (const card of cards.keys()) card.redraw();
      } else if (action === "compact") {
        const checkpoint = manager.appendCompaction("summary", parent.id, 1);
        emit("session_compact", { compactionEntry: manager.getEntry(checkpoint) });
      } else if (action === "announce" || action === "omit") {
        paused = true;
        for (const card of cards.keys()) cards.set(card, undefined);
        const message = parentResult("parent", action === "omit" ? undefined : "child");
        if (pick(true, false)) parent.message = message;
        emit("message_end", { message });
      } else {
        if (paused) {
          revised = true;
          path = `file${i}.ts`;
          parent.message = parentResult("parent", "child", path);
        }
        if (paused && pick(true, false)) {
          trace.push("retry");
          t.mock.method(manager, "getLeafId", () => { throw new Error("unavailable"); }, { times: 1 });
          emit(action, {});
          for (const card of cards.keys()) card.redraw();
          check();
          emit("session_tree", {});
        } else emit(action, {});
        paused = false;
      }
      await Promise.resolve();
      check();
    }

    if (!paused && pick(true, false)) {
      trace.push("collision");
      emit("message_end", { message: parentResult("ancestor", "child") });
      check();
    }

    for (const leaf of pick([sibling], [incomplete, sibling])) {
      manager.branch(leaf);
      emit("session_tree", {});
      for (const card of cards.keys()) {
        const why = `seed ${seed}, ${trace.join(" → ")} → ${leaf === sibling ? "sibling" : "incomplete"}`;
        assert.equal(card.paint(), "", why);
        card.redraw();
        assert.equal(card.paint(), "", why);
      }
    }
    emit("agent_end", {});
    for (const card of cards.keys()) assert.equal(card.paint(), "", `seed ${seed}, after branch settlement`);
    assert.match(mount("child", "sibling.ts", "FRESH").paint(), /sibling\.ts[\s\S]*FRESH/);
  }
});

test("corrections and removals belong to a result pin, independently of mounted cards", async t => {
  const { manager, fork, add, emit, mount } = await recordedSession(t);
  const parent = add("parent", "child", "old.ts");
  const pin = parent.id;
  const slot = parent.parentId!;
  manager.branch(slot);
  const other = manager.appendMessage(parentResult("parent", "child", "other.ts"));
  for (const count of [0, 1, 3]) for (const change of ["edit", "remove", "bytes", "same"]) {
    manager.branch(pin);
    parent.message = parentResult("parent", "child", "old.ts");
    if (change === "bytes") {
      parent.message.nestedCalls = { complete: false, calls: [{ id: "child", name: "read", argumentsBytes: 9100, status: "ok" }] };
    }
    emit("session_start", {});
    const before = Array.from({ length: count }, () => mount("child", "old.ts", "original"));
    emit("message_start", { message: parent.message });
    const removed = change === "remove" || change === "bytes";
    const path = change === "edit" ? "edited.ts" : "old.ts";
    parent.message = removed ? { ...parentResult("parent"), nestedCalls: { calls: [], complete: false } }
      : parentResult("parent", "child", path);
    emit("message_end", { message: parent.message });
    emit("turn_end", {});
    for (const card of before) assert.doesNotMatch(card.paint(), /original/);

    for (const returnToPin of [false, true]) {
      if (returnToPin) {
        manager.branch(fork);
        emit("session_tree", {});
        manager.branch(pin);
        emit("session_tree", {});
      }
      for (const args of ["old.ts", "edited.ts"]) {
        const card = mount("child", args, "replayed");
        card.deliver("copy");
        const rendered = card.paint();
        assert.doesNotMatch(rendered, /original|replayed|copy/);
        if (!removed) assert.ok(rendered.includes(path), [change, count, args, rendered].join(" "));
        else if (args === "old.ts" || change === "bytes") assert.equal(rendered, "");
        else assert.match(rendered, /edited\.ts/);
      }
    }
    manager.branch(other);
    emit("session_tree", {});
    assert.match(mount("child", "other.ts", "independent").paint(), /other\.ts[\s\S]*independent/);
    manager.branch(pin);
    emit("session_start", {});
    assert.match(mount("child", path, "new session").paint(), /new session/);
  }
});

test("a direct start with the same ID cannot erase the live child or defeat a complete removal", async t => {
  for (const first of ["direct", "child"]) for (const late of [false, true]) {
    const { manager, emit, mount } = await recordedSession(t);
    const parent: ToolCall = { type: "toolCall", id: "p", name: "codemode", arguments: {} };
    const direct: ToolCall = { type: "toolCall", id: "p/1", name: "bash", arguments: { command: "true" } };
    const message = assistant(parent);
    message.content.push(direct);
    emit("session_start", {});
    emit("agent_start", {});
    emit("message_start", { message });
    emit("message_end", { message });
    const messageEntryId = manager.appendMessage(message);
    const start = (call: ToolCall) => emit("tool_execution_start", { toolCallId: call.id, toolName: call.name, args: call.arguments });
    start(parent);
    const edge = { parentToolCallId: "p", toolCallId: "p/1", toolName: "read" };
    if (first === "direct") start(direct);
    emit("tool_execution_start", { ...edge, args: { path: "child.ts" } });
    const card = mount("p/1", "child.ts", "provisional");
    if (first === "child") start(direct);
    assert.match(card.paint(), /child\.ts/);

    const end = () => emit("tool_execution_end", { ...edge, result: { content: [] }, isError: false });
    if (!late) end();
    const saved = { ...parentResult("p"), nestedCalls: { complete: true, calls: [] } };
    emit("message_start", { message: saved });
    emit("message_end", { message: saved });
    const pin = manager.appendMessage(saved);
    emit("turn_end", { messageEntryId, toolResultEntryIds: [pin] });
    emit("agent_end", {});
    if (late) end();
    assert.equal(card.paint(), "");
    assert.equal(mount("p/1", "child.ts", "replay").paint(), "");
  }
});

test("a correction still protects a new card while the tip is unreadable and after a later removal", async t => {
  for (const failure of ["getSessionId", "getLeafId", "getBranch"] as const) {
    const { manager, add, emit, mount } = await recordedSession(t);
    const parent = add("parent", "child", "original.ts");
    emit("session_start", {});
    const revise = (message: ToolResultMessage) => {
      emit("message_start", { message: parent.message });
      parent.message = message;
      emit("message_end", { message });
      emit("turn_end", {});
    };
    revise(parentResult("parent", "child", "corrected.ts"));

    if (failure === "getBranch") manager.appendMessage({ role: "user", content: "append", timestamp: 3 });
    if (failure === "getBranch") t.mock.method(manager, "getEntry", () => undefined, { times: 1 });
    t.mock.method(manager, failure, () => { throw Error("offline"); }, { times: 1 });
    emit("session_tree", {});
    const during = mount("child", "original.ts", "stale");
    assert.equal(during.paint(), "");
    emit("session_tree", {});
    assert.match(during.paint(), /corrected\.ts/);
    assert.doesNotMatch(during.paint(), /stale|original\.ts/);

    revise(parentResult("parent"));
    for (const path of ["original.ts", "corrected.ts"]) assert.equal(mount("child", path, "replay").paint(), "");
    const independent = mount("child", "other.ts", "unproven").paint();
    assert.match(independent, /other\.ts/);
    assert.doesNotMatch(independent, /unproven/);
  }
});

test("another mount and a handoff cannot forget a revision or resurrect its discarded result", async t => {
  const { add, emit, mount } = await recordedSession(t);
  const parent = add("parent", "child", "a.ts");
  emit("session_start", {});
  const card = mount("child", "a.ts", "original");
  for (const path of ["b.ts", "a.ts"]) {
    parent.message = parentResult("parent", "child", path);
    emit("message_end", { message: parent.message });
    emit("turn_end", {});
  }
  const parts = (card.call as RowComponent)[compositionParts];
  assert.ok(parts.admitNested({ identity: "explicit", arguments: null, complete: true }));
  assert.match(card.paint(), /null/);
  const late = mount("child", "a.ts", "original");
  parts.withdraw();
  assert.equal(card.paint(), "");
  assert.match(late.paint(), /a\.ts/);
  assert.doesNotMatch(late.paint(), /original/);
});

test("new duplicate parents do not revoke an older pin, but a concurrent edit does", async t => {
  const { manager, add, emit, mount } = await recordedSession(t);
  for (const id of ["", "parent"]) for (const edit of [false, true]) {
    const previous = add(id, "previous", "old.ts");
    emit("session_start", {});
    const before = mount("previous", "old.ts", "EXISTING");
    const call: ToolCall = { type: "toolCall", id, name: "codemode", arguments: {} };
    const message = assistant(call);
    message.content.push(structuredClone(call));
    emit("message_start", { message });
    const messageEntryId = manager.appendMessage(message);
    emit("message_end", { message });
    const toolResultEntryIds = [];
    for (const child of ["a", "b"]) {
      const result = parentResult(id, child, child + ".ts");
      emit("message_start", { message: result });
      emit("message_end", { message: result });
      toolResultEntryIds.push(manager.appendMessage(result));
    }
    if (edit) emit("message_end", { message: previous.message });
    emit("turn_end", { messageEntryId, toolResultEntryIds });
    assert.equal(before.paint().includes("EXISTING"), !edit);
  }
});

test("a failed read before the assistant commits preserves the original stream only", async t => {
  const { manager, emit, mount } = await recordedSession(t);
  for (const mode of ["original", "duplicate", "other"]) {
    emit("session_start", {});
    const parent: ToolCall = { type: "toolCall", id: "p", name: "codemode", arguments: {} };
    const message = assistant(parent);
    if (mode === "duplicate") message.content.push(structuredClone(parent));
    emit("message_start", { message });
    emit("message_end", { message });
    const edge = { parentToolCallId: "p", toolCallId: "child", toolName: "read" };
    t.mock.method(manager, "getLeafId", () => { throw new Error("retry"); }, { times: 1 });
    emit("tool_execution_start", { ...edge, args: { path: "first.ts" } });
    const content = [{ type: "text" as const, text: "SAMPLE" }];
    emit("tool_execution_end", { ...edge, result: { content }, isError: false, durationMs: 1 });
    if (mode === "other") emit("message_start", { message: structuredClone(message) });
    manager.appendMessage(structuredClone(message));
    emit("session_tree", {});
    const card = mount("child", "first.ts", "stale");
    card.redraw(content);
    assert.equal(card.paint().includes("SAMPLE"), mode === "original", mode);
    if (mode === "original") assert.match(card.paint(), /Read first\.ts/);
  }
});

test("a dormant restriction cannot turn a failed read on another branch into a pending write", async t => {
  const { manager, fork, add, emit, mount } = await recordedSession(t);
  const old = add("old", "child", "old.ts");
  emit("session_start", {});
  emit("message_start", { message: old.message });
  old.message = parentResult("old");
  emit("message_end", { message: old.message });
  emit("turn_end", {});

  manager.branch(fork);
  add("other", "child", "other.ts");
  emit("session_tree", {});
  t.mock.method(manager, "getLeafId", () => { throw Error("offline"); }, { times: 1 });
  emit("session_tree", {});
  const card = mount("child", "other.ts", "while offline");
  assert.equal(card.paint(), "");
  emit("session_tree", {});
  card.deliver("current");
  assert.match(card.paint(), /other\.ts[\s\S]*current/);
});
