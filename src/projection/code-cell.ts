import { isDeepStrictEqual } from "node:util";
import { shellCallOnly } from "../presentation.ts";
import type { EffectiveDeclaration, FamilyProjection, Json, JsonObject, OutputReceipt, RequestView, ResultView, SuppliedToolResult } from "../presentation.ts";
import { activeControls, scalar, type Control } from "./control-options.ts";
import { scopedShellFailure } from "./result.ts";
import { actionArguments, hasType, object, schemaProperty, type Schema } from "./schema.ts";

interface RecordedCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Json | undefined;
  readonly omittedBytes?: number;
  readonly declaration: EffectiveDeclaration | undefined;
  readonly settled: boolean;
  readonly isError?: boolean;
}

export type ActivityOutcome = Pick<ResultView, "process" | "reportedFailure" | "outputReceipt" | "termination">;

interface Activity {
  readonly request: RequestView;
  readonly outcome: ActivityOutcome | undefined;
}

export interface CellView {
  readonly continuation: boolean;
  readonly fallbackDetails: Json | undefined;
  readonly outcome: OutputReceipt | "stop-requested" | "terminated" | "failed" | undefined;
  readonly yielded: boolean;
  readonly activity: ReadonlyMap<RecordedCall, Activity>;
  readonly incomplete: boolean;
}

function cellOutput(details: JsonObject, result: SuppliedToolResult): OutputReceipt | undefined {
  const { statusPrefix, nestedFailureSummary, status } = details;
  if (details.opaqueOutputs !== undefined || details.deliveryPending !== undefined || details.notification !== undefined) return undefined;
  if (typeof statusPrefix !== "boolean" || (nestedFailureSummary !== undefined && nestedFailureSummary !== true)) return undefined;
  if (status === "yielded" && !statusPrefix) return undefined;
  const prefix = Number(statusPrefix) + Number(nestedFailureSummary === true);
  const { content } = result;
  if (content.length < prefix || content.slice(0, prefix).some(item => item.kind !== "text" || !item.text)) return undefined;
  const blocks = content.slice(prefix);
  if (blocks.some(item => item.kind !== "text" && item.kind !== "image")) return undefined;
  const received = blocks.some(item => item.kind === "image" || (item.kind === "text" && item.text.length > 0));
  if (status === "result" && statusPrefix && (received || nestedFailureSummary)) return undefined;
  return received ? "received" : prefix ? "empty" : undefined;
}

// Traces accumulate across waits. Only the parent's own recorded calls establish membership.
function activityTraces(value: Json | undefined): Map<string, JsonObject | undefined> {
  const traces = new Map<string, JsonObject | undefined>();
  if (!Array.isArray(value)) return traces;
  for (const raw of value) {
    const trace = object(raw);
    const ids = trace?.nativeCallIds;
    if (!Array.isArray(ids)) continue;
    for (const id of ids) {
      if (typeof id === "string") traces.set(id, ids.length === 1 && !traces.has(id) ? trace : undefined);
    }
  }
  return traces;
}

interface MatchedTrace {
  readonly input: Json | undefined;
  readonly partial: boolean;
  readonly result: SuppliedToolResult | undefined;
}

function matchedTrace(child: RecordedCall, trace: JsonObject | undefined): MatchedTrace | undefined {
  if (!child.settled || trace?.status !== "done" || trace.name !== child.name
      || (trace.preview !== undefined && typeof trace.preview !== "boolean") || trace.error !== undefined) return undefined;
  const input = trace.input;
  if (input !== undefined && (child.arguments !== undefined ? !isDeepStrictEqual(input, child.arguments)
      : child.omittedBytes !== Buffer.byteLength(JSON.stringify(input)))) return undefined;

  // A truncated object can lose a trailing session ID. Even its surviving diagnostics may be foreign.
  const delivery = object(trace.result);
  const detailsLost = object(delivery?.details)?.trace_truncated === true;
  const structuredLost = object(delivery?.structuredContent)?.trace_truncated === true;
  const partial = trace.preview === true || detailsLost || structuredLost;
  const details = detailsLost ? undefined : delivery?.details;
  const structuredContent = structuredLost ? undefined : delivery?.structuredContent;
  const failed = child.isError === true;
  const agrees = failed ? delivery?.isError === true : delivery?.isError === undefined || delivery.isError === false;
  const result = agrees && (details !== undefined || structuredContent !== undefined) ? {
    content: [], isError: failed,
    ...(details !== undefined ? { details } : {}),
    ...(structuredContent !== undefined ? { structuredContent } : {}),
  } : undefined;
  return { input, partial, result };
}

function childOutcome(request: RequestView, projection: FamilyProjection, trace: MatchedTrace): ActivityOutcome | undefined {
  const { result } = trace;
  if (!result) return undefined;
  if (!shellCallOnly(request) && request.kind !== "shell.launch" && request.kind !== "session.poll" && request.kind !== "session.send"
      && request.kind !== "session.terminate" && request.kind !== "session.unknown") return undefined;
  if (trace.partial || request.kind === "session.unknown") {
    const target = "sessionId" in request ? request.sessionId : undefined;
    return !result.isError && target !== null && scopedShellFailure(result, target) ? { reportedFailure: true } : undefined;
  }

  const { process, reportedFailure, outputReceipt, termination } = projection.result(result, request);
  if (result.isError) {
    if (process?.state !== "exited" || process.exitCode === 0 || (process.exitCode === undefined && !process.signal)) return undefined;
    return { process };
  }

  if (!process && !reportedFailure && !outputReceipt && !termination) return undefined;
  return { ...(process && { process }), ...(reportedFailure && { reportedFailure }),
    ...(outputReceipt && { outputReceipt }), ...(termination && { termination }) };
}

interface CellCall {
  readonly declaration: EffectiveDeclaration | undefined;
  readonly request: RequestView;
  readonly input: Json | undefined;
  readonly partial: boolean;
  readonly name?: string;
}

type CellRole = { kind: "program" } | { kind: "continuation" | "stop" | "uncertain"; id: string };

const controls = new Map<string, Control>([
  ["cell_id", "string"], ["terminate", "boolean"], ["yield_time_ms", "number"], ["max_tokens", "number"],
]);

export function declaresContinuation(schema: Schema, name: string | undefined, observed = false): boolean {
  if (schema.type !== undefined && schema.type !== "object") return false;
  const target = schemaProperty(schema, "cell_id");
  if (!hasType(target, "string") && !scalar(target, "string")) return false;
  return observed || name === "wait" || scalar(schemaProperty(schema, "terminate"), "boolean")
    || scalar(schemaProperty(schema, "yield_time_ms"), "number");
}

function cellRole(call: CellCall, marked: boolean, recorded: boolean): CellRole | undefined {
  const { declaration, request, input } = call;
  const program = request.kind === "program.javascript" || request.kind === "program.typescript";
  if (program) return { kind: "program" };
  if (request.kind !== "uninterpreted") return undefined;

  const schema = declaration?.input.kind === "json" ? object(declaration.input.schema) : undefined;
  const args = actionArguments(input, schema);
  if (!args) return undefined;

  // A marked delivery can stand in for a missing declaration, never override one.
  if (!declaration) {
    if (!marked) return undefined;
    if (typeof args.code === "string" && args.cell_id === undefined) return { kind: "program" };
  }
  const id = args.cell_id;
  if (args.code !== undefined || typeof id !== "string" || !id) return undefined;

  if (declaration && (!schema || !declaresContinuation(schema, call.name, marked || recorded))) return undefined;
  const active = activeControls(schema, args, controls);
  if (!active) return declaration ? { kind: "uncertain", id } : undefined;
  return { kind: active.terminate === true ? "stop" : "continuation", id };
}

const progressFields = new Set(["cellId", "cell_id", "status", "traces", "droppedTraceCount", "codeMode"]);
const resultFields = new Set([...progressFields, "statusPrefix", "nestedFailureSummary"]);

const previewFields = new Set(["id", "name", "args", "status", "durationMs", "error", "cost"]);

function callPreview(value: Json): boolean {
  const call = object(value);
  return !!call && typeof call.id === "string" && !!call.id && typeof call.name === "string" && !!call.name
    && typeof call.args === "string"
    && (call.status === "running" || call.status === "ok" || call.status === "error" || call.status === "cancelled")
    && (call.durationMs === undefined || typeof call.durationMs === "number")
    && (call.cost === undefined || typeof call.cost === "number")
    && (call.error === undefined || typeof call.error === "string")
    && Object.keys(call).every(key => previewFields.has(key));
}

// Remove only the progress channel. Other details still belong in the ordinary body fallback.
function progressRemainder(details: JsonObject): JsonObject | undefined {
  const previews = Array.isArray(details.calls) && details.calls.every(callPreview);
  const traces = typeof details.cellId === "string" && !!details.cellId && details.status === "running"
    && Array.isArray(details.traces) && (details.codeMode === undefined || details.codeMode === true);
  if (!previews && !traces) return details;
  const rest = Object.entries(details).filter(([key]) => !(previews && key === "calls") && !(traces && progressFields.has(key)));
  return rest.length ? Object.fromEntries(rest) : undefined;
}

export function projectCell(call: CellCall, result: SuppliedToolResult,
  recorded: { readonly calls: readonly RecordedCall[]; readonly complete: boolean } | undefined,
  compile: (declaration: EffectiveDeclaration | undefined, name?: string) => FamilyProjection): CellView | undefined {
  const details = object(result.details);
  const role = cellRole(call, details?.codeMode === true, !!recorded?.calls.length);
  if (!role) return undefined;
  const continuation = role.kind !== "program";
  const target = continuation ? role.id : details?.cellId;
  if (target !== undefined && [details?.cellId, details?.cell_id].some(id => id !== undefined && id !== target)) return undefined;

  const identified = typeof details?.cellId === "string" && !!details.cellId;
  if (call.partial) {
    if (role.kind === "uncertain" || !details || result.isError || (!call.declaration && !identified)) return undefined;
    const fallbackDetails = progressRemainder(details);
    if (fallbackDetails === details) return undefined;
    return { continuation, outcome: undefined, yielded: false, activity: new Map(), incomplete: false, fallbackDetails };
  }

  // Recorded children belong to the invocation even when the runner has no cell protocol.
  const protocol = role.kind !== "uncertain" && identified && details.codeMode === true
    && (details.status === "result" || details.status === "yielded" || details.status === "terminated") ? details : undefined;
  if (!protocol && (!recorded || !call.declaration)) return undefined;

  const outcome = !protocol ? undefined : result.isError || protocol.scriptError ? "failed"
    : protocol.status === "terminated" ? "terminated"
    : role.kind === "stop" ? "stop-requested"
    : cellOutput(protocol, result);
  const activity = new Map<RecordedCall, Activity>();
  let incomplete = recorded?.complete === false;
  if (recorded?.calls.length) {
    const traces = activityTraces(protocol?.traces);
    const seen = new Set<string>(), duplicates = new Set<string>();
    for (const { id } of recorded.calls) {
      if (seen.has(id)) duplicates.add(id);
      seen.add(id);
    }
    for (const child of recorded.calls) {
      if (!child.id || !child.name || duplicates.has(child.id)) {
        incomplete = true;
        continue;
      }
      const projection = compile(child.declaration, child.name);
      const omission = child.omittedBytes === undefined ? undefined : "recorded";
      const retained = projection.request(child.arguments, omission);
      // A family label can survive omission even when the choice of operation cannot.
      const trace = !omission || projection.allowsTraceInput
        ? matchedTrace(child, traces.get(child.id)) : undefined;
      const candidate = omission && trace?.input !== undefined ? projection.request(trace.input, "trace") : undefined;
      const recognized = candidate && candidate.kind !== "uninterpreted" && candidate.kind !== "session.unknown"
        ? candidate : undefined;
      // A partial trace can restrict a known launch to the call alone, but cannot add command or control values.
      const request = recognized && (!trace?.partial || shellCallOnly(recognized)) ? recognized : retained;
      const outcome = trace ? childOutcome(candidate ?? retained, projection, trace) : undefined;
      activity.set(child, { request, outcome });
    }
  }
  return { continuation, outcome, yielded: protocol?.status === "yielded", activity, incomplete,
    fallbackDetails: protocol && !result.isError && Object.keys(protocol).every(key => resultFields.has(key)) ? undefined : result.details };
}
