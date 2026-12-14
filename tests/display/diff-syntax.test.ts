import assert from "node:assert/strict";
import test from "node:test";
import { DiffSyntaxPool, type DiffSyntax } from "../../src/display/diff-syntax.ts";

test("diff syntax belongs to one row and one complete lexical stream", () => {
  let calls = 0;
  const pool = new DiffSyntaxPool(undefined, (code, language) => {
    calls++;
    return code.split("\n").map(line => "\x1b[34m" + language + ":" + line);
  });
  const a = pool.forRow();
  const b = pool.forRow();
  const source = ["/*", "const value = 1;"];
  const initial = a.highlight(source, "typescript");
  assert.deepEqual(a.highlight([...source], "typescript"), initial);
  assert.equal(calls, 1);

  a.highlight(source.slice(1), "typescript");
  a.highlight(source, "javascript");
  b.highlight(source, "typescript");
  a.clear();
  a.highlight(source, "typescript");
  assert.equal(calls, 5);

  pool.clear();
  b.highlight(source, "typescript");
  assert.equal(calls, 6);
});

function twoRowPool() {
  const calls: string[] = [];
  const pool = new DiffSyntaxPool(10000, code => {
    calls.push(code[0]!);
    return ["\x1b[32m" + code];
  });
  const draw = (row: DiffSyntax, name: string, size = 1000) => row.highlight([name.repeat(size)], "typescript");
  return { pool, draw, calls };
}

test("an oversized flow cannot flush smaller rows; pressure evicts the least recently used row", () => {
  const { pool, draw, calls } = twoRowPool();
  const [a, b, c] = [pool.forRow(), pool.forRow(), pool.forRow()] as const;

  draw(a, "a");
  draw(b, "b");
  draw(a, "x", 10000);
  draw(a, "a");
  draw(c, "c");
  draw(a, "a");
  draw(b, "b");
  assert.deepEqual(calls, ["a", "b", "x", "c", "b"]);
});

test("a collected row releases its charge before an older live row is evicted", async t => {
  const { pool, draw, calls } = twoRowPool();
  const live = pool.forRow();
  draw(pool.forRow(), "a");
  draw(live, "b");

  // Expire just the third row between redraws, without depending on GC timing.
  const refs = t.mock.method(globalThis, "WeakRef");
  try { draw(pool.forRow(), "c"); }
  finally { refs.mock.restore(); }
  await Promise.resolve();
  for (const { result } of refs.mock.calls) t.mock.method(result!, "deref", () => undefined);

  draw(pool.forRow(), "d");
  draw(live, "b");
  assert.deepEqual(calls, ["a", "b", "c", "d"]);
});

test("plain and incomplete highlight results do not mask recovery", () => {
  let attempts = 0;
  const row = new DiffSyntaxPool(undefined, code => {
    attempts++;
    if (attempts === 1) return [code];
    if (attempts === 2) return ["\x1b[31mbad", "count"];
    return ["\x1b[32m" + code];
  }).forRow();
  const draw = () => row.highlight(["new"], "typescript");
  draw();
  draw();
  assert.deepEqual(draw(), ["\x1b[32mnew"]);
  assert.deepEqual(draw(), ["\x1b[32mnew"]);
  assert.equal(attempts, 3);
});
