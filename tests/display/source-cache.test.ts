import assert from "node:assert/strict";
import test from "node:test";
import { highlightCode, initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { SourcePaintCache } from "../../src/display/source-cache.ts";
import { clipRows, layoutResultSource, layoutSource, prepareSource, PreviewEdges, type ResultSource, sourceLines } from "../../src/display/text.ts";

const theme = { fg: (_role: string, text: string) => `\x1b[90m${text}\x1b[39m` } as Theme;

test("a result painted before the SDK theme loads is retried instead of cached", () => {
  const part = { kind: "source", source: { text: "line\n".repeat(32), language: "unknown-language" } } as const;
  const draw = () => layoutResultSource(part, 80, false, theme, new PreviewEdges(4, "head"));
  const fallback = draw();
  assert.equal(fallback.retained, undefined);
  assert.equal(fallback.lines.length, 6);

  initTheme("dark", false);
  const ready = draw();
  assert.ok(ready.retained);
  assert.notDeepEqual(ready.lines, fallback.lines);
});

test("long Bash words keep the complete source and Pi syntax colors", () => {
  initTheme("dark", false);
  const first = "abc123_".repeat(140), last = "Z".repeat(1400);
  for (const text of [
    `echo 0 ${first}  && echo "${last}"`,
    `  echo ${first}  true ${last} ${"0".repeat(512)} ${first}`,
    `${first} test -f ./path ${last}  `,
    `echo __TOOL_VIEWS_BARE_WORD__ ${first}`,
    `cat <<${first}\n${last}\n${first}`,
  ]) {
    const paint = prepareSource({ text, language: "bash" }, undefined, false, theme);
    assert.deepEqual(paint.lines, highlightCode(text, "bash"));
  }
});

test("result previews agree with full styled output across the gutter, both joins and every window", () => {
  initTheme("dark", false);
  const texts = ["", "\n", "x\ny\n", "/* start\n" + "comment\n".repeat(20) + "end */\nconst last = 42;",
    ["\t한글 e\u0301 👩‍💻".repeat(9), ...Array(22).fill("x"), "wide ".repeat(11)].join("\n"),
    ["first", ...Array(12).fill("two words that wrap"), "", "last"].join("\n")];
  for (const text of texts) {
    const ids = text.split("\n").map((_, i) => i === 7 ? "wide-label" : String(i));
    const part = { kind: "source", path: "file.ts", source: { text, firstLine1: 94, lineIdentifiers: ids } } as const;
    for (const numbered of [true, false]) {
      const paint = prepareSource(part.source, part.path, numbered, theme);
      assert.equal(paint.fallback, false);
      for (const width of new Set([1, Math.max(1, paint.gutter), paint.gutter + 1, paint.gutter + 8, 120])) {
        const full = layoutSource(paint, width, theme);
        for (const mode of ["head", "tail", "head-tail"] as const) {
          for (const limit of [0, 1, 2, 5, ids.length - 1, ids.length, ids.length + 1]) {
            const edges = new PreviewEdges(limit, mode);
            const { lines } = layoutResultSource(part, width, numbered, theme, edges);
            assert.equal(lines.length + edges.skipped, full.length);
            assert.deepEqual(clipRows(lines, limit, mode, full.length), clipRows(full, limit, mode));
          }
        }
      }
    }
  }
});

test("reflow and window changes reuse a complete preparation", () => {
  initTheme("dark", false);
  const text = ["a very long first line".repeat(10), ...Array(126).fill("abcde"), "tail"].join("\n");
  const raw = { text, firstLine1: 1 };
  const gutter = prepareSource(raw, undefined, true, theme).gutter;
  for (const miss of ["narrow", "limit", "window", "full"] as const) {
    let reads = 0;
    const part = { kind: "source", source: { firstLine1: 1, get text() { reads++; return text; } } } as const;
    let cached: ResultSource | undefined;
    function draw(width: number, limit: number | null, mode: "head" | "tail" | "head-tail" = "head-tail") {
      const edges = limit === null ? undefined : new PreviewEdges(limit, mode);
      const result = layoutResultSource(part, width, true, theme, edges, cached);
      const full = sourceLines(raw, undefined, width, true, theme);
      assert.deepEqual(clipRows(result.lines, limit, mode, result.lines.length + (edges?.skipped ?? 0)), clipRows(full, limit, mode));
      cached = result.retained;
      return cached!;
    }

    const initial = draw(120, 12);
    assert.equal(draw(gutter + 5, 7), initial);
    assert.equal(draw(18, 5, "tail"), initial);
    assert.equal(reads, 1);

    if (miss === "narrow") draw(gutter + 4, 12);
    if (miss === "limit") draw(120, 13);
    if (miss === "window") draw(120, 12, "head");
    if (miss === "full") draw(120, null);
    assert.equal(reads, 1);
    draw(110, 3);
    draw(7, null);
    draw(80, 12);
    assert.equal(reads, 1);
  }
});

test("a minified result defers coloring without cutting the visible text or losing full syntax", () => {
  initTheme("dark", false);
  const text = JSON.stringify({ data: "x".repeat(36_000) });
  const part = { kind: "source", path: "data.json", source: { text } } as const;
  const first = layoutResultSource(part, 80, false, theme, new PreviewEdges(12, "head"));
  assert.equal(first.retained?.paint.lines[0], text);
  const full = layoutResultSource(part, 80, false, theme, undefined, first.retained);
  assert.deepEqual(full.retained?.paint.lines, highlightCode(text, "json"));
});

test("a long plain source preview measures only its visible head and can still expand", () => {
  const part = { kind: "source", source: { text: "line\n".repeat(900) + "last" } } as const;
  const first = layoutResultSource(part, 80, false, theme, new PreviewEdges(12, "head"));
  assert.ok(first.retained && first.retained.paint.columns.length < 900);
  const full = layoutResultSource(part, 80, false, theme, undefined, first.retained);
  assert.equal(full.lines.length, 901);
  assert.match(full.lines.at(-1)!, /last/);
});

test("a head preview keeps the full gutter but defers coloring the rest until disclosure", () => {
  initTheme("dark", false);
  const rows = ["/* comment", ...Array.from({ length: 1200 }, (_, i) => "line " + i), "*/", "const tail = 4;"];
  const part = { kind: "source", path: "a.ts", source: { text: rows.join("\n"), firstLine1: 4,
    lineIdentifiers: rows.map((_, i) => i === 500 ? "wide-label" : String(i)) } } as const;
  const full = prepareSource(part.source, part.path, true, theme);
  const edges = new PreviewEdges(12, "head");
  const first = layoutResultSource(part, 80, true, theme, edges);
  assert.ok(first.retained && first.retained.paint.lines.length < rows.length);
  assert.deepEqual(first.lines.slice(0, 12), layoutSource(full, 80, theme).slice(0, 12));
  const resized = layoutResultSource(part, 23, true, theme, new PreviewEdges(12, "head"), first.retained);
  assert.equal(resized.retained, first.retained);
  assert.deepEqual(resized.lines.slice(0, 12), layoutSource(full, 23, theme).slice(0, 12));
  const larger = layoutResultSource(part, 80, true, theme, new PreviewEdges(200, "head"), resized.retained);
  assert.deepEqual(larger.lines.slice(0, 200), layoutSource(full, 80, theme).slice(0, 200));
  for (const mode of ["tail", "head-tail"] as const) {
    const window = new PreviewEdges(6, mode);
    const tail = layoutResultSource(part, 50, true, theme, window, larger.retained);
    assert.deepEqual(clipRows(tail.lines, 6, mode, tail.lines.length + window.skipped), clipRows(layoutSource(full, 50, theme), 6, mode));
  }
  assert.deepEqual(layoutResultSource(part, 50, true, theme, undefined, larger.retained).lines, layoutSource(full, 50, theme));
});

test("a split window and expansion share a complete multiline highlight", () => {
  initTheme("dark", false);
  const text = ["/*", "한글 👩‍💻", "", "\ud800", "*/", ...Array.from({ length: 120 }, (_, i) => `const n${i} = ${i};`), ""].join("\n");
  const raw = { text, firstLine1: 97, lineIdentifiers: text.split("\n").map((_, i) => i === 50 ? "long-label" : String(i)) };
  const expected = prepareSource(raw, "file.ts", true, theme);
  let reads = 0;
  const part = { kind: "source", path: "file.ts", source: { ...raw, get text() { reads++; return text; } } } as const;
  for (const narrowFirst of [true, false]) {
    const edges = new PreviewEdges(2, "head-tail");
    const { retained, lines } = layoutResultSource(part, 120, true, theme, edges);
    assert.ok(retained);
    assert.deepEqual(clipRows(lines, 2, "head-tail", lines.length + edges.skipped),
      clipRows(layoutSource(expected, 120, theme), 2, "head-tail"));

    let current = retained;
    if (narrowFirst) {
      const narrow = new PreviewEdges(2, "tail");
      const width = expected.gutter + 5;
      const result = layoutResultSource(part, width, true, theme, narrow, current);
      assert.deepEqual(clipRows(result.lines, 2, "tail", result.lines.length + narrow.skipped),
        clipRows(layoutSource(expected, width, theme), 2, "tail"));
      current = result.retained!;
    }
    const expanded = layoutResultSource(part, 60, true, theme, undefined, current);
    assert.deepEqual(expanded.lines, layoutSource(expected, 60, theme));
    assert.equal(reads, narrowFirst ? 1 : 2);
  }
});

test("source reflow matches fresh output across wrapping and line-number thresholds", () => {
  const theme = { fg: (_role: string, value: string) => value } as Theme;
  const source = { text: "한글\ne\u0301\t", firstLine1: 9 };
  const cache = new SourcePaintCache();
  const paint = (width: number) => cache.paint("source", source, undefined, width, true, theme);
  const wide = paint(80);
  assert.strictEqual(paint(8), wide, "three gutter cells and five content cells");
  for (const width of [7, 5, 3, 2, 4, 8, 40]) {
    assert.deepEqual(paint(width), sourceLines(source, undefined, width, true, theme));
  }

  const empty = { text: "", firstLine1: 10 };
  cache.paint("source", empty, undefined, 3, true, theme);
  assert.deepEqual(cache.paint("source", empty, undefined, 4, true, theme), sourceLines(empty, undefined, 4, true, theme));
});

test("source and arguments reuse separate preparations across wrapping, but not changed inputs", t => {
  initTheme("light", false);
  const theme = { fg: (_role: string, value: string) => value } as Theme;
  const prepare = t.mock.fn(prepareSource);
  const cache = new SourcePaintCache(prepare);
  const source = { text: "const value = 1;", language: "javascript", firstLine1: 1 };
  const initial = cache.paint("source", source, "a.js", 80, true, theme);
  assert.equal(cache.paint("source", { ...source }, "a.js", 80, true, theme), initial);
  const args = cache.paint("arguments", source, undefined, 80, false, theme);
  assert.ok(cache.paint("source", source, "a.js", 8, true, theme).length > initial.length);
  assert.equal(cache.paint("arguments", { ...source }, undefined, 80, false, theme), args);
  assert.deepEqual(cache.paint("source", source, "a.js", 80, true, theme), initial);
  assert.equal(prepare.mock.callCount(), 2);

  source.text = "const value = 2;";
  cache.paint("source", source, "a.js", 80, true, theme);
  source.language = "typescript";
  cache.paint("source", source, "a.js", 80, true, theme);
  source.firstLine1 = 7;
  cache.paint("source", source, "a.js", 80, true, theme);
  cache.paint("source", source, "b.ts", 80, true, theme);
  cache.paint("source", source, "b.ts", 80, false, theme);
  assert.equal(prepare.mock.callCount(), 7);
  cache.clear();
  cache.paint("source", source, "b.ts", 80, false, theme);
  cache.paint("arguments", source, undefined, 80, false, theme);
  assert.equal(prepare.mock.callCount(), 9);
});

test("effective palette, color mode and gutter changes invalidate a stable theme facade", t => {
  let colors: Readonly<{ revision: number }> = Object.freeze({ revision: 1 });
  let mode: ReturnType<Theme["getColorMode"]> = "truecolor";
  let gutter = "dim:";
  const theme = { get colors() { return colors; }, getColorMode: () => mode,
    fg: (_role: string, value: string) => gutter + value } as unknown as Theme;
  const prepare = t.mock.fn(prepareSource);
  const cache = new SourcePaintCache(prepare);
  const source = { text: "source" };
  const draw = () => cache.paint("source", source, undefined, 80, true, theme);
  draw(); draw();
  assert.equal(prepare.mock.callCount(), 1);
  colors = Object.freeze({ revision: 2 });
  draw();
  mode = "256color";
  draw();
  gutter = "new dim:";
  draw();
  assert.equal(prepare.mock.callCount(), 4);
  assert.equal(cache.observeTheme(theme), false);
});

test("failed paints do not publish entries and unreadable theme metadata disables reuse only", () => {
  const theme = { fg: (_role: string, value: string) => value } as Theme;
  let attempts = 0;
  const cache = new SourcePaintCache((source, path, numbered, theme) => {
    if (++attempts === 1) throw new Error("paint failed");
    const prepared = prepareSource(source, path, numbered, theme);
    return { ...prepared, fallback: attempts === 2 };
  });
  const draw = () => cache.paint("source", { text: "source" }, undefined, 80, true, theme);
  assert.throws(draw, Error);
  const expected = sourceLines({ text: "source" }, undefined, 80, true, theme);
  assert.deepEqual(draw(), expected);
  assert.deepEqual(draw(), expected);
  draw();
  assert.equal(attempts, 3, "retry a plain fallback, then reuse the successful preparation");
  const opaque = { get colors() { throw new Error("unavailable metadata"); }, fg: theme.fg } as unknown as Theme;
  cache.paint("source", { text: "source" }, undefined, 80, true, opaque);
  cache.paint("source", { text: "source" }, undefined, 80, true, opaque);
  assert.equal(attempts, 5);
});
