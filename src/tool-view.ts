import { applicationFacts, hasCompletionReceipt, isBashCompatible } from "./presentation.ts";
import type { CodeRequest, FileChangeRequest, OutputReceipt, ProgramRequest, RecordedAction, RequestView,
  ResultView, SearchRequest, ShellRequest, SourceRequest, SourceText, WebRequest } from "./presentation.ts";
import { requestedWeb, type OperationView } from "./operations.ts";
import type { CellView } from "./projection/code-cell.ts";
import { parseRequestedPatch } from "./diff/formats.ts";
import { reportedDiffScopes } from "./diff/compose.ts";
import type { DiffPresentation, DiffSection } from "./diff/model.ts";

interface Action { readonly present: string; readonly past: string; readonly failure: string; readonly target?: string }

const verbs = {
  read: { present: "Reading", past: "Read", failure: "Read failed" },
  write: { present: "Writing", past: "Write request", failure: "Write failed" },
  edit: { present: "Updating", past: "Edit request", failure: "Update failed" },
  patch: { present: "Applying patch", past: "Patch request", failure: "Patch failed" },
  rewrite: { present: "Rewriting code", past: "Processed rewrite", failure: "Rewrite failed" },
  program: { present: "Running code", past: "Ran code", failure: "Code failed" },
  search: { present: "Searching", past: "Searched", failure: "Search failed" },
  list: { present: "Listing", past: "Listed", failure: "List failed" },
  web: { present: "Web request", past: "Web request", failure: "Web request failed" },
  fetch: { present: "Fetching", past: "Fetched", failure: "Fetch failed" },
  "web-search": { present: "Searching web", past: "Searched web", failure: "Web search failed" },
  "check-sources": { present: "Checking sources", past: "Checked sources", failure: "Source check failed" },
  "web-context": { present: "Reading web context", past: "Read web context", failure: "Web context failed" },
  stored: { present: "Reading stored content", past: "Read stored content", failure: "Stored content failed" },
  "view-image": { present: "Viewing", past: "Viewed", failure: "Image failed" },
  "create-image": { present: "Creating image", past: "Image generation", failure: "Image failed" },
  outline: { present: "Reading outline", past: "Read outline", failure: "Outline failed" },
  diagnostics: { present: "Checking diagnostics", past: "Diagnostics", failure: "Diagnostics failed" },
  inspect: { present: "Inspecting code", past: "Inspected code", failure: "Inspection failed" },
  project: { present: "Inspecting project", past: "Inspected project", failure: "Inspection failed" },
} satisfies Record<RecordedAction, Action>;

function locatedSourceTarget(request: RequestView, result: ResultView | undefined, failed: boolean): string | undefined {
  if (request.kind !== "source.symbol" && request.kind !== "source.enclosing") return undefined;
  const selection = result?.sourceSelection;
  if (!selection || selection.path !== request.path) return undefined;
  const label = selection.symbol ? [selection.symbol.kind, selection.symbol.name].filter(Boolean).join(" ") : undefined;
  const first = selection.range?.firstLine1, last = selection.range?.lastLine1;
  const validFirst = typeof first === "number" && Number.isSafeInteger(first) && first > 0;
  const validLast = typeof last === "number" && Number.isSafeInteger(last) && last > 0 && (!validFirst || last >= first);
  const hasBody = result.parts.some(part => part.kind === "source" && part.path === request.path);
  const reported = lineRange(validFirst ? first : undefined, validLast ? last : undefined);
  const range = reported && !failed && !hasBody ? `selected ${reported}` : reported;
  const outer = selection.enclosingRange;
  const validOuter = selection.partial && validFirst && validLast && outer && Number.isSafeInteger(outer.firstLine1)
    && Number.isSafeInteger(outer.lastLine1) && outer.firstLine1 > 0 && outer.firstLine1 <= first && last <= outer.lastLine1;
  const partial = selection.partial ? validOuter ? `partial of L${outer.firstLine1}–${outer.lastLine1}` : "partial" : undefined;
  const requestedSymbol = failed && request.kind === "source.symbol"
    && (selection.symbol?.name !== request.symbol || (request.kindFilter && selection.symbol.kind !== request.kindFilter))
    ? `requested ${[request.kindFilter, request.symbol].filter(value => value?.trim()).join(" ")}` : undefined;
  const requestedLine = failed && request.kind === "source.enclosing" && !range
    && Number.isSafeInteger(request.line1) && request.line1 > 0 ? `requested L${request.line1}` : undefined;
  const description = [label, requestedSymbol, range, requestedLine, partial].filter(Boolean).join("; ");
  return description ? `${request.path} (${description})` : request.path;
}

function positiveLine(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}

function lineRange(first?: number, last?: number): string | undefined {
  const start = positiveLine(first) ? first : undefined;
  const end = positiveLine(last) && (start === undefined || last >= start) ? last : undefined;
  return start === undefined && end === undefined ? undefined : `L${start ?? ""}–${end ?? ""}`;
}

function requestedSourceTarget(request: RequestView): string | undefined {
  if (request.kind === "source.symbol") {
    const target = [request.kindFilter, request.symbol].filter(value => value?.trim()).join(" ");
    return target ? `${request.path} (${target})` : request.path;
  }
  if (request.kind === "source.enclosing") {
    return Number.isSafeInteger(request.line1) && request.line1 > 0 ? `${request.path} (L${request.line1})` : request.path;
  }
  if (request.kind === "source.lines") {
    const first = request.firstLine1, limit = request.lineLimit;
    const validFirst = typeof first === "number" && Number.isSafeInteger(first) && first > 0;
    const validLimit = typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0;
    if (validFirst && validLimit) {
      const end = first + limit - 1;
      return Number.isSafeInteger(end) ? `${request.path} (requested ${lineRange(first, end)})` : `${request.path} (requested ${lineRange(first)}; up to ${limit} lines)`;
    }
    if (validFirst) return `${request.path} (requested ${lineRange(first)})`;
    return validLimit ? `${request.path} (requested up to ${limit} lines)` : request.path;
  }
  return undefined;
}

function returnedSourceTarget(request: RequestView, result: ResultView | undefined): string | undefined {
  if (request.kind !== "source.lines") return undefined;
  const selection = result?.sourceSelection;
  const reported = selection?.path === request.path ? lineRange(selection.range?.firstLine1, selection.range?.lastLine1) : undefined;
  if (reported) return `${request.path} (${reported})`;
  const sources = result?.parts.filter(part => part.kind === "source") ?? [];
  if (sources.length !== 1 || sources[0]?.kind !== "source" || sources[0].path !== request.path) return undefined;
  const { text, firstLine1: start } = sources[0].source;
  if (!positiveLine(start) || !text) return undefined;
  const count = text.split(/\r\n|\r|\n/).length;
  const range = lineRange(start, start + count - 1);
  return range ? `${request.path} (${range})` : undefined;
}

function outputLabel(receipt: OutputReceipt): string {
  return receipt === "received" ? "Received output" : "No new output";
}

export interface TitleFacts {
  readonly label: string;
  readonly target?: string;
  readonly detail?: string;
  readonly state: "pending" | "running" | "complete" | "error" | "partial" | "conflicting" | "active" | "unconfirmed";
  readonly warning?: true;
}

export type Phase = "pending" | "running" | "returned" | "failed" | "unfinished" | "unknown";
interface Call {
  readonly name: string;
  readonly phase: Phase;
  readonly request: RequestView;
  readonly report: ResultView | undefined;
  readonly cell?: CellView | undefined;
  readonly operations?: readonly OperationView[];
  readonly plan?: DiffPresentation;
}
interface Source {
  readonly text: SourceText;
  readonly toggle?: "shellSource" | "codeSource";
  readonly path?: string;
}
type Structural = Extract<RequestView, { kind: "change.structural" | "search.ast" }>;
type Effect = NonNullable<ResultView["effect"]>;
type Ordinary = "generic" | "read" | "search" | "code" | "web" | "image";
type Family =
  | { readonly family: Ordinary }
  | { readonly family: "cell"; readonly cell: CellView | undefined }
  | { readonly family: "shell"; readonly command: ShellRequest }
  | { readonly family: "edit"; readonly effect: Effect; readonly files: ResultView["fileOutcomes"] };

/** One attributed invocation, shared by cards, activity lines and the inspector list. */
export type ToolView = Family & {
  readonly name: string;
  readonly phase: Phase;
  readonly request: RequestView;
  readonly report: ResultView | undefined;
  readonly operations: readonly OperationView[];
  readonly header: TitleFacts;
  readonly foldReceipts: boolean;
  readonly source?: Source;
  readonly structural?: Structural;
};

export function viewTitle(view: ToolView, settings: { titleMode: "tool" | "action"; commandPreview: boolean }): TitleFacts {
  const { target, detail, ...title } = view.header;
  const tool = settings.titleMode === "tool" && view.phase !== "unknown";
  const command = view.family === "shell" && view.command.kind === "shell.launch";
  return { ...title, ...(tool && { label: view.name }),
    ...(target !== undefined && (settings.commandPreview || !command) && { target }),
    ...(detail && (!tool || view.family !== "shell") && { detail }) };
}

function settled(call: Call) {
  return call.phase === "returned" || call.phase === "failed";
}

function header(call: Call, action?: Action, state: TitleFacts["state"] = "complete", detail?: string): TitleFacts {
  const { phase, name } = call;
  const target = action?.target;
  const facts = { ...(target !== undefined && { target }), ...(detail && { detail }) };
  if (phase === "unknown") return { ...facts, state: "unconfirmed", label: name + " · status unknown" };
  if (phase === "unfinished") return { ...facts, state: "unconfirmed", label: "Unfinished " + name };
  if (phase === "running") return { ...facts, state: phase, label: action?.present ?? `Calling ${name}` };
  if (phase === "pending") return { ...facts, state: phase, label: `Preparing ${action ? action.failure.replace(/ failed$/, "").toLowerCase() : name}` };
  if (phase === "failed" || call.report?.reportedFailure) return { ...facts, state: "error", label: action?.failure ?? `Call failed: ${name}` };
  const coverage = call.report?.targetCoverage;
  if (coverage && coverage.completedTargets < coverage.attemptedTargets) {
    const count = `${coverage.completedTargets}/${coverage.attemptedTargets}`;
    const label = coverage.kind === "fetch" ? `Fetched ${count} targets` : coverage.kind === "search" ? `Searched web ${count} queries`
      : `Checked ${count} diagnostic targets`;
    return { ...facts, state: "partial", label };
  }
  const label = coverage?.kind === "diagnostics" && coverage.attemptedTargets > 0 ? "Checked diagnostics" : action?.past ?? `Called ${name}`;
  return { ...facts, state, label };
}

function readAction(call: Call, request: SourceRequest): Action {
  const failed = call.phase === "failed" || !!call.report?.reportedFailure;
  const target = locatedSourceTarget(request, call.report, failed) ?? returnedSourceTarget(request, call.report)
    ?? (failed || (call.phase !== "returned" && request.kind === "source.lines") ? requestedSourceTarget(request) : undefined) ?? request.path;
  return { ...verbs.read, target };
}

function fileAction(request: FileChangeRequest, applied: boolean): Action {
  switch (request.kind) {
    case "change.write": return { ...verbs.write, past: applied ? "Wrote" : verbs.write.past, target: request.path };
    case "change.replacements": {
      const paths = [...new Set(request.requestedEdits.map(edit => edit.path))];
      return { ...verbs.edit, past: !applied ? "Edit request" : "Updated", ...(paths.includes("") || paths.length === 0 ? {}
        : paths.length === 1 ? { target: paths[0]! } : request.incomplete ? {} : { target: `${paths.length} files` }) };
    }
    case "change.patch": return { ...verbs.patch, past: !applied ? "Patch request" : "Applied patch" };
    case "change.structural": return { ...verbs.rewrite,
      ...(request.paths?.length === 1 ? { target: request.paths[0]! } : request.paths?.length ? { target: `${request.paths.length} paths` } : {}) };
    case "change.rename-symbol": case "change.rename-file":
      return { present: "Renaming", past: applied ? "Renamed" : "Processed rename", failure: "Rename failed",
        target: request.kind === "change.rename-symbol" ? request.newName : request.path };
  }
}

const previewAction = { present: "Previewing changes", past: "Previewed changes", failure: "Preview failed" };

type EditRequest = FileChangeRequest | "patch" | "write" | "edit" | "rewrite";

function requestedFiles(call: Call, request: EditRequest): readonly DiffSection["target"][] {
  if (typeof request === "string") return [];
  if (request.kind === "change.write") return [{ path: request.path }];
  if (request.kind === "change.rename-file") return [{ path: request.path, moveTo: request.newPath }];
  if (request.kind === "change.replacements") return request.requestedEdits;
  if (request.kind !== "change.patch") return [];
  return call.plan?.compoundRequest?.targets ?? parseRequestedPatch(request)?.sections.map(section => section.target) ?? [undefined];
}

function editOutcome(call: Call, request: EditRequest, targets: readonly DiffSection["target"][], report: ResultView | undefined) {
  const { callOutcome, fileWarning, canFold } = applicationFacts(report?.parts);
  const failed = call.phase === "failed" || report?.reportedFailure || !canFold;
  const preview = "intent" in call.request && call.request.intent === "preview";
  let effect = report?.effect ?? (preview ? "preview" : undefined);
  let files = report?.fileOutcomes;
  const needPaths = !effect || effect === "applied" && typeof request === "string";
  if (!failed && needPaths && report?.parts.some(part => part.kind === "diff" && !part.placement && part.origin === "reported")) {
    const outcomes = new Map(files);
    const only = targets[0]?.path;
    for (const scope of reportedDiffScopes(report, call.plan)) {
      const path = scope.kind === "file" ? scope.path : only && targets.every(t => t?.path === only) ? only : undefined;
      if (path && !outcomes.has(path)) outcomes.set(path, "applied");
    }
    if (outcomes.size) files = outcomes;
  }
  if (failed && effect === "applied") effect = "unknown";
  let filesOnly = false;
  if (!failed && !effect && report && (!files || [...files.values()].every(value => value === "applied"))) {
    const complete = callOutcome === "reported-complete" || hasCompletionReceipt(report);
    const incomplete = typeof request !== "string" && request.kind === "change.replacements" && request.incomplete;
    const covered = files && targets.length > 0 && !incomplete
      && targets.every(target => target && (files.has(target.path) || target.moveTo && files.has(target.moveTo)));
    if (complete || covered) effect = "applied";
    else if (files?.size && typeof request === "string") filesOnly = true;
  }
  return { callOutcome, fileWarning, effect: effect ?? "unknown", files, filesOnly };
}

function recordedTarget(request: RequestView): string | undefined {
  if (request.kind !== "recorded" || !request.target) return undefined;
  return request.target.partial ? `(${request.target.path}…)` : request.target.path;
}

function editView(call: Call, request: EditRequest): ToolView {
  const report = settled(call) ? call.report : undefined;
  const targets = requestedFiles(call, request);
  const { callOutcome, fileWarning, effect, files, filesOnly } = editOutcome(call, request, targets, report);
  const kind = typeof request === "string" ? request : request.kind === "change.patch" ? "patch"
    : request.kind === "change.write" ? "write" : request.kind === "change.replacements" ? "edit" : "rewrite";
  const applied = effect === "applied";
  let action: Action = typeof request === "string" ? verbs[request] : fileAction(request, applied);
  const paths = targets.length ? [...new Set(targets.map(t => t?.path ?? ""))] : files ? [...files.keys()]
    : effect === "preview" ? [...new Set(report?.parts.flatMap(part => part.kind === "changes" && part.origin === "preview"
      ? part.changes.map(change => change.path) : []))] : [];
  const saved = recordedTarget(call.request);
  const fileTarget = paths.length === 1 ? paths[0] : paths.length && !paths.includes("") ? `${paths.length} files` : saved;
  let target = action.target ?? (typeof request === "string" || request.kind === "change.patch" ? fileTarget : undefined);
  if (effect === "preview") action = previewAction;
  else if (effect === "no-changes") action = { ...action, past: "No changes" };
  else if (effect === "not-applied") action = { ...action, past: kind === "patch" ? "Patch not applied" : kind === "write" ? "Not written" : "Changes not applied" };
  else if (typeof request === "string" && (applied || filesOnly)) {
    const changes = report?.parts.flatMap(part => part.kind === "changes" && part.origin !== "preview" ? part.changes : []) ?? [];
    const single = paths.length === 1 && changes.length === 1 && changes[0]?.path === paths[0] ? changes[0] : undefined;
    const past = single ? { added: "Added", updated: "Updated", deleted: "Deleted", moved: "Moved", changed: "Changed" }[single.activity]
      : filesOnly ? "Changed" : request === "patch" ? "Applied patch" : request === "write" ? "Wrote" : "Updated";
    action = { ...action, past };
  }
  const operations = call.operations ?? [];
  let detail: string | undefined;
  if (typeof request !== "string" && request.kind === "change.replacements" && request.incomplete) {
    if (!settled(call)) detail = "partial preview";
  } else if (operations.length > 1) {
    const first = operations[0]!;
    const path = first.kind === "edit" ? first.path : undefined;
    const count = `${operations.length} operations`;
    if (path && operations.every(item => item.kind === "edit" && item.path === path && (!item.moveTo || item.moveTo === path))) {
      target = path;
      detail = count;
    } else target = count;
  }
  const neutral = effect === "not-applied" || effect === "unknown" && kind !== "rewrite";
  let title = header(call, { ...action, ...(target && { target }) }, neutral ? "unconfirmed" : "complete", detail);
  if (title.state !== "error") {
    if (callOutcome === "reported-failure") title = { ...title, state: "error", label: action.failure };
    else if (callOutcome === "conflicting") title = { ...title, state: "conflicting", label: "Conflicting change reports", warning: true };
    else if (callOutcome === "reported-partial") title = { ...title, state: "partial", label: `Partial ${kind} result` };
    else if (fileWarning) title = { ...title, label: "Some changes failed", warning: true };
  }
  return { ...base(call, title), family: "edit", files, effect,
    ...(typeof request !== "string" && request.kind === "change.write" && { source: { text: { text: request.content, firstLine1: 1 }, path: request.path } }),
    ...(typeof request !== "string" && request.kind === "change.structural" && { structural: request }) };
}

export function operationNote(view: ToolView, operation: OperationView): string {
  if (view.family !== "edit" || operation.kind !== "edit" || !operation.path || !settled(view)) return "";
  const path = operation.moveTo && !view.files?.has(operation.path) ? operation.moveTo : operation.path;
  const file = view.files?.get(path);
  if (!file || file === view.effect || view.effect === "preview" || view.effect === "not-applied") return "";
  if (!view.report?.fileOutcomes?.has(path) && !operation.diff.units.some(unit => unit.origin === "reported")) return "";
  return " · " + file.replace("-", " ");
}

function shellAction(request: ShellRequest, report: ResultView | undefined): Action {
  switch (request.kind) {
    case "shell.launch": return { present: "Running", past: "Ran", failure: "Run failed",
      ...(request.command !== null ? { target: request.command } : request.commandPreview ? { target: request.commandPreview.replace(/(?:\.{3}|…)$/, "") + "…" } : {}) };
    case "session.unknown": return { present: "Shell session", past: "Shell session", failure: "Shell session failed",
      ...(request.sessionId !== null && { target: String(request.sessionId) }) };
    case "session.poll": return { present: "Checking output", past: report?.outputReceipt ? outputLabel(report.outputReceipt) : "Checked output", failure: "Output check failed", target: `session ${request.sessionId}` };
    case "session.terminate": return { present: "Requesting stop", past: report?.termination === "already-exited" ? "Already exited"
      : report?.termination === "requested" ? "Stop requested" : "Stop request", failure: "Stop request failed", target: `session ${request.sessionId}` };
    case "session.send": return { present: "Sending input", past: "Sent input", failure: "Input failed", target: `session ${request.sessionId}` };
  }
}

function shellView(call: Call, command: ShellRequest): ToolView {
  const report = settled(call) ? call.report : undefined;
  const process = report?.process;
  const launch = command.kind === "shell.launch";
  const exit = process?.state !== "exited" ? undefined : process.exitCode !== undefined
    ? process.exitCode ? `exit ${process.exitCode}` : undefined : process.signal ? `signal ${process.signal}` : undefined;
  const action = shellAction(command, report);
  const failed = call.phase === "failed" || report?.reportedFailure;
  const detail = launch || failed ? exit : undefined;
  const active = process?.state === "active";
  const past = launch ? exit ? action.failure : active ? "Started" : action.past
    : action.past + (active ? " · still running" : exit ? ` · ${exit}` : "");
  const state = exit && command.kind !== "session.terminate" ? "error" : active ? "active"
    : command.kind === "session.unknown" || launch && (!report || process === null) ? "unconfirmed" : "complete";
  const title = header(call, { ...action, past }, state, detail);
  const bash = launch && command.command !== null && (command.shell === undefined || command.shell !== null && isBashCompatible(command.shell));
  return { ...base(call, title), family: "shell", command,
    ...(launch && command.command !== null && { source: { toggle: "shellSource",
      text: { text: command.command, firstLine1: 1, ...(bash && { language: "bash" }) } } }) };
}

function cellView(call: Call, program?: ProgramRequest): ToolView {
  const cell = call.cell;
  const action = program || call.request.kind === "recorded" ? verbs.program : undefined;
  let title = header(call, action, cell?.yielded ? "active" : "complete");
  if (settled(call) && cell?.outcome) {
    if (cell.outcome === "failed") title = { ...title, state: "error", label: "Script failed" };
    else if (title.state !== "error" && (cell.continuation || cell.outcome === "terminated" || cell.outcome === "stop-requested")) {
      const label = cell.outcome === "terminated" ? "Script terminated" : cell.outcome === "stop-requested" ? "Requested stop" : outputLabel(cell.outcome);
      title = { ...title, label: label + (cell.yielded ? " · still running" : "") };
    }
  }
  return { ...base(call, title), family: "cell", cell, ...(program && { source: { toggle: "codeSource",
    text: { text: program.source, firstLine1: 1, language: program.kind === "program.javascript" ? "javascript" : "typescript" } } }) };
}

function searchAction(request: SearchRequest): Action {
  switch (request.kind) {
    case "search.list": return { ...verbs.list, ...(request.root ? { target: request.root } : {}) };
    case "search.literal-any": return { ...verbs.search, target: request.patterns.join(" | ") };
    case "search.ast": return { present: "Searching code", past: "Searched code", failure: "Code search failed" };
    case "search.files": case "search.text": case "search.symbols":
      return { ...verbs.search, target: request.query };
  }
}

function webAction(request: WebRequest): Action {
  switch (request.kind) {
    case "web.fetch": return { ...verbs.fetch, ...(request.targets.kind === "both" ? {}
      : { target: request.targets.kind === "multiple" ? request.targets.urls.join(", ") : request.targets.url }) };
    case "web.search": return { ...verbs["web-search"], ...(request.input.kind === "both" ? {}
      : { target: request.input.kind === "multiple" ? request.input.queries.join(" | ") : request.input.query }) };
    case "web.source-check": return { ...verbs["check-sources"], target: request.claim };
    case "web.url-context": return { ...verbs["web-context"], target: request.query };
    case "web.stored-find": case "web.stored-slice": return { ...verbs.stored, target: request.responseId };
    case "web.compound": return !request.actions.length
      ? verbs.web
      : { present: "Browsing", past: "Browsed", failure: "Web request failed" };
  }
}

function codeAction(request: CodeRequest, effect: ResultView["effect"]): Action {
  switch (request.kind) {
    case "code.ast-dump": return { present: "Inspecting syntax", past: "Inspected syntax", failure: "Syntax inspection failed", target: request.language };
    case "code.ast-validate": return { present: "Checking syntax", past: "Checked syntax", failure: "Syntax check failed", target: request.language };
    case "code.diagnostics": case "code.workspace-diagnostics": return verbs.diagnostics;
    case "code.navigation": return { present: "Navigating code", past: "Navigated code", failure: "Navigation failed", target: request.target.path };
    case "code.document-symbols": case "code.module-report": return { ...verbs.inspect, target: request.path };
    case "code.symbol-query": return { present: "Finding symbol", past: "Looked up symbol", failure: "Symbol lookup failed", target: request.query };
    case "code.project-report": return verbs.project;
    case "code.outline": return { ...verbs.outline, target: request.paths.join(", ") };
    case "code.capabilities": return { present: "Inspecting capabilities", past: "Inspected capabilities", failure: "Inspection failed" };
    case "code.actions": return { present: "Finding code actions", past: "Looked up code actions", failure: "Code actions failed", target: request.target.path };
    case "code.command": return request.intent === "preview" && effect !== "applied" && effect !== "unknown" ? previewAction : { present: "Running code action", past: effect === "applied" ? "Ran code action" : "Processed code action", failure: "Code action failed", target: request.command };
    case "code.hierarchy": return { present: "Inspecting call hierarchy", past: "Inspected call hierarchy", failure: "Call hierarchy failed" };
  }
}

function inFamily<F extends string>(request: RequestView, family: F): request is Extract<RequestView, { kind: `${F}.${string}` }> {
  return request.kind.startsWith(family + ".");
}

function base(call: Call, title: TitleFacts) {
  const { name, phase, report, request } = call;
  return { name, phase, request, report, operations: call.operations ?? [], header: title,
    foldReceipts: phase === "returned" && title.state === "complete" && !title.warning };
}

function recordedFamily(action: Exclude<RecordedAction, "edit" | "patch" | "write" | "rewrite" | "program">): Ordinary {
  switch (action) {
    case "read": return "read";
    case "list": case "search": return "search";
    case "view-image": case "create-image": return "image";
    case "inspect": case "project": case "diagnostics": case "outline": return "code";
    default: return "web";
  }
}

export function toolView(call: Call): ToolView {
  const { request, report } = call;
  if (inFamily(request, "change")) return editView(call, request);
  if (inFamily(request, "shell") || inFamily(request, "session")) return shellView(call, request);
  if (inFamily(request, "program")) return cellView(call, request);
  if (inFamily(request, "source")) return { ...base(call, header(call, readAction(call, request))), family: "read" };
  if (inFamily(request, "search")) return { ...base(call, header(call, searchAction(request))), family: "search",
    ...(request.kind === "search.ast" && { structural: request }) };
  if (inFamily(request, "code")) return { ...base(call, header(call, codeAction(request, report?.effect))), family: "code",
    ...(request.kind === "code.ast-dump" && { source: { text: { text: request.source, language: request.language } } }) };
  if (inFamily(request, "web")) {
    const operations = call.operations ?? requestedWeb(request);
    const action = webAction(request);
    const target = operations.length > 1 && request.kind !== "web.source-check" ? `${operations.length} operations` : undefined;
    return { ...base(call, header(call, target ? { ...action, target } : action)), family: "web", operations };
  }
  if (inFamily(request, "image")) {
    const action = request.kind === "image.view" ? { ...verbs["view-image"], target: request.path }
      : { ...verbs["create-image"], ...(request.prompt ? { target: request.prompt } : {}) };
    return { ...base(call, header(call, action)), family: "image" };
  }
  if (call.cell) return cellView(call);
  if (request.kind === "recorded") {
    const { action } = request;
    if (action === "patch" || action === "edit" || action === "write" || action === "rewrite") return editView(call, action);
    if (action === "program") return cellView(call);
    const target = recordedTarget(request);
    return { ...base(call, header(call, { ...verbs[action], ...(target && { target }) })), family: recordedFamily(action) };
  }
  if (report?.process) return shellView(call, { kind: "shell.launch", command: null });
  if (report?.editAction || report?.parts.some(part => part.kind === "changes" && part.application)) {
    return editView(call, report.editAction ?? "edit");
  }
  return { ...base(call, header(call)), family: "generic" };
}
