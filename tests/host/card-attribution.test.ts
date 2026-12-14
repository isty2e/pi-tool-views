import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { Json, SuppliedToolResult } from "../../src/presentation.ts";
import { advanceCard, newCard, type CardFrame, type CardObservation } from "../../src/host/card-attribution.ts";
import { Samples } from "../../src/host/result.ts";
import { InvocationContinuity, type CardEvidence } from "../../src/host/invocation-continuity.ts";

const id = "shared", name = "read";
const refresh = { kind: "refresh" } as const;
const readerInput = { path: "a.ts" };

function assistant(...content: ToolCall[]): AssistantMessage {
  return { role: "assistant", content, stopReason: "toolUse", api: "anthropic-messages", provider: "fixture", model: "test",
    timestamp: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}

function body(text: string): SuppliedToolResult {
  return { isError: false, content: [{ kind: "text", text }] };
}

const samples = new Samples();

function sample(input: Json | undefined, result?: SuppliedToolResult): Extract<CardObservation, { kind: "capture" }> {
  return { kind: "capture", sample: result && samples.observe(result, false, result.isError, result.durationMs), supply: { input, result, argsComplete: true, executionStarted: true,
    isPartial: !result, isError: result?.isError ?? false, durationMs: result?.durationMs } };
}

function summary(path: string): ToolResultMessage {
  return { role: "toolResult", toolCallId: "parent", toolName: "batch", content: [], isError: false, timestamp: 2,
    nestedCalls: { complete: true, calls: [{ id, name, arguments: { path }, status: "ok" }] } };
}

function history() {
  const manager = SessionManager.inMemory("/fixture"), index = new InvocationContinuity();
  manager.appendMessage({ role: "system", timestamp: 0, content: "",
    toolsAdded: [{ name, description: "Read one file", parameters: { type: "object" } }] });
  const direct: ToolCall = { type: "toolCall", id, name, arguments: readerInput };
  const parent: ToolCall = { type: "toolCall", id: "parent", name: "batch", arguments: {} };
  return { manager, index, direct, parent };
}

function replay(path: string) {
  const { manager, index, direct, parent } = history();
  manager.appendMessage(assistant(direct));
  manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: name, isError: false, timestamp: 1,
    content: [{ type: "text", text: "saved" }] });
  const root = manager.appendMessage(assistant(parent));
  const entry = manager.getEntry(manager.appendMessage(summary(path)));
  assert.ok(entry?.type === "message" && entry.message.role === "toolResult");
  const child = entry.message.nestedCalls!.calls[0]!.arguments;
  index.branch.refresh(manager);
  return { manager, index, entry, root, child };
}

function visible(frame: CardFrame) {
  assert.ok(frame.kind !== "hidden");
  return frame;
}

test("forgetting a reference never creates a new owner or erases uncontested supplied data", () => {
  type Owner = "direct" | "child";
  type History = { owner: Owner; placement: number; edition: number; path: string; copied: boolean };
  const groups = new Map<string, History[]>();
  for (const path of ["a.ts", "b.ts"]) for (const owner of ["direct", "child"] as const) {
    for (const copied of [false, true]) for (const placement of [0, 1]) {
      const input = owner === "direct" ? readerInput : { path };
      const observation = JSON.stringify([path, placement, input, copied ? null : owner]);
      const compatible = groups.get(observation) ?? [];
      compatible.push({ owner, placement, edition: 0, path, copied });
      groups.set(observation, compatible);
    }
  }

  for (const [observation, histories] of groups) {
    const { path, placement, edition, owner, copied } = histories[0]!;
    const { index, child } = replay(path);
    const original = owner === "direct" ? readerInput : child;
    const args = copied ? structuredClone(original) : original;
    const input = owner === "direct" ? readerInput : { path };
    const origin = index.origin({ id, name, args });
    const facts = index.evidence(origin, input);
    const supplied = body(["callback", placement, edition].join("/"));
    const stored = facts.check.kind === "present" && facts.check.invocation.kind === "direct"
      ? index.branch.readResult(facts.check.invocation.source) : undefined;
    const frame = visible(advanceCard(newCard(), sample(input, supplied), facts, stored).frame);

    for (const truth of histories) {
      if (frame.kind === "attributed") assert.equal(frame.invocation.kind, truth.owner, observation);
      const saved = frame.kind === "attributed" && truth.owner === "direct";
      assert.deepEqual(frame.result, saved ? body("saved") : body(["callback", truth.placement, truth.edition].join("/")), observation);
      assert.deepEqual(frame.input, truth.owner === "direct" ? readerInput : { path }, observation);
    }
    if (owner === "direct") assert.equal(frame.kind, copied ? "ordinary" : "attributed", observation);
    if (owner === "child" && path !== readerInput.path) {
      assert.ok(frame.kind === "attributed" && frame.invocation.kind === "child", observation);
      assert.equal(frame.invocation.source.declaration?.description, "Read one file");
    }
  }
});

test("an erased parent field cannot invent a link to a root", () => {
  for (const erase of [true, false]) {
    const groups = new Map<string | undefined, string[]>();
    for (const root of ["", "alternative"]) {
      const observed = erase ? undefined : root;
      groups.set(observed, [...(groups.get(observed) ?? []), root]);
    }

    for (const [observed, possible] of groups) {
      const { manager, index, parent } = history();
      index.branch.refresh(manager);
      const message = assistant({ ...parent, id: "" }, { ...parent, id: "alternative" });
      index.start(message);
      manager.appendMessage(message);
      index.branch.refresh(manager);
      index.commitOccurrence();
      const args = { path: "child.ts" };
      const origin = index.origin({ id, name, args });
      if (observed !== undefined) index.startChild(observed, id, name, args);
      const data = body("reliable");
      const state = advanceCard(newCard(), sample(args, data), index.evidence(origin, args));
      const frame = visible(state.frame);
      assert.deepEqual(frame.result, data);
      if (possible.length > 1) assert.equal(frame.kind, "ordinary");
      else {
        assert.ok(frame.kind === "attributed" && frame.invocation.kind === "child");
        assert.equal(state.binding?.kind === "child" && state.binding.parent.call.id, possible[0]);
      }
    }
  }
});

test("a verified historical reference can outlast an unrelated open parent, but an empty list cannot certify a copy", () => {
  const { index, manager, child } = replay("history.ts");
  const turn = assistant({ type: "toolCall", id: "other", name: "batch", arguments: {} });
  index.start(turn);
  manager.appendMessage(turn);
  index.branch.refresh(manager);
  index.commitOccurrence();
  const input = { path: "history.ts" };
  const linked = index.origin({ id, name, args: child });
  const copied = index.origin({ id, name, args: input });
  for (const origin of [linked, copied]) assert.equal(index.evidence(origin, input).check.kind, "ambiguous");

  manager.appendMessage({ ...summary("unused"), toolCallId: "other", nestedCalls: { complete: true, calls: [] } });
  index.branch.refresh(manager);
  assert.equal(index.evidence(linked, input).check.kind, "present");
  assert.equal(index.evidence(copied, input).check.kind, "ambiguous");
});

test("a child can follow a correction that a copied direct request cannot borrow", () => {
  const { manager, index, entry } = replay("b.ts");
  for (const path of ["a.ts", "b.ts"]) {
    const input = { path };
    const origin = index.origin({ id, name, args: input });
    const prior = advanceCard(newCard(), sample(input, body("original")), index.evidence(origin, input));

    entry.message = summary("corrected.ts");
    index.branch.refresh(manager, new Set(["parent"]));
    const next = advanceCard(prior, refresh, index.evidence(origin, input, prior.binding));
    const frame = visible(next.frame);
    if (path === "b.ts") {
      assert.deepEqual(frame.input, { path: "corrected.ts" });
      assert.equal(frame.result, undefined);
    } else {
      assert.equal(frame.kind, "ordinary");
      assert.deepEqual(frame.input, readerInput);
      assert.deepEqual(frame.result, body("original"));
    }
    entry.message = summary("b.ts");
    index.branch.refresh(manager, new Set(["parent"]));
  }
});

test("possible field origins on one route agree on the request but not on callback output", () => {
  type FieldSource = "direct" | "nested";
  for (const placement of [1, 2]) for (const edition of [0, 1]) {
    for (const parentId of ["", "root"]) for (const nestedName of [name, "other"]) {
      const { manager, index, direct, parent } = history();
      index.branch.refresh(manager);
      index.beginRun();
      const message = assistant({ ...parent, id: parentId }, direct);
      index.start(message);
      const origin = index.origin({ id, name, args: readerInput });
      manager.appendMessage(message);
      index.branch.refresh(manager);
      index.commitOccurrence();

      const nested = { path: "foreign.ts" };
      index.noteDelivery(id, nestedName, parentId, "start");
      const check = index.evidence(origin, readerInput);
      const data = { ...body("identical bytes"), durationMs: 345, details: { marker: true }, isError: true };
      const groups = new Map<string, { request: FieldSource; output: FieldSource }[]>();
      for (const request of ["direct", "nested"] as const) for (const output of ["direct", "nested"] as const) {
        const observed = JSON.stringify([placement, edition, parentId, nestedName, request === "direct" ? readerInput : nested, data]);
        groups.set(observed, [...(groups.get(observed) ?? []), { request, output }]);
      }

      for (const [observation, possible] of groups) {
        const args = possible[0]!.request === "direct" ? readerInput : nested;
        const first = advanceCard(newCard(), sample(readerInput), check);
        const frame = visible(advanceCard(first, sample(args, data), check).frame);
        assert.deepEqual(frame.input, readerInput, observation);
        if (possible.some(h => h.output !== "direct")) {
          assert.equal(frame.result, undefined, observation);
          assert.equal(frame.durationMs, undefined, observation);
          assert.equal(frame.isError, false, observation);
          assert.equal(frame.isPartial, true, observation);
        }
      }
    }
  }
});

test("removing a rival cannot certify a copy, even when the request would then be unique", () => {
  const { manager, index, entry } = replay("a.ts");
  const input = structuredClone(readerInput);
  const origin = index.origin({ id, name, args: input });
  const initial = advanceCard(newCard(), sample(input, body("supplied")), index.evidence(origin, input));
  assert.equal(initial.frame.kind, "ordinary");
  entry.message = summary("changed.ts");
  index.branch.refresh(manager, new Set(["parent"]));
  const next = advanceCard(initial, refresh, index.evidence(origin, input));
  assert.deepEqual(next.frame, initial.frame);
});

test("late evidence may confirm a request but cannot adopt an anonymous result", () => {
  const { manager, index, parent } = history();
  index.branch.refresh(manager);
  const message = assistant(parent);
  index.start(message);
  manager.appendMessage(message);
  index.branch.refresh(manager);
  index.commitOccurrence();
  const origin = index.origin({ id, name, args: readerInput });
  const first = advanceCard(newCard(), sample(readerInput, body("ordinary")), index.evidence(origin, readerInput));
  assert.equal(first.frame.kind, "ordinary");
  index.startChild(parent.id, id, name, readerInput);
  const evidence = index.evidence(origin, readerInput);
  const bound = advanceCard(first, refresh, evidence);
  assert.equal(bound.frame.kind, "attributed");
  assert.equal(visible(bound.frame).result, undefined);
  const replayed = advanceCard(bound, sample(readerInput, body("ordinary")), evidence);
  assert.equal(visible(replayed.frame).result, undefined);
  const earlier = advanceCard(newCard(), sample(readerInput), evidence);
  for (const placement of [earlier, replayed]) {
    const fresh = advanceCard(placement, sample(readerInput, body("fresh")), evidence);
    assert.deepEqual(visible(fresh.frame).result, body("fresh"));
    assert.equal(visible(placement.frame).result, undefined);
  }
});

test("overlapping holds do not transfer receipts or renew revoked permissions", () => {
  const { index } = replay("b.ts");
  const input = { path: "b.ts" };
  const facts = index.evidence(index.origin({ id, name, args: input }), input);
  for (const revoke of [false, true]) for (const order of [["one", "two"], ["two", "one"]]) {
    let current = advanceCard(newCard(), sample(input, body("original")), facts);
    const held = new Set(order);
    for (const write of order) {
      const suspended = { ...facts, held: new Set(held) };
      current = advanceCard(current, refresh, suspended);
      current = advanceCard(current, sample(input, body("masked")), suspended);
      assert.equal(current.frame.kind, "hidden");
      held.delete(write);
    }
    const after = { ...facts, revoked: revoke ? 1 : 0 };
    current = advanceCard(current, refresh, after);
    assert.deepEqual(visible(current.frame).result, revoke ? undefined : body("original"));
    const copy = advanceCard(current, sample(input, body("masked")), after);
    assert.deepEqual(visible(copy.frame).result, revoke ? undefined : body("original"));
  }
});

test("only a proven execution of the revised child can join its event to a receiving placement", () => {
  const { index } = replay("b.ts");
  const input = { path: "b.ts" };
  const facts = index.evidence(index.origin({ id, name, args: input }), input);
  assert.ok(facts.check.kind === "present");
  const key = facts.check.invocation.source.key;
  const revised = { ...facts, revoked: 2 };

  for (const order of ["event-first", "callback-first", "mount-between"]) {
    for (const attempt of ["previous", "other", "unproved", "verified"]) {
      const s = new Samples();
      const payload = body("delivered");
      const signal = s.observe(payload, false, false)!;
      const event = Symbol();
      const delivery = { ...sample(input, payload), sample: signal };
      const progress = { event, sample: signal, partial: false, error: false, duration: undefined,
        proof: attempt === "unproved" ? undefined : { key: attempt === "other" ? "other" : key, edition: attempt === "previous" ? 1 : 2 } };
      const observed = { ...revised, progress };
      let card = advanceCard(newCard(), sample(input), revised);
      if (order === "callback-first") {
        card = advanceCard(card, delivery, revised);
        assert.equal(visible(card.frame).result, undefined);
      }
      signal.identity.event = event;
      if (order === "mount-between") card = advanceCard(newCard(), sample(input), observed);
      card = advanceCard(card, refresh, observed);
      if (order !== "callback-first") {
        card = advanceCard(card, { ...delivery, sample: s.observe(structuredClone(payload), false, false) }, observed);
        assert.equal(visible(card.frame).result, undefined);
        card = advanceCard(card, delivery, observed);
      }
      const expected = attempt === "verified" ? payload : undefined;
      assert.deepEqual(visible(card.frame).result, expected, [order, attempt].join(" "));
      const sibling = advanceCard(newCard(), sample(input), observed);
      assert.equal(visible(sibling.frame).result, undefined);
      assert.deepEqual(visible(advanceCard(sibling, delivery, observed).frame).result, expected);

      const blocked = advanceCard(newCard(), delivery, { ...observed, held: new Set(["root"]) });
      assert.equal(visible(advanceCard(blocked, delivery, observed).frame).result, undefined);
    }
  }
});

test("a branch excursion retires a pinned result even between paints or inside a hold", () => {
  for (const held of [true, false]) for (const failedRead of [true, false]) {
    const { manager, index, root, entry } = replay("b.ts");
    const input = { path: "b.ts" }, payload = body("belongs on the original branch");
    const origin = index.origin({ id, name, args: input });
    const original = index.evidence(origin, input);

    let state = advanceCard(newCard(), sample(input, payload), original);
    if (held) state = advanceCard(state, refresh, { ...original, held: new Set(["root"]) });

    manager.branch(root);
    manager.appendMessage(summary("elsewhere.ts"));
    if (failedRead) {
      assert.throws(() => index.branch.refresh({ getSessionId: () => manager.getSessionId(), getLeafId: () => manager.getLeafId(),
        getEntry: () => undefined, getBranch() { throw new Error("unavailable"); } }));
    } else index.branch.refresh(manager);
    state = advanceCard(state, refresh, index.evidence(origin, input, state.binding));

    manager.branch(entry.id);
    index.branch.refresh(manager);
    state = advanceCard(state, refresh, index.evidence(origin, input, state.binding));
    if (failedRead) assert.deepEqual(visible(state.frame).result, payload);
    else {
      assert.equal(state.frame.kind, "hidden");
      const fresh = index.origin({ id, name, args: input });
      assert.deepEqual(visible(advanceCard(newCard(), sample(input, payload), index.evidence(fresh, input)).frame).result, payload);
    }
  }
});

test("a revoked unbound card never restores disputed input or a cached body", () => {
  const unknown: CardEvidence = { check: { kind: "ambiguous", reason: "unlinked" }, disputed: false };
  const initial = advanceCard(newCard(), sample(null, body("old")), unknown);
  assert.equal(visible(initial.frame).input, null);
  const held = advanceCard(initial, refresh, { ...unknown, held: new Set(["parent"]) });
  const revised = { ...unknown, revoked: 1, hideInput: true };
  const released = advanceCard(held, refresh, revised);
  assert.equal(released.frame.kind, "hidden");
  for (const text of ["old", "replacement"]) {
    assert.equal(advanceCard(released, sample(null, body(text)), revised).frame.kind, "hidden");
  }
  const inputOnly = advanceCard(released, sample({ path: "different.ts" }, body("old")), { ...revised, hideInput: false });
  assert.deepEqual(visible(inputOnly.frame).input, { path: "different.ts" });
  assert.equal(visible(inputOnly.frame).result, undefined);
});

test("direct settlement replaces every callback field and survives independent ID reuse in either order", () => {
  function run(otherCalls: readonly string[]) {
    const { manager, index, direct } = history();
    manager.appendMessage(assistant(direct));
    index.branch.refresh(manager);
    const origin = index.origin({ id, name, args: readerInput });
    const provisional = { ...body("partial"), durationMs: 0, details: "old", isError: true };
    let state = advanceCard(newCard(), sample(readerInput, provisional), index.evidence(origin, readerInput));
    assert.equal(visible(state.frame).durationMs, 0);
    manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: name, timestamp: 2, content: [{ type: "text", text: "authoritative" }], isError: false });
    index.branch.refresh(manager);
    const current = index.evidence(origin, readerInput, state.binding);
    assert.ok(current.check.kind === "present" && current.check.invocation.kind === "direct");
    const stored = index.branch.readResult(current.check.invocation.source);
    state = advanceCard(state, refresh, current, stored);
    assert.deepEqual(visible(state.frame).result, body("authoritative"));
    assert.equal(visible(state.frame).durationMs, undefined);
    assert.equal(visible(state.frame).isError, false);
    assert.equal(visible(advanceCard(state, refresh, current).frame).result, undefined);

    for (const path of otherCalls) {
      const next = assistant({ ...direct, arguments: { path } });
      index.start(next);
      manager.appendMessage(next);
      manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: name, timestamp: 3, isError: true,
        content: [{ type: "text", text: path }], durationMs: 345 });
      index.branch.refresh(manager);
      index.commitOccurrence();
      state = advanceCard(state, refresh, index.evidence(origin, readerInput, state.binding), stored);
    }

    const after = advanceCard(state, sample({ path: "another.ts" }, provisional),
      index.evidence(origin, readerInput, state.binding), stored);
    const frame = visible(after.frame);
    return { input: frame.input, result: frame.result, duration: frame.durationMs, error: frame.isError };
  }

  const alone = run([]);
  assert.deepEqual(alone, { input: readerInput, result: body("authoritative"), duration: undefined, error: false });
  for (const trace of [["b", "c"], ["c", "b"], ["b"], ["c"]]) assert.deepEqual(run(trace), alone);
});

function liveChild() {
  const { manager, index, parent } = history();
  index.branch.refresh(manager);
  const turn = assistant(parent);
  index.start(turn);
  manager.appendMessage(turn);
  index.branch.refresh(manager);
  index.commitOccurrence();
  index.startChild(parent.id, id, name, readerInput);
  index.endChild(parent.id, id, name, false);
  const origin = index.origin({ id, name, args: readerInput });
  const state = advanceCard(newCard(), sample(readerInput, body("live")), index.evidence(origin, readerInput));
  return { index, manager, origin, state };
}

test("recovering a parent after overlapping ends cannot manufacture a successful child", () => {
  const { index, manager, parent } = history();
  index.branch.refresh(manager);
  const earlier = assistant(structuredClone(parent));
  index.start(earlier);
  manager.appendMessage(earlier);
  index.branch.refresh(manager);
  index.reconcile();
  index.startChild(parent.id, id, name, { path: "earlier.ts" });

  const turn = assistant(parent);
  index.start(turn);
  manager.appendMessage(turn);
  index.startChild(parent.id, id, name, readerInput);
  index.endChild(parent.id, id, name, true);
  index.endChild(parent.id, id, name, false);
  index.branch.refresh(manager);
  index.reconcile();

  const origin = index.origin({ id, name, args: readerInput });
  const facts = index.evidence(origin, readerInput);
  const frame = visible(advanceCard(newCard(), sample(readerInput), facts).frame);
  assert.deepEqual(frame.input, readerInput);
  assert.equal(frame.statusUnknown, true);
});

test("a flat root summary does not leave a second sender for an unfinished grandchild", () => {
  for (const delayed of [false, true]) {
    const { index, parent, manager } = history();
    index.branch.refresh(manager);
    const message = assistant(parent);
    index.start(message);
    manager.appendMessage(message);
    index.branch.refresh(manager);
    index.commitOccurrence();

    index.startChild(parent.id, "caller", "batch", {});
    const start = () => index.startChild("caller", id, name, readerInput);
    if (!delayed) start();
    const entry = summary("a.ts");
    entry.nestedCalls = { complete: false, calls: [
      { id: "caller", name: "batch", arguments: {}, status: "unfinished" },
      { id, name, arguments: readerInput, status: "unfinished" },
    ] };
    index.announce(entry, false);
    index.announce(entry, true);
    manager.appendMessage(entry);
    index.branch.refresh(manager);
    index.reconcile();
    if (delayed) start();

    const receipt = sample(readerInput, body("grandchild"));
    assert.equal(index.execution("caller", id, name, false, false, receipt.sample), true);
    index.endChild(parent.id, "caller", "batch", false);
    const origin = index.origin({ id, name, args: readerInput });
    const facts = index.evidence(origin, readerInput);
    assert.deepEqual(visible(advanceCard(newCard(), receipt, facts).frame).result, body("grandchild"));
    assert.deepEqual(index.forReload().outstanding, []);
  }
});

test("replay takes elapsed time only from the confirmed, completed child", () => {
  const { manager, index, parent } = history();
  manager.appendMessage(assistant(parent));
  manager.appendMessage({ ...summary("a.ts"), durationMs: 900, nestedCalls: { complete: false, calls: [
    { id, name, arguments: readerInput, status: "ok", durationMs: 123 },
    { id: "failed", name, arguments: readerInput, status: "error", durationMs: 0 },
    { id: "running", name, arguments: readerInput, status: "unfinished", durationMs: 50 },
    { id: "invalid", name, arguments: readerInput, status: "ok", durationMs: -1 },
    { id: "missing", name, arguments: readerInput, status: "ok" },
  ] } });
  index.branch.refresh(manager);
  const evidence = (id: string) => index.evidence(index.origin({ id, name, args: readerInput }), readerInput);
  const request = sample(readerInput);
  const replayed = (id: string) => visible(advanceCard(newCard(), request, evidence(id)).frame);
  assert.equal(replayed(id).durationMs, 123);
  assert.equal(replayed("failed").durationMs, 0);
  for (const child of ["running", "invalid", "missing"]) assert.equal(replayed(child).durationMs, undefined, child);

  const stored = evidence(id);
  const delivery = sample(readerInput, { ...body("local"), durationMs: 0 });
  const restored = visible(advanceCard(newCard(), delivery, stored).frame);
  assert.equal(restored.durationMs, 123);
  assert.deepEqual(restored.result, delivery.supply.result);
  const progress = { partial: false, event: Symbol(), error: false, duration: 0, sample: undefined, proof: undefined };
  assert.equal(visible(advanceCard(newCard(), request, { ...stored, progress }).frame).durationMs, 0);
  assert.equal(visible(advanceCard(newCard(), request, { ...stored, revoked: 1 }).frame).durationMs, undefined);
});

test("a recorded child rejects a conflicting callback without losing a matching receipt", () => {
  for (const isError of [false, true]) {
    const { manager, index, parent } = history();
    manager.appendMessage(assistant(parent));
    manager.appendMessage({ ...summary("a.ts"), nestedCalls: { complete: true, calls: [
      { id, name, arguments: readerInput, status: isError ? "error" : "ok" },
    ] } });
    index.branch.refresh(manager);
    const origin = index.origin({ id, name, args: readerInput });
    const good = { ...body("matching"), isError, durationMs: 0 };
    const bad = sample(readerInput, { ...body("conflicting"), isError: !isError, durationMs: 30 });

    let state = advanceCard(newCard(), bad, index.evidence(origin, readerInput));
    const first = visible(state.frame);
    assert.deepEqual(first.input, readerInput);
    assert.equal(first.isError, isError);
    assert.equal(first.result, undefined);
    assert.equal(first.durationMs, undefined);

    for (const observation of [sample(readerInput, good), bad, refresh]) {
      state = advanceCard(state, observation, index.evidence(origin, readerInput, state.binding));
      const frame = visible(state.frame);
      assert.deepEqual(frame.result, good);
      assert.equal(frame.durationMs, 0);
      assert.equal(frame.isError, isError);
    }
  }
});

test("first recording transports a live result only across compatible input and outcome", () => {
  for (const change of ["none", "omission", "input", "error"] as const) {
    const { manager, index, origin, state } = liveChild();
    const saved = summary(change === "input" ? "changed.ts" : "a.ts");
    if (change === "omission") saved.nestedCalls = { complete: false, calls: [] };
    if (change === "error") saved.nestedCalls = { complete: true, calls: [{ id, name, arguments: readerInput, status: "error" }] };
    manager.appendMessage(saved);
    index.branch.refresh(manager);
    index.finishChildren();
    const next = advanceCard(state, refresh, index.evidence(origin, readerInput, state.binding));
    const frame = visible(next.frame);
    assert.deepEqual(frame.input, change === "input" ? { path: "changed.ts" } : readerInput);
    assert.deepEqual(frame.result, change === "input" || change === "error" ? undefined : body("live"), change);
    assert.equal(frame.isError, change === "error");
  }
});

test("a hold cannot hide the departure of a confirmed live child's pinned parent result", () => {
  const { index, manager, origin, state } = liveChild();
  const root = manager.getLeafId()!;
  const saved = manager.appendMessage(summary("a.ts"));
  index.branch.refresh(manager);

  const facts = index.evidence(origin, readerInput, state.binding);
  let mounted = advanceCard(state, refresh, facts);
  mounted = advanceCard(mounted, refresh, { ...facts, held: new Set(["root"]) });
  manager.branch(root);
  index.branch.refresh(manager);
  mounted = advanceCard(mounted, refresh, index.evidence(origin, readerInput, mounted.binding));
  manager.branch(saved);
  index.branch.refresh(manager);
  mounted = advanceCard(mounted, refresh, index.evidence(origin, readerInput, mounted.binding));
  assert.equal(mounted.frame.kind, "hidden");
});

test("a retained sibling cannot restore revoked input when an incomplete revision no longer confirms it", () => {
  const { manager, index, entry } = replay("b.ts");
  const input = { path: "b.ts" };
  const origin = index.origin({ id, name, args: input });
  const first = index.evidence(origin, input);
  const mounted = advanceCard(newCard(), sample(input, body("before")), first);

  const held = advanceCard(mounted, refresh, { ...first, held: new Set(["root"]) });
  const next = summary("other.ts");
  next.nestedCalls = { complete: false, calls: [{ id: "other", name, arguments: { path: "other.ts" }, status: "ok" }] };
  entry.message = next;
  index.branch.refresh(manager, new Set(["parent"]));
  const checked = index.evidence(origin, input, mounted.binding);
  const after = advanceCard(held, refresh, { ...checked, revoked: 1 });
  assert.equal(after.frame.kind, "hidden");
});

test("an unreadable branch masks but does not detach a live child before the first append", () => {
  const { manager, index, origin, state } = liveChild();
  assert.throws(() => index.branch.refresh({ getSessionId: () => manager.getSessionId(), getLeafId() { throw new Error("unavailable"); },
    getEntry: () => undefined, getBranch: () => [] }));
  const masked = advanceCard(state, refresh, index.evidence(origin, readerInput, state.binding));
  assert.equal(masked.frame.kind, "hidden");
  index.branch.refresh(manager);
  const restored = advanceCard(masked, refresh, index.evidence(origin, readerInput, masked.binding));
  const frame = restored.frame;
  assert.ok(frame.kind === "attributed" && frame.invocation.kind === "child");
  assert.deepEqual(frame.input, readerInput);
  assert.deepEqual(frame.result, body("live"));
  assert.equal(frame.invocation.source.declaration?.description, "Read one file");
  assert.equal(frame.isPartial, false);
});

test("unavailable history cannot suppress an independently supplied ordinary placement", () => {
  const index = new InvocationContinuity();
  const origin = index.origin({ id, name, args: readerInput });
  const initial = sample(readerInput, body("ordinary"));
  const facts = index.evidence(origin, readerInput);
  const first = advanceCard(newCard(), initial, facts);
  assert.equal(first.frame.kind, "ordinary");
  assert.deepEqual(visible(first.frame).result, body("ordinary"));
  const disputed = advanceCard(first, refresh, { ...facts, disputed: true });
  assert.equal(disputed.frame.kind, "hidden");
});

test("only the original slot can confirm a streamed reference after a handler changes the call ID", () => {
  const { index, manager, direct } = history();
  index.branch.refresh(manager);
  const other = { ...direct, id: "other" };
  index.start(assistant(other));
  const origin = index.origin({ id, name, args: readerInput });
  const updated = assistant({ ...direct, arguments: { path: "foreign.ts" } });
  index.observe(updated);
  manager.appendMessage(updated);
  index.branch.refresh(manager);
  index.commitOccurrence();
  assert.equal(index.evidence(origin, readerInput).check.kind, "ambiguous");
});

test("an unresolved write follows its original stream, not a preceding or later namesake", t => {
  for (const mode of ["same", "changed", "other"]) {
    const { index, manager, parent } = history();
    manager.appendMessage(assistant(structuredClone(parent)));
    const older = summary("previous.ts");
    older.nestedCalls!.calls[0]!.id = "previous";
    manager.appendMessage(older);
    index.branch.refresh(manager);

    const message = assistant(parent);
    index.start(message);
    t.mock.method(manager, "getLeafId", () => { throw new Error("before commit"); }, { times: 1 });
    assert.throws(() => index.branch.refresh(manager), /before commit/);
    index.startChild(parent.id, id, name, readerInput);
    const payload = body("late");
    const receipt = sample(readerInput, payload);
    index.execution(parent.id, id, name, false, false, receipt.sample, 0);
    const entry = summary("a.ts");
    index.announce(entry, false);
    if (mode === "changed") entry.nestedCalls!.calls[0]!.arguments = { path: "b.ts" };
    index.announce(entry, true);
    const row = { id, name, args: readerInput };
    const origin = index.origin(row);
    const suspended = advanceCard(newCard(), sample(readerInput), index.evidence(origin, readerInput));
    assert.equal(suspended.frame.kind, "hidden");

    if (mode === "other") index.start(structuredClone(message));
    manager.appendMessage(structuredClone(message));
    manager.appendMessage(entry);
    index.branch.refresh(manager, index.rechecks());
    index.reconcile();
    index.closeWrites();
    index.reconcile();
    const facts = index.evidence(origin, readerInput);
    const card = advanceCard(suspended, receipt, facts);
    if (mode === "other") {
      assert.notEqual(card.frame.kind, "attributed");
      const next = index.evidence(index.origin(row), readerInput);
      assert.equal(next.progress, undefined);
      assert.equal(next.held?.size, 0);
    } else {
      assert.equal(card.frame.kind, "attributed");
      assert.deepEqual(visible(card.frame).input, { path: mode === "changed" ? "b.ts" : "a.ts" });
      assert.deepEqual(visible(card.frame).result, mode === "changed" ? undefined : payload);
      assert.equal(visible(card.frame).durationMs, mode === "changed" ? undefined : 0);
      assert.equal(index.evidence(origin, readerInput).revoked, facts.revoked);
    }
    const other = { id: "previous", name, args: { path: "previous.ts" } };
    assert.equal(index.evidence(index.origin(other), other.args).revoked, 0);
  }
});

test("an ambiguous first record cannot restore a removed child on the ordinary path", () => {
  const { index, manager, parent } = history();
  index.branch.refresh(manager);
  const message = assistant(parent, structuredClone(parent));
  index.start(message);
  manager.appendMessage(message);
  index.branch.refresh(manager);
  index.reconcile();

  const entry = summary("a.ts");
  entry.nestedCalls!.complete = false;
  index.announce(entry, false);
  entry.nestedCalls!.calls.length = 0;
  index.announce(entry, true);
  manager.appendMessage(entry);
  index.branch.refresh(manager);
  index.reconcile();
  const origin = index.origin({ id, name, args: readerInput });
  const card = advanceCard(newCard(), sample(readerInput, body("removed")), index.evidence(origin, readerInput));
  assert.equal(card.frame.kind, "hidden");
});

test("progress constrains callback phase and timing even without an event body", () => {
  const { index } = replay("b.ts");
  const input = { path: "b.ts" };
  const facts = index.evidence(index.origin({ id, name, args: input }), input);
  for (const duration of [undefined, 0]) {
    const progress = { partial: false, event: Symbol(), error: false, duration, sample: undefined, proof: undefined };
    const observed = { ...facts, progress };
    const call = sample(input);
    const context = { ...call, supply: { ...call.supply, isPartial: false, isError: true, durationMs: 345 } };
    const card = advanceCard(newCard(), context, observed);
    assert.equal(visible(card.frame).durationMs, duration);
    assert.equal(visible(card.frame).isError, false);
    const result = { ...body("local"), durationMs: 0 };
    const good = advanceCard(card, sample(input, result), observed);
    assert.deepEqual(visible(good.frame).result, result);
    assert.equal(visible(good.frame).durationMs, 0);
    if (duration === 0) {
      const bad = advanceCard(card, sample(input, { ...result, durationMs: 500 }), observed);
      assert.equal(visible(bad.frame).result, undefined);
    }
  }
});

test("settling each new parent at turn end extends the branch without replaying its prefix", t => {
  for (const reuse of [false, true]) {
    const { index, manager, parent } = history();
    index.branch.refresh(manager);
    const full = t.mock.method(manager, "getBranch");
    const reads = t.mock.method(manager, "getEntry");
    for (let i = 0; i < 32; i++) {
      const key = reuse ? "parent" : String(i);
      const message = assistant({ ...parent, id: key });
      index.start(message);
      manager.appendMessage(message);
      index.branch.refresh(manager, index.rechecks());
      index.reconcile();
      const entry = { ...summary("a.ts"), toolCallId: key };
      index.announce(entry, false);
      index.announce(entry, true);
      manager.appendMessage(entry);
      index.closeWrites();
      index.branch.refresh(manager, index.rechecks());
      index.reconcile();
    }
    assert.equal(index.branch.children(id).length, 32);
    assert.equal(full.mock.callCount(), 0);
    assert.ok(reads.mock.callCount() <= 32 * 4);
  }
});
