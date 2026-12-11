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
  const prepared = preparations.request(call);
  assert.equal(preparations.request(call), prepared);
  assert.equal(preparations.committed(call, () => assert.fail("resultless call read a final result")), undefined);
  assert.equal(compiled, 1);

  const committed = { ...call, resultEntryId: "result" };
  const result = { content: [{ kind: "text" as const, text: "producer outcome" }], isError: true };
  const frame = preparations.committed(committed, () => result)!;
  const unexpectedRead = () => assert.fail("displayed result read twice");
  assert.equal(preparations.committed(committed, unexpectedRead), frame);
  assert.equal(preparations.request(committed), frame);
  assert.deepEqual(frame.request, prepared.request);
  const plan = structuredClone(frame.plan);
  const observed = await observeDiffContext(frame.plan, observations(frame.plan, { before: "lead\nold\n", after: "lead\nnew\n" }), 1);
  assert.ok(observed.size > 0);
  assert.equal(preparations.committed(committed, unexpectedRead), frame);
  assert.deepEqual(frame.plan, plan);
  assert.equal(frame.result, result);
});

test("replacement frames, branch resets and reused call IDs do not reuse prepared facts", () => {
  const preparations = new CallPreparations({ compile: () => ({ request: () => ({ kind: "change.replacements",
    requestedEdits: [{ path: "file.ts", oldText: "old", newText: "new" }] }), result: () => ({ parts: [{ kind: "original-content" }] }) }), compare: buildDiffPresentation });
  const call = { ...source(), resultEntryId: "result" };
  const read = () => ({ content: [], isError: false });
  const frame = preparations.committed(call, read)!;
  const other = { ...call, key: "session/other-entry/0" };
  assert.notEqual(preparations.committed(other, read), frame);
  preparations.invalidate(call);
  assert.notEqual(preparations.committed(call, read), frame);
  const fresh = preparations.committed(call, read)!;
  preparations.reset();
  assert.notEqual(preparations.committed(call, read), fresh);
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
});
