import assert from "node:assert/strict";
import test from "node:test";
import { getCurrentTools } from "@earendil-works/pi-ai";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import { buildSessionProjection } from "@earendil-works/pi-coding-agent";
import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { effectiveDeclaration } from "../../src/host/result.ts";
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
  const index = new SourceIndex();
  index.refresh(reader);
  const streamed = message([call("same"), call("sibling")]);
  index.start(streamed);
  const stored = structuredClone(streamed);
  stored.content = stored.content.map(part => part.type === "toolCall" ? { ...part, arguments: { value: "executed" } } : part);
  const entry = reader.append(stored);
  index.refresh(reader);
  reader.append({ role: "system", content: "unrelated metadata", timestamp: 1 });
  index.refresh(reader);
  index.commitOccurrence();

  const first = index.associate({ id: "same", name: "renamed", args: streamed.content[0] }, true);
  const late = index.associate({ id: "sibling", name: "renamed", args: {} }, true);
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
  const a = index.associate({ id: "reused", name: "renamed", args: one.arguments }, false);
  const b = index.associate({ id: "reused", name: "renamed", args: two.arguments }, false);
  assert.ok(a && b && a.key !== b.key);
  assert.equal(index.associate({ id: "reused", name: "renamed", args: structuredClone(one.arguments) }, false), undefined);
  assert.equal(index.associate({ id: "reused", name: "other", args: one.arguments }, false), undefined);

  reader.append(message([call("reused", one.arguments)]));
  index.refresh(reader);
  assert.equal(index.associate({ id: "reused", name: "renamed", args: one.arguments }, false), undefined);
});

test("persisted truncation and parser errors never admit request interpretation", () => {
  for (const reason of ["aborted", "error", "length", "pending", "unknown" as AssistantMessage["stopReason"]] as const) {
    const reader = new MemorySession();
    const block = call("id");
    reader.append(message([block], reason));
    const index = new SourceIndex();
    index.refresh(reader);
    assert.equal(index.associate({ id: "id", name: "renamed", args: block.arguments }, false)?.eligible, false);
  }
  const reader = new MemorySession();
  const block = { ...call("id"), argumentsError: "provider JSON was incomplete" };
  reader.append(message([block]));
  const index = new SourceIndex();
  index.refresh(reader);
  assert.equal(index.associate({ id: "id", name: "renamed", args: block.arguments }, false)?.eligible, false);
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
  assert.equal(index.associate({ id: "id", name: "renamed", args: block.arguments }, false)?.declaration?.description, "first declaration");
  assert.equal(index.associate({ id: "next", name: "renamed", args: secondBlock.arguments }, false)?.declaration?.description, "new declaration");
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

  assert.equal(index.associate({ ...first, args: first.arguments }, false)?.declaration?.description, "first");
  assert.equal(index.associate({ ...third, args: third.arguments }, false)?.declaration?.description, "third");
  assert.equal(index.associate({ ...fourth, args: fourth.arguments }, false)?.declaration?.description, "fourth");
  assert.equal(reader.branchReads, scans);
  assert.equal(bodyReads, 0);
  assert.equal(schemaReads, reads, "unrelated tool changes do not recopy the existing schema");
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
  assertMatchesProjection(index, reader);
});

function assertMatchesProjection(index: SourceIndex, reader: MemorySession) {
  const branch = reader.getBranch();
  for (const [position, entry] of branch.entries()) {
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const tools = getCurrentTools(buildSessionProjection(branch.slice(0, position)).messages);
    const expected = new Map(tools.map(tool => [tool.name, effectiveDeclaration(tool)]));
    for (const block of entry.message.content) {
      if (block.type !== "toolCall") continue;
      const source = index.associate({ ...block, args: block.arguments }, false);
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

  function turn(i: number) {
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
    const parent = { ...call("parent-" + i), name: pick(names) };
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
      const source = index.associate({ ...parent, args: parent.arguments }, false);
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
  const alternate = turn(turns.length);
  index.refresh(reader);
  check([...turns.slice(0, cut), alternate]);
  const dropped = turns[cut]!;
  assert.equal(index.associate({ ...dropped.parent, args: dropped.parent.arguments }, false), undefined);
  for (const child of dropped.calls) assert.equal(index.associateChild(child.id, child.name), undefined);
}

test("generated histories match Pi declarations across incremental reads, rebuilds and forks", () => {
  for (let seed = 1; seed <= 32; seed++) {
    try { checkGeneratedHistory(seed); }
    catch (cause) { throw new Error("Declaration history seed " + seed, { cause }); }
  }
});

test("imported edits match Pi before and after their target, including kept and discarded edits", () => {
  for (const target of ["system", "compaction"]) for (const keepEdit of [true, false]) {
    const reader = new MemorySession();
    const index = new SourceIndex();
    const system = { role: "system" as const, content: "", timestamp: 0,
      toolsAdded: [{ name: "renamed", description: "declared", parameters: { type: "object" } }] };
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

test("a run of edits only needs one declaration replay, when the next call arrives", () => {
  const reader = new MemorySession();
  const index = new SourceIndex();
  let reads = 0;
  reader.append({ role: "user", get content() { reads++; return "history"; }, timestamp: 0 });
  const system = reader.append({ role: "system", content: "", timestamp: 0,
    toolsAdded: [{ name: "renamed", description: "declared", parameters: { type: "object" } }] });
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

  const prefix = reader.getBranch();
  reader.append(message([call("first"), call("sibling")]));
  reader.append(message([call("next")]));
  index.refresh(reader);
  const replayReads = reads;
  reads = 0;
  buildSessionProjection(prefix);
  assert.ok(replayReads <= reads, "at most one pass over the earlier history");
  assertMatchesProjection(index, reader);
});

test("retrying the same leaf after a failed append does not reuse a partial index", () => {
  const reader = new MemorySession();
  const index = new SourceIndex();
  const system = reader.append({ role: "system", content: "", timestamp: 0,
    toolsAdded: [{ name: "renamed", description: "declared", parameters: { type: "object" } }] });
  const stale = reader.getBranch();
  index.refresh(reader);

  reader.append(message([call("appended")]));
  reader.entries.push({ type: "context_edit", id: "hide", parentId: reader.leaf, timestamp: "now",
    targetId: system.id, replacement: null });
  reader.leaf = "hide";
  reader.append(message([call("last")]));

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
  assert.equal(index.associate({ id: "reused", name: "renamed", args: latest.arguments }, false)?.resultEntryId, undefined);
  reader.append({ role: "toolResult", toolCallId: "reused", toolName: "renamed", content: [{ type: "text", text: "redacted final" }], details: { marker: "final" }, isError: true, timestamp: 2 });
  index.refresh(reader);
  const source = index.associate({ id: "reused", name: "renamed", args: latest.arguments }, false);
  assert.ok(source);
  const result = index.readResult(source);
  assert.deepEqual(result?.content, [{ kind: "text", text: "redacted final" }]);
  assert.equal(result?.isError, true);
  const older = index.associate({ id: "reused", name: "renamed", args: old.arguments }, false)!;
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
  assert.equal(index.associate({ id: "old", name: "renamed", args: old.arguments }, false)?.declaration?.description, "original");
  assert.equal(index.associate({ id: "recent", name: "renamed", args: recent.arguments }, false)?.declaration?.description, "checkpoint declaration");
});
