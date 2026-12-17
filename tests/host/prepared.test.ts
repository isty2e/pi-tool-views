import assert from "node:assert/strict";
import test from "node:test";
import { CallPreparations } from "../../src/host/prepared.ts";
import { compileProjection } from "../../src/projection/index.ts";
import { buildDiffPresentation } from "../../src/diff/compose.ts";
import { observeDiffContext } from "../../src/diff/observed-context.ts";
import type { CallSource } from "../../src/host/source.ts";
import type { DiffPresentation } from "../../src/diff/model.ts";

function observations(plan: DiffPresentation, value: { before: string; after?: string }) {
  return new Map(plan.units.flatMap(unit => unit.sections.flatMap(section => section.kind === "hunks" ? section.hunks.map(hunk => [hunk, value] as const) : [])));
}

function source(key = "session/entry/0"): CallSource {
  return { key, entryId: "entry", ordinal: 0, call: { type: "toolCall", id: "reused", name: "fixture", arguments: { text: "old" } },
    eligible: true, declaration: undefined, resultEntryId: undefined };
}

test("an ambiguous schema shared across tool names cannot transfer execution authority", () => {
  const preparations = new CallPreparations({ compile: compileProjection, compare: buildDiffPresentation });
  const declaration = { description: "Run JavaScript that calls tools.", input: { kind: "json", schema: {
    type: "object", required: ["code"], properties: { code: { type: "string" } },
  } } } as const;
  for (const name of ["codemode", "lookup", "exec"]) {
    const base = source();
    const call = { ...base, declaration, call: { ...base.call, name, arguments: { code: "output(1)" } } };
    const expected = name === "lookup" ? "uninterpreted" : "program.javascript";
    assert.equal(preparations.request(call).request.kind, expected);
    assert.equal(preparations.execution(call, { code: "output(2)" }).request.kind, expected);
  }
});

test("request preparation is shared by complete resultless calls and their committed presentation", async () => {
  let compiled = 0;
  const preparations = new CallPreparations({
    compile: () => {
      compiled++;
      return { request: () => ({ kind: "change.replacements", requestedEdits: [{ path: "file.ts", oldText: "old", newText: "new" }] }),
        result: () => ({ parts: [{ kind: "original-content" }] }) };
    }, compare: buildDiffPresentation,
  });
  const call = source();
  const captured = preparations.capture(call);
  assert.equal(compiled, 0);
  const prepared = captured.prepare();
  assert.equal(preparations.request(call), prepared);
  assert.equal(preparations.capture(call, () => assert.fail("resultless call read a final result")).result, undefined);
  assert.equal(compiled, 1);

  const committed = { ...call, resultEntryId: "result" };
  const result = { content: [{ kind: "text" as const, text: "producer outcome" }], isError: true };
  const saved = preparations.capture(committed, () => result);
  assert.equal(compiled, 1);
  committed.call.arguments.text = "changed after publication";
  const frame = saved.prepare();
  assert.ok("result" in frame);
  assert.deepEqual(frame.args, { text: "old" });
  const unexpectedRead = () => assert.fail("displayed result read twice");
  assert.equal(preparations.capture(committed, unexpectedRead), saved);
  assert.equal(preparations.request(committed), frame);
  assert.deepEqual(frame.request, prepared.request);
  const plan = structuredClone(frame.plan);
  const observed = await observeDiffContext(frame.plan, observations(frame.plan, { before: "lead\nold\n", after: "lead\nnew\n" }), 1);
  assert.ok(observed.size > 0);
  assert.equal(preparations.capture(committed, unexpectedRead).prepare(), frame);
  assert.deepEqual(frame.plan, plan);
  assert.equal(frame.result, result);
});

test("a saved result keeps each inline comparison with its own part across placements", t => {
  const first = { kind: "diff", origin: "reported", placement: "inline",
    representations: { numbered: "-1 before\n+1 after" } } as const;
  const last = { ...first, representations: { numbered: "-2 red\n+2 blue" } };
  const compare = t.mock.fn(buildDiffPresentation);
  const preparations = new CallPreparations({
    compile: () => ({
      request: () => ({ kind: "uninterpreted" }),
      result: () => ({ parts: [first, { kind: "text", text: "between" }, last] }),
    }),
    compare,
  });
  const call = { ...source(), resultEntryId: "result" };
  const saved = preparations.capture(call, () => ({ content: [], isError: false }));
  const frame = saved.prepare();
  assert.ok("result" in frame);
  assert.deepEqual(frame.plan.context, [first, { kind: "text", text: "between" }, last]);
  assert.equal(frame.plan.units.length, 0);

  const inputs = new Map(compare.mock.calls.map(call => [call.result, call.arguments]));
  for (const part of [first, last]) {
    const plan: DiffPresentation | undefined = frame.inline?.get(part);
    assert.ok(plan);
    assert.deepEqual(inputs.get(plan)?.[0], { kind: "uninterpreted" });
    assert.deepEqual(inputs.get(plan)?.[1], { parts: [{ kind: "diff", origin: "reported", representations: part.representations }] });
  }
  assert.equal(preparations.capture(call).prepare(), frame);
  assert.equal(compare.mock.callCount(), 3);
});

test("replacement frames, branch resets and reused call IDs do not reuse prepared facts", () => {
  const preparations = new CallPreparations({ compile: () => ({ request: () => ({ kind: "change.replacements",
    requestedEdits: [{ path: "file.ts", oldText: "old", newText: "new" }] }), result: () => ({ parts: [{ kind: "original-content" }] }) }), compare: buildDiffPresentation });
  const call = { ...source(), resultEntryId: "result" };
  const read = () => ({ content: [], isError: false });
  const frame = preparations.capture(call, read);
  const other = { ...call, key: "session/other-entry/0" };
  assert.notEqual(preparations.capture(other, read), frame);
  preparations.invalidate(call);
  assert.notEqual(preparations.capture(call, read), frame);
  const fresh = preparations.capture(call, read);
  preparations.reset();
  assert.notEqual(preparations.capture(call, read), fresh);
});

test("calls share the schema interpretation, not arguments, and use a replacement declaration immediately", () => {
  let compilations = 0;
  const prepare = new CallPreparations({
    compile: declaration => { compilations++; return compileProjection(declaration); },
    compare: buildDiffPresentation,
  });
  const read = {
    description: "Read the contents of a file.",
    input: { kind: "json", schema: { type: "object", required: ["path"],
      properties: { path: { type: "string", description: "Path to the file to read" } } } },
  } as const;
  const call = source();
  for (const path of ["one.ts", "two.ts"]) {
    const { request } = prepare.request({ ...call, key: path, declaration: read, call: { ...call.call, arguments: { path } } });
    assert.equal(request.kind, "source.lines");
    assert.equal(request.path, path);
  }
  assert.equal(compilations, 1);

  const other = { description: "Record a value.", input: { kind: "json", schema: { type: "object" } } } as const;
  assert.equal(prepare.request({ ...call, declaration: other }).request.kind, "uninterpreted");
  assert.equal(compilations, 2);

  prepare.reset();
  assert.equal(prepare.request({ ...call, declaration: other }).request.kind, "uninterpreted");
  assert.equal(compilations, 3);
});
