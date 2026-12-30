import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

const root = process.argv[2];
if (!root) throw new Error("Supply one isolated native case directory.");
const read = file => JSON.parse(readFileSync(join(root, file), "utf8"));
const fixture = read("case.json");
const events = readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
const plain = text => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
const paints = replay => events.filter(event => event.event === "paint" && event.replay === replay);
const paintText = row => plain(row.lines.join("\n"));
const lastPaints = (rows, id, phase) => {
  const views = new Map();
  for (const row of rows) if (row.id === id && row.phase === phase) views.set(row.serial, row);
  return views;
};
const latest = (rows, id, phase) => [...lastPaints(rows, id, phase).values()].map(paintText);
const body = text => text.replace(/^─+$/gm, "").replace(/\s+/g, "");
const textOf = message => message.content.filter(part => part.type === "text").map(part => part.text).join("\n");

for (const phase of ["live", "replay"]) {
  const driver = read(`${phase}-driver.json`);
  assert.equal(driver.exit, 0);
  assert.equal(driver.failure, null);
  assert.equal(driver.stage, 30);
}
assert.equal(events.filter(event => event.replay && ["provider", "execute", "execution-start"].includes(event.event)).length, 0);

if (fixture.scenario === "normal") {
  assert.equal(read("live-driver.json").preapprovalSiblingPreview, true);
  assert.match(readFileSync(join(root, "workspace/source.ts"), "utf8"), /^const value = 3;/);
  assert.ok(!readFileSync(join(root, "workspace/source.ts"), "utf8").includes("UNAPPLIED_REQUEST"));
  const saved = readFileSync(join(root, "sessions/native.jsonl"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line).message).filter(message => message?.role === "toolResult");
  const checks = {
    "edit-success"(call, result) {
      assert.match(call, /^✓\s+edit\b.*[ /]source\.ts\b/m);
      assert.doesNotMatch(call, /RAW_MARKER/);
      assert.match(call, /\+\s+const value = \d; \/\/ SAFE_MARKER/);
      assert.equal(body(result), "");
    },
    "edit-failure"(call) {
      assert.match(call, /^×\s+edit\b.*[ /]source\.ts\b/m);
      assert.match(call, /-\s+missing text/);
      assert.match(call, /\+\s+UNAPPLIED_REQUEST SAFE_MARKER/);
      assert.doesNotMatch(call, /RAW_MARKER/);
    },
    patch(call, result) {
      assert.match(call, /reported\.ts/);
      assert.match(call, /\+\s+456_REPORTED/);
      assert.equal((call + result).split("456_REPORTED").length - 1, 1);
      assert.doesNotMatch(call + result, /123_SAFE_MARKER|RAW_MARKER/);
      assert.match(result, /synthetic reported patch/);
    },
    echo(call, result) {
      assert.match(call, /SAFE_MARKER/);
      assert.doesNotMatch(call, /RAW_MARKER/);
      assert.match(result, /FINAL_RESULT SAFE_MARKER/);
      assert.doesNotMatch(result, /EARLY_RESULT/);
    },
    code(call, result) {
      assert.match(call, /^✓\s+fixture_code\b/m);
      assert.doesNotMatch(call, /first\(\);|second\(\);|RAW_MARKER/);
      assert.match(call, /^\[.+\]\s*$/m);
      assert.deepEqual(result.match(/output \d+/g), ["output 0", "output 1", "output 2", "output 3", "output 4"]);
      assert.equal(result.split("\n").filter(line => /^─+$/.test(line)).length, 1);
    },
    read(call, result, paint) {
      assert.match(call, /read-source\.ts/);
      assert.match(result, /1 const value = \d;/);
      if (fixture.theme) assert.ok(paint.lines.some(line => line.includes(`${paint.keyword}const`)));
    },
  };
  for (const [id, check] of Object.entries(checks)) {
    const failure = id === "edit-failure";
    const ends = events.filter(event => event.event === "execution-end" && !event.replay && event.id === id);
    assert.deepEqual(ends.map(event => event.error), [failure, failure], `${id} execution`);
    const stored = saved.filter(message => message.toolCallId === id);
    assert.deepEqual(stored.map(message => message.isError), [failure, failure], `${id} session`);
    for (const message of stored) assert.ok(textOf(message).trim(), id);
    for (const replay of [false, true]) {
      const rows = paints(replay);
      const calls = lastPaints(rows, id, "call");
      const results = lastPaints(rows, id, "result");
      const label = `${replay ? "replay" : "live"} ${id}`;
      assert.equal(calls.size, 2, `${label} calls`);
      assert.deepEqual(new Set(results.keys()), new Set(calls.keys()), `${label} result cards`);
      for (const [serial, call] of calls) {
        const result = results.get(serial);
        check(paintText(call), paintText(result), result);
      }
      if (id === "edit-success") {
        const edits = [...calls.values()].map(row => paintText(row).match(/[+-]\s+const value = \d;/g));
        assert.deepEqual(edits.sort(), [["- const value = 1;", "+ const value = 2;"], ["- const value = 2;", "+ const value = 3;"]], label);
      } else if (failure) {
        const displayed = [...results.values()].map(row => body(paintText(row)));
        assert.deepEqual(displayed.sort(), stored.map(message => body(textOf(message))).sort(), label);
      }
    }
  }
  const native = events.filter(event => event.event === "native-call");
  assert.ok(native.length >= 2);
  for (const event of native) {
    assert.deepEqual(event.args, event.contextArgs);
    assert.ok(JSON.stringify(event.args).includes("SAFE_MARKER"));
    assert.ok(!JSON.stringify(event.args).includes("RAW_MARKER"));
  }
  const settings = read("workspace/.pi/tool-views.json");
  assert.equal(settings.titleMode, "tool");
  assert.equal(settings.diffMode, "split");
} else if (["control", "cross", "dupe"].includes(fixture.scenario)) {
  const duplicate = fixture.scenario === "dupe";
  const id = duplicate ? "same" : fixture.scenario === "cross" ? "p/1" : "direct";
  const results = readFileSync(join(root, "sessions/native.jsonl"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line).message).filter(message => message?.role === "toolResult");
  const stored = results.filter(message => message.toolCallId === id).map(message => message.content[0].text);
  assert.deepEqual(stored.sort(), duplicate ? ["DIRECT_ONLY", "OTHER_ONLY"] : ["DIRECT_ONLY"]);
  if (!duplicate) {
    const parent = results.find(message => message.toolCallId === "p");
    assert.equal(parent.content[0].text, "PARENT_ONLY");
    assert.equal(parent.nestedCalls.calls[0].id, "p/1");
    assert.ok(events.some(event => event.event === "execution-update" && event.id === "p/1" && event.parent === "p"));
  }

  for (const replay of [false, true]) {
    const phase = replay ? "replay" : "live";
    const rows = paints(replay).filter(row => row.name === "sample_leaf");
    assert.ok(rows.some(row => row.id === id && row.phase === "call"));
    const trace = rows.map(row => plain(row.lines.join(" "))).join("\n");
    const call = latest(rows, id, "call").join(" ");
    const result = latest(rows, id, "result").join(" ");
    const terminal = stripVTControlCharacters(readFileSync(join(root, `${phase}.pty`), "utf8")).replace(/\s+/g, " ");
    assert.doesNotMatch(trace, /FOREIGN_|nested|PARENT_ONLY/);
    assert.doesNotMatch(terminal, /FOREIGN_/);

    // PiG may paint its own transcript before invoking any extension renderer.
    const menu = terminal.indexOf("Inspect tool");
    assert.notEqual(menu, -1);
    const inspection = terminal.slice(menu);
    if (duplicate) {
      assert.doesNotMatch(trace + inspection, /DIRECT_ONLY|OTHER_ONLY/);
      if (fixture.host === "pig") {
        assert.equal((call + result).trim(), "");
        assert.match(inspection, /No tool cards are available/);
      } else {
        assert.match(call, /"kind":\s*"other"/);
        if (replay) assert.match(call, /"kind":\s*"direct"/);
        assert.match(inspection, /sample_leaf · arguments [^{]*\{\s*"kind":\s*"other"/);
        assert.match(inspection, /sample_leaf · result [^↑]*No result has been supplied/);
      }
    } else if (fixture.host === "pig" && !replay && fixture.scenario === "cross") {
      assert.equal((call + result).trim(), "");
      assert.doesNotMatch(inspection, /DIRECT_ONLY/);
      assert.match(inspection, /sample_orch · arguments [^{]*\{\s*"kind":\s*"parent"/);
      assert.match(inspection, /sample_orch · result [^↑]*PARENT_ONLY/);
    } else {
      assert.match(call, /"kind":\s*"direct"/);
      assert.match(result, /DIRECT_ONLY/);
      assert.match(inspection, /sample_leaf · arguments [^{]*\{\s*"kind":\s*"direct"/);
      assert.match(inspection, /sample_leaf · result [^↑]*DIRECT_ONLY/);
    }
  }
} else if (fixture.scenario === "image") {
  for (const replay of [false, true]) {
    const rows = paints(replay);
    const call = latest(rows, "image", "call");
    const result = latest(rows, "image", "result");
    assert.equal(call.length, 1);
    assert.equal(result.length, 1);
    assert.equal(call[0].split("\n").filter(line => /^─+$/.test(line)).length, 1);
    assert.equal(result[0].split("\n").filter(line => /^─+$/.test(line)).length, 0);
    assert.ok(result[0].includes("caption 0") && !result[0].includes("caption 20"));
    assert.equal(result[0].split("\n").length, 7);
    assert.ok(readFileSync(join(root, replay ? "replay.pty" : "live.pty"), "utf8").includes("\x1b_G"));
    if (fixture.inspect) {
      assert.equal(read(`${replay ? "replay" : "live"}-driver.json`).inspected, true);
      assert.ok(readFileSync(join(root, replay ? "replay.pty" : "live.pty"), "utf8").includes("caption 23"));
    }
  }
  const entries = readFileSync(join(root, "sessions/native.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const images = entries.filter(entry => entry.message?.role === "toolResult").flatMap(entry => entry.message.content).filter(part => part.type === "image");
  assert.equal(images.length, 1);
  assert.equal(images[0].mimeType, "image/png");
} else {
  assert.ok(["length", "abort"].includes(fixture.scenario));
  assert.equal(readFileSync(join(root, "workspace/source.ts"), "utf8"), "const value = 1;\n");
  const sessions = readFileSync(join(root, "sessions/native.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const reason = fixture.scenario === "length" ? "length" : "aborted";
  assert.ok(sessions.some(({ message }) => message?.role === "assistant" && message.stopReason === reason
    && message.content.some(part => part.type === "toolCall" && part.id === "unfinished" && part.name === "edit")));
  for (const { message } of sessions) {
    if (message?.role === "toolResult" && message.toolCallId === "unfinished") assert.equal(message.isError, true);
  }
  for (const replay of [false, true]) {
    const rows = paints(replay);
    const calls = latest(rows, "unfinished", "call");
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^[•×!]\s+\S/m);
    for (const row of rows) if (row.id === "unfinished") {
      assert.doesNotMatch(paintText(row), /^[ \t]*✓|[+-][ \t]+(?:const value = 1;|TRUNCATED_REQUEST)/m);
    }
  }
}
console.log(JSON.stringify({ host: fixture.host, scenario: fixture.scenario, assertions: "passed" }));
