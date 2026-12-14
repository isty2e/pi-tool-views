import assert from "node:assert/strict";
import test from "node:test";
import { captureSample, compatibleSample, type SampledResult, Samples, suppliedResult } from "../../src/host/result.ts";

test("uninterpretable metadata does not erase supplied text or native images", () => {
  const content = [{ type: "text", text: "actual body" }, { type: "image", data: "pixel", mimeType: "image/png" }];
  const result = suppliedResult({ content, details: new Error("non-JSON metadata"), structuredContent: { marker: "stored" } }, false);
  assert.deepEqual(result.content, [{ kind: "text", text: "actual body" }, { kind: "image", data: "pixel", mimeType: "image/png" }]);
  assert.equal(result.details, undefined);
  assert.deepEqual(result.structuredContent, { marker: "stored" });
});

test("unavailable content preserves its slot and neighboring data without invoking getters", () => {
  let getters = 0;
  const inaccessible = Object.defineProperty({}, "value", { enumerable: true, get() { getters++; return "never"; } });
  const result = suppliedResult({ content: [{ type: "text", text: "first" }, inaccessible, { type: "text", text: "third" }] }, false);
  assert.deepEqual(result.content, [{ kind: "text", text: "first" }, { kind: "unavailable" }, { kind: "text", text: "third" }]);
  assert.equal(getters, 0);
});

test("a copy compares the renderer projection, not JSON key order or event-only metadata", () => {
  const samples = new Samples();
  const content = [{ type: "text", text: "unchanged" }];
  const value = { content, details: { count: 1, flags: { valid: true, path: "file" } } };
  const event = samples.observe({ ...value, structuredContent: { event: true } }, false, false, 0)!;
  const copy = samples.observe({ content: [{ text: "unchanged", type: "text" }],
    details: { flags: { path: "file", valid: true }, count: 1 } }, false, false)!;
  assert.notEqual(event.identity, copy.identity);
  assert.equal(compatibleSample(event, copy), true);

  event.identity.event = Symbol();
  const later = samples.observe({ content, details: { count: 2 } }, false, false)!;
  assert.equal(later.identity.event, event.identity.event);
  assert.equal(compatibleSample(event, later), false);
  const unreadable = samples.observe({ content, get details() { throw new Error("not data"); } }, false, false)!;
  assert.equal(compatibleSample(unreadable, samples.observe({ content }, false, false)!), false);
});

test("redelivery compares all sampled fields, including those missing from the display projection", () => {
  const samples = new Samples();
  const text = { type: "text", text: "hello" };
  const image = { type: "image", data: "pixel", mimeType: "image/png" };
  const original = { content: [text, image], details: { count: 1 } };

  function receive(value: unknown, prior?: SampledResult): SampledResult {
    const result = suppliedResult(value, false);
    return { result, sample: samples.identify(captureSample(value, false, false, undefined, result, prior))! };
  }

  const first = receive(original);
  assert.ok(compatibleSample(first.sample, receive(structuredClone(original), first).sample));
  for (const changed of [
    { ...original, content: [{ ...text, extra: 1 }, image] },
    { ...original, content: [text, { ...image, data: "other" }] },
    { ...original, details: { count: 2 } },
  ]) {
    const next = receive(changed, first);
    assert.ok(!compatibleSample(first.sample, next.sample));
    assert.ok(compatibleSample(first.sample, receive(original, next).sample));
  }
});

test("reloading preserves old partial copies and separates known terminal durations", () => {
  const samples = new Samples();
  const prior = Symbol(), next = Symbol();
  const body = (text: string) => ({ content: [{ type: "text", text }] });
  for (let i = 0; i < 1000; i++) {
    samples.record("id", samples.observe(body(String(i)), true, false)!, Symbol(), prior);
  }
  samples.record("id", samples.observe(body("0"), false, false, 0)!, Symbol(), prior);
  const resumed = new Samples(samples.history);
  const rival = (partial: boolean, ms?: number) => resumed.competing("id",
    resumed.observe(body("0"), partial, false, ms)!, next);

  assert.ok(rival(true));
  assert.ok(rival(true, 10));
  assert.ok(rival(false));
  assert.ok(rival(false, 0));
  assert.ok(!rival(false, 10));
  assert.ok(!resumed.competing("id", resumed.observe(body("0"), true, false)!, prior));
  assert.ok(!resumed.competing("another", resumed.observe(body("0"), true, false)!, next));

  resumed.record("id", resumed.observe(body("0"), false, false, 10)!, Symbol(), next);
  assert.ok(!rival(false, 10));
  resumed.record("id", resumed.observe(body("0"), false, false)!, Symbol(), prior);
  assert.ok(rival(false, 10));
  resumed.record("id", resumed.observe(body("0"), true, false)!, Symbol(), next);
  assert.ok(rival(true));
});
