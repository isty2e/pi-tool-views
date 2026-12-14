import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { keybindings } from "./render-context.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, Theme, ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { ToolViewsRuntime } from "../../src/host/runtime.ts";
import { FileObservations, observationLimits } from "../../src/host/file-observations.ts";
import type { PreparedFiles } from "../../src/host/file-targets.ts";
import { compileProjection } from "../../src/projection/index.ts";
import { buildDiffPresentation } from "../../src/diff/compose.ts";
import { renderToolDiff } from "../../src/display/diff.ts";
import { compositionParts, type RenderContext, type RowComponent } from "../../src/display/row.ts";

const theme = { fg: (_key: string, text: string) => text, bg: (_key: string, text: string) => text, bold: (text: string) => text } as Theme;

const cases = [
  ["direct", false], ["nested", false], ["error", false], ["incomplete-parent", false], ["size-only", false], ["changed-input", false],
  ["direct", true], ["nested", true], ["size-only", true], ["changed-input", true],
] as const;
for (const [kind, late] of cases) test(`${late ? "late" : "mounted"} ${kind} patch follows committed source admission`, { timeout: 5000 }, async () => {
  const changed = kind === "changed-input";
  const sizeOnly = kind === "size-only" || changed;
  const incomplete = kind === "incomplete-parent";
  const nested = kind === "nested" || incomplete || sizeOnly;
  const failed = kind === "error";
  const root = await mkdtemp(join(tmpdir(), "tool-views-enrichment-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  const manager = SessionManager.inMemory(root);
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  let resolver: ToolRendererResolver | undefined;
  const api = { on(name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) { handlers.set(name, handler); return () => {}; },
    registerCommand() {}, registerToolRenderer(value: ToolRendererResolver) { resolver = value; } } as unknown as ExtensionAPI;
  const observations = new FileObservations({ ...observationLimits, calls: 1, phaseMs: 5000 });
  let release: () => void = () => {};
  const released = new Promise<void>(done => { release = done; });
  const discard = observations.discard.bind(observations);
  const runtime = new ToolViewsRuntime(api, { compile: compileProjection, compare: buildDiffPresentation, renderDiff: renderToolDiff }, observations);
  const ctx = { cwd: root, hasUI: false, ui: {}, sessionManager: manager } as unknown as ExtensionContext;
  const emit = async (name: string, event: unknown) => handlers.get(name)?.(event, ctx);
  try {
    const checkpoint = manager.appendMessage({ role: "system", content: "", timestamp: 1, toolsAdded: [{ name: "arbitrary_patch_provider", description: "Patch files.",
      parameters: { type: "object", required: ["input"], properties: { input: { type: "string", description: "Patch text" } } } },
      { name: "parent_fixture", description: "Execute JavaScript code.", parameters: { type: "object", required: ["code"], properties: { code: { type: "string", description: "JavaScript source" } } } }] });
    runtime.install();
    await emit("session_start", {});
    const args = { input: "*** Begin Patch\n*** Update File: file.ts\n@@\n-old\n+new\n*** End Patch" };
    const call = { type: "toolCall" as const, id: "patch", name: "arbitrary_patch_provider", arguments: args };
    const parent = { type: "toolCall" as const, id: "parent", name: "parent_fixture", arguments: { code: "await tools.patch();" } };
    const parentToolCallId = nested ? parent.id : undefined;
    const message: AssistantMessage = { role: "assistant", content: [nested ? parent : call], api: "anthropic-messages", provider: "fixture", model: "fixture", stopReason: "toolUse", timestamp: 2,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    await writeFile(join(root, "file.ts"), "OBSERVED_LEAD\nold\nOBSERVED_TAIL\n");
    if (!late && (kind === "direct" || kind === "nested")) {
      const reference = { kind: "local" as const, absolutePath: join(root, "file.ts") };
      const prepared: PreparedFiles = { directory: root, signature: "pressure", request: { kind: "uninterpreted" },
        targets: [{ operationIndex: 0, path: "file.ts", before: reference, after: reference }] };
      await observations.preflight("capacity", prepared);
      await observations.preflight("declined-writer", prepared);
      observations.finish("capacity");
      await observations.preflight("still-suspended", prepared);
      assert.equal(observations.directory("still-suspended"), undefined);
      await emit(kind === "direct" ? "turn_end" : "agent_end", {});
    }
    observations.discard = key => { discard(key); release(); };
    await emit("message_start", { message });
    manager.appendMessage(message);
    await emit("message_end", { message });
    if (nested) await emit("tool_execution_start", { toolCallId: parent.id, toolName: parent.name, args: parent.arguments });
    await emit("tool_execution_start", { toolCallId: "patch", toolName: call.name, args, parentToolCallId });
    const renderer = resolver!(call.name, () => undefined)!;
    let notified = false;
    const context: RenderContext = { ...keybindings, args, cwd: root, state: {}, toolCallId: "patch", argsComplete: true, executionStarted: true,
      isPartial: true, isError: false, durationMs: undefined, expanded: true, showImages: true, outputPad: 1, lastComponent: undefined,
      invalidate() { if (paint().includes("OBSERVED_LEAD")) notified = true; } };
    let callComponent = late ? undefined : renderer.renderCall!(args, theme, context);
    const sibling = !late && kind === "direct" ? renderer.renderCall!(args, theme, { ...context, state: {}, invalidate() {} }) as RowComponent : undefined;
    let resultComponent: ReturnType<NonNullable<typeof renderer.renderResult>> | undefined;
    function paint(): string { return [...(callComponent?.render(110) ?? []), ...(resultComponent?.render(110) ?? [])].map(stripTerminalSequences).join("\n"); }
    assert.ok(!paint().includes("OBSERVED_LEAD"));
    await emit("tool_call", { toolCallId: "patch", toolName: call.name, input: args, parentToolCallId });
    await writeFile(join(root, "file.ts"), "OBSERVED_LEAD\nnew\nOBSERVED_TAIL\n");
    const outcome = { content: [{ type: "text" as const, text: "producer receipt" }], details: undefined };
    const pending = emit("tool_result", { toolCallId: "patch", toolName: call.name, input: args, ...outcome, isError: failed, parentToolCallId });
    if (sibling) {
      assert.match(sibling.render(110).join(" "), /file\.ts/);
      assert.ok(sibling[compositionParts].admitNested({ identity: "replacement", arguments: null, complete: true }));
    }
    await pending;
    await emit("tool_execution_end", { toolCallId: "patch", toolName: call.name, isError: failed, parentToolCallId });
    context.isPartial = false;
    context.isError = failed;
    const delivered = changed ? { input: args.input.replace("+new", "+bad") } : args;
    const deliver = () => renderer.renderResult!(outcome, { expanded: true, isPartial: false }, theme, { ...context, args: delivered });
    if (!late) resultComponent = deliver();
    const recorded = sizeOnly ? { argumentsBytes: Buffer.byteLength(JSON.stringify(args)) } : { arguments: args };
    const resultId = manager.appendMessage(nested ? { role: "toolResult", toolCallId: parent.id, toolName: parent.name, content: [{ type: "text", text: "parent receipt" }], isError: false, timestamp: 3,
      nestedCalls: { complete: !incomplete && !sizeOnly, calls: incomplete ? [] : [{ id: "patch", name: call.name, ...recorded, status: "ok" }] } }
      : { role: "toolResult", toolCallId: "patch", toolName: call.name, content: outcome.content, isError: failed, timestamp: 3 });
    await emit("turn_end", {});
    assert.ok(!paint().includes("OBSERVED_LEAD"));
    await released;
    assert.deepEqual([...observations.keys()], []);
    await writeFile(join(root, "file.ts"), "LATER_FILE_STATE\n");
    if (late) {
      callComponent = renderer.renderCall!(delivered, theme, { ...context, args: delivered });
      resultComponent = deliver();
    }
    if (incomplete || changed) {
      assert.doesNotMatch(paint(), /OBSERVED|LATER_FILE_STATE/);
      return;
    }
    if (!late) assert.ok(notified);
    const rendered = paint();
    assert.match(rendered, /OBSERVED_LEAD/);
    assert.match(rendered, /2\s+- old/);
    assert.match(rendered, /2\s+\+ new/);
    assert.ok(rendered.includes("OBSERVED_TAIL"));
    if (sibling) {
      const replacement = sibling.render(110).map(stripTerminalSequences).join(" ");
      assert.match(replacement, /null/);
      assert.doesNotMatch(replacement, /OBSERVED|file\.ts|producer receipt/);
    }
    assert.equal(outcome.content[0]!.text, "producer receipt");
    assert.equal(context.isError, failed);
    assert.equal(manager.getBranch().filter(entry => entry.type === "message" && JSON.stringify(entry.message).includes("OBSERVED_LEAD")).length, 0);
    assert.equal(await readFile(join(root, "file.ts"), "utf8"), "LATER_FILE_STATE\n");

    if (late && kind === "nested") {
      const entry = manager.getEntry(resultId);
      assert.ok(entry?.type === "message" && entry.message.role === "toolResult");
      entry.message = { ...entry.message, content: [{ type: "text", text: "corrected parent" }] };
      await emit("message_end", { message: entry.message });
      await emit("turn_end", {});
      assert.doesNotMatch(paint(), /OBSERVED/);
    }

    manager.branch(checkpoint);
    await emit("session_tree", {});
    assert.ok(!paint().includes("OBSERVED_LEAD"));
    if (late && kind === "direct") {
      manager.branch(resultId);
      await emit("session_tree", {});
      const restored = renderer.renderCall!(args, theme, { ...context, state: {}, invalidate() {} });
      const lines = restored.render(110).map(stripTerminalSequences).join("\n");
      assert.match(lines, /- old/);
      assert.doesNotMatch(lines, /OBSERVED|LATER_FILE_STATE/);
    }
  } finally {
    runtime.dispose();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});
