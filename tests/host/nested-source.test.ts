import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, Tool, ToolCall } from "@earendil-works/pi-ai";
import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { InvocationContinuity } from "../../src/host/invocation-continuity.ts";
import type { SessionReader } from "../../src/host/source.ts";

class Session implements SessionReader {
  entries: SessionEntry[] = [];
  leaf: string | null = null;
  getSessionId() { return "session"; }
  getLeafId() { return this.leaf; }
  getEntry(id: string) { return this.entries.find(entry => entry.id === id); }
  getBranch() { return this.entries; }
  append(message: SessionMessageEntry["message"]) {
    const entry: SessionMessageEntry = { type: "message", id: `entry-${this.entries.length}`, parentId: this.leaf, timestamp: "now", message };
    this.entries.push(entry); this.leaf = entry.id; return entry;
  }
}

function assistant(call: ToolCall): AssistantMessage {
  return { role: "assistant", content: [call], api: "anthropic-messages", provider: "test", model: "test", stopReason: "toolUse", timestamp: 1,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}

function fixture(extra: Tool[] = []) {
  const reader = new Session(), index = new InvocationContinuity();
  const parameters = { type: "object", required: ["path"], properties: { path: { type: "string" } } };
  reader.append({ role: "system", content: "", timestamp: 1, toolsAdded: [{ name: "read", description: "old read", parameters }, ...extra] });
  index.branch.refresh(reader);
  const call: ToolCall = { type: "toolCall", id: "root", name: "codemode", arguments: { code: "read" } };
  index.start(assistant(call));
  reader.append(assistant(call)); index.branch.refresh(reader); index.commitOccurrence();
  return { reader, index, parameters };
}

test("live child identity binds the actual parent occurrence and snapshots submitted input", () => {
  const { index } = fixture();
  const input = { path: "a.ts" };
  index.startChild("root", "child-without-parsed-id", "read", input);
  input.path = "mutated.ts";
  const child = index.associateChild("child-without-parsed-id", "read");
  assert.equal(child?.declaration?.description, "old read");
  assert.deepEqual(child?.arguments, { path: "a.ts" });
  assert.equal(child?.settled, false);
  index.endChild("root", "child-without-parsed-id", "read", false);
  assert.equal(index.associateChild("child-without-parsed-id", "read")?.settled, true);
  assert.equal(index.associateChild("child-without-parsed-id", "other"), undefined);
  index.startChild("root", "child-without-parsed-id", "read", { path: "other.ts" });
  assert.equal(index.associateChild("child-without-parsed-id", "read"), undefined);
});

test("a contradictory terminal event invalidates only the conflicting child", () => {
  const { index } = fixture();
  index.startChild("root", "one", "read", { path: "a.ts" });
  index.startChild("root", "two", "read", { path: "b.ts" });
  index.endChild("wrong-parent", "one", "read", false);
  assert.equal(index.associateChild("one", "read"), undefined);
  assert.deepEqual(index.associateChild("two", "read")?.arguments, { path: "b.ts" });
});

test("partial updates must belong to the same live parent and invocation", () => {
  const { index } = fixture();
  index.startChild("root", "one", "read", { path: "a.ts" });
  index.startChild("root", "two", "read", { path: "b.ts" });
  assert.equal(index.updateChild("wrong-parent", "one", "read"), false);
  assert.equal(index.associateChild("one", "read"), undefined);
  assert.equal(index.updateChild("root", "two", "read"), true);
  index.endChild("root", "two", "read", false);
  assert.equal(index.updateChild("root", "two", "read"), false);
  assert.equal(index.associateChild("two", "read"), undefined);
});

test("explicit null input remains distinct from missing input", () => {
  const { index } = fixture();
  index.startChild("root", "null-child", "read", null);
  index.startChild("root", "missing-child", "read", undefined);
  assert.equal(index.associateChild("null-child", "read")?.arguments, null);
  assert.equal(index.associateChild("missing-child", "read")?.arguments, undefined);
});

test("stored child facts use the parent's declaration and preserve siblings independently", () => {
  const { reader, index, parameters } = fixture();
  reader.append({ role: "toolResult", toolCallId: "root", toolName: "codemode", isError: false, timestamp: 2, content: [{ type: "text", text: "output" }],
    nestedCalls: { complete: false, calls: [{ id: "c1", name: "read", arguments: { path: "a.ts" }, status: "ok" },
      { id: "c2", name: "read", argumentsBytes: 9000, status: "ok" },
      { id: "c3", name: "read", argumentsBytes: 0, status: "ok" }] } });
  reader.append({ role: "system", content: "", timestamp: 3, toolsAdded: [{ name: "read", description: "later read", parameters }] });
  index.branch.refresh(reader);
  assert.deepEqual(index.associateChild("c1", "read")?.arguments, { path: "a.ts" });
  assert.equal(index.associateChild("c1", "read")?.declaration?.description, "old read");
  assert.equal(index.associateChild("c1", "read")?.settled, true);
  assert.equal(index.associateChild("c2", "read")?.arguments, undefined);
  assert.equal(index.associateChild("c2", "read")?.omittedBytes, 9000);
  const invalidSize = index.associateChild("c3", "read");
  assert.ok(invalidSize?.settled);
  assert.equal(invalidSize.omittedBytes, undefined);
  assert.equal(index.associateChild("c2", "read")?.declaration?.description, "old read");
});

test("same-leaf replacement removes previously recorded child facts", () => {
  const { reader, index } = fixture();
  const entry = reader.append({ role: "toolResult", toolCallId: "root", toolName: "codemode", isError: false, timestamp: 2,
    content: [{ type: "text", text: "before" }], nestedCalls: { complete: true, calls: [{ id: "c1", name: "read", arguments: { path: "a.ts" }, status: "ok" }] } });
  index.branch.refresh(reader);
  assert.ok(index.associateChild("c1", "read"));
  entry.message = { role: "toolResult", toolCallId: "root", toolName: "codemode", isError: false, timestamp: 2, content: [{ type: "text", text: "redacted" }] };
  index.branch.refresh(reader, true);
  assert.equal(index.associateChild("c1", "read"), undefined);
});

test("an intervening declaration change affects only the named live and stored child", () => {
  const { reader, index, parameters } = fixture([{ name: "other", description: "unchanged", parameters: { type: "object" } }]);
  reader.append({ role: "system", content: "", timestamp: 2, toolsAdded: [{ name: "read", description: "changed read", parameters }] });
  index.branch.refresh(reader);

  index.startChild("root", "child", "read", { path: "a.ts" });
  index.startChild("root", "sibling", "other", {});
  const check = () => {
    const child = index.associateChild("child", "read");
    assert.deepEqual(child?.arguments, { path: "a.ts" });
    assert.equal(child?.declaration, undefined);
    assert.equal(index.associateChild("sibling", "other")?.declaration?.description, "unchanged");
  };
  check();

  reader.append({ role: "toolResult", toolCallId: "root", toolName: "codemode", isError: false, timestamp: 3,
    content: [], nestedCalls: { complete: true, calls: [
      { id: "child", name: "read", arguments: { path: "a.ts" }, status: "ok" },
      { id: "sibling", name: "other", arguments: {}, status: "ok" },
    ] } });
  index.finishChildren();
  index.branch.refresh(reader, true);
  check();
});

test("rechecking multiple stored parents preserves result-time conflicts and replaces their frames", () => {
  const { reader, index, parameters } = fixture();
  const result = (parent: string, id: string, path: string) => ({
    role: "toolResult" as const, toolCallId: parent, toolName: "codemode", isError: false, timestamp: 2,
    content: [{ type: "text" as const, text: path }], nestedCalls: { complete: true,
      calls: [{ id, name: "read", arguments: { path }, status: "ok" as const }] },
  });
  const first = reader.append(result("root", "a", "old-a"));
  reader.append(assistant({ type: "toolCall", id: "other", name: "codemode", arguments: {} }));
  reader.append({ role: "system", content: "", timestamp: 3, toolsAdded: [{ name: "read", description: "changed", parameters }] });
  const second = reader.append(result("other", "b", "old-b"));
  reader.append(assistant({ type: "toolCall", id: "last", name: "codemode", arguments: {} }));
  index.branch.refresh(reader);

  const key = index.associateChild("a", "read")!.parentKey;
  const previous = index.branch.source(key)!;
  first.message = result("root", "a", "new-a");
  second.message = result("other", "c", "new-c");
  index.branch.refresh(reader, new Set(["root", "other"]));
  assert.equal(index.branch.readResult(previous), undefined);
  assert.deepEqual(index.branch.readResult(index.branch.source(key)!)?.content, [{ kind: "text", text: "new-a" }]);
  assert.equal(index.associateChild("a", "read")?.declaration?.description, "old read");
  assert.equal(index.associateChild("b", "read"), undefined);
  assert.deepEqual(index.associateChild("c", "read")?.arguments, { path: "new-c" });
  assert.equal(index.associateChild("c", "read")?.declaration, undefined);
});

test("a reused parent ID cannot select just one occurrence for revalidation", () => {
  const { reader, index } = fixture();
  const first = reader.append({ role: "toolResult", toolCallId: "root", toolName: "codemode", isError: false, timestamp: 2,
    content: [], nestedCalls: { complete: true, calls: [{ id: "old", name: "read", status: "ok" }] } });
  reader.append(assistant({ type: "toolCall", id: "root", name: "codemode", arguments: {} }));
  const second = reader.append({ role: "toolResult", toolCallId: "root", toolName: "codemode", isError: false, timestamp: 4,
    content: [], nestedCalls: { complete: true, calls: [] } });
  index.branch.refresh(reader);
  const original = index.associateChild("old", "read")!;
  [first.message, second.message] = [second.message, first.message];
  index.branch.refresh(reader, new Set(["root"]));
  const current = index.associateChild("old", "read");
  assert.ok(current);
  assert.notEqual(current.parentKey, original.parentKey);
});

test("an unreadable schema cannot interrupt a live child or suppress its sibling", () => {
  const parameters = new Proxy({ type: "object" }, { ownKeys() { throw new Error("unavailable"); } });
  const { index } = fixture([{ name: "broken", description: "broken", parameters }]);
  index.startChild("root", "broken-id", "broken", { input: "raw" });
  index.startChild("root", "valid-id", "read", { path: "a.ts" });

  const child = index.associateChild("broken-id", "broken");
  assert.deepEqual(child?.arguments, { input: "raw" });
  assert.equal(child?.declaration, undefined);
  assert.equal(index.associateChild("valid-id", "read")?.declaration?.description, "old read");
});

test("a later declaration change does not change an already observed live request", () => {
  const { reader, index, parameters } = fixture();
  index.startChild("root", "child", "read", { path: "a.ts" });
  reader.append({ role: "system", content: "", timestamp: 2, toolsAdded: [{ name: "read", description: "changed read", parameters }] });
  index.branch.refresh(reader);
  assert.equal(index.associateChild("child", "read")?.declaration?.description, "old read");
});

test("a later compaction cannot change a retained child's parent-prefix declaration", () => {
  const { reader, index, parameters } = fixture();
  const first = reader.entries.find(entry => entry.type === "message" && entry.message.role === "assistant")!;
  reader.append({ role: "toolResult", toolCallId: "root", toolName: "codemode", isError: false, timestamp: 2,
    content: [{ type: "text", text: "first" }], nestedCalls: { complete: true,
      calls: [{ id: "first-child", name: "read", arguments: { path: "a.ts" }, status: "ok" }] } });
  reader.entries.push({ type: "compaction", id: "checkpoint", parentId: reader.leaf, timestamp: "now", summary: "summary",
    firstKeptEntryId: first.id, tokensBefore: 100,
    systemMessage: { role: "system", content: "", timestamp: 3, toolsAdded: [{ name: "read", description: "checkpoint read", parameters }] } });
  reader.leaf = "checkpoint";
  const second: ToolCall = { type: "toolCall", id: "second-root", name: "codemode", arguments: { code: "read" } };
  reader.append(assistant(second));
  reader.append({ role: "toolResult", toolCallId: "second-root", toolName: "codemode", isError: false, timestamp: 4,
    content: [{ type: "text", text: "second" }], nestedCalls: { complete: true,
      calls: [{ id: "second-child", name: "read", arguments: { path: "b.ts" }, status: "ok" }] } });
  index.branch.refresh(reader);
  assert.equal(index.associateChild("first-child", "read")?.declaration?.description, "old read");
  assert.equal(index.associateChild("second-child", "read")?.declaration?.description, "checkpoint read");
});

test("reused child IDs across parent occurrences are not joined by name or argument equality", () => {
  const { reader, index } = fixture();
  reader.append({ role: "toolResult", toolCallId: "root", toolName: "codemode", isError: false, timestamp: 2,
    content: [{ type: "text", text: "first" }], nestedCalls: { complete: true,
      calls: [{ id: "reused", name: "read", arguments: { path: "same.ts" }, status: "ok" }] } });
  const second: ToolCall = { type: "toolCall", id: "second-root", name: "codemode", arguments: { code: "read" } };
  reader.append(assistant(second));
  reader.append({ role: "toolResult", toolCallId: "second-root", toolName: "codemode", isError: false, timestamp: 3,
    content: [{ type: "text", text: "second" }], nestedCalls: { complete: true,
      calls: [{ id: "reused", name: "read", arguments: { path: "same.ts" }, status: "ok" }] } });
  index.branch.refresh(reader);
  assert.equal(index.associateChild("reused", "read"), undefined);
});

test("a current parent can explain an early mount before its child start", () => {
  const { reader, index } = fixture();
  const id = "same", name = "read";
  reader.append({ role: "toolResult", toolCallId: "root", toolName: "codemode", content: [], timestamp: 1, isError: false,
    nestedCalls: { complete: true, calls: [{ id, name, arguments: { path: "old.ts" }, status: "ok" }] } });
  index.branch.refresh(reader);
  const next = assistant({ id: "", name: "codemode", type: "toolCall", arguments: {} });
  index.start(next);
  const entry = reader.append(next);
  index.branch.refresh(reader);
  index.commitOccurrence();

  const args = { path: "new.ts" };
  const origin = index.origin({ id, name, args });
  assert.equal(index.evidence(origin, args).check.kind, "ambiguous");
  index.startChild("", id, name, args);
  const { check } = index.evidence(origin, args);
  assert.ok(check.kind === "present" && check.invocation.kind === "child");
  assert.equal(check.invocation.parent.entryId, entry.id);
  assert.deepEqual(check.invocation.source.arguments, args);
});

test("a shared argument object contests direct attribution in either arrival order", () => {
  for (const childFirst of [true, false]) {
    const { reader, index } = fixture();
    const id = "duplicate", name = "read", args = { path: "same.ts" };
    const next = assistant({ id: "parent", name: "codemode", type: "toolCall", arguments: {} });
    next.content.push({ id, name, type: "toolCall", arguments: args });
    index.start(next);
    reader.append(next);
    index.branch.refresh(reader);
    index.commitOccurrence();

    if (childFirst) index.startChild("parent", id, name, args);
    const origin = index.origin({ id, name, args });
    const first = index.evidence(origin, args).check;
    if (!childFirst) {
      assert.ok(first.kind === "present" && first.invocation.kind === "direct");
      index.startChild("parent", id, name, args);
    }
    index.endChild("parent", id, name, false);
    const { check } = index.evidence(origin, args, first.kind === "present" ? first.invocation : undefined);
    assert.equal(check.kind, "ambiguous");
  }
});
