import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { AgentSession, ExtensionRunner, ToolExecutionComponent, initTheme, InteractiveMode, SessionManager, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import { compareUnrefined } from "./render-context.ts";
import { ToolViewsRuntime } from "../../src/host/runtime.ts";
import { compileProjection } from "../../src/projection/index.ts";
import { buildDiffPresentation } from "../../src/diff/index.ts";
import { renderToolDiff } from "../../src/display/diff.ts";
import { stripTerminalSequences, Text, type Component } from "@earendil-works/pi-tui";

initTheme("light", false);

function assistant(...content: ToolCall[]): AssistantMessage {
  return { role: "assistant", content, stopReason: "toolUse", api: "anthropic-messages", provider: "fixture", model: "test",
    timestamp: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}

function read(path: string): ToolCall {
  return { type: "toolCall", id: "p/1", name: "read", arguments: { path } };
}

function result(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

// Exercise Pi's own dispatch and tool components without starting a terminal or model.
function interactive(manager: SessionManager, renderers: ToolRenderers) {
  const cards: Component[] = [];
  const mode = Object.setPrototypeOf({
    isInitialized: true, sessionManager: manager, pendingTools: new Map(), toolOutputExpanded: true,
    programStatus: { handleEvent() {} }, footer: { invalidate() {} }, ui: { requestRender() {} },
    clearStatusIndicator() {}, settingsManager: { getShowTerminalProgress: () => false, getShowImages: () => false, getImageWidthCells: () => 80,
      getNotices: () => ({ cacheMisses: false }), getShowCacheMissNotices: () => false },
    streamingComponent: { updateContent() {} }, chatContainer: { removeChild() {}, addChild(c: Component) { cards.push(c); }, clear() { cards.length = 0; } },
    getRegisteredToolDefinition: () => renderers, addMessageToChat() {},
    maybeShowThinkingDropNotice() {}, maybeShowCacheMissNotice() {},
  }, InteractiveMode.prototype) as { handleEvent(event: { type: string }): Promise<void>; rebuildChatFromMessages(): void };

  const rows = () => cards.map(card => card.render(100).map(stripTerminalSequences));
  return {
    dispatch: <T extends { type: string }>(event: T) => mode.handleEvent(event),
    restore: () => mode.rebuildChatFromMessages(),
    rows,
    paint: () => rows().map(lines => lines.join(" ").trim()),
  };
}

function observe() {
  const inputs = new Set<string>();
  const received = new Set<string>();
  const manager = SessionManager.inMemory("/fixture");
  const host = interactive(manager, {
    renderShell: "self",
    renderCall(args) {
      const input = JSON.stringify(args);
      inputs.add(input);
      return new Text(input, 0, 0);
    },
    renderResult(value, _, _theme, context) {
      const text = value.content.map(part => part.type === "text" ? part.text : "").join("");
      received.add(JSON.stringify([text, context.isPartial, context.durationMs]));
      return new Text(text, 0, 0);
    },
  });
  return { ...host, inputs, received, manager };
}

async function nested(host: ReturnType<typeof interactive>, toolCallId: string, toolName: string) {
  const edge = { parentToolCallId: "p", toolCallId, toolName, args: { path: "child.ts" } };
  await host.dispatch({ type: "tool_execution_start", ...edge });
  await host.dispatch({ type: "tool_execution_update", ...edge, partialResult: result("CHILD_PARTIAL") });
  const partial = host.paint();
  await host.dispatch({ type: "tool_execution_end", ...edge, result: result("CHILD_FINAL"), isError: false, durationMs: 345 });
  return { partial, final: host.paint() };
}

test("Pi can deliver a child's update and end to the direct renderer even without a child card", async () => {
  for (const [id, name] of [["q/1", "read"], ["p/1", "read"], ["p/1", "other"]] as const) {
    const host = observe();
    const direct = read("direct.ts");
    const message = assistant(direct);
    await host.dispatch({ type: "message_update", message });
    await host.dispatch({ type: "message_end", message });
    host.manager.appendMessage(message);
    const route = { toolCallId: direct.id, toolName: direct.name };
    await host.dispatch({ type: "tool_execution_start", ...route, args: direct.arguments });

    const { partial, final } = await nested(host, id, name);
    const collision = id === direct.id;
    assert.equal(partial.length, 1);
    assert.equal(partial[0]!.includes("CHILD_PARTIAL"), collision);
    assert.equal(final[0]!.includes("CHILD_FINAL"), collision);

    const saved: ToolResultMessage = { role: "toolResult", ...route, ...result("DIRECT"), isError: false, durationMs: 17, timestamp: 2 };
    await host.dispatch({ type: "tool_execution_end", ...route, result: saved, isError: false, durationMs: 17 });
    host.manager.appendMessage(saved);
    assert.deepEqual([...host.inputs], [JSON.stringify(direct.arguments)]);
    assert.deepEqual([...host.received], (collision
      ? [["CHILD_PARTIAL", true, undefined], ["CHILD_FINAL", false, 345]]
      : [["DIRECT", false, 17]]).map(fields => JSON.stringify(fields)));
    assert.equal(host.paint()[0]!.includes("DIRECT"), !collision);

    host.restore();
    assert.match(host.paint()[0]!, /DIRECT/);
    assert.doesNotMatch(host.paint()[0]!, /CHILD/);
  }
});

test("Pi streams two same-ID calls into one placement but restores both", async () => {
  const host = observe();
  const message = assistant(read("first.ts"), read("second.ts"));
  await host.dispatch({ type: "message_update", message });
  host.paint();
  await host.dispatch({ type: "message_end", message });
  assert.equal(host.paint().length, 1);
  assert.match(host.paint()[0]!, /second.ts/);
  assert.equal(host.inputs.size, 2);

  host.manager.appendMessage(message);
  host.restore();
  const cards = host.paint();
  assert.equal(cards.length, 2);
  assert.match(cards[0]!, /first.ts/);
  assert.match(cards[1]!, /second.ts/);
});

test("a rebuild during a run reopens a route that agent_start would have cleared", async () => {
  for (const during of [false, true]) {
    const host = observe();
    host.manager.appendMessage(assistant(read("unfinished.ts")));
    if (during) await host.dispatch({ type: "agent_start" });
    host.restore();
    if (!during) await host.dispatch({ type: "agent_start" });
    const { final } = await nested(host, "p/1", "read");
    assert.equal(final[0]!.includes("CHILD_FINAL"), during);
  }
});

function unstarted(manager: SessionManager, name = "read", compare = buildDiffPresentation) {
  const handlers = new Map<string, (event: unknown, context: ExtensionContext) => unknown>();
  let resolver: ToolRendererResolver | undefined;
  const api = {
    on(name: string, handler: (event: unknown, context: ExtensionContext) => unknown) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    registerToolRenderer(value: ToolRendererResolver) { resolver = value; }, registerCommand() {},
  } as unknown as ExtensionAPI;
  const runtime = new ToolViewsRuntime(api, { compile: compileProjection, compare, renderDiff: renderToolDiff });
  runtime.install();
  const ctx = { cwd: "/fixture", sessionManager: manager } as unknown as ExtensionContext;
  const emit = <T extends { type: string }>(event: T) => handlers.get(event.type)?.(event, ctx);
  const delegate = resolver!(name, () => undefined)!;
  return { manager, emit, delegate, dispose: () => runtime.dispose() };
}

function standalone(previous?: SessionManager) {
  const host = unstarted(previous ?? SessionManager.inMemory("/fixture"));
  host.emit({ type: "session_start", reason: previous ? "reload" : "startup" });
  return host;
}

const program = { description: "Run JavaScript that calls tools.", parameters: { type: "object", required: ["code"],
  properties: { code: { type: "string", contentMediaType: "text/javascript" } } } };
const continuation = { description: "Resume a yielded code cell", parameters: { type: "object", required: ["cell_id"],
  properties: { cell_id: { type: "string" }, terminate: { type: "boolean" } } } };
const parcel = { description: "Run JavaScript that calls tools.", parameters: { type: "object", required: ["code"],
  properties: { code: { type: "string", enum: ["parcel"] } } } };

test("saved activity follows the declared program and recorded calls, not names alone or trace previews", () => {
  const marked = { codeMode: true, cellId: "cell", status: "result", statusPrefix: false };
  const strict = { ...continuation, parameters: { type: "object", required: ["cell_id", "terminate"],
    properties: { cell_id: { type: "string" }, terminate: { type: ["boolean", "null"] } } } };
  const optional = { ...program, parameters: { ...program.parameters,
    properties: { ...program.parameters.properties, cell_id: { type: "string" } } } };
  const resume = { cell_id: "cell", terminate: null };
  const run = { code: "example()" };
  const plain = { calls: [{ name: "unrecorded", status: "ok" }] };
  for (const [name, declaration, args, details, expected] of [
    ["run_cell", program, run, marked, "activity"], ["resume_cell", continuation, resume, marked, "receipt"],
    ["continue_script", strict, resume, marked, "receipt"], ["compute", program, run, plain, "activity"],
    ["compute", optional, { ...run, cell_id: null }, plain, "activity"],
    ["resume_cell", continuation, resume, plain, "activity"],
    ["again", continuation, { cell_id: "cell", future: false }, marked, "receipt"],
    ["again", continuation, { cell_id: "cell", terminate: true, future: true }, marked, "stop"],
    ["again", { ...continuation, description: "Look up a parcel." }, resume, plain, "activity"],
    ["again", continuation, resume, { codeMode: true, status: "result", statusPrefix: false }, "activity"],
    ["again", continuation, resume, { ...marked, cell_id: null }, "receipt"],
    ["again", continuation, resume, { cellId: "another" }, "ordinary"],
    ["again", continuation, resume, { ...marked, cell_id: "another" }, "ordinary"],
    ["wait", { ...continuation, parameters: { type: "object", required: ["cell_id"],
      properties: { cell_id: { type: "integer" } } } }, resume, marked, "ordinary"],
    ["exec", parcel, run, marked, "ordinary"],
  ] as const) {
    const { manager, emit, delegate, dispose } = unstarted(SessionManager.inMemory("/fixture"), name);
    try {
      manager.appendMessage({ role: "system", content: "", timestamp: 0, toolsAdded: [{ name, ...declaration },
        { name: "channel", description: "Shell", parameters: { type: "object", required: ["session_id"],
          properties: { session_id: { type: "number" }, chars: { type: "string" } } } }] });

      manager.appendMessage(assistant({ type: "toolCall", id: "parent", name, arguments: args }));
      manager.appendMessage({ role: "toolResult", toolCallId: "parent", toolName: name, ...result("BODY"), details,
        nestedCalls: { complete: true, calls: [{ id: "child", name: "channel", status: "ok", arguments: { session_id: 42 } }] },
        isError: false, timestamp: 1 });
      emit({ type: "session_start", reason: "resume" });
      const ui = interactive(manager, delegate);
      ui.restore();
      const card = ui.paint().join(" ");
      assert.equal(card.match(/BODY/g)?.length, 1);
      assert.doesNotMatch(card, /unrecorded/);
      assert.equal(/Requested stop/.test(card), expected === "stop");
      if (expected === "ordinary") assert.doesNotMatch(card, /session 42/);
      else assert.match(card, /Checked output.*session 42/);
      assert.equal(/Received output/.test(card), expected === "receipt", declaration.description);
    } finally { dispose(); }
  }
});

test("Pi replay preserves child reports without declarations, without making trace previews into dry runs", () => {
  const { manager, emit, delegate, dispose } = unstarted(SessionManager.inMemory("/fixture"), "exec");
  const patch = "*** Begin Patch\n*** Update File: file.ts\n@@\n-a\n+b\n*** End Patch";
  const trace = (id: string, name: string, details: Record<string, string | number | Record<string, string[]>>, input?: string) => ({
    nativeCallIds: [id], name, status: "done", preview: true, ...(input && { input }),
    result: { content: [{ type: "text", text: "TRACE_BODY" }], details },
  });
  try {
    manager.appendMessage(assistant({ type: "toolCall", id: "p", name: "exec", arguments: { code: "example()" } }));
    manager.appendMessage({ role: "toolResult", toolCallId: "p", toolName: "exec", ...result("CELL_BODY"),
      details: { codeMode: true, cellId: "cell", traces: [
        trace("missing", "exec_command", { exit_code: 7 }), trace("unrelated", "exec_command", { exit_code: 9 }),
        trace("ok", "exec_command", { exit_code: 0 }), trace("run", "exec_command", { exit_code: 1 }),
        trace("failed", "apply_patch", { status: "failed" }, patch),
        trace("created", "apply_patch", { status: "success", result: { createdFiles: ["saved.ts"], changedFiles: ["saved.ts"] } }),
      ] }, isError: false, timestamp: 1, nestedCalls: { complete: true, calls: [
        { id: "run", name: "exec_command", arguments: { cmd: "build" }, status: "ok" },
        { id: "missing", name: "exec_command", argumentsBytes: 2100, status: "ok" },
        { id: "ok", name: "exec_command", arguments: { cmd: "verify" }, status: "ok" },
        { id: "failed", name: "apply_patch", arguments: { input: patch }, status: "ok" },
        { id: "created", name: "apply_patch", argumentsBytes: 2450, status: "ok" },
        { id: "unknown", name: "apply_patch", arguments: { input: patch }, status: "ok" },
        { id: "web", name: "web_run", arguments: { open: [{ ref_id: "page" }], find: [{ ref_id: "page", pattern: "item" }] }, status: "ok" },
        { id: "stop", name: "write_stdin", arguments: { session_id: 14, terminate: true }, status: "ok" },
      ] } });
    emit({ type: "session_start", reason: "resume" });
    const ui = interactive(manager, delegate);
    ui.restore();
    const [rows] = ui.rows();
    assert.ok(rows);
    const activity = rows.filter(line => /^[✓×•!]/.test(line)).slice(1);
    const card = rows.join("\n");
    assert.equal(activity.length, 8);
    assert.match(activity[0]!, /^× .*\bbuild\b.*\b1\b/);
    assert.match(activity[1]!, /^× .*\b7\b/);
    assert.doesNotMatch(activity[1]!, /build|verify/);
    assert.match(activity[2]!, /^✓ .*\bverify\b/);
    assert.match(activity[3]!, /^× .*file\.ts/);
    assert.match(activity[4]!, /^✓ .*saved\.ts/);
    assert.match(activity[5]!, /^• .*file\.ts/);
    assert.match(activity[7]!, /\b14\b/);
    assert.match(card, /page[\s\S]*item.*page/);
    assert.equal(card.match(/saved\.ts/g)?.length, 1);
    assert.equal(card.match(/CELL_BODY/g)?.length, 1);
    assert.doesNotMatch(card, /TRACE_BODY|\b9\b|exec_command|apply_patch|web_run|write_stdin/);
  } finally { dispose(); }
});

test("expanded Pi cards keep running cell traces out of output without hiding other deliveries", async t => {
  const details = { cellId: "cell", status: "running", traces: [
    { id: "a", name: "web_run", status: "done", nativeCallIds: ["first"] },
    { id: "b", name: "web_run", status: "running", nativeCallIds: [] },
  ] };
  for (const [name, declaration] of [["run_cell", program], ["resume_cell", continuation], ["exec", parcel]] as const) {
    const { manager, emit, delegate, dispose } = unstarted(SessionManager.inMemory("/fixture"), name);
    t.after(dispose);
    manager.appendMessage({ role: "system", content: "", timestamp: 0, toolsAdded: [{ name, ...declaration }] });
    emit({ type: "session_start", reason: "startup" });
    const ui = interactive(manager, delegate);
    const send = async <T extends { type: string }>(event: T) => { emit(event); await ui.dispatch(event); };
    const args = declaration === continuation ? { cell_id: "cell" } : { code: "example()" };
    const message = assistant({ type: "toolCall", id: "parent", name, arguments: args });
    emit({ type: "agent_start" });
    emit({ type: "message_start", message });
    await send({ type: "message_update", message });
    await send({ type: "message_end", message });
    manager.appendMessage(message);

    const edge = { toolCallId: "parent", toolName: name, args };
    await send({ ...edge, type: "tool_execution_start" });
    await send({ ...edge, type: "tool_execution_update", partialResult: { content: [], details } });
    const progress = ui.paint().join(" ");
    assert.ok(progress.trim(), "the parent card remains visible");
    assert.doesNotMatch(progress, /cellId|traces|nativeCallIds/);

    await send({ ...edge, type: "tool_execution_update", partialResult: { content: [], details: { progress: "NOTICE", ...details } } });
    assert.equal(ui.paint().join(" ").includes("NOTICE"), declaration !== parcel);
    assert.doesNotMatch(ui.paint().join(" "), /traces|nativeCallIds/);

    const preview = { id: "child", name: "channel", args: "PREVIEW", status: "running" };
    for (const calls of [[], [preview], [{ ...preview, status: "ok", durationMs: 4 }, preview]]) {
      await send({ ...edge, type: "tool_execution_update", partialResult: { content: [], details: { calls } } });
      const card = ui.paint().join(" ");
      assert.doesNotMatch(card, /"calls"|PREVIEW|NOTICE/);
    }
    await send({ ...edge, type: "tool_execution_update", partialResult: {
      content: [], details: { calls: [preview], progress: "LIVE_NOTICE" },
    } });
    const mixed = ui.paint().join(" ");
    assert.equal(mixed.includes("LIVE_NOTICE"), declaration !== parcel);
    assert.doesNotMatch(mixed, /PREVIEW/);
    await send({ ...edge, type: "tool_execution_update", partialResult: {
      content: [], details: { calls: [{ ...preview, args: { value: "BUSINESS_DATA" } }] },
    } });
    assert.doesNotMatch(ui.paint().join(" "), /BUSINESS_DATA|LIVE_NOTICE/);
    await send({ ...edge, type: "tool_execution_update", partialResult: { ...result("LIVE_TEXT"), details } });
    assert.match(ui.paint().join(" "), /LIVE_TEXT/);
    const failed = declaration === continuation;
    const final = declaration === parcel ? result("FINAL_OUTPUT")
      : { content: [], details: { calls: [preview], ...(failed ? { error: "FINAL_ERROR" } : {}) } };
    await send({ ...edge, type: "tool_execution_end", result: final, isError: failed });
    const completed = ui.paint().join(" ");
    assert.doesNotMatch(completed, /PREVIEW|LIVE_TEXT/);
    if (declaration === parcel) assert.match(completed, /FINAL_OUTPUT/);
    if (failed) assert.match(completed, /FINAL_ERROR/);
  }
});

test("saved session cards keep the original reply but need complete arguments for process state", t => {
  const name = "write_stdin";
  for (const stopReason of ["toolUse", "length"] as const) {
    const { manager, delegate, emit, dispose } = unstarted(SessionManager.inMemory("/fixture"), name);
    t.after(dispose);
    manager.appendMessage({ role: "system", content: "", timestamp: 0, toolsAdded: [{ name, description: "Shell",
      parameters: { type: "object", required: ["session_id"], properties: { session_id: { type: "number" }, chars: { type: "string" } } } }] });
    const call: ToolCall = { type: "toolCall", id: "s", name, arguments: { session_id: 73 } };
    manager.appendMessage({ ...assistant(call), stopReason });
    manager.appendMessage({ role: "toolResult", toolCallId: call.id, toolName: name, ...result("RAW_REPLY"),
      details: { session_id: 73, output: "data", running: true }, isError: false, timestamp: 2 });
    emit({ type: "session_start", reason: "resume" });
    const ui = interactive(manager, delegate);
    ui.restore();
    const card = ui.paint().join(" ");
    assert.match(card, /RAW_REPLY/);
    if (stopReason === "toolUse") assert.match(card, /Received output.*still running/);
    else {
      assert.match(card, /Shell session/);
      assert.doesNotMatch(card, /still running|Received output/);
    }
  }
});

test("Pi can rebuild and paint a saved result before session_start on resume and reload", t => {
  for (const reason of ["resume", "reload"]) {
    const { manager, delegate, emit, dispose } = unstarted(SessionManager.inMemory("/fixture"));
    t.after(dispose);
    manager.appendMessage(assistant(read("restore.ts")));
    manager.appendMessage({ role: "toolResult", toolCallId: "p/1", toolName: "read", ...result("SAVED_BODY"),
      timestamp: 2, isError: false });

    const ui = interactive(manager, delegate);
    ui.restore();
    ui.paint();
    emit({ type: "session_start", reason });
    assert.match(ui.paint().join(" "), /restore\.ts.*SAVED_BODY/);
  }
});

function savedPatchHost(other?: "different" | "read" | "same") {
  const name = "apply_patch", id = "child";
  const { manager, delegate, emit, dispose } = unstarted(SessionManager.inMemory("/fixture"), name, compareUnrefined);
  const args = { input: "*** Begin Patch\n*** Update File: saved.md\n@@\n-old\n+replacement\n*** End Patch" };
  manager.appendMessage({ role: "system", content: "", timestamp: 0, toolsAdded: [{ name, description: "Patch files",
    parameters: { type: "object", properties: { input: { type: "string", description: "Codex apply_patch text" } }, required: ["input"] } }] });
  manager.appendMessage(assistant({ type: "toolCall", id: "past", name: "exec", arguments: {} }));
  manager.appendMessage({ role: "toolResult", toolCallId: "past", toolName: "exec", ...result("PARENT_ONLY"),
    nestedCalls: { complete: true, calls: [{ id, name, arguments: args, status: "ok", durationMs: 7 }] },
    timestamp: 1, isError: false });
  if (other) {
    const request = other === "read" ? { name: "read", arguments: { path: "other.md" } }
      : { name, arguments: { input: other === "same" ? args.input : args.input.replace("saved.md", "other.md") } };
    manager.appendMessage(assistant({ type: "toolCall", id: "second", name: "exec", arguments: {} }));
    manager.appendMessage({ role: "toolResult", toolCallId: "second", toolName: "exec", ...result("SECOND"),
      nestedCalls: { complete: true, calls: [{ id, ...request, status: "ok", durationMs: 5 }] },
      timestamp: 2, isError: false });
  }
  emit({ type: "session_start", reason: "resume" });
  emit({ type: "agent_start" });

  const ui = { requestRender() {} } as ConstructorParameters<typeof ToolExecutionComponent>[5];
  const mount = (input = args.input, finalOnly = false) => new ToolExecutionComponent(name, id, { input }, { showImages: false },
    { renderShell: "self", renderCall(args, theme, context) {
      return finalOnly && context.isPartial ? new Text("", 0, 0) : delegate.renderCall!(args, theme, context);
    } }, ui, "/fixture");
  const paint = (card: Component) => card.render(100).map(stripTerminalSequences).join("\n");
  const replay = (card: ToolExecutionComponent, durationMs?: number) => {
    card.updateResult({ content: [], isError: false, ...(durationMs !== undefined && { durationMs }) });
    card.setExpanded(true);
    return paint(card);
  };
  return { manager, delegate, emit, dispose, args, id, name, mount, paint, replay };
}

function assertSavedPatch(frame: string, visible: boolean) {
  const edits = frame.match(/[+-] (?:old|replacement)\b/g) ?? [];
  assert.deepEqual(edits, visible ? ["- old", "+ replacement"] : [], frame);
  assert.doesNotMatch(frame, /✓|Begin Patch/);
  if (visible) assert.match(frame, /saved\.md/);
}

function assertUnresolved(frame: string) {
  assertSavedPatch(frame, false);
  if (frame.trim()) assert.match(frame, /^• apply_patch\b/m);
  assert.doesNotMatch(frame, /7ms/);
}

test("opening a saved child before or during independent execution gives the same patch", t => {
  const { manager, emit, dispose, args, id, name, mount, paint, replay } = savedPatchHost();
  t.after(dispose);
  const idle = replay(mount(), 7);
  assertSavedPatch(idle, true);
  assert.doesNotMatch(idle, /PARENT_ONLY/);

  emit({ type: "message_start", message: assistant() });
  const saved = mount();
  assertSavedPatch(paint(saved), false);
  assert.equal(replay(saved), idle);
  const other = replay(mount(args.input.replace("saved.md", "other.md")));
  assertSavedPatch(other, false);
  assert.doesNotMatch(other, /saved\.md/);

  const next = assistant({ type: "toolCall", id: "next", name: "exec", arguments: {} });
  emit({ type: "message_end", message: next });
  const beforeAppend = mount();
  const unresolved = replay(beforeAppend, 7);
  assert.match(unresolved, /saved\.md/);
  assertUnresolved(unresolved);
  const pending = mount();
  assertSavedPatch(replay(pending), false);
  manager.appendMessage(next);
  emit({ type: "tool_execution_start", toolCallId: "next", toolName: "exec", args: {} });
  assert.equal(paint(beforeAppend), idle);
  assertSavedPatch(paint(pending), false);

  const during = mount();
  assert.equal(replay(during, 0), idle);
  assertSavedPatch(replay(mount()), false);
  const live = mount();
  live.markExecutionStarted();
  assertSavedPatch(replay(live, 7), false);

  emit({ type: "tool_execution_start", parentToolCallId: "next", toolCallId: id, toolName: name,
    args: { input: args.input.replace("saved.md", "later.md") } });
  const held = paint(pending);
  assertSavedPatch(held, false);
  assert.doesNotMatch(held, /later\.md/);
  assert.equal(paint(saved), idle);
  assert.equal(paint(during), idle);
  const reopened = replay(mount(), 7);
  assertSavedPatch(reopened, false);
  assert.doesNotMatch(reopened, /later\.md/);

  emit({ type: "agent_end" });
  emit({ type: "agent_start" });
  emit({ type: "message_start", message: assistant() });
  assertSavedPatch(replay(mount(), 7), false);
});

test("a saved patch opened while the final text is being recorded survives turn end", t => {
  const { manager, emit, dispose, delegate, args, name, id, mount, replay, paint } = savedPatchHost();
  t.after(dispose);
  const idle = replay(mount(), 7);
  emit({ type: "message_start", message: assistant() });
  const card = mount();
  const reply: AssistantMessage = { ...assistant(), stopReason: "stop", content: [{ type: "text", text: "done" }] };
  emit({ type: "message_end", message: reply });
  assertUnresolved(replay(card, 7));

  const ui = { requestRender() {} } as ConstructorParameters<typeof ToolExecutionComponent>[5];
  const full = new ToolExecutionComponent(name, id, { ...args }, { showImages: false }, delegate, ui, "/fixture");
  full.updateResult({ ...result("OWN_RECEIPT"), isError: false, durationMs: 7 });
  full.setExpanded(true);
  const interim = paint(full);
  assert.match(interim, /OWN_RECEIPT/);
  assertSavedPatch(interim, false);
  assert.doesNotMatch(interim, /PARENT_ONLY/);

  const messageEntryId = manager.appendMessage(reply);
  emit({ type: "turn_end", messageEntryId, toolResultEntryIds: [] });
  assert.equal(paint(card), idle);
  const restored = paint(full);
  assertSavedPatch(restored, true);
  assert.match(restored, /OWN_RECEIPT/);
  assert.doesNotMatch(paint(card), /OWN_RECEIPT|PARENT_ONLY/);
  emit({ type: "agent_end" });
  card.setExpanded(false);
  card.setExpanded(true);
  assert.equal(paint(card), idle);
});

test("an untimed replay follows the committed reply, not the intermediate message", t => {
  for (const withTool of [false, true]) {
    const { manager, emit, dispose, delegate, args, name, id, mount, replay, paint } = savedPatchHost();
    t.after(dispose);
    const idle = replay(mount());
    emit({ type: "message_start", message: assistant() });
    const plain: AssistantMessage = { ...assistant(), stopReason: "stop", content: [{ type: "text", text: "done" }] };
    const tools = assistant({ type: "toolCall", id: "next", name: "exec", arguments: {} });
    emit({ type: "message_end", message: withTool ? plain : tools });
    const untimed = mount();
    assertUnresolved(replay(untimed));

    const ui = { requestRender() {} } as ConstructorParameters<typeof ToolExecutionComponent>[5];
    const full = new ToolExecutionComponent(name, id, { ...args }, { showImages: false }, { ...delegate,
      renderResult(value, options, theme, context) {
        return context.lastComponent ?? delegate.renderResult!(value, options, theme, context);
      },
    }, ui, "/fixture");
    full.updateResult({ ...result("EARLIER_BODY"), isError: false });
    full.setExpanded(true);
    assert.match(paint(full), /EARLIER_BODY/);
    if (withTool) full.updateResult({ content: [], isError: false, durationMs: 7 });

    const redelivered = new ToolExecutionComponent(name, id, { ...args }, { showImages: false }, delegate, ui, "/fixture");
    redelivered.setExpanded(true);
    const receipt = { ...result("REPEATED_BODY"), isError: false };
    redelivered.updateResult(withTool ? receipt : { ...receipt, durationMs: 7 });
    assert.match(paint(redelivered), /REPEATED_BODY/);
    redelivered.updateResult(withTool ? { ...receipt, durationMs: 7 } : receipt);
    assert.match(paint(redelivered), /REPEATED_BODY/);

    const messageEntryId = manager.appendMessage(withTool ? tools : plain);
    if (withTool) emit({ type: "tool_execution_start", toolCallId: "next", toolName: "exec", args: {} });
    emit({ type: "turn_end", messageEntryId, toolResultEntryIds: [] });
    if (withTool) assertUnresolved(paint(untimed));
    else assert.equal(paint(untimed), idle);
    const settled = paint(full);
    assertSavedPatch(settled, true);
    assert.equal(settled.includes("EARLIER_BODY"), !withTool);
    const repeated = paint(redelivered);
    assertSavedPatch(repeated, true);
    assert.match(repeated, /REPEATED_BODY/);
  }
});

test("a saved patch survives a redraw during a failed branch read, but not a new start", t => {
  const { manager, emit, dispose, mount, replay, paint } = savedPatchHost();
  t.after(dispose);
  const idle = replay(mount());
  assertSavedPatch(idle, true);
  emit({ type: "message_start", message: assistant() });
  const reply: AssistantMessage = { ...assistant(), stopReason: "stop", content: [{ type: "text", text: "done" }] };
  emit({ type: "message_end", message: reply });
  const saved = mount(), live = mount();
  replay(saved);
  replay(live);

  const messageEntryId = manager.appendMessage(reply);
  t.mock.method(manager, "getLeafId", () => { throw new Error("unavailable"); }, { times: 1 });
  emit({ type: "turn_end", messageEntryId, toolResultEntryIds: [] });
  saved.setExpanded(false);
  saved.setExpanded(true);
  live.markExecutionStarted();
  const late = mount();
  const unresolved = replay(late, 7);
  assert.match(unresolved, /saved\.md/);
  assertUnresolved(unresolved);
  assert.equal(paint(saved), unresolved);

  emit({ type: "agent_end" });
  assert.equal(paint(saved), idle);
  assertSavedPatch(paint(live), false);
  assert.equal(paint(late), unresolved);
});

test("a later text entry cannot hide an intervening tool from an untimed replay", t => {
  const { manager, emit, dispose, mount, replay, paint } = savedPatchHost();
  t.after(dispose);
  const text: AssistantMessage = { ...assistant(), stopReason: "stop", content: [{ type: "text", text: "done" }] };
  const open = () => {
    emit({ type: "message_start", message: assistant() });
    emit({ type: "message_end", message: text });
    const card = mount();
    replay(card);
    return card;
  };

  const first = open();
  const tools = assistant({ type: "toolCall", id: "next", name: "exec", arguments: {} });
  const firstId = manager.appendMessage(tools);
  manager.appendMessage(structuredClone(text));
  emit({ type: "turn_end", messageEntryId: firstId, toolResultEntryIds: [] });
  assertUnresolved(paint(first));
  assertSavedPatch(replay(mount(), 0), true);

  const second = open();
  const messageEntryId = manager.appendMessage(text);
  emit({ type: "turn_end", messageEntryId, toolResultEntryIds: [] });
  assertSavedPatch(paint(second), true);
  assertUnresolved(paint(first));
});

test("reload preserves a saved patch during generation without granting an old delivery", t => {
  for (const outstanding of [false, true]) {
    const prior = savedPatchHost();
    t.after(prior.dispose);
    const { name, id, args, paint } = prior;
    if (outstanding) {
      const finish = openParent(prior, "p");
      prior.emit({ type: "tool_execution_start", parentToolCallId: "p", toolCallId: id, toolName: name, args: { ...args } });
      finish({ complete: false, calls: [] });
    }
    prior.emit({ type: "agent_end" });
    prior.emit({ type: "session_shutdown", reason: "reload" });

    const host = unstarted(prior.manager, name);
    t.after(host.dispose);
    host.emit({ type: "session_start", reason: "reload" });
    host.emit({ type: "agent_start" });
    host.emit({ type: "message_start", message: assistant() });
    const ui = { requestRender() {} } as ConstructorParameters<typeof ToolExecutionComponent>[5];
    const card = new ToolExecutionComponent(name, id, { ...args }, { showImages: false }, host.delegate, ui, "/fixture");
    card.updateResult({ ...result("OLD_BODY"), isError: false, durationMs: 7 });
    card.setExpanded(true);
    const frame = paint(card);
    assert.doesNotMatch(frame, /OLD_BODY/);
    assertSavedPatch(frame, !outstanding);
  }
});

test("a started placement cannot use an earlier success for a live error", t => {
  const { emit, dispose, mount, paint } = savedPatchHost();
  t.after(dispose);
  emit({ type: "message_start", message: assistant() });
  const live = mount();
  live.markExecutionStarted();
  live.updateResult({ ...result("LIVE_ERROR"), isError: true, durationMs: 99 });
  live.setExpanded(true);
  const frame = paint(live);
  assert.match(frame, /LIVE_ERROR/);
  assertUnresolved(frame);
});

test("replay counts plausible children, not bare IDs, in either order of opening", t => {
  for (const other of ["different", "read", "same"] as const) {
    const { manager, emit, dispose, mount, replay } = savedPatchHost(other);
    t.after(dispose);
    const idle = replay(mount(), 7);
    assertSavedPatch(idle, other !== "same");
    emit({ type: "message_start", message: assistant() });
    const streaming = replay(mount(), 7);
    const next = assistant({ type: "toolCall", id: "next", name: "exec", arguments: {} });
    emit({ type: "message_end", message: next });
    manager.appendMessage(next);
    emit({ type: "tool_execution_start", toolCallId: "next", toolName: "exec", args: {} });
    for (const frame of [streaming, replay(mount(), 7)]) {
      if (other === "same") assertSavedPatch(frame, false);
      else assert.equal(frame, idle);
    }
  }
});

test("a final-only renderer observes the same direct competitors and parent holds as Pi", t => {
  for (const variant of ["independent", "replacement", "removal"]) {
    const { manager, emit, dispose, args, id, name, mount, replay, paint } = savedPatchHost();
    t.after(dispose);
    const next = assistant({ type: "toolCall", id: "next", name: "exec", arguments: {} });
    if (variant === "removal") next.content.push({ type: "toolCall", id: "writer", name: "exec", arguments: {} });
    emit({ type: "message_start", message: assistant() });
    // A prior handler may have given us an intermediate copy, not the object Pi will append.
    emit({ type: "message_end", message: structuredClone(next) });
    const notice: ToolResultMessage = { role: "toolResult", toolCallId: "writer", toolName: "exec",
      ...result("PARENT"), isError: false, timestamp: 2, nestedCalls: { complete: true, calls: [
        { id, name, status: "ok", arguments: { ...args } },
      ] } };
    if (variant === "removal") {
      emit({ type: "message_start", message: notice });
      notice.nestedCalls!.calls.length = 0;
      emit({ type: "message_end", message: notice });
    } else if (variant === "replacement") {
      // A later message_end handler replaces the assistant in place before Pi appends it.
      next.content.push({ type: "toolCall", id, name, arguments: { input: "different" } });
    }
    const before = mount();
    assertUnresolved(replay(before, 7));
    const messageEntryId = manager.appendMessage(next);
    const appended = mount(args.input, true);
    assertUnresolved(replay(appended, 7));
    emit({ type: "tool_execution_start", toolCallId: "next", toolName: "exec", args: {} });
    const once = mount(args.input, true);
    const normal = mount();
    const frame = replay(once, 7);
    assert.equal(frame, replay(normal, 7), variant);
    for (const early of [before, appended]) assert.equal(paint(early), frame, variant);
    assertSavedPatch(frame, variant === "independent");
    if (variant === "removal") {
      assert.equal(frame, "");
      const pin = manager.appendMessage(notice);
      emit({ type: "turn_end", messageEntryId, toolResultEntryIds: [pin] });
      for (const card of [once, normal]) {
        const withdrawn = paint(card);
        assertSavedPatch(withdrawn, false);
        assert.doesNotMatch(withdrawn, /saved\.md/);
      }
    }
  }
});

test("a competing direct route or a missed assistant start prevents a replay shortcut", t => {
  const { manager, emit, dispose, args, id, name, mount, replay } = savedPatchHost();
  t.after(dispose);
  emit({ type: "message_start", message: assistant() });
  emit({ type: "message_update", message: assistant({ type: "toolCall", id, name, arguments: { ...args } }) });
  assertSavedPatch(replay(mount(), 7), false);

  emit({ type: "agent_end" });
  emit({ type: "agent_start" });
  const missed = assistant({ type: "toolCall", id: "missed", name: "exec", arguments: {} });
  emit({ type: "message_end", message: missed });
  manager.appendMessage(missed);
  emit({ type: "tool_execution_start", toolCallId: "missed", toolName: "exec", args: {} });
  assertSavedPatch(replay(mount(), 7), false);
});

test("Pi's own renderer keeps one confirmed direct request through a collision and stored settlement", async () => {
  for (const duplicate of [false, true]) {
    const { manager, emit, delegate, dispose } = standalone();
    try {
      emit({ type: "agent_start" });
      let painting = false, invalidatedDuringPaint = false;
      const host = interactive(manager, { ...delegate, renderCall(args, theme, context) {
        return delegate.renderCall!(args, theme, { ...context, invalidate() {
          if (painting) invalidatedDuringPaint = true;
          context.invalidate();
        } });
      } });
      function paint() {
        painting = true;
        try { return host.paint().join(" "); }
        finally { painting = false; }
      }

      const direct = read("direct.ts");
      const message = duplicate ? assistant(direct, read("second.ts")) : assistant(direct);
      emit({ type: "message_start", message });
      for (const type of ["message_update", "message_end"]) {
        emit({ type, message });
        await host.dispatch({ type, message });
        paint();
      }
      const messageEntryId = manager.appendMessage(message);
      const start = { type: "tool_execution_start", toolCallId: direct.id, toolName: direct.name, args: direct.arguments };
      emit(start);
      await host.dispatch(start);
      const other = { ...start, args: { path: duplicate ? "second.ts" : "child.ts" },
        ...(!duplicate ? { parentToolCallId: "p" } : {}) };
      for (const event of [other, { ...other, type: "tool_execution_update", partialResult: result("FOREIGN_PARTIAL") },
        { ...other, type: "tool_execution_end", result: result("FOREIGN_END"), isError: true, durationMs: 345 }]) {
        emit(event);
        await host.dispatch(event);
        assert.doesNotMatch(paint(), /FOREIGN|child\.ts|345ms/);
      }
      const pinned = paint().match(/(direct|second)\.ts/g);
      assert.equal(pinned?.length, 1);
      const saved: ToolResultMessage = { role: "toolResult", toolCallId: direct.id, toolName: direct.name,
        ...result("STORED"), timestamp: 1, isError: false };
      const toolResultEntryIds = [manager.appendMessage(saved)];
      emit({ type: "turn_end", messageEntryId, toolResultEntryIds });
      const settled = paint();
      assert.deepEqual(settled.match(/(direct|second)\.ts/g), pinned);
      assert.equal(settled.includes("STORED"), !duplicate);
      assert.doesNotMatch(settled, /FOREIGN|\d+ms/);
      assert.equal(invalidatedDuringPaint, false);
    } finally { dispose(); }
  }
});

type NestedEvent = {
  toolCallId: string;
  toolName: string;
  parentToolCallId: string;
} & (
  | { type: "tool_execution_start"; args: { path: string } }
  | { type: "tool_execution_update"; partialResult: ReturnType<typeof result> }
  | { type: "tool_execution_end"; result: ReturnType<typeof result>; isError: boolean; durationMs: number }
);

type Summary = NonNullable<ToolResultMessage["nestedCalls"]>;
function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function pause() { return { ready: signal(), resume: signal() }; }

async function waitFor(gate: ReturnType<typeof pause>) {
  gate.ready.resolve();
  await gate.resume.promise;
}

// Pi's actual nested executor, recorder and extension ordering, without a
// provider or terminal. Only the parent loop and optional layout are fixtures.
function executor(host: ReturnType<typeof standalone>, options: {
  before?: (event: NestedEvent) => Promise<void>;
  after?: (event: NestedEvent) => Promise<void>;
  dispatch?: (event: NestedEvent) => void;
  run: (id: string, path: string, update: (value: ReturnType<typeof result>) => Promise<void>) =>
    Promise<void | (ReturnType<typeof result> & { details?: unknown })>;
}) {
  const events = ["tool_execution_start", "tool_execution_update", "tool_execution_end"];
  const listener = (handle: (e: NestedEvent) => unknown) => ({ handlers: new Map(events.map(type => [type, [handle]])) });
  const views = listener(host.emit);
  const extensions = [views];
  if (options.before) extensions.unshift(listener(options.before));
  if (options.after) extensions.push(listener(options.after));
  const runner = (extensions: (typeof views)[]) => Object.setPrototypeOf({ extensions, createContext: () => ({}),
    emitError(error: Error) { throw error; } }, ExtensionRunner.prototype);
  const tool = {
    name: "read", label: "Read", description: "Read one file",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    async execute(id: string, args: { path: string }, _signal: AbortSignal, update: (v: ReturnType<typeof result>) => Promise<void>) {
      const supplied = await options.run(id, args.path, update);
      return supplied ?? { ...result("BODY_" + args.path.slice(0, 12)), structuredContent: { hidden: "event only" } };
    },
  };
  const session = Object.setPrototypeOf({
    _extensionRunner: runner(extensions), agent: { toolExecution: "parallel", state: { messages: [], tools: [tool] } },
    _getCallableTools: () => [tool], _findLastAssistantMessage: () => assistant(),
    _beforeToolCall: async () => {}, _afterToolCall: async () => {}, _emit: (e: NestedEvent) => options.dispatch?.(e),
  }, AgentSession.prototype) as unknown as {
    _extensionRunner: ExtensionRunner;
    _executeNestedToolCall(parent: string, name: string, args: { path: string }): Promise<unknown>;
    _nestedToolCalls: { takeRecord(id: string): { calls?: Summary } | undefined; clear(): void };
  };
  return {
    read: (parent: string, path: string) => session._executeNestedToolCall(parent, "read", { path }),
    take: (id: string) => session._nestedToolCalls.takeRecord(id)?.calls,
    clear: () => session._nestedToolCalls.clear(),
    reload(next: ReturnType<typeof standalone>) { session._extensionRunner = runner([listener(next.emit)]); },
  };
}

function openParent(host: ReturnType<typeof standalone>, id: string) {
  const call: ToolCall = { type: "toolCall", id, name: "orchestrate", arguments: {} };
  const message = assistant(call);
  host.emit({ type: "message_start", message });
  host.emit({ type: "message_end", message });
  const messageEntryId = host.manager.appendMessage(message);
  const edge = { toolCallId: id, toolName: call.name };
  host.emit({ type: "tool_execution_start", ...edge, args: call.arguments });

  return (nestedCalls: Summary, revise?: (list: Summary) => void, settle?: () => void) => {
    host.emit({ type: "tool_execution_end", ...edge, result: result("parent"), isError: false });
    const saved: ToolResultMessage = { role: "toolResult", ...edge, content: [], isError: false, timestamp: 2, nestedCalls };
    host.emit({ type: "message_start", message: saved });
    revise?.(nestedCalls);
    host.emit({ type: "message_end", message: saved });
    settle?.();
    const entry = host.manager.appendMessage(saved);
    host.emit({ type: "turn_end", messageEntryId, toolResultEntryIds: [entry] });
  };
}

function layout(delegate: ToolRenderers) {
  const cards = new Map<string, ToolExecutionComponent>();
  const frames: string[] = [];
  const paint = (id: string) => cards.get(id)?.render(100).map(stripTerminalSequences).join(" ") ?? "";
  return {
    frames, paint,
    async receive(event: NestedEvent) {
      const { toolCallId: id } = event;
      if (event.type === "tool_execution_start") {
        if (event.args.path === "filler" || cards.has(id)) return;
        const ui = { requestRender() {} } as ConstructorParameters<typeof ToolExecutionComponent>[5];
        const card = new ToolExecutionComponent(event.toolName, id, event.args, { showImages: false }, delegate, ui, "/fixture");
        card.setArgsComplete();
        card.markExecutionStarted();
        card.setExpanded(true);
        cards.set(id, card);
      } else if (event.type === "tool_execution_update") {
        cards.get(id)?.updateResult({ ...event.partialResult, isError: false }, true);
      } else {
        cards.get(id)?.updateResult({ ...event.result, isError: event.isError, durationMs: event.durationMs });
      }
      if (cards.has(id)) frames.push(paint(id));
    },
  };
}

test("the nested executor can reuse and mutate one result array without losing the final receipt", async t => {
  for (const first of [false, true]) for (const variant of ["same", "mutate", "opaque"]) {
    const host = standalone();
    t.after(host.dispose);
    const ui = layout(host.delegate);
    const finish = openParent(host, "p");
    const shared = result("INITIAL");
    const nested = executor(host, {
      ...(first ? { before: ui.receive } : { after: ui.receive }),
      async run(_id, _path, update) {
        if (variant !== "opaque") await update(shared);
        if (variant === "mutate") {
          shared.content[0]!.text = "SECOND";
          await update(shared);
          shared.content[0]!.text = "FINAL";
        }
        return variant === "opaque" ? { ...shared, details: { date: new Date(0) } } : shared;
      },
    });
    await nested.read("p", "source.ts");
    const expected = variant === "mutate" ? /FINAL/ : /INITIAL/;
    assert.match(ui.paint("p/1"), expected, [variant, first].join(" "));
    finish(nested.take("p")!);
    assert.match(ui.paint("p/1"), expected);
  }
});

test("a constant array on independent child routes can match by value, never by exclusive ownership", async t => {
  for (const first of [true, false]) {
    const host = standalone();
    t.after(host.dispose);
    const ui = layout(host.delegate);
    const save = openParent(host, "p");
    const shared = result("UNCHANGED");
    Object.freeze(shared.content);
    const nested = executor(host, {
      ...(first ? { before: ui.receive } : { after: ui.receive }),
      async run() { return shared; },
    });
    await nested.read("p", "one.ts");
    await nested.read("p", "two.ts");
    save(nested.take("p")!);
    assert.match(ui.paint("p/1"), /one\.ts.*UNCHANGED/);
    assert.match(ui.paint("p/2"), /two\.ts.*UNCHANGED/);
  }
});

test("discarding a pre-binding partial does not discard an identical final body", async t => {
  const host = standalone();
  t.after(host.dispose);
  const ui = layout(host.delegate);
  const finish = openParent(host, "p");
  const edge = { toolCallId: "p/1", toolName: "read", parentToolCallId: "p" };
  const start = { type: "tool_execution_start" as const, ...edge, args: { path: "a.ts" } };
  await ui.receive(start);
  await ui.receive({ type: "tool_execution_update", ...edge, partialResult: result("REPEATED") });
  host.emit(start);
  assert.doesNotMatch(ui.paint("p/1"), /REPEATED/);

  const end = { type: "tool_execution_end" as const, ...edge, result: result("REPEATED"), isError: false, durationMs: 8 };
  host.emit(end);
  await ui.receive(end);
  finish({ complete: true, calls: [{ id: "p/1", name: "read", arguments: start.args, status: "ok" }] });
  assert.match(ui.paint("p/1"), /REPEATED/);
});

test("a second identical callback waits for its event when the layout runs first", async t => {
  const host = standalone();
  t.after(host.dispose);
  for (const path of ["old.ts", "new.ts"]) {
    const ui = layout(host.delegate);
    const finish = openParent(host, "p");
    const nested = executor(host, {
      async before(event) {
        if (event.type === "tool_execution_end") event.durationMs = 7;
        await ui.receive(event);
        if (path === "new.ts" && event.type === "tool_execution_end") assert.doesNotMatch(ui.paint("p/1"), /REPEAT/);
      },
      async run() { return result("REPEAT"); },
    });
    await nested.read("p", path);
    assert.match(ui.paint("p/1"), /REPEAT/);
    finish(nested.take("p")!);
  }
});

for (const first of [false, true]) {
  test("nested samples join only local receipts, layout first: " + first, async t => {
    for (const variant of ["awaited", "late", "corrected", "delayed", "delayed-corrected", "removed", "bytes", "limit", "hint"]) {
      const host = standalone();
      t.after(host.dispose);
      const ui = layout(host.delegate);
      const finish = openParent(host, "p");
      const gate = pause();
      const delay = variant.startsWith("delayed");
      const nested = executor(host, {
        async before(event) {
          if (delay && event.type === "tool_execution_start") await waitFor(gate);
          if (first) await ui.receive(event);
        },
        async after(event) { if (!first) await ui.receive(event); },
        async run(_id, path, update) {
          if (path === "filler" || path === "sibling.ts") return;
          if (variant === "awaited") await update(result("PARTIAL"));
          else if (!delay) await waitFor(gate);
        },
      });
      const count = variant === "limit" ? 256 : 0;
      for (let i = 0; i < count; i++) await nested.read("p", "filler");
      const id = "p/" + (count + 1);
      const path = variant === "bytes" ? "a".repeat(9000) : "a.ts";
      const job = nested.read("p", path);
      if (variant === "awaited") await job;
      else await gate.ready.promise;
      if (variant === "removed") await nested.read("p", "sibling.ts");
      const list = nested.take("p")!;
      assert.equal(list.complete, variant === "awaited");
      if (count) assert.equal(list.calls.length, count);
      if (variant === "bytes") assert.ok(list.calls[0]!.argumentsBytes);
      finish(list, snapshot => {
        if (variant.endsWith("corrected")) snapshot.calls[0]!.arguments = { path: "b.ts" };
        if (variant === "removed") snapshot.calls.splice(0, 1);
        if (variant === "hint") snapshot.calls.push({ id: "hint", name: "read", arguments: { path: "hint.ts" }, status: "ok" });
      }, () => { if (variant === "hint") list.calls.pop(); });
      ui.frames.length = 0;
      gate.resume.resolve();
      await job;
      const final = ui.paint(id);
      if (variant.endsWith("corrected")) {
        assert.match(final, /b\.ts/);
        assert.doesNotMatch([...ui.frames, final].join(" "), /a\.ts|BODY_|✓|\d+ms/, variant);
      } else if (variant === "removed") {
        assert.equal(ui.frames.join("") + final, "");
        assert.match(ui.paint("p/2"), /sibling\.ts.*BODY_sibling/);
      } else {
        if (variant === "hint") {
          const edge = { toolCallId: "hint", toolName: "read", parentToolCallId: "p" };
          await ui.receive({ ...edge, type: "tool_execution_start", args: { path: "hint.ts" } });
          await ui.receive({ ...edge, type: "tool_execution_end", result: result("USABLE"), isError: false, durationMs: 0 });
          assert.match(ui.paint("hint"), /USABLE/);
        }
        assert.match(final, /BODY_a/, variant);
        assert.doesNotMatch(final, /PARTIAL|event only/);
      }
    }
  });
}

test("indistinguishable delayed starts cannot deliver the earlier body to a reused card", async t => {
  for (const first of [false, true]) {
    const host = standalone();
    t.after(host.dispose);
    const ui = layout(host.delegate);
    const old = pause(), current = pause();
    let firstStart = true, firstRun = true;
    const nested = executor(host, {
      async before(event) {
        if (event.type === "tool_execution_start" && firstStart) {
          firstStart = false;
          await waitFor(old);
        }
        if (first) await ui.receive(event);
      },
      async after(event) { if (!first) await ui.receive(event); },
      async run() {
        // The earlier start is paused, so the new tool runs first.
        if (!firstRun) return result("OLD_BODY");
        firstRun = false;
        await waitFor(current);
        return result("NEW_BODY");
      },
    });

    const save = openParent(host, "p");
    const earlier = nested.read("p", "same.ts");
    await old.ready.promise;
    save(nested.take("p")!);
    const later = openParent(host, "p");
    const job = nested.read("p", "same.ts");
    await current.ready.promise;

    old.resume.resolve();
    await earlier;
    const mid = ui.paint("p/1");
    current.resume.resolve();
    await job;
    later(nested.take("p")!);
    assert.doesNotMatch([...ui.frames, mid, ui.paint("p/1")].join(" "), /OLD_BODY/);
  }
});

test("a delayed start cannot borrow a later namesake after its request was removed", async t => {
  for (const first of [true, false]) {
    const host = standalone();
    t.after(host.dispose);
    const ui = layout(host.delegate);
    const finish = openParent(host, "p");
    const gate = pause();
    const nested = executor(host, {
      async before(event) {
        if (event.type === "tool_execution_start") await waitFor(gate);
        if (first) await ui.receive(event);
      },
      async after(event) { if (!first) await ui.receive(event); },
      async run() {},
    });
    const job = nested.read("p", "removed.ts");
    await gate.ready.promise;
    finish(nested.take("p")!, summary => { summary.calls.length = 0; });
    const next = openParent(host, "p");
    gate.resume.resolve();
    await job;
    next({ complete: true, calls: [] });
    assert.doesNotMatch([...ui.frames, ui.paint("p/1")].join(" "), /removed\.ts|BODY_|\d+ms/);
  }
});

test("a delayed start keeps its unfinished record across an unrelated assistant message", async t => {
  for (const first of [true, false]) for (const corrected of [true, false]) {
    const host = standalone();
    t.after(host.dispose);
    const ui = layout(host.delegate);
    const finish = openParent(host, "p");
    const gate = pause();
    const nested = executor(host, {
      async before(event) {
        if (event.type === "tool_execution_start" || first) await ui.receive(event);
        if (event.type === "tool_execution_start") await waitFor(gate);
      },
      async after(event) {
        if (!first && event.type !== "tool_execution_start") await ui.receive(event);
      },
      async run() {},
    });
    const job = nested.read("p", "a.ts");
    await gate.ready.promise;
    finish(nested.take("p")!, summary => {
      if (corrected) summary.calls[0]!.arguments = { path: "b.ts" };
    });
    const unrelated = openParent(host, "q");
    gate.resume.resolve();
    await job;
    unrelated({ complete: true, calls: [] });

    const frame = ui.paint("p/1");
    if (corrected) {
      assert.match(frame, /b\.ts/);
      assert.doesNotMatch(frame, /BODY_|a\.ts|\d+ms/);
    } else assert.match(frame, /✓.*a\.ts.*BODY_a/);
  }
});

test("the recorder resets the root counter but leaves a running descendant's edge intact", async t => {
  for (const phase of ["before", "after", "descendant"]) {
    const host = standalone();
    t.after(host.dispose);
    const ui = layout(host.delegate);
    const finish = openParent(host, "p");
    const gate = pause();
    const nested = executor(host, {
      after: ui.receive,
      async run(id, path) {
        if (phase === "descendant" && path === "a.ts") {
          await waitFor(gate);
          await nested.read(id, "b.ts");
        }
      },
    });
    const first = nested.read("p", "a.ts");
    if (phase === "descendant") await gate.ready.promise;
    else await first;
    if (phase === "before") await nested.read("p", "b.ts");
    const list = nested.take("p")!;
    finish(list, summary => { if (phase !== "descendant") summary.calls[0]!.arguments = { path: "b.ts" }; });
    if (phase === "after") await nested.read("p", "b.ts");
    gate.resume.resolve();
    await first;
    if (phase === "descendant") assert.match(ui.paint("p/1/1"), /b\.ts.*BODY_b/);
    else assert.doesNotMatch(ui.paint("p/1"), /BODY_/);
    assert.deepEqual(list.calls.map(c => c.id), phase === "before" ? ["p/1", "p/2"] : ["p/1"]);
    if (phase === "before") assert.match(ui.paint("p/2"), /BODY_b/);
    if (phase === "after") assert.equal(nested.take("p")!.calls[0]!.id, "p/1");
  }
});

test("an old nested end can reach a new Pi placement on either side of the extension listener", async t => {
  for (const delay of ["before", "after", "running", "none"]) for (const collision of [true, false]) {
    const host = standalone();
    t.after(host.dispose);
    const ui = interactive(host.manager, host.delegate);
    const old = pause(), current = pause();
    const deliveries: Promise<void>[] = [];
    const delayOld = async (event: NestedEvent) => {
      if (event.type === "tool_execution_end" && event.result.content[0]?.text === "BODY_old.ts") await waitFor(old);
    };
    const nested = executor(host, {
      ...(delay === "before" ? { before: delayOld } : delay === "after" ? { after: delayOld } : {}),
      dispatch: event => deliveries.push(ui.dispatch(event)),
      async run(_id, path) {
        if (path === "old.ts" && delay === "running") await waitFor(old);
        if (path === "current.ts") await waitFor(current);
      },
    });
    async function send(type: string) {
      host.emit({ type });
      await ui.dispatch({ type, messages: [] });
    }
    await send("agent_start");
    const root = collision ? "" : "other";
    const finish = openParent(host, root);
    const previous = nested.read(root, "old.ts");
    if (delay === "none") await previous;
    else await old.ready.promise;
    finish(nested.take(root)!);
    nested.clear();
    await send("agent_end");
    await send("agent_start");
    const save = openParent(host, "");
    const next = nested.read("", "current.ts");
    await current.ready.promise;
    old.resume.resolve();
    await previous;
    await Promise.all(deliveries);
    const mid = ui.paint().at(-1)!;
    current.resume.resolve();
    await next;
    await Promise.all(deliveries);
    const last = ui.paint().at(-1)!;
    save(nested.take("")!);
    for (const frame of [mid, last, ui.paint().at(-1)!]) assert.doesNotMatch(frame, /BODY_old/);
    if (!collision || delay === "none") assert.match(last, /BODY_current/);
    else assert.doesNotMatch(last, /BODY_current/);
    assert.match(ui.paint().at(-1)!, /current\.ts/);

    await send("agent_end");
    nested.clear();
    await send("agent_start");
    const third = openParent(host, "");
    await nested.read("", "another.ts");
    await Promise.all(deliveries);
    third(nested.take("")!);
    assert.match(ui.paint().at(-1)!, /another\.ts.*BODY_another/);
  }
});

test("a bridge copy keeps an uncontested result without borrowing an interpretation", async t => {
  const host = standalone();
  t.after(host.dispose);
  const call = read("bridge.ts");
  const message = assistant(call);
  host.emit({ type: "agent_start" });
  host.emit({ type: "message_start", message });
  host.emit({ type: "message_update", message });
  const ui = interactive(host.manager, host.delegate);
  await ui.dispatch({ type: "message_update", message: structuredClone(message) });
  host.emit({ type: "message_end", message });
  await ui.dispatch({ type: "message_end", message: structuredClone(message) });
  host.manager.appendMessage(structuredClone(message));
  const edge = { toolCallId: call.id, toolName: call.name };
  const start = { type: "tool_execution_start", ...edge, args: call.arguments };
  host.emit(start);
  await ui.dispatch(structuredClone(start));
  const end = { type: "tool_execution_end", ...edge, result: result("CALLBACK"), isError: false };
  host.emit(end);
  await ui.dispatch(structuredClone(end));
  host.manager.appendMessage({ role: "toolResult", ...edge, ...result("NOT_THE_CALLBACK"), timestamp: 3, isError: false });
  host.emit({ type: "turn_end" });
  const frame = ui.paint().join(" ");
  assert.match(frame, /bridge\.ts.*CALLBACK/);
  assert.doesNotMatch(frame, /NOT_THE_CALLBACK/);
});

test("Pi narrowing a live final report does not erase conflicts or add channels to replay", async t => {
  const name = "write_stdin", id = "session";
  const host = unstarted(SessionManager.inMemory("/fixture"), name);
  t.after(host.dispose);
  const { manager, emit, delegate } = host;
  manager.appendMessage({ role: "system", content: "", timestamp: 0, toolsAdded: [{ name, description: "Shell",
    parameters: { type: "object", required: ["session_id"], properties: { session_id: { type: "integer" }, chars: { type: "string" } } } }] });
  emit({ type: "session_start", reason: "startup" });
  const ui = interactive(manager, delegate);
  const edge = { toolCallId: id, toolName: name };
  const report = { ...result(""), details: { session_id: 11, output: "" } };

  async function run(channel?: Record<string, unknown>, replacement?: string) {
    const args = { session_id: 11, chars: "" };
    const message = assistant({ type: "toolCall", id, name, arguments: args });
    const both = async <T extends { type: string }>(event: T) => { emit(event); await ui.dispatch(event); };
    emit({ type: "agent_start" });
    emit({ type: "message_start", message });
    await both({ type: "message_update", message });
    await both({ type: "message_end", message });
    const messageEntryId = manager.appendMessage(message);
    await both({ type: "tool_execution_start", ...edge, args });
    const terminal = { ...report, ...(channel && { structuredContent: channel }) };
    await both({ type: "tool_execution_end", ...edge, result: terminal, isError: false, durationMs: 6 });
    const live = ui.paint().at(-1)!;

    const details = replacement === undefined ? report.details : { session_id: 11, output: replacement };
    const saved = { role: "toolResult" as const, ...edge, content: report.content, details, isError: false, durationMs: 6, timestamp: 2 };
    emit({ type: "message_start", message: saved });
    const pin = manager.appendMessage(saved);
    emit({ type: "message_end", message: saved });
    emit({ type: "turn_end", message, messageEntryId, toolResultEntryIds: [pin] });
    emit({ type: "agent_end" });
    return live;
  }

  const channel = { sessionId: 11, output: "conflict" };
  assert.match(await run(channel), /Checked output/);
  channel.output = "";
  assert.doesNotMatch(ui.paint().join(" "), /No new output|still running|conflict/);
  assert.match(ui.paint().join(" "), /Checked output/);

  // The second invocation reuses the ID, content array and details, but has its own delivery.
  await run();
  assert.match(ui.paint().join(" "), /Checked output.*No new output/);
  const restored = interactive(manager, delegate);
  restored.restore();
  assert.equal(restored.paint().filter(line => line.includes("No new output")).length, 2);
  assert.match(ui.paint().join(" "), /Checked output.*No new output/);

  emit({ type: "session_tree", newLeafId: manager.getLeafId() });
  assert.doesNotMatch(ui.paint().join(" "), /Checked output/);
  assert.match(await run({ sessionId: 99, output: "" }, "replacement"), /Checked output/);
  assert.match(ui.paint().at(-1)!, /Received output.*replacement/);
});

test("a copied final can rule out an older partial, error or different time but not a possible replay", async t => {
  for (const prior of ["partial", "error", "time", "missing", "same"]) {
    const host = standalone();
    t.after(host.dispose);
    for (const first of [true, false]) {
      const call = read(first ? "old.ts" : "new.ts");
      const message = assistant(call);
      const ui = interactive(host.manager, host.delegate);
      const both = async <T extends { type: string }>(event: T) => {
        host.emit(event);
        await ui.dispatch(structuredClone(event));
      };
      host.emit({ type: "agent_start" });
      host.emit({ type: "message_start", message });
      await both({ type: "message_update", message });
      await both({ type: "message_end", message });
      const messageEntryId = host.manager.appendMessage(structuredClone(message));
      const edge = { toolCallId: call.id, toolName: call.name };
      await both({ type: "tool_execution_start", ...edge, args: call.arguments });
      const partial = first && prior === "partial";
      if (partial) await both({ type: "tool_execution_update", ...edge, args: call.arguments, partialResult: result("BODY") });
      const output = result(partial ? "OTHER" : "BODY");
      const outcome = { isError: first && prior === "error",
        ...(!first || prior !== "missing" ? { durationMs: first && prior === "time" ? 9 : 0 } : {}) };
      await both({ type: "tool_execution_end", ...edge, result: output, ...outcome });
      const live = ui.paint().join(" ");
      const pin = host.manager.appendMessage({ role: "toolResult", ...edge, ...output, ...outcome, timestamp: 3 });
      host.emit({ type: "turn_end", messageEntryId, toolResultEntryIds: [pin] });
      host.emit({ type: "agent_end" });

      if (!first) for (const frame of [live, ui.paint().join(" ")]) {
        assert.match(frame, /new\.ts/);
        if (prior === "same" || prior === "missing") {
          assert.doesNotMatch(frame, /BODY|Calling|Preparing|✓|×|\d+ms/, prior);
        } else assert.match(frame, /BODY/, prior);
      }
    }
  }
});

test("progress survives repeated updates in either listener order without becoming a final result", t => {
  for (const nested of [true, false]) for (const updateFirst of [true, false]) for (const endFirst of [true, false]) {
    const host = standalone();
    t.after(host.dispose);
    const direct = read("source.ts");
    if (nested) openParent(host, "p");
    else {
      const message = assistant(direct);
      host.emit({ type: "message_start", message });
      host.manager.appendMessage(message);
    }
    const edge = { toolCallId: direct.id, toolName: direct.name, ...(nested ? { parentToolCallId: "p" } : {}) };
    host.emit({ type: "tool_execution_start", ...edge, args: direct.arguments });
    const ui = { requestRender() {} } as ConstructorParameters<typeof ToolExecutionComponent>[5];
    const card = new ToolExecutionComponent("read", direct.id, direct.arguments, { showImages: false }, host.delegate, ui, "/fixture");
    card.setArgsComplete();
    card.markExecutionStarted();
    card.setExpanded(true);
    const paint = () => card.render(100).map(stripTerminalSequences).join(" ");

    function deliver(partial: ReturnType<typeof result>) {
      card.updateResult({ ...partial, isError: false }, true);
      paint(); // Pi can defer the renderer callback until the next frame.
    }
    function progress(partial: ReturnType<typeof result>, callback = partial, replay?: typeof partial) {
      const update = { type: "tool_execution_update", ...edge, partialResult: partial };
      if (updateFirst) host.emit(update);
      deliver(callback);
      if (replay) deliver(replay);
      if (!updateFirst) host.emit(update);
      const text = partial.content[0]!.text;
      assert.deepEqual(paint().match(/WORKING|CHANGED/g), [text], JSON.stringify({ nested, updateFirst, copied: callback !== partial, text }));
    }

    for (const copied of [false, true]) {
      const first = result("WORKING");
      const next = result("WORKING");
      progress(first);
      progress(next, copied ? structuredClone(next) : next, first);

      deliver(first);
      next.content[0]!.text = "CHANGED";
      progress(next);
    }

    const failure = result("FINAL_FAILURE");
    if (!endFirst) {
      card.updateResult({ ...failure, isError: true }, false);
      assert.doesNotMatch(paint(), /FINAL_FAILURE/);
      // Repainting the visible update must not displace the final callback waiting for its event.
      deliver(result("CHANGED"));
      assert.match(paint(), /CHANGED/);
    }
    host.emit({ type: "tool_execution_end", ...edge, result: failure, isError: true, durationMs: 0 });
    if (endFirst) {
      for (const expanded of [true, false, true]) {
        card.setExpanded(expanded);
        const settled = paint();
        assert.match(settled, /source\.ts/);
        assert.doesNotMatch(settled, /WORKING|CHANGED|FINAL_FAILURE/);
      }
      card.updateResult({ ...failure, isError: true }, false);
    }
    assert.match(paint(), /FINAL_FAILURE/);
  }
});

test("an extension reload keeps only the delivery conflicts, including a child missing from the record", async t => {
  for (const delay of ["none", "running", "after"]) for (const listed of [true, false]) {
    let host = standalone();
    t.after(() => host.dispose());
    let ui = interactive(host.manager, host.delegate);
    const old = pause(), current = pause();
    const deliveries: Promise<void>[] = [];
    const nested = executor(host, {
      async after(event) {
        if (delay === "after" && event.type === "tool_execution_end") await waitFor(old);
      },
      dispatch: event => deliveries.push(ui.dispatch(event)),
      async run(_id, path) {
        if (path === "old.ts" && delay === "running") await waitFor(old);
        if (path === "new.ts") await waitFor(current);
      },
    });
    async function send(type: string) {
      host.emit({ type });
      await ui.dispatch({ type, messages: [] });
    }

    await send("agent_start");
    const finish = openParent(host, "");
    const previous = nested.read("", "old.ts");
    if (delay === "none") await previous;
    else await old.ready.promise;
    finish(nested.take("")!, list => { if (!listed) list.calls.length = 0; });
    nested.clear();
    await send("agent_end");

    host.emit({ type: "session_shutdown", reason: "reload" });
    host = standalone(host.manager);
    ui = interactive(host.manager, host.delegate);
    nested.reload(host);
    await send("agent_start");
    const save = openParent(host, "");
    const next = nested.read("", "new.ts");
    await current.ready.promise;
    old.resume.resolve();
    await previous;
    await Promise.all(deliveries);
    const mid = ui.paint().at(-1)!;
    current.resume.resolve();
    await next;
    await Promise.all(deliveries);
    const end = ui.paint().at(-1)!;
    save(nested.take("")!);
    for (const frame of [mid, end, ui.paint().at(-1)!]) {
      assert.match(frame, /new\.ts/);
      assert.doesNotMatch(frame, /BODY_old/);
    }
    assert.equal(end.includes("BODY_new"), delay === "none", [delay, listed].join(" "));

    nested.clear();
    await send("agent_end");
    await send("agent_start");
    const third = openParent(host, "");
    await nested.read("", "third.ts");
    await Promise.all(deliveries);
    third(nested.take("")!);
    assert.match(ui.paint().at(-1)!, /third\.ts.*BODY_third/);
  }
});

test("an unassigned end after the root record closed cannot leave the new card running", async t => {
  const host = standalone();
  t.after(host.dispose);
  const ui = interactive(host.manager, host.delegate);
  const deliveries: Promise<void>[] = [];
  const nested = executor(host, { dispatch: event => deliveries.push(ui.dispatch(event)), async run() {} });
  const save = openParent(host, "");
  await nested.read("", "first.ts");
  save(nested.take("")!);
  await nested.read("", "later.ts");
  await Promise.all(deliveries);
  const later = ui.paint().at(-1)!;
  assert.match(later, /later\.ts/);
  assert.doesNotMatch(later, /Calling|Preparing|BODY_|✓|×|\d+ms/);
});

test("reloading restores stored facts but a prior sender's late end cannot provide a body", async t => {
  for (const first of [true, false]) for (const status of ["unfinished", "ok"] as const) {
    const host = standalone();
    t.after(host.dispose);
    const save = openParent(host, "p");
    const args = { path: "prior.ts" };
    save({ complete: status === "ok", calls: [{ id: "p/1", name: "read", arguments: args, status }] });
    host.emit({ type: "session_start", reason: "reload" });
    const ui = layout(host.delegate);
    const edge = { toolCallId: "p/1", toolName: "read", parentToolCallId: "p" };
    await ui.receive({ type: "tool_execution_start", ...edge, args });
    const end = { type: "tool_execution_end" as const, ...edge, result: result("PRIOR"), isError: true, durationMs: 345 };
    if (first) host.emit(end);
    await ui.receive(end);
    if (!first) host.emit(end);
    assert.match(ui.paint(edge.toolCallId), /prior\.ts/);
    assert.doesNotMatch([...ui.frames, ui.paint(edge.toolCallId)].join(" "), /PRIOR|345ms/);
  }
});
