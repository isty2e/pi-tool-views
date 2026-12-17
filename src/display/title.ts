import { applicationFacts, shellCallOnly } from "../presentation.ts";
import type { OutputReceipt, RecordedAction, RequestView, ResultView } from "../presentation.ts";
import type { OperationView } from "../operations.ts";
import type { ActivityOutcome } from "../projection/code-cell.ts";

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

function action(request: RequestView, result: ResultView | undefined): Action | undefined {
  const applied = result?.reportedApply;
  if ("intent" in request && request.intent === "preview" && (applied === undefined || applied === false)) {
    return { present: "Previewing changes", past: "Previewed changes", failure: "Preview failed",
      ...(request.kind === "change.structural" && request.paths?.length === 1 ? { target: request.paths[0]! } : {}) };
  }
  switch (request.kind) {
    case "recorded": return verbs[request.action];
    case "source.lines":
    case "source.symbol": case "source.enclosing":
      return { ...verbs.read, target: request.path };
    case "change.write": return { ...verbs.write, past: "Wrote", target: request.path };
    case "change.replacements": {
      const paths = [...new Set(request.requestedEdits.map(edit => edit.path))];
      return { ...verbs.edit, past: "Updated", ...(paths.includes("") || paths.length === 0 ? {}
        : paths.length === 1 ? { target: paths[0]! } : { target: `${paths.length} files` }) };
    }
    case "change.patch": return { ...verbs.patch, past: "Applied patch" };
    case "change.structural": return { ...verbs.rewrite,
      ...(request.paths?.length === 1 ? { target: request.paths[0]! } : request.paths?.length ? { target: `${request.paths.length} paths` } : {}) };
    case "change.rename-symbol": case "change.rename-file":
      return { present: "Renaming", past: applied === true ? "Renamed" : "Processed rename", failure: "Rename failed",
        target: request.kind === "change.rename-symbol" ? request.newName : request.path };
    case "shell.launch": return { present: "Running", past: "Ran", failure: "Run failed",
      ...(request.command === null ? {} : { target: request.command }) };
    case "session.unknown": return { present: "Shell session", past: "Shell session", failure: "Shell session failed" };
    case "session.poll": return { present: "Checking output", past: "Checked output", failure: "Output check failed", target: `session ${request.sessionId}` };
    case "session.terminate": return { present: "Requesting stop", past: "Stop request", failure: "Stop request failed", target: `session ${request.sessionId}` };
    case "session.send": return { present: "Sending input", past: "Sent input", failure: "Input failed", target: `session ${request.sessionId}` };
    case "program.javascript": case "program.typescript": return verbs.program;
    case "search.list": return { ...verbs.list, ...(request.root ? { target: request.root } : {}) };
    case "search.literal-any": return { ...verbs.search, target: request.patterns.join(" | ") };
    case "search.ast": return { present: "Searching code", past: "Searched code", failure: "Code search failed" };
    case "search.files": case "search.text": case "search.symbols":
      return { ...verbs.search, target: request.query };
    case "image.view": return { ...verbs["view-image"], target: request.path };
    case "image.synthesize": return { ...verbs["create-image"], ...(request.prompt ? { target: request.prompt } : {}) };
    case "web.fetch": return { ...verbs.fetch, ...(request.targets.kind === "both" ? {}
      : { target: request.targets.kind === "multiple" ? request.targets.urls.join(", ") : request.targets.url }) };
    case "web.search": return { ...verbs["web-search"], ...(request.input.kind === "both" ? {}
      : { target: request.input.kind === "multiple" ? request.input.queries.join(" | ") : request.input.query }) };
    case "web.source-check": return { ...verbs["check-sources"], target: request.claim };
    case "web.url-context": return { ...verbs["web-context"], target: request.query };
    case "web.stored-find": case "web.stored-slice": return { ...verbs.stored, target: request.responseId };
    case "web.compound": return request.additionalInputs?.length || !request.actions.length
      ? verbs.web
      : { present: "Browsing", past: "Browsed", failure: "Web request failed" };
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
    case "code.command": return { present: "Running code action", past: applied === true ? "Ran code action" : "Processed code action", failure: "Code action failed", target: request.command };
    case "code.hierarchy": return { present: "Inspecting call hierarchy", past: "Inspected call hierarchy", failure: "Call hierarchy failed" };
    case "uninterpreted": return undefined;
  }
}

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

export function outputLabel(receipt: OutputReceipt): string {
  return receipt === "received" ? "Received output" : "No new output";
}

export interface TitleFacts {
  readonly label: string;
  readonly target?: string;
  readonly detail?: string;
  readonly state: "pending" | "running" | "complete" | "error" | "partial" | "conflicting" | "active" | "unconfirmed";
  readonly warning?: true;
}

export function titleFacts(toolName: string, request: RequestView, report: ResultView | ActivityOutcome | undefined,
  started: boolean, complete: boolean, isError: boolean, actualName: boolean, commandPreview: boolean,
  operations: readonly OperationView[] = []): TitleFacts {
  const result = report && "parts" in report ? report : undefined;
  const session = request.kind.startsWith("session.");
  const launch = request.kind === "shell.launch";
  const exited = report?.process?.state === "exited" ? report.process : undefined;
  const exitCode = exited?.exitCode;
  const exitDetail = exitCode === undefined ? exited?.signal ? `signal ${exited.signal}` : undefined
    : exitCode === 0 ? undefined : `exit ${exitCode}`;
  const processFailed = exitDetail !== undefined;
  const { callOutcome, fileWarning } = applicationFacts(result?.parts);
  const conflicting = callOutcome === "conflicting";
  const coverage = result?.targetCoverage;
  const partialCoverage = complete && coverage !== undefined && coverage.completedTargets < coverage.attemptedTargets;
  const partial = callOutcome === "reported-partial" || partialCoverage;
  const reportedFailure = callOutcome === "reported-failure" || report?.reportedFailure === true;
  const warning = conflicting || fileWarning;
  const actionFailed = isError || reportedFailure || (processFailed && !session);
  const failed = actionFailed || processFailed;
  const active = report?.process?.state === "active";
  const completion = shellCallOnly(request) ? "unconfirmed" : "complete";
  const state = failed ? "error" : conflicting ? "conflicting" : partial ? "partial"
    : active ? "active" : complete ? completion : started ? "running" : "pending";
  const words = action(request, result);
  let label = actualName ? toolName : actionFailed ? words?.failure ?? `Call failed: ${toolName}`
    : partialCoverage ? coverage.kind === "fetch" ? `Fetched ${coverage.completedTargets}/${coverage.attemptedTargets} targets`
      : coverage.kind === "search" ? `Searched web ${coverage.completedTargets}/${coverage.attemptedTargets} queries`
      : `Checked ${coverage.completedTargets}/${coverage.attemptedTargets} diagnostic targets`
      : partial ? "Partial patch result" : active && launch ? "Started"
      : complete && request.kind === "session.terminate" && report?.termination === "already-exited" ? "Already exited"
      : complete && request.kind === "session.terminate" && report?.termination === "requested" ? "Stop requested"
      : complete && request.kind === "session.poll" && report?.outputReceipt !== undefined ? outputLabel(report.outputReceipt)
      : complete && coverage?.kind === "diagnostics" && coverage.attemptedTargets > 0 ? "Checked diagnostics"
      : complete ? words?.past ?? `Called ${toolName}`
      : started ? words?.present ?? `Calling ${toolName}` : words ? `Preparing ${words.failure.replace(/ failed$/, "").toLowerCase()}` : `Preparing ${toolName}`;
  if (session && !actualName && !actionFailed) {
    if (active) label += " · still running";
    else if (complete && exitDetail) label += ` · ${exitDetail}`;
  }
  if (warning && !actualName && !failed && !partial) {
    const reason = conflicting ? "conflicting change reports" : "scoped reports";
    label = complete && !active ? "Returned with " + reason : label + " (" + reason + ")";
  }
  let target = launch && !commandPreview ? undefined
    : locatedSourceTarget(request, result, failed) ?? returnedSourceTarget(request, result)
      ?? (failed || (!complete && request.kind === "source.lines") ? requestedSourceTarget(request) : undefined) ?? words?.target;
  let detail = (launch || (session && actionFailed)) && complete && !actualName ? exitDetail : undefined;
  if (request.kind === "web.compound" && request.additionalInputs?.length) {
    target = "other input included";
  } else if (operations.length > 1) {
    const first = operations[0]!;
    const path = first.kind === "edit" ? first.path : undefined;
    const commonFile = path && operations.every(item => item.kind === "edit" && item.path === path
      && (item.moveTo === undefined || item.moveTo === path));
    const count = `${operations.length} operations`;
    if (commonFile) {
      target = path;
      detail = count;
    } else if (request.kind !== "web.source-check") target = count;
  }
  return { label, state, ...(warning ? { warning: true } : {}), ...(target !== undefined ? { target } : {}),
    ...(detail ? { detail } : {}) };
}
