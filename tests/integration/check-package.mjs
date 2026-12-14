import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createEventBus, discoverAndLoadExtensions, keyHint, keyText } from "@earendil-works/pi-coding-agent";

const root = mkdtempSync(join(tmpdir(), "tool-views-release-"));
try {
  const deps = join(root, "node_modules");
  const pkg = join(deps, "pi-tool-views");
  mkdirSync(pkg, { recursive: true });
  execFileSync("tar", ["-xzf", process.argv[2], "--strip-components=1", "-C", pkg]);
  symlinkSync(resolve("node_modules/diff"), join(deps, "diff"), "junction");

  const { version } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
  const src = join(pkg, "src");
  const modules = readdirSync(src, { recursive: true }).filter(path => !path.endsWith(".d.ts"));
  for (const path of modules) {
    if (path === "index.ts" || path === "composition.ts" || !/\.[jt]s$/.test(path)) continue;
    assert.ok(path.startsWith(`v${version}${sep}`) && path.endsWith(".js"),
      `Expected compiled code at a release-specific path for /reload: ${path}`);
  }

  const consumer = join(root, "consumer.ts");
  writeFileSync(consumer, `
    import { getToolViewParts } from "pi-tool-views/src/composition.ts";
    export default function (pi) { pi.events.emit("composition", getToolViewParts); }
  `);
  const events = createEventBus();
  let getToolViewParts;
  events.on("composition", lookup => { getToolViewParts = lookup; });
  const { extensions, errors } = await discoverAndLoadExtensions([pkg, consumer], root, root, events);
  assert.deepEqual(errors, []);

  const [resolveRenderer] = extensions.flatMap(extension => extension.toolRenderers ?? []);
  const renderer = resolveRenderer("example", () => undefined);
  const theme = { fg: (_, text) => text, bg: (_, text) => text, bold: text => text };
  const args = {};
  const call = renderer.renderCall(args, theme, {
    args, state: {}, toolCallId: "probe", cwd: root, argsComplete: true, executionStarted: true,
    isPartial: false, isError: false, expanded: true, showImages: false, outputPad: 1, keyText, keyHint, invalidate() {},
  });

  const parts = getToolViewParts(call);
  assert.ok(parts.admitNested({
    identity: "example/1", arguments: args, complete: true,
    result: { content: [{ kind: "text", text: "packed result" }], isError: false },
  }));
  assert.match(parts.result.render(80).join("\n"), /packed result/);
} finally {
  rmSync(root, { recursive: true, force: true });
}
