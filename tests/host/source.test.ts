import assert from "node:assert/strict";
import test from "node:test";
import { getCurrentTools } from "@earendil-works/pi-ai";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import { buildContextEntries, buildSessionProjection } from "@earendil-works/pi-coding-agent";
import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { effectiveDeclaration } from "../../src/host/result.ts";
import { InvocationContinuity } from "../../src/host/invocation-continuity.ts";
import { SourceIndex } from "../../src/host/source.ts";
import type { SessionReader } from "../../src/host/source.ts";

function call(id: string, args: ToolCall["arguments"] = { value: "original" }): ToolCall {
  return { type: "toolCall", id, name: "renamed", arguments: args };
}

function message(content: ToolCall[], stopReason: AssistantMessage["stopReason"] = "toolUse"): AssistantMessage {
  return { role: "assistant", content, stopReason, api: "anthropic-messages", provider: "fixture", model: "synthetic",
    timestamp: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}

class MemorySession implements SessionReader {
  readonly entries: SessionEntry[] = [];
  leaf: string | null = null;
  branchReads = 0;
  entryReads = 0;
  getSessionId() { return "session"; }
  getLeafId() { return this.leaf; }
  getEntry(id: string) { this.entryReads++; return this.entries.find(entry => entry.id === id); }
  getBranch() {
    this.branchReads++;
    const branch: SessionEntry[] = [];
    let id = this.leaf;
    while (id) {
      const entry = this.entries.find(item => item.id === id);
      if (!entry) break;
      branch.unshift(entry);
      id = entry.parentId;
    }
    return branch;
  }
  append(message: SessionMessageEntry["message"]) {
    const entry: SessionMessageEntry = { type: "message", id: `entry-${this.entries.length}`, parentId: this.leaf,
      timestamp: new Date(0).toISOString(), message };
    this.entries.push(entry);
    this.leaf = entry.id;
    return entry;
  }
}

test("live anchor binding survives prior refresh, argument cloning and delayed sibling creation", () => {
  const reader = new MemorySession();
  const index = new InvocationContinuity();
  index.branch.refresh(reader);
  const streamed = message([call("same"), call("sibling")]);
  index.start(streamed);
  const stored = structuredClone(streamed);
  stored.content = stored.content.map(part => part.type === "toolCall" ? { ...part, arguments: { value: "executed" } } : part);
  const entry = reader.append(stored);
  index.branch.refresh(reader);
  reader.append({ role: "system", content: "unrelated metadata", timestamp: 1 });
  index.branch.refresh(reader);
  index.commitOccurrence();

  const first = index.associate({ id: "same", name: "renamed", args: streamed.content[0] });
  const late = index.associate({ id: "sibling", name: "renamed", args: {} });
  assert.equal(first?.entryId, entry.id);
  assert.deepEqual(first?.call.arguments, { value: "executed" });
  assert.equal(late?.entryId, entry.id);
  assert.notEqual(first?.key, late?.key);
});

test("history requires exactly one reference + ID/name match, not values or replay order", () => {
  const reader = new MemorySession();
  const one = call("reused");
  reader.append(message([one]));
  const two = call("reused");
  reader.append(message([two]));
  const index = new SourceIndex();
  index.refresh(reader);
  const a = index.associate({ id: "reused", name: "renamed", args: one.arguments });
  const b = index.associate({ id: "reused", name: "renamed", args: two.arguments });
  assert.ok(a && b && a.key !== b.key);
  assert.equal(index.associate({ id: "reused", name: "renamed", args: structuredClone(one.arguments) }), undefined);
  assert.equal(index.associate({ id: "reused", name: "other", args: one.arguments }), undefined);

  reader.append(message([call("reused", one.arguments)]));
  index.refresh(reader);
  assert.equal(index.associate({ id: "reused", name: "renamed", args: one.arguments }), undefined);
});

test("persisted truncation and parser errors never admit request interpretation", () => {
  for (const reason of ["aborted", "error", "length", "pending", "unknown" as AssistantMessage["stopReason"]] as const) {
    const reader = new MemorySession();
    const block = call("id");
    reader.append(message([block], reason));
    const index = new SourceIndex();
    index.refresh(reader);
    assert.equal(index.associate({ id: "id", name: "renamed", args: block.arguments })?.eligible, false);
  }
  const reader = new MemorySession();
  const block = { ...call("id"), argumentsError: "provider JSON was incomplete" };
  reader.append(message([block]));
  const index = new SourceIndex();
  index.refresh(reader);
  assert.equal(index.associate({ id: "id", name: "renamed", args: block.arguments })?.eligible, false);
});

test("historical declarations replay before each assistant; context edits do not remove visible sources", () => {
  const reader = new MemorySession();
  const schema = { type: "object", properties: { value: { type: "string" } }, required: ["value"] };
  reader.append({ role: "system", content: "", toolsAdded: [{ name: "renamed", description: "first declaration", parameters: schema }], timestamp: 1 });
  const block = call("id");
  const first = reader.append(message([block]));
  reader.append({ role: "system", content: "", toolsRemoved: [{ name: "renamed" }], toolsAdded: [{ name: "renamed", description: "new declaration", parameters: schema }], timestamp: 2 });
  const secondBlock = call("next");
  reader.append(message([secondBlock]));
  reader.entries.push({ type: "context_edit", id: "edited", parentId: reader.leaf, timestamp: "now", targetId: first.id, replacement: null });
  reader.leaf = "edited";
  const index = new SourceIndex();
  index.refresh(reader);
  assert.equal(index.associate({ id: "id", name: "renamed", args: block.arguments })?.declaration?.description, "first declaration");
  assert.equal(index.associate({ id: "next", name: "renamed", args: secondBlock.arguments })?.declaration?.description, "new declaration");
});

test("declaration changes do not project unrelated history or fetch the branch again on append", () => {
  const reader = new MemorySession();
  const index = new SourceIndex();
  let bodyReads = 0;
  const user = reader.append({ role: "user", get content() { bodyReads++; return "history"; }, timestamp: 0 });

  const parameters = { type: "object" };
  const tool = { name: "renamed", description: "first", parameters };
  const declare = (definition: typeof tool) => reader.append({ role: "system", content: "", timestamp: 0,
    toolsAdded: [definition] });

  let schemaReads = 0;
  const unchanged = new Proxy(parameters, {
    ownKeys(target) { schemaReads++; return Reflect.ownKeys(target); },
  });
  reader.append({ role: "system", content: "", timestamp: 0,
    toolsAdded: [{ name: "other", description: "unchanged", parameters: unchanged }] });
  declare(tool);
  const first = call("first");
  reader.append(message([first]));
  declare({ ...tool, description: "second" });
  reader.append(message([call("second"), { ...call("sibling"), name: "other" }]));
  index.refresh(reader);
  const scans = reader.branchReads;
  const reads = schemaReads;
  assert.ok(reads > 0);

  tool.description = "third";
  declare(tool);
  index.refresh(reader);
  reader.entries.push({ type: "context_edit", id: "edit", parentId: reader.leaf, timestamp: "now",
    targetId: user.id, replacement: { content: "edited" } });
  reader.leaf = "edit";
  const third = call("third");
  reader.append(message([third, { ...call("other-again"), name: "other" }]));
  index.refresh(reader);

  tool.description = "fourth";
  declare(tool);
  const fourth = call("fourth");
  reader.append(message([fourth]));
  index.refresh(reader);

  assert.equal(index.associate({ ...first, args: first.arguments })?.declaration?.description, "first");
  assert.equal(index.associate({ ...third, args: third.arguments })?.declaration?.description, "third");
  assert.equal(index.associate({ ...fourth, args: fourth.arguments })?.declaration?.description, "fourth");
  assert.equal(reader.branchReads, scans);
  assert.equal(bodyReads, 0);
  assert.equal(schemaReads, reads, "unrelated tool changes do not recopy the existing schema");
});

test("reopening indexes only Pi’s kept calls while retaining their original declarations", () => {
  const reader = new MemorySession();
  const index = new SourceIndex();
  reader.append(declareTool("renamed", "before"));
  const old = call("same");
  const earlier = reader.append(message([old]));
  let touches = 0;
  const stale = reader.append({ role: "toolResult", toolCallId: old.id, toolName: old.name, timestamp: 0,
    content: [], isError: false, get nestedCalls() {
      touches++;
      return { complete: true, calls: [{ id: "old-child", name: "read", status: "ok" as const, arguments: {} }] };
    } });
  const kept = call("same");
  const first = reader.append(message([kept]));
  const result = reader.append({ role: "toolResult", toolCallId: kept.id, toolName: kept.name, timestamp: 1,
    content: [], isError: false, nestedCalls: { complete: true, calls: [
      { id: "current-child", name: "read", status: "ok", arguments: {} },
    ] } });
  const compact = (id: string, from: string) => {
    reader.entries.push({ type: "compaction", id, parentId: reader.leaf, timestamp: "now",
      firstKeptEntryId: from, summary: "summary", tokensBefore: 100, systemMessage: declareTool("renamed", id) });
    reader.leaf = id;
  };
  compact("checkpoint", first.id);
  const recent = call("recent");
  reader.append(message([recent]));
  index.refresh(reader);
  assert.equal(touches, 0);
  assert.equal(index.rawResult(stale.id), undefined);
  assert.equal(index.associateChild("old-child", "read"), undefined);
  const [source] = index.namedCalls("same");
  assert.equal(index.namedCalls("same").length, 1);
  assert.equal(source?.declaration?.description, "before");
  assert.equal(source?.resultEntryId, result.id);
  assert.equal(index.associateChild("current-child", "read")?.parentKey, source?.key);
  assert.equal(index.namedCalls("recent")[0]?.declaration?.description, "checkpoint");

  const prefix = index.boundary();
  const reads = reader.branchReads;
  compact("next", "next");
  index.refresh(reader);
  assert.equal(reader.branchReads, reads);
  assert.equal(index.source(source!.key), source);
  const branch = reader.getBranch;
  reader.getBranch = () => { throw new Error("unavailable"); };
  assert.throws(() => index.refresh(reader, true), /unavailable/);
  reader.getBranch = branch;
  index.refresh(reader);
  assert.ok(index.contains(prefix));
  assert.equal(index.associateChild("current-child", "read")?.parentKey, source?.key);
  assert.equal(touches, 0);

  reader.leaf = earlier.id;
  index.refresh(reader);
  assert.equal(index.associateChild("current-child", "read"), undefined);
  assert.equal(index.namedCalls("same")[0]?.call, old);
  assert.ok(!index.contains(prefix));
});

test("a rebuild preserves visited calls only on the branch that contains them", () => {
  const reader = new MemorySession();
  const index = new SourceIndex();
  index.refresh(reader);
  const root = reader.append({ role: "user", timestamp: 0, content: "start" });
  const observed = reader.append(message([call("visited")]));
  index.refresh(reader);
  const compact = (id: string) => {
    reader.entries.push({ type: "compaction", id, parentId: reader.leaf, timestamp: "now",
      firstKeptEntryId: id, summary: "summary", tokensBefore: 100 });
    reader.leaf = id;
  };
  compact("after-visit");
  index.refresh(reader);
  index.refresh(reader, true);
  assert.equal(index.namedCalls("visited")[0]?.entryId, observed.id);

  index.reset();
  const tip = reader.append(message([call("initial")]));
  index.refresh(reader);
  assert.equal(index.namedCalls("visited").length, 0);
  assert.equal(index.namedCalls("initial")[0]?.entryId, tip.id);
  reader.leaf = root.id;
  for (let i = 0; i < 5; i++) reader.append(message([call("hidden")]));
  const old = reader.append({ role: "toolResult", toolCallId: "hidden", toolName: "renamed", timestamp: 1,
    content: [], isError: false, get nestedCalls(): never { throw new Error("summarized"); } });
  compact("sibling");
  reader.append(message([call("shown")]));
  index.refresh(reader);
  assert.equal(index.rawResult(old.id), undefined);
  assert.equal(index.namedCalls("initial").length, 0);
  assert.equal(index.namedCalls("shown").length, 1);
});

test("a missing first-kept ID or an orphan result does not revive a summarized request", () => {
  for (const cut of ["missing", "result", "hide"]) {
    const reader = new MemorySession();
    const old = call("same");
    reader.append(message([old]));
    const result = reader.append({ role: "toolResult", toolCallId: old.id, toolName: old.name, timestamp: 0,
      isError: false, content: [], nestedCalls: { complete: true, calls: [{ id: "stale", name: "read", status: "ok", arguments: {} }] } });
    reader.entries.push({ type: "compaction", id: "checkpoint", parentId: reader.leaf, timestamp: "now",
      firstKeptEntryId: cut === "result" ? result.id : cut, summary: "summary", tokensBefore: 100 });
    reader.entries.push({ type: "context_edit", id: "hide", parentId: "checkpoint", timestamp: "now", targetId: "checkpoint", replacement: null });
    reader.leaf = "hide";
    reader.append(message([call("new")]));
    const index = new SourceIndex();
    index.refresh(reader);
    assert.equal(index.namedCalls("same").length, 0);
    assert.equal(index.associateChild("stale", "read"), undefined);
    assert.equal(index.namedCalls("new").length, 1);
  }
});

test("moving behind a checkpoint widens the context without breaking the shared prefix", () => {
  const reader = new MemorySession();
  const index = new SourceIndex();
  const first = reader.append(message([call("first")]));
  const kept = reader.append(message([call("kept")]));
  reader.entries.push({ type: "compaction", id: "checkpoint", parentId: reader.leaf, timestamp: "now",
    firstKeptEntryId: kept.id, summary: "summary", tokensBefore: 100 });
  reader.leaf = "checkpoint";
  index.refresh(reader);
  const stamp = index.position(kept.id);
  assert.equal(index.namedCalls("first").length, 0);
  reader.leaf = kept.id;
  index.refresh(reader);
  assert.equal(index.position(kept.id), stamp);
  assert.equal(index.namedCalls("first")[0]?.entryId, first.id);

  reader.leaf = "checkpoint";
  reader.getSessionId = () => "copy";
  index.refresh(reader);
  assert.equal(index.namedCalls("first").length, 0);
  reader.entries.push({ type: "compaction", id: "expanded", parentId: reader.leaf, timestamp: "now",
    firstKeptEntryId: first.id, summary: "summary", tokensBefore: 100 });
  reader.leaf = "expanded";
  index.refresh(reader);
  assert.equal(index.namedCalls("first")[0]?.entryId, first.id);
});

test("checkpoint schemas are only traversed for calls that need them", () => {
  const reader = new MemorySession();
  const index = new SourceIndex();
  let unusedReads = 0;
  for (let i = 0; i < 3; i++) {
    const kept = reader.append({ role: "user", content: "kept", timestamp: 0 });
    const unused = new Proxy({ type: "object" }, {
      ownKeys(target) { unusedReads++; return Reflect.ownKeys(target); },
    });
    const id = "checkpoint-" + i;
    reader.entries.push({ type: "compaction", id, parentId: reader.leaf, timestamp: "now",
      firstKeptEntryId: kept.id, summary: "summary", tokensBefore: 100,
      systemMessage: { role: "system", content: "", timestamp: 0, toolsAdded: [
        { name: "unused", description: "unused", parameters: unused },
        { name: "renamed", description: id, parameters: { type: "object" } },
      ] } });
    reader.leaf = id;
    reader.append(message([call("call-" + i)]));
  }
  index.refresh(reader);
  assert.equal(unusedReads, 0);
  assertMatchesProjection(index, reader, visibleCalls(reader));
});

function visibleCalls(reader: MemorySession) {
  return new Set(buildContextEntries(reader.getBranch(), reader.leaf).flatMap(entry =>
    entry.type === "message" && entry.message.role === "assistant" ? entry.message.content.filter(part => part.type === "toolCall") : []));
}

function assertMatchesProjection(index: SourceIndex, reader: MemorySession, restored?: Set<ToolCall>) {
  const branch = reader.getBranch();
  for (const [position, entry] of branch.entries()) {
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const tools = getCurrentTools(buildSessionProjection(branch.slice(0, position)).messages);
    const expected = new Map(tools.map(tool => [tool.name, effectiveDeclaration(tool)]));
    for (const block of entry.message.content) {
      if (block.type !== "toolCall") continue;
      const source = index.associate({ ...block, args: block.arguments });
      if (restored && !restored.has(block)) { assert.equal(source, undefined); continue; }
      assert.ok(source);
      assert.deepEqual(source.declaration, expected.get(block.name), block.id);
    }
  }
}

function checkGeneratedHistory(seed: number) {
  let state = seed;
  const random = (limit: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor(state / 2 ** 32 * limit);
  };
  const pick = <T>(items: readonly T[]): T => items[random(items.length)]!;

  const reader = new MemorySession();
  const names = ["exec", "read", "edit"];
  const append = (entry: SessionEntry) => {
    reader.entries.push(entry);
    reader.leaf = entry.id;
  };
  const edit = (targetId: string) => append({ type: "context_edit", id: "edit-" + reader.entries.length,
    parentId: reader.leaf, timestamp: "now", targetId, replacement: random(2) ? null : { content: "restored" } });

  function turn(i: number, parentId = "parent-" + i) {
    reader.append({ role: "user", content: "prompt", timestamp: i });
    const id = "change-" + i;
    if (random(2)) edit(pick([id, "change-" + (i + 1), pick(reader.getBranch()).id]));

    const entry = { id, parentId: reader.leaf, timestamp: "now" };
    const tool = (name: string) => ({ name, description: name + "-" + i, parameters: { type: "object", title: id } });
    const system = { role: "system" as const, content: "", timestamp: i, toolsAdded: names.filter(() => random(2)).map(tool) };
    const change = pick(["system", "system", "compaction", "none"]);
    if (change === "compaction") {
      append({ ...entry, type: "compaction", firstKeptEntryId: pick(reader.getBranch()).id,
        summary: "summary", tokensBefore: 100, ...(random(2) ? { systemMessage: system } : {}) });
    } else if (change === "system") {
      append({ ...entry, type: "message", message: { ...system, toolsRemoved: [{ name: pick(names) }] } });
    }
    if (random(2)) edit(pick([id, pick(reader.getBranch()).id]));

    // Capture Pi's answer before the assistant, independently of when the index reads this turn.
    const tools = getCurrentTools(buildSessionProjection(reader.getBranch()).messages);
    const expected = new Map(tools.map(t => [t.name, { description: t.description, input: { kind: "json", schema: t.parameters } }]));
    const parent = { ...call(parentId), name: pick(names) };
    reader.append(message([parent]));

    const conflict = pick([...names, undefined]);
    if (conflict) reader.append({ role: "system", content: "", timestamp: i, toolsRemoved: [{ name: conflict }] });
    const calls = names.map(name => ({ id: name + "-" + i, name, arguments: {}, status: "ok" as const }));
    const result = reader.append({ role: "toolResult", toolCallId: parent.id, toolName: parent.name,
      timestamp: i, isError: false, content: [], nestedCalls: { complete: true, calls } });
    return { parent, result, calls, conflict, expected };
  }

  const index = new SourceIndex();
  function check(turns: ReturnType<typeof turn>[]) {
    for (const { parent, result, calls, conflict, expected } of turns) {
      const source = index.associate({ ...parent, args: parent.arguments });
      assert.ok(source, parent.id);
      assert.equal(source.resultEntryId, result.id, parent.id);
      assert.deepEqual(source.declaration, expected.get(parent.name), parent.id);
      for (const { id, name } of calls) {
        const child = index.associateChild(id, name);
        assert.ok(child, id);
        assert.equal(child.parentKey, source.key, id);
        assert.deepEqual(child.declaration, name === conflict ? undefined : expected.get(name), id);
      }
    }
  }

  const turns = Array.from({ length: 16 }, (_, i) => turn(i));
  reader.leaf = null;
  index.refresh(reader);
  for (const entry of reader.entries) {
    reader.leaf = entry.id;
    if (random(4) === 0) index.refresh(reader);
  }
  index.refresh(reader);
  check(turns);
  index.refresh(reader, true);
  check(turns);

  const cut = 1 + random(turns.length - 1);
  reader.leaf = turns[cut - 1]!.result.id;
  const alternate = turn(turns.length, turns[0]!.parent.id);
  const active = [...turns.slice(0, cut), alternate];
  index.refresh(reader);
  check(active);
  const dropped = turns[cut]!;
  assert.equal(index.associate({ ...dropped.parent, args: dropped.parent.arguments }), undefined);
  for (const child of dropped.calls) assert.equal(index.associateChild(child.id, child.name), undefined);

  // Exercise the reused ID and repeated revisions of a single surviving result.
  const target = cut > 1 ? pick(active.slice(1, cut)) : alternate;
  for (const [revision, { parent, result, calls }] of [alternate, target, target].entries()) {
    assert.ok(result.message.role === "toolResult");
    const replacements = calls.filter(() => random(2)).map(child => ({ ...child, arguments: { revision } }));
    result.message = { ...result.message, nestedCalls: { complete: random(2) === 0, calls: replacements } };
    index.refresh(reader, new Set([parent.id]));

    const fresh = new SourceIndex();
    fresh.refresh(reader);
    const restored = visibleCalls(reader);
    for (const entry of active) {
      const current = index.associate({ ...entry.parent, args: entry.parent.arguments })!;
      const reopened = fresh.associate({ ...entry.parent, args: entry.parent.arguments });
      if (!restored.has(entry.parent)) {
        assert.equal(reopened, undefined);
        for (const child of entry.calls) assert.equal(fresh.associateChild(child.id, child.name), undefined);
        assert.equal(current.resultEntryId, entry.result.id);
        assert.ok(entry.result.message.role === "toolResult");
        assert.deepEqual(index.readResult(current)?.recorded?.calls.map(child => child.id),
          entry.result.message.nestedCalls?.calls.map(child => child.id));
        continue;
      }
      assert.ok(reopened);
      const key = reopened.key;
      assert.equal(index.parentIncomplete(key), fresh.parentIncomplete(key));
      for (const { id, name } of entry.calls) {
        assert.deepEqual(index.associateChild(id, name), fresh.associateChild(id, name), id);
      }
    }
  }
}

test("generated histories match Pi across incremental reads, rebuilds, forks and parent revisions", () => {
  for (let seed = 1; seed <= 32; seed++) {
    try { checkGeneratedHistory(seed); }
    catch (cause) { throw new Error("Declaration history seed " + seed, { cause }); }
  }
});

function declareTool(name: string, description: string) {
  return { role: "system" as const, content: "", timestamp: 0,
    toolsAdded: [{ name, description, parameters: { type: "object" } }] };
}

test("imported edits match Pi before and after their target, including kept and discarded edits", () => {
  for (const target of ["system", "compaction"]) for (const keepEdit of [true, false]) {
    const reader = new MemorySession();
    const index = new SourceIndex();
    const system = declareTool("renamed", "declared");
    const edit = (id: string, hide: boolean) => {
      reader.entries.push({ type: "context_edit", id, parentId: reader.leaf, timestamp: "now",
        targetId: target, replacement: hide ? null : { content: "restore" } });
      reader.leaf = id;
    };
    const observe = (id: string) => {
      reader.append(message([call(id)]));
      index.refresh(reader);
      assertMatchesProjection(index, reader);
    };

    edit("forward", true);
    observe("before target");
    const kept = reader.append({ role: "user", content: "kept", timestamp: 0 });
    const checkpoint = { type: "compaction" as const, id: "checkpoint", parentId: reader.leaf, timestamp: "now",
      firstKeptEntryId: keepEdit ? "forward" : kept.id, summary: "summary", tokensBefore: 100 };
    if (target === "compaction") {
      reader.entries.push({ ...checkpoint, id: target, systemMessage: system });
    } else {
      reader.entries.push(checkpoint, { type: "message", id: target, parentId: checkpoint.id, timestamp: "now", message: system });
    }
    reader.leaf = target;
    observe("after target");
    edit("restore", false);
    observe("restored");
    edit("hide", true);
    observe("hidden again");

    index.refresh(reader, true);
    assertMatchesProjection(index, reader);
  }
});

test("a content replacement cancels a forward omission without a branch order lookup", () => {
  const reader = new MemorySession();
  const index = new SourceIndex();
  const kept = reader.append({ role: "user", content: "kept", timestamp: 0 });
  const targetId = "checkpoint";
  reader.entries.push({ type: "context_edit", id: "omit", parentId: kept.id, timestamp: "now", targetId, replacement: null },
    { type: "context_edit", id: "restore", parentId: "omit", timestamp: "now", targetId, replacement: { content: "text" } });
  reader.leaf = "restore";
  index.refresh(reader);
  const scans = reader.branchReads;

  reader.entries.push({ type: "compaction", id: targetId, parentId: reader.leaf, timestamp: "now",
    firstKeptEntryId: kept.id, summary: "summary", tokensBefore: 100, systemMessage: declareTool("renamed", "active") });
  reader.leaf = targetId;
  reader.append(message([call("after")]));
  index.refresh(reader);
  assert.equal(reader.branchReads, scans);
  assertMatchesProjection(index, reader);
});

test("edited checkpoints keep later deltas without revisiting earlier messages", () => {
  const reader = new MemorySession();
  const index = new SourceIndex();
  let reads = 0;
  const kept = reader.append({ role: "user", get content() { reads++; return "kept"; }, timestamp: 0 });
  const checkpoint = (id: string) => {
    reader.entries.push({ type: "compaction", id, parentId: reader.leaf, timestamp: "now",
      firstKeptEntryId: kept.id, summary: "summary", tokensBefore: 100, systemMessage: declareTool("renamed", id) });
    reader.leaf = id;
    reader.append(declareTool("other", id));
  };
  const hide = (id: string) => {
    reader.entries.push({ type: "context_edit", id: "hide-" + id, parentId: reader.leaf, timestamp: "now",
      targetId: id, replacement: null });
    reader.leaf = "hide-" + id;
  };
  const observe = (id: string) => reader.append(message([call(id), { ...call("other-" + id), name: "other" }]));

  checkpoint("initial");
  observe("before");
  hide("initial");
  observe("after");
  index.refresh(reader);
  const scans = reader.branchReads;

  checkpoint("next");
  hide("next");
  observe("appended");
  index.refresh(reader);
  assert.equal(reader.branchReads, scans);

  for (const id of ["forward", "another-forward"]) {
    hide(id);
    checkpoint(id);
    observe(id);
    index.refresh(reader);
  }
  assert.ok(reader.branchReads <= scans + 1, "forward edits must not rescan the branch on each append");
  assert.equal(reads, 0);
  assertMatchesProjection(index, reader);
});

test("omitted checkpoints agree with SDK prefixes independently of branch length and reused IDs", () => {
  for (const length of [0, 128]) for (const checkpoints of [2, 8]) for (const reuse of [false, true]) {
    const reader = new MemorySession();
    const index = new SourceIndex();
    let unrelatedReads = 0;
    for (let i = 0; i < length; i++) reader.append({ role: "user", get content() { unrelatedReads++; return "old"; }, timestamp: i });
    index.refresh(reader);
    const initial = reader.branchReads;
    for (let i = 0; i < checkpoints; i++) {
      const kept = reader.append({ role: "user", content: "kept", timestamp: i });
      const id = "checkpoint-" + i;
      reader.entries.push({ type: "compaction", id, parentId: kept.id, timestamp: "now",
        firstKeptEntryId: kept.id, summary: "summary", tokensBefore: 100, systemMessage: declareTool("renamed", id) },
      { type: "context_edit", id: "omit-" + id, parentId: id, timestamp: "now", targetId: id, replacement: null });
      reader.leaf = "omit-" + id;
      if (i % 2) reader.append(declareTool("renamed", "replacement " + i));
      const slot = call(reuse ? "same" : "slot-" + i);
      reader.append(message([slot]));
      reader.append({ role: "toolResult", toolCallId: slot.id, toolName: slot.name, content: [], isError: false,
        nestedCalls: { complete: true, calls: [] }, timestamp: i });
      index.refresh(reader);
      index.refresh(reader, new Set([slot.id]));
    }
    assert.equal(reader.branchReads, initial, "a valid repeated ID should recheck all recorded occurrences in place");
    assert.equal(unrelatedReads, 0);
    const rebuilt = new SourceIndex();
    rebuilt.refresh(reader);
    assertMatchesProjection(index, reader);
    assertMatchesProjection(rebuilt, reader, visibleCalls(reader));
  }
});

test("long checkpoint histories and their context-edit conversions agree with Pi at every direct and nested request", () => {
  const original = new MemorySession();
  const append = (entry: SessionEntry) => {
    original.entries.push(entry);
    original.leaf = entry.id;
  };
  function edit(targetId: string, restore = false) {
    append({ type: "context_edit", id: "edit-" + original.entries.length, parentId: original.leaf,
      timestamp: "now", targetId, replacement: restore ? { content: "replacement" } : null });
  }
  const first = original.append(declareTool("renamed", "initial"));
  for (let i = 0; i < 128; i++) {
    const kept = original.append({ role: "user", content: "keep", timestamp: i });
    const id = "checkpoint-" + i;
    if (i % 5 === 0) edit(id);
    append({ type: "compaction", id, timestamp: "now", parentId: original.leaf,
      firstKeptEntryId: i % 3 ? kept.id : first.id, tokensBefore: 100, summary: "summary",
      systemMessage: { ...declareTool("renamed", id), toolsAdded: [
        ...declareTool("renamed", id).toolsAdded, ...declareTool("nested", "child " + i).toolsAdded,
      ] } });
    if (i % 4 === 1 || i % 4 === 2) edit(id);
    if (i % 4 === 2) edit(id, true);
    if (i > 0) edit("checkpoint-" + (i - 1));
    if (i % 7 === 0) original.append(declareTool("nested", "later " + i));

    const parent = call("reused", { i });
    original.append(message([parent]));
    const result = original.append({ role: "toolResult", toolCallId: parent.id, toolName: parent.name,
      content: [{ type: "text", text: String(i) }], timestamp: i, isError: false,
      nestedCalls: { complete: true, calls: [{ id: "child-" + i, name: "nested", status: "ok", arguments: { i } }] } });
    if (i % 2) edit(result.id);
  }

  for (const mode of ["original", "mixed", "converted"]) {
    const reader = new MemorySession();
    const index = new SourceIndex();
    index.refresh(reader);
    const reads = reader.branchReads;
    let checkpoints = 0;
    for (const entry of original.entries) {
      if (entry.type === "compaction" && mode !== "original" && (mode === "converted" || checkpoints++ % 2)) {
        reader.entries.push({ type: "context_edit", id: entry.id, parentId: entry.parentId, timestamp: entry.timestamp,
          targetId: entry.firstKeptEntryId, replacement: null });
      } else reader.entries.push(entry);
      reader.leaf = entry.id;
      if (reader.entries.length % 13 === 0) index.refresh(reader);
    }
    index.refresh(reader);
    assert.equal(reader.branchReads, reads);
    const replay = new SourceIndex();
    replay.refresh(reader);

    const turns = reader.entries.flatMap((entry, i) => {
      if (entry.type !== "message" || entry.message.role !== "assistant") return [];
      const parent = entry.message.content[0]!;
      assert.equal(parent.type, "toolCall");
      const tools = getCurrentTools(buildSessionProjection(reader.entries.slice(0, i)).messages);
      const expected = (name: string) => effectiveDeclaration(tools.find(tool => tool.name === name));
      return [{ parent, pin: reader.entries[i + 1]!.id, direct: expected(parent.name), nested: expected("nested") }];
    });
    const verify = (candidate: SourceIndex, count = turns.length, restored?: Set<ToolCall>) => {
      for (const [n, { parent, direct, nested }] of turns.slice(0, count).entries()) {
        const source = candidate.associate({ ...parent, args: parent.arguments });
        if (restored && !restored.has(parent)) {
          assert.equal(source, undefined);
          assert.equal(candidate.associateChild("child-" + n, "nested"), undefined);
          continue;
        }
        assert.ok(source);
        assert.deepEqual(source.declaration, direct, mode + " direct " + n);
        assert.deepEqual(candidate.readResult(source)?.content, [{ kind: "text", text: String(n) }]);
        const child = candidate.associateChild("child-" + n, "nested");
        assert.equal(child?.parentKey, source.key);
        assert.deepEqual(child?.declaration, nested, mode + " nested " + n);
      }
    };
    verify(index);
    verify(replay, turns.length, visibleCalls(reader));
    const tip = reader.leaf;
    reader.leaf = turns[63]!.pin;
    index.refresh(reader);
    verify(index, 64);
    assert.equal(index.associateChild("child-64", "nested"), undefined);
    reader.leaf = tip;
    index.refresh(reader);
    verify(index);
  }
});

test("declaration edits do not revisit unrelated history, even at the next call", () => {
  const reader = new MemorySession();
  const index = new SourceIndex();
  let reads = 0;
  reader.append({ role: "user", get content() { reads++; return "history"; }, timestamp: 0 });
  const system = reader.append(declareTool("renamed", "declared"));
  index.refresh(reader);
  for (let i = 0; i < 10; i++) {
    const id = "edit-" + i;
    reader.entries.push({ type: "context_edit", id, parentId: reader.leaf, timestamp: "now",
      targetId: i % 2 ? system.id : "missing", replacement: null });
    reader.leaf = id;
    if (i === 3) index.refresh(reader);
  }
  reader.append(message([], "stop"));
  index.refresh(reader);
  assert.equal(reads, 0);

  reader.append(message([call("first"), call("sibling")]));
  reader.append(message([call("next")]));
  index.refresh(reader);
  assert.equal(reads, 0);
  assertMatchesProjection(index, reader);
});

test("retrying the same leaf after a failed append does not reuse a partial index", () => {
  const reader = new MemorySession();
  const index = new SourceIndex();
  const kept = reader.append({ role: "user", content: "kept", timestamp: 0 });
  const stale = reader.getBranch();
  index.refresh(reader);

  reader.append(message([call("appended")]));
  reader.entries.push({ type: "context_edit", id: "hide", parentId: reader.leaf, timestamp: "now",
    targetId: "checkpoint", replacement: null });
  reader.entries.push({ type: "compaction", id: "checkpoint", parentId: "hide", timestamp: "now",
    firstKeptEntryId: kept.id, summary: "summary", tokensBefore: 100, systemMessage: declareTool("renamed", "declared") });
  reader.leaf = "checkpoint";
  const last = reader.append(message([call("last")]));
  const saved = last.message;
  Object.defineProperty(last, "message", { configurable: true, get() { throw new Error("interrupted append"); } });
  assert.throws(() => index.refresh(reader));
  Object.defineProperty(last, "message", { value: saved });

  const getBranch = reader.getBranch;
  reader.getBranch = () => stale;
  assert.throws(() => index.refresh(reader));

  reader.getBranch = getBranch;
  index.refresh(reader);
  assertMatchesProjection(index, reader);
});

test("incremental snapshots match SDK prefixes through checkpoints, imported edits and branch changes", () => {
  const reader = new MemorySession();
  const index = new SourceIndex();
  const tool = (name: string, description: string) => ({ name, description, parameters: { type: "object" } });
  const calls = (id: string) => message([call(id), { ...call("other-" + id), name: "other" }]);
  const check = (force = false) => {
    index.refresh(reader, force);
    assertMatchesProjection(index, reader);
  };

  const initial = reader.append({ role: "system", content: "", timestamp: 0,
    toolsAdded: [tool("renamed", "original"), tool("other", "sibling")] });
  const fork = reader.append(calls("before"));
  check();
  const change = reader.append({ role: "system", content: "", timestamp: 1,
    toolsRemoved: [{ name: "renamed" }], toolsAdded: [tool("renamed", "replacement")] });
  reader.append(calls("after"));
  check();

  reader.entries.push({ type: "context_edit", id: "hide", parentId: reader.leaf, timestamp: "now",
    targetId: change.id, replacement: null });
  reader.leaf = "hide";
  reader.append(calls("restored"));
  check();

  reader.entries.push({ type: "compaction", id: "empty", parentId: reader.leaf, timestamp: "now",
    firstKeptEntryId: initial.id, summary: "summary", tokensBefore: 100 });
  reader.leaf = "empty";
  reader.append(calls("unavailable"));
  check();

  reader.leaf = fork.id;
  reader.append(calls("fork"));
  check();
  initial.message = { role: "system", content: "", timestamp: 0, toolsAdded: [tool("renamed", "replaced")] };
  check(true);
});

test("final results stay within their assistant occurrence despite reused call IDs", () => {
  const reader = new MemorySession();
  const old = call("reused");
  let oldBodyReads = 0;
  const details = new Proxy({ marker: "older metadata" }, {
    ownKeys(target) { oldBodyReads++; return Reflect.ownKeys(target); },
  });
  reader.append(message([old]));
  reader.append({ role: "toolResult", toolCallId: "reused", toolName: "renamed", content: [{ type: "text", text: "old result" }], details, isError: false, timestamp: 1 });
  const latest = call("reused");
  reader.append(message([latest]));
  const index = new SourceIndex();
  index.refresh(reader);
  assert.equal(index.associate({ id: "reused", name: "renamed", args: latest.arguments })?.resultEntryId, undefined);
  reader.append({ role: "toolResult", toolCallId: "reused", toolName: "renamed", content: [{ type: "text", text: "redacted final" }], details: { marker: "final" }, isError: true, timestamp: 2 });
  index.refresh(reader);
  const source = index.associate({ id: "reused", name: "renamed", args: latest.arguments });
  assert.ok(source);
  const result = index.readResult(source);
  assert.deepEqual(result?.content, [{ kind: "text", text: "redacted final" }]);
  assert.equal(result?.isError, true);
  const older = index.associate({ id: "reused", name: "renamed", args: old.arguments })!;
  assert.equal(oldBodyReads, 0, "indexing and reading the newer call do not traverse the older result");
  const oldResult = index.readResult(older);
  assert.deepEqual(oldResult?.content, [{ kind: "text", text: "old result" }]);
  assert.deepEqual(oldResult?.details, { marker: "older metadata" });

  const reads = reader.branchReads + reader.entryReads;
  index.refresh(reader);
  index.source(source.key);
  assert.equal(reader.branchReads + reader.entryReads, reads);

  index.refresh(reader, true);
  assert.equal(index.readResult(source), undefined);
});

test("compaction checkpoints restore declarations without replacing visible original calls", () => {
  const reader = new MemorySession();
  const parameters = { type: "object", properties: { value: { type: "string" } }, required: ["value"] };
  reader.append({ role: "system", content: "", toolsAdded: [{ name: "renamed", description: "original", parameters }], timestamp: 1 });
  const old = call("old");
  const previous = reader.append(message([old]));
  reader.entries.push({ type: "compaction", id: "checkpoint", parentId: reader.leaf, timestamp: "now", summary: "summary",
    firstKeptEntryId: previous.id, tokensBefore: 100,
    systemMessage: { role: "system", content: "", toolsAdded: [{ name: "renamed", description: "checkpoint declaration", parameters }], timestamp: 2 } });
  reader.leaf = "checkpoint";
  const recent = call("recent");
  reader.append(message([recent]));
  const index = new SourceIndex();
  index.refresh(reader);
  assert.equal(index.associate({ id: "old", name: "renamed", args: old.arguments })?.declaration?.description, "original");
  assert.equal(index.associate({ id: "recent", name: "renamed", args: recent.arguments })?.declaration?.description, "checkpoint declaration");
});

function evidenceCall(index: InvocationContinuity, block: ToolCall) {
  return index.origin({ id: block.id, name: block.name, args: block.arguments });
}

test("stream positions survive a handler rewrite and do not certify an unrelated copy", () => {
  const reader = new MemorySession(), index = new InvocationContinuity();
  index.branch.refresh(reader);
  const [start, waiting] = [call("start"), call("waiting")];
  index.start(message([]));
  const origin = evidenceCall(index, waiting);
  const copy = evidenceCall(index, structuredClone(waiting));
  index.observe(message([start, waiting]));
  index.observe(message([start, call("waiting", { path: "final" })]));
  const entry = reader.append(message([start, call("waiting", { path: "final" })]));
  index.branch.refresh(reader);
  index.commitOccurrence();

  const { check } = index.evidence(origin, undefined);
  assert.ok(check.kind === "present" && check.invocation.kind === "direct");
  assert.equal(check.invocation.source.entryId, entry.id);
  assert.equal(check.invocation.source.ordinal, 1);
  assert.deepEqual(check.invocation.source.call.arguments, { path: "final" });
  assert.equal(index.evidence(copy, { value: "original" }).check.kind, "ambiguous");
});

test("waiting slots share a route by raw ID until a reliable completion, not a nested end", () => {
  for (const phase of ["start", "update", "end"] as const) {
    const reader = new MemorySession(), index = new InvocationContinuity();
    index.branch.refresh(reader);
    index.beginRun();
    const waiting = call("waiting");
    index.start(message([call(""), waiting]));
    const first = evidenceCall(index, waiting);
    assert.equal(index.evidence(first, undefined).disputed, false);
    index.noteDelivery("waiting", phase === "update" ? "another name" : waiting.name, "", phase);
    index.noteDelivery("waiting", waiting.name, "", "end");
    assert.equal(index.evidence(first, undefined).disputed, true);

    const next = call("waiting");
    index.start(message([next]));
    const second = evidenceCall(index, next);
    index.noteDelivery("waiting", next.name, undefined, "end");
    index.noteDelivery("waiting", next.name, "", "start");
    assert.equal(index.evidence(second, undefined).disputed, false);
    assert.equal(index.evidence(first, undefined).disputed, true);
  }
});

test("a duplicate route blocks delivery but a distinct argument still identifies each request", () => {
  const reader = new MemorySession(), index = new InvocationContinuity();
  index.branch.refresh(reader);
  const a = call("id"), b = { ...call("id"), name: "other" };
  const turn = message([a, b]);
  index.start(turn);
  const first = evidenceCall(index, a);
  assert.equal(index.evidence(first, undefined).disputed, true);
  reader.append(turn);
  index.branch.refresh(reader);
  index.commitOccurrence();
  const { check } = index.evidence(first, undefined);
  assert.ok(check.kind === "present" && check.invocation.kind === "direct");
  assert.equal(check.invocation.source.call, a);
});

test("only a restored unfinished slot during the run competes with a nested delivery", () => {
  for (const reason of ["toolUse", "aborted", "error"] as const) {
    const reader = new MemorySession(), index = new InvocationContinuity();
    const restored = call("shared");
    reader.append(message([restored], reason));
    index.branch.refresh(reader);
    const before = evidenceCall(index, restored);
    index.beginRun();
    const during = evidenceCall(index, restored);
    index.noteDelivery("shared", "read", "parent", "end");
    index.endRun();
    assert.equal(index.evidence(before, undefined).disputed, false);
    assert.equal(index.evidence(during, undefined).disputed, reason === "toolUse");
  }
});

test("retry is limited to the observed tip and a fork permanently cuts the old suffix", () => {
  const reader = new MemorySession(), index = new InvocationContinuity();
  const shared = call("common"), before = call("before"), after = call("later");
  const fork = reader.append(message([shared]));
  const original = reader.append(message([before]));
  const getBranch = reader.getBranch;
  reader.getBranch = () => { throw new Error("unavailable"); };
  assert.throws(() => index.branch.refresh(reader));
  const earlier = evidenceCall(index, before), unrelated = evidenceCall(index, after);
  assert.equal(index.evidence(earlier, undefined).check.kind, "unavailable");

  reader.getBranch = getBranch;
  reader.append(message([after]));
  index.branch.refresh(reader);
  assert.equal(index.evidence(earlier, undefined).check.kind, "present");
  assert.equal(index.evidence(unrelated, undefined).check.kind, "ambiguous");
  const ancestor = evidenceCall(index, shared);
  reader.leaf = fork.id;
  reader.append(message([call("sibling")]));
  index.branch.refresh(reader);
  assert.equal(index.evidence(ancestor, undefined).check.kind, "present");
  reader.leaf = original.id;
  index.branch.refresh(reader);
  assert.equal(index.evidence(earlier, undefined).check.kind, "ambiguous");
  assert.equal(index.evidence(evidenceCall(index, before), undefined).check.kind, "present");
});

test("correcting a shared result notice restores only the remaining entry", () => {
  const reader = new MemorySession();
  const index = new SourceIndex();
  index.refresh(reader);
  const boundary = index.boundary()!;
  const shared = { role: "toolResult" as const, toolCallId: "same", toolName: "renamed",
    isError: false, content: [], timestamp: 2 };
  const entries = Array.from({ length: 3 }, () => {
    reader.append(message([call("same")]));
    return reader.append(shared);
  });
  const recheck = () => index.refresh(reader, new Set(["same"]));
  index.refresh(reader);
  assert.equal(index.appended(shared, boundary), undefined);

  for (const i of [0, 1]) {
    const replacement = { ...shared };
    entries[i]!.message = replacement;
    recheck();
    assert.equal(index.appended(replacement, boundary)?.entryId, entries[i]!.id);
    assert.equal(index.appended(shared, boundary)?.entryId, i === 0 ? undefined : entries[2]!.id);
  }
  recheck();
  assert.equal(index.appended(shared, boundary)?.entryId, entries[2]!.id);
});

test("notices identify new result entries independently of ambiguous slot assignments", () => {
  for (const id of ["", "parent"]) for (const count of [1, 2]) {
    const index = new SourceIndex();
    const reader = new MemorySession();
    const result = () => ({ role: "toolResult" as const, toolCallId: id, toolName: "renamed",
      isError: false, content: [], timestamp: 2 });
    const old = result();
    reader.append(message([call(id)]));
    const saved = reader.append(old);
    const calls = Array.from({ length: count }, () => call(id));
    const assistant = reader.append(message(calls));
    index.refresh(reader);
    const boundary = index.boundary()!;
    const notices = calls.map(result);
    const entries = notices.map(notice => reader.append(notice));
    saved.message = result();
    index.refresh(reader, new Set([id]));

    for (const [i, notice] of notices.entries()) {
      const appended = index.appended(notice, boundary);
      assert.equal(appended?.entryId, entries[i]!.id);
      assert.equal(appended?.assistantId, assistant.id);
      assert.equal(index.appended(structuredClone(notice), boundary), undefined);
      const source = index.associate({ id, name: "renamed", args: calls[i]!.arguments });
      assert.ok(source);
      assert.equal(source.resultEntryId, count === 1 ? entries[i]!.id : undefined);
    }
    assert.equal(index.appended(saved.message, boundary), undefined);
    assert.equal(index.appended(old, boundary), undefined);
    assert.equal(index.rawResult("missing"), undefined);
    reader.append(notices[0]!);
    index.refresh(reader);
    assert.equal(index.appended(notices[0]!, boundary), undefined, "the same message identifies two entries");
  }
});
