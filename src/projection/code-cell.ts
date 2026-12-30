import { hasResultContent } from "../presentation.ts";
import type { EffectiveDeclaration, FamilyProjection, Json, JsonObject, OutputReceipt, RequestView, ResultView, SuppliedToolResult } from "../presentation.ts";
import { activeControls, scalar, type Control } from "./control-options.ts";
import { scopedShellFailure } from "./result.ts";
import { firstPatchPath, parseRequestedPatch } from "../diff/formats.ts";
import { toolView, type ToolView } from "../tool-view.ts";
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

export interface CellView {
  readonly continuation: boolean;
  readonly notice?: string;
  readonly outcome: OutputReceipt | "stop-requested" | "terminated" | "failed" | undefined;
  readonly yielded: boolean;
  readonly activity: ReadonlyMap<RecordedCall, ToolView>;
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

// The parent and native ID identify a call. Defaults and wire wrappers are not its identity.
function conflictingInput(saved: RequestView, other: RequestView, preview: boolean): boolean {
  if ("sessionId" in saved && "sessionId" in other) return saved.sessionId !== null && other.sessionId !== null && saved.sessionId !== other.sessionId;
  if (preview) return false;
  if (saved.kind === "shell.launch" && other.kind === saved.kind) return saved.command !== null && other.command !== null && saved.command !== other.command;
  if (saved.kind === "change.patch" && other.kind === saved.kind) return saved.text.trim() !== other.text.trim();
  return "path" in saved && "path" in other && !!saved.path && !!other.path && saved.path !== other.path;
}

function recoveredRequest(saved: RequestView, bytes: number, input: Json, candidate: RequestView, preview: boolean): RequestView {
  if (candidate.kind === "uninterpreted") return saved;
  const size = Buffer.byteLength(JSON.stringify(input));
  if (size === bytes) return candidate;
  const intent = "intent" in candidate && candidate.intent === "preview" ? { intent: "preview" as const } : {};
  if (candidate.kind === "recorded") return preview && candidate.target
    ? { ...candidate, target: { ...candidate.target, partial: true } } : candidate;
  if (candidate.kind === "change.patch") {
    // Pi counts the JSON envelope; the recorder may store only its input string.
    const wrapped = object(input);
    const alternate = typeof input === "string" ? { input }
      : wrapped && Object.keys(wrapped).length === 1 && typeof wrapped.input === "string" ? wrapped.input : undefined;
    if (alternate !== undefined && Buffer.byteLength(JSON.stringify(alternate)) === bytes) return candidate;
    if (!preview && parseRequestedPatch(candidate)?.sections.length) return candidate;
    const path = firstPatchPath(candidate.text);
    return { kind: "recorded", action: "patch", ...intent, ...(path && { target: { path, partial: true } }) };
  }
  if (candidate.kind === "change.write") return { kind: "recorded", action: "write", ...intent, target: { path: candidate.path, partial: preview } };
  if (candidate.kind === "change.replacements") {
    const path = candidate.requestedEdits[0]?.path;
    const partial = preview || !!candidate.incomplete || candidate.requestedEdits.some(edit => edit.path !== path);
    return { kind: "recorded", action: "edit", ...intent, ...(path && { target: { path, partial } }) };
  }
  if (candidate.kind === "shell.launch" && candidate.command && saved.kind === "shell.launch") {
    return { kind: "shell.launch", command: null, commandPreview: candidate.command };
  }
  if ("sessionId" in candidate) return { kind: "session.unknown", sessionId: candidate.sessionId };
  return saved;
}

function recordedView(child: RecordedCall, trace: JsonObject | undefined, projection: FamilyProjection): ToolView {
  let request = projection.request(child.arguments, "recorded");
  let report: ResultView | undefined;
  const matched = child.settled && trace?.name === child.name && (trace.status === "done" || trace.status === "error");
  if (matched) {
    const input = trace.input;
    const other = input !== undefined && input !== child.arguments ? projection.request(input) : undefined;
    if (input !== undefined && other && child.omittedBytes !== undefined) {
      request = recoveredRequest(request, child.omittedBytes, input, other, trace.preview === true);
    }
    if (!other || child.arguments === undefined || !conflictingInput(request, other, trace.preview === true)) {
      report = traceReport(projection, request, trace, child.isError === true);
    }
  }
  const phase = child.isError ? "failed" : child.settled ? "returned" : "unfinished";
  return toolView({ name: child.name, phase, request, report });
}

function traceReport(projection: FamilyProjection, request: RequestView, trace: JsonObject, failed: boolean): ResultView | undefined {
  const delivery = object(trace.result);
  if (!delivery || delivery.isError !== undefined && delivery.isError !== failed) return undefined;
  const session = "sessionId" in request;
  const detailsLost = object(delivery.details)?.trace_truncated === true;
  const structuredLost = object(delivery.structuredContent)?.trace_truncated === true;
  const lostChannel = detailsLost || structuredLost;
  const preview = trace.preview != null && trace.preview !== false || lostChannel;
  const details = session && detailsLost ? undefined : delivery.details;
  const structuredContent = session && structuredLost ? undefined : delivery.structuredContent;
  const keepText = !preview || request.kind.startsWith("change.") || request.kind === "recorded"
    && (request.action === "patch" || request.action === "edit" || request.action === "write");
  const content = keepText && Array.isArray(delivery.content) ? delivery.content.flatMap(item => {
    const block = object(item);
    return block?.type === "text" && typeof block.text === "string" ? [{ kind: "text" as const, text: block.text }] : [];
  }) : [];
  if (details === undefined && structuredContent === undefined && (!keepText || !Array.isArray(delivery.content))) return undefined;
  const result = { content, isError: failed, ...(details !== undefined && { details }),
    ...(structuredContent !== undefined && { structuredContent }) };
  const report = projection.result(result, request);
  if (!preview || !session && request.kind !== "shell.launch") return report;
  // A shortened body says nothing about process state. A truncated channel may have lost the session identity.
  const target = session ? request.sessionId : undefined;
  const failure = target !== null && scopedShellFailure(result, target);
  const process = !lostChannel || !session && report.process?.state === "exited" ? report.process : undefined;
  return process || failure ? { parts: [{ kind: "original-content" }], ...(process && { process }), ...(failure && { reportedFailure: true }) } : undefined;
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
    if (!marked && !recorded) return undefined;
    if (typeof args.code === "string" && args.cell_id === undefined) return { kind: "program" };
  }
  const id = args.cell_id;
  if (args.code !== undefined || typeof id !== "string" || !id) return undefined;

  if (declaration && (!schema || !declaresContinuation(schema, call.name, marked || recorded))) return undefined;
  const active = activeControls(schema, args, controls);
  if (!active) return declaration ? { kind: "uncertain", id } : undefined;
  return { kind: active.terminate === true ? "stop" : "continuation", id };
}

export function projectCell(call: CellCall, result: SuppliedToolResult,
  recorded: { readonly calls: readonly RecordedCall[]; readonly complete: boolean } | undefined,
  compile: (declaration: EffectiveDeclaration | undefined, name?: string) => FamilyProjection): CellView | undefined {
  const details = object(result.details);
  const role = cellRole(call, details?.codeMode === true, !!recorded?.calls.length);
  if (!role) return undefined;
  const continuation = role.kind !== "program";
  const target = continuation ? role.id : details?.cellId;
  if (target !== undefined && [details?.cellId, details?.cell_id].some(id => id != null && id !== target)) return undefined;
  const identified = typeof details?.cellId === "string" && !!details.cellId;
  if (call.partial) {
    if (role.kind === "uncertain" || result.isError || (!call.declaration && !identified)
      || hasResultContent(result.content) || typeof details?.progress !== "string" || !details.progress.trim()) return undefined;
    return { continuation, outcome: undefined, yielded: false, activity: new Map(), incomplete: false, notice: details.progress };
  }

  const scriptError = details?.scriptError;
  const message = typeof scriptError === "string" ? scriptError : object(scriptError)?.message;
  const protocol = role.kind !== "uncertain" && identified && details.codeMode === true
    && (details.status === "result" || details.status === "yielded" || details.status === "terminated") ? details : undefined;
  if (!protocol && !scriptError && !recorded?.calls.length) return undefined;

  const outcome = scriptError ? "failed" : !protocol ? undefined : result.isError ? "failed"
    : protocol.status === "terminated" ? "terminated"
    : role.kind === "stop" ? "stop-requested"
    : cellOutput(protocol, result);
  const activity = new Map<RecordedCall, ToolView>();
  let incomplete = recorded?.complete === false;
  if (recorded?.calls.length) {
    const traces = activityTraces(details?.traces);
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
      activity.set(child, recordedView(child, traces.get(child.id), compile(child.declaration, child.name)));
    }
  }
  return { continuation, outcome, yielded: protocol?.status === "yielded", activity, incomplete,
    ...(!hasResultContent(result.content) && typeof message === "string" && message.trim() && { notice: message }) };
}
