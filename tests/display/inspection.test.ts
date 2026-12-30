import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { InspectionMenu } from "../../src/display/inspection.ts";
import type { InspectionView } from "../../src/display/inspection.ts";

const theme = { bold: (text: string) => text } as Theme;

test("keyboard inspection selects the actual item and reads every view without a card mouse handler", () => {
  const reads: number[] = [];
  const summaries = ["read one.ts", "read two.ts"];
  let closed = false;
  const menu = new InspectionMenu([0, 1].map(item => ({
    name: "same-name",
    inspectionSummary: () => summaries[item]!,
    inspectionLines(view: InspectionView) { reads.push(item); return [`${item}:${view}`]; },
  })), theme, () => {}, () => { closed = true; }, () => 24);
  assert.match(menu.render(80).join("\n"), /2\. read two\.ts/);
  menu.handleInput("\x1b[B");
  summaries[1] = "read one.ts";
  assert.match(menu.render(80).join("\n"), /› 2\. read one\.ts/);

  menu.handleInput("\r");
  const detail = menu.render(80);
  assert.match(detail[0]!, /Inspect 2\. same-name · arguments/);
  assert.ok(detail.includes("1:arguments"));
  menu.handleInput("\x1b[C");
  assert.ok(menu.render(80).includes("1:source"));
  menu.handleInput("\x1b[C");
  assert.ok(menu.render(80).includes("1:result"));
  assert.deepEqual(reads, [1, 1, 1]);
  menu.handleInput("\x1b");
  assert.equal(closed, false);
  menu.handleInput("\x1b");
  assert.equal(closed, true);
});

test("the list asks only visible cards for summaries and fits one terminal line per entry", () => {
  const shown = new Set<number>();
  const menu = new InspectionMenu([0, 1, 2].map(item => ({
    name: "read",
    inspectionSummary() { shown.add(item); return `file${item}\n긴 파일 이름입니다`; },
    inspectionLines: () => assert.fail("opening the list must not read details"),
  })), theme, () => {}, () => {}, () => 8);

  const lines = menu.render(15);
  assert.match(lines[1]!, /1\. file0/);
  assert.ok(lines.every(line => !line.includes("\n") && visibleWidth(line) <= 15));
  assert.deepEqual(shown, new Set([0]));
  menu.handleInput("\x1b[A");
  assert.match(menu.render(15)[1]!, /3\. file2/);
  assert.deepEqual(shown, new Set([0, 2]));
});

test("scroll keys before a redraw use the new detail view and stop at each edge in order", () => {
  const menu = new InspectionMenu([{
    name: "read",
    inspectionSummary: () => "read",
    inspectionLines: view => view === "result" ? ["first", "second"] : ["short"],
  }], theme, () => {}, () => {}, () => 6);
  const left = "\x1b[D", down = "\x1b[B", up = "\x1b[A";

  menu.handleInput("\r");
  assert.deepEqual(menu.render(80), ["short"]);

  menu.handleInput(left);
  menu.handleInput(down);
  assert.deepEqual(menu.render(80), ["second"]);

  menu.handleInput(down);
  menu.handleInput(up);
  assert.deepEqual(menu.render(80), ["first"]);
});

test("small-screen inspection scrolls to the final supplied row and handles an empty runtime", () => {
  const menu = new InspectionMenu([{ name: "output", inspectionSummary: () => "output",
    inspectionLines: () => Array.from({ length: 40 }, (_, index) => `line ${index}`),
  }], theme, () => {}, () => {}, () => 8);
  menu.handleInput("\r");
  assert.equal(menu.render(40).length, 3);
  for (let index = 0; index < 45; index++) { menu.handleInput("\x1b[B"); menu.render(40); }
  assert.ok(menu.render(40).includes("line 39"));
  assert.ok(!menu.render(40).includes("line 0"));
  const empty = new InspectionMenu([], theme, () => {}, () => {}, () => 6);
  empty.handleInput("\r");
  assert.equal(empty.render(40).length, 1);
  assert.ok(empty.render(80)[0]?.includes("No tool cards"));
});

test("pages and jumps use current bounds without reading skipped cards or views", () => {
  let height = 24, reads = 0;
  const shown: number[] = [];
  const body = Array.from({ length: 1000 }, (_, i) => String(i));
  const menu = new InspectionMenu(body.map((name, i) => ({
    name,
    inspectionSummary() { shown.push(i); return name; },
    inspectionLines(view: InspectionView) { reads++; return view === "result" ? body : ["other"]; },
  })), theme, () => {}, () => {}, () => height);
  const home = "\x1b[H", end = "\x1b[F", left = "\x1b[D";
  function press(...keys: string[]) { for (const key of keys) menu.handleInput(key); }
  press(" ", "\x1b[6~");
  assert.ok(menu.render(80).includes("› 35. 34"));
  assert.equal(shown.length, 17);
  press(end, " ", "\x1b[5~");
  height = 10;
  assert.ok(menu.render(80).includes("› 997. 996"));
  press(home, "b", " ", "\r", left, end, " ", "b");
  height = 24;
  const detail = menu.render(80);
  assert.match(detail[0]!, /Inspect 4\./);
  assert.deepEqual(detail.slice(1, -1), body.slice(966, 983));
  assert.equal(reads, 1);
  press(home, "b", " ");
  assert.equal(menu.render(80)[1], "17");
  press(end, left, left, left);
  assert.equal(menu.render(80)[1], "0");
});
