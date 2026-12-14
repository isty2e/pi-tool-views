import { appendFileSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const root = process.env.PTV_TEST_ROOT;
if (!root) throw new Error("PTV_TEST_ROOT is required for the isolated attribution fixture.");
const replay = process.env.PTV_TEST_REPLAY === "1";

const log = (event, data = {}) => appendFileSync(`${root}/events.jsonl`, JSON.stringify({ event, replay, pid: process.pid, ...data }) + "\n");
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const text = value => ({ content: [{ type: "text", text: value }] });
const parameters = { type: "object", required: ["kind"], properties: { kind: { type: "string" } } };

export default function attributionFixture(pi) {
  const scenario = process.env.PTV_TEST_SCENARIO;
  if (!["control", "cross", "dupe"].includes(scenario)) throw new Error("Select control, cross or dupe.");
  const calls = scenario === "dupe"
    ? [["same", "sample_leaf", "other"], ["same", "sample_leaf", "direct"]]
    : [["p", "sample_orch", "parent"], [scenario === "cross" ? "p/1" : "direct", "sample_leaf", "direct"]];

  pi.registerTool({ name: "sample_orch", label: "Parent", description: "Offline parent.", parameters,
    async execute(id, args, signal, _onUpdate, ctx) {
      log("execute", { id, kind: args.kind });
      const child = await ctx.executeTool("sample_leaf", { kind: "nested" }, { signal });
      if (child.isError) throw new Error("Nested fixture failed.");
      return text("PARENT_ONLY");
    },
  });
  pi.registerTool({ name: "sample_leaf", label: "Leaf", description: "Offline leaf.", parameters,
    async execute(id, args, _signal, onUpdate) {
      log("execute", { id, kind: args.kind });
      if (args.kind === "nested") {
        onUpdate?.(text("FOREIGN_PARTIAL"));
        await wait(110);
        return text("FOREIGN_FINAL");
      }

      await wait(args.kind === "other" ? 100 : 350);
      return text(args.kind === "other" ? "OTHER_ONLY" : "DIRECT_ONLY");
    },
  });
  for (const type of ["message_start", "message_end"]) {
    pi.on(type, ({ message }) => log(type, { role: message.role, id: message.toolCallId }));
  }
  pi.on("turn_end", event => log("turn-end", { results: event.toolResultEntryIds?.length }));
  pi.on("tool_execution_start", event => log("execution-start", { id: event.toolCallId, parent: event.parentToolCallId }));
  pi.on("tool_execution_end", event => log("execution-end", { id: event.toolCallId, parent: event.parentToolCallId }));
  pi.on("tool_execution_update", event => log("execution-update", { id: event.toolCallId, parent: event.parentToolCallId }));
  pi.on("session_start", () => { pi.setActiveTools(["sample_orch", "sample_leaf"]); log("session-start"); });
  pi.on("agent_end", () => log("agent-end"));

  let sent = false;
  pi.registerProvider("tool-views-fixture", { api: "tool-views-fixture", baseUrl: "http://127.0.0.1:9", apiKey: "synthetic-unused",
    models: [{ id: "fixture", name: "Offline fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 1024 }],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const message = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: sent ? "stop" : "toolUse",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      log("provider");
      stream.push({ type: "start", partial: message });
      if (!sent) {
        sent = true;
        for (const [id, name, kind] of calls) {
          const contentIndex = message.content.length;
          const call = { type: "toolCall", id, name, arguments: { kind } };
          message.content.push(call);
          stream.push({ type: "toolcall_start", contentIndex, partial: message });
          stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: message });
        }
      } else message.content.push({ type: "text", text: "DONE" });
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
      return stream;
    },
  });
}
