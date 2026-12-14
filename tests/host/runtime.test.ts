import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { keybindings } from "./render-context.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, Theme, ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import type { Component } from "@earendil-works/pi-tui";
import { ToolViewsRuntime } from "../../src/host/runtime.ts";
import type { RenderContext } from "../../src/display/row.ts";

const theme = { fg: (_name: string, value: string) => value, bg: (_name: string, value: string) => value, bold: (value: string) => value } as Theme;
function assistant(call: ToolCall): AssistantMessage {
  return { role: "assistant", content: [call], api: "anthropic-messages", provider: "fixture", model: "fixture", stopReason: "toolUse", timestamp: 1,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}

test("result refreshes preserve one body and do not repeat on copied IPC payloads", async () => {
  let resolver: ToolRendererResolver | undefined;
  const handlers = new Map<string, (event: unknown, context: ExtensionContext) => void>();
  const api = {
    on(name: string, handler: (event: unknown, context: ExtensionContext) => void) { handlers.set(name, handler); return () => handlers.delete(name); },
    registerToolRenderer(value: ToolRendererResolver) { resolver = value; }, registerCommand() {},
  } as unknown as ExtensionAPI;
  const runtime = new ToolViewsRuntime(api, {
    compile: () => ({ request: () => ({ kind: "uninterpreted" }), result: () => ({ parts: [{ kind: "original-content" }] }) }),
    compare: (_request, result) => ({ units: [], applicationReports: [], context: result?.parts.filter(part => part.kind !== "diff") ?? [] }),
    renderDiff: () => [],
  });
  runtime.install();
  handlers.get("session_start")!({}, { cwd: "/fixture", sessionManager: SessionManager.inMemory("/fixture") } as unknown as ExtensionContext);
  let invalidations = 0;
  const components: Component[] = [];
  let supplied: { content: { type: "text"; text: string }[]; details: undefined } | undefined;
  const context: RenderContext = { ...keybindings, args: {}, state: {}, toolCallId: "copied", cwd: "/fixture", argsComplete: false,
    executionStarted: false, isPartial: false, isError: false, durationMs: 0, expanded: false, showImages: true,
    outputPad: 1, lastComponent: undefined, invalidate: () => { invalidations++; refresh(); } };
  const renderer = resolver!("opaque", () => undefined)!;
  function refresh() {
    components.length = 0;
    components.push(renderer.renderCall!(context.args, theme, context));
    if (supplied) components.push(renderer.renderResult!(supplied, { expanded: false, isPartial: false }, theme, context));
  }
  const paint = () => components.flatMap(component => component.render(80));
  try {
    refresh();
    assert.ok(paint().some(line => line.includes("Preparing")));
    supplied = { content: [{ type: "text", text: "RESULT_MARKER" }], details: undefined };
    refresh();
    const first = paint();
    assert.equal(first.filter(line => line.includes("RESULT_MARKER")).length, 1);
    await Promise.resolve();
    assert.equal(invalidations, 1);
    assert.equal(paint().length, first.length);
    assert.ok(paint().some(line => line.includes("Called opaque")));
    for (let index = 0; index < 3; index++) {
      supplied = { content: [{ type: "text", text: "RESULT_MARKER" }], details: undefined };
      refresh();
      assert.equal(paint().filter(line => line.includes("RESULT_MARKER")).length, 1);
      assert.equal(paint().length, first.length);
    }
    await Promise.resolve();
    assert.equal(invalidations, 1);
    renderer.renderResult!(supplied, { expanded: false, isPartial: false }, theme, { ...context, durationMs: 10 });
    runtime.dispose();
    await Promise.resolve();
    assert.equal(invalidations, 1);
  } finally { runtime.dispose(); }
});

test("clock ticks skip historical cards and follow parallel calls through completion and retirement", t => {
  const handlers = new Map<string, (event: unknown, context: ExtensionContext) => void>();
  let resolver: ToolRendererResolver | undefined;
  const api = {
    on(name: string, handler: (event: unknown, context: ExtensionContext) => void) { handlers.set(name, handler); return () => handlers.delete(name); },
    registerToolRenderer(value: ToolRendererResolver) { resolver = value; }, registerCommand() {},
  } as unknown as ExtensionAPI;
  const context = { cwd: "/fixture", sessionManager: SessionManager.inMemory("/fixture") } as unknown as ExtensionContext;
  const runtime = new ToolViewsRuntime(api, {
    compile: () => ({ request: () => ({ kind: "uninterpreted" }), result: () => ({ parts: [{ kind: "original-content" }] }) }),
    compare: () => ({ units: [], applicationReports: [], context: [] }), renderDiff: () => [],
  });
  let tick: (() => void) | undefined;
  t.mock.method(globalThis, "setInterval", (callback: () => void) => { tick = callback; return { unref() {} }; });
  t.mock.method(globalThis, "clearInterval", () => { tick = undefined; });
  runtime.install();
  const emit = (name: string) => handlers.get(name)!({}, context);
  const renderer = resolver!("echo", () => undefined)!;
  const changed: string[] = [];
  let historyReads = 0;
  const card = (id: string, partial: boolean): RenderContext => {
    const ctx: RenderContext = { ...keybindings, args: {}, state: {}, toolCallId: id, cwd: "/fixture", argsComplete: true,
      get executionStarted() { if (id === "history") historyReads++; return true; }, isPartial: partial,
      isError: false, durationMs: undefined, expanded: false, showImages: true, outputPad: 1,
      lastComponent: undefined, invalidate() { changed.push(id); } };
    renderer.renderCall!(ctx.args, theme, ctx);
    return ctx;
  };
  try {
    emit("session_start");
    card("history", false);
    emit("agent_start");
    const first = card("a", true);
    card("b", true);
    historyReads = 0;
    tick!();
    assert.deepEqual(changed, ["a", "b"]);
    assert.equal(historyReads, 0);

    renderer.renderCall!(first.args, theme, { ...first, isPartial: false });
    changed.length = 0;
    tick!();
    assert.deepEqual(changed, ["b"]);
    emit("agent_end");
    assert.equal(tick, undefined);
    emit("session_start");
    emit("agent_start");
    changed.length = 0;
    tick!();
    assert.deepEqual(changed, []);
  } finally { runtime.dispose(); }
});

test("committed replacements and branch rebuilds refresh live components rather than retiring their paint", async () => {
  const root = await mkdtemp(join(tmpdir(), "tool-views-runtime-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  const manager = SessionManager.inMemory(root);
  const handlers = new Map<string, (event: unknown, context: ExtensionContext) => unknown>();
  let resolver: ToolRendererResolver | undefined;
  const api = {
    on(name: string, handler: (event: unknown, context: ExtensionContext) => unknown) { handlers.set(name, handler); return () => { handlers.delete(name); }; },
    registerToolRenderer(value: ToolRendererResolver) { resolver = value; },
    registerCommand() {},
  } as unknown as ExtensionAPI;
  const context = { cwd: root, hasUI: false, ui: {}, sessionManager: manager } as unknown as ExtensionContext;
  const runtime = new ToolViewsRuntime(api, {
    compile: () => ({ request: () => ({ kind: "uninterpreted" }), result: () => ({ parts: [{ kind: "original-content" }] }) }),
    compare: (_request, result) => ({ units: [], applicationReports: [], context: result?.parts.filter(part => part.kind !== "diff") ?? [] }),
    renderDiff: () => [],
  });
  runtime.install();
  const emit = (name: string, event: unknown) => handlers.get(name)?.(event, context);
  const makeHost = (args: ToolCall["arguments"]) => {
    const renderer = resolver!("echo", () => undefined)!;
    let current: RenderContext = { ...keybindings, args, state: {}, toolCallId: "same", cwd: root, argsComplete: false, executionStarted: false,
      isPartial: true, isError: false, durationMs: undefined, expanded: false, showImages: true, outputPad: 1, lastComponent: undefined, invalidate: () => refresh() };
    let call: Component;
    let result: Component | undefined;
    let active = true;
    let supplied: { content: { type: "text"; text: string }[]; details: undefined } | undefined;
    function refresh() {
      if (!active) return;
      call = renderer.renderCall!(args, theme, current);
      if (supplied) result = renderer.renderResult!(supplied, { expanded: false, isPartial: false }, theme, current);
    }
    refresh();
    return {
      call: () => call!, result: () => result,
      finish() { current = { ...current, executionStarted: true, argsComplete: true, isPartial: false }; supplied = { content: [{ type: "text", text: "EARLY" }], details: undefined }; refresh(); },
      remove() { active = false; },
    };
  };
  try {
    emit("session_start", {});
    const declaration = manager.appendMessage({ role: "system", content: "", timestamp: 1,
      toolsAdded: [{ name: "echo", description: "Opaque echo operation.", parameters: { type: "object", required: ["value"], properties: { value: { type: "string" } } } }] });
    const raw: ToolCall = { type: "toolCall", id: "same", name: "echo", arguments: { value: "RAW" } };
    const text = { ...assistant(raw), content: [{ type: "text", text: "starting" }] };
    emit("message_start", { message: text });
    const earlier = makeHost({ ...raw.arguments });
    const host = makeHost(raw.arguments);
    emit("message_update", { message: text });
    emit("message_update", { message: assistant(raw) });
    assert.ok(host.call().render(80).join("\n").includes("RAW"));
    const safe = { ...raw, arguments: { value: "SAFE" } };
    manager.appendMessage(assistant(safe));
    emit("message_end", { message: assistant(raw) });
    emit("tool_execution_start", { toolCallId: "same", toolName: "echo" });
    assert.ok(host.call().render(80).join("\n").includes("SAFE"));
    assert.ok(!earlier.call().render(80).join("\n").includes("SAFE"));
    safe.arguments.value = "PREPARED";
    emit("tool_call", { toolCallId: "same", toolName: "echo", input: safe.arguments });
    assert.ok(host.call().render(80).join("\n").includes("PREPARED"));
    safe.arguments.value = "EXECUTED";
    emit("tool_result", { toolCallId: "same", toolName: "echo", input: safe.arguments });
    assert.ok(host.call().render(80).join("\n").includes("EXECUTED"));
    host.finish();
    manager.appendMessage({ role: "toolResult", toolCallId: "same", toolName: "echo", content: [{ type: "text", text: "FINAL" }], isError: false, timestamp: 2 });
    emit("agent_end", {});
    assert.ok(host.result()?.render(80).join("\n").includes("FINAL"));

    host.remove();
    manager.branch(declaration);
    const branchCall = { ...raw, arguments: { value: "NEW_BRANCH" } };
    manager.appendMessage(assistant(branchCall));
    const reconstructed = makeHost(branchCall.arguments);
    emit("session_tree", {});
    const painted = reconstructed.call().render(80).join("\n");
    assert.ok(painted.includes("NEW_BRANCH"));
    assert.ok(!painted.includes("SAFE"));
    assert.deepEqual(raw.arguments, { value: "RAW" });
  } finally {
    runtime.dispose();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});
