import { isDeepStrictEqual } from "node:util";
import { applicationFacts, hasResultContent } from "../presentation.ts";
import { editContent } from "./edit-receipt.ts";
import { codeEnvelope, codeFooter, reportedOutcome, resultMetadata } from "./result-metadata.ts";
import { searchTextParts } from "./search-text.ts";
import { fileListParts } from "./file-list.ts";
import { anchoredRead } from "./anchored-read.ts";
import { changeReports, previewReport, remainingContent, suppliedDiffs } from "./changes.ts";
import type {
	ContentCaptureObservation,
	EffectiveDeclaration,
	TargetCoverageObservation,
	Json,
	JsonObject,
	QueryObservation,
	RequestView,
	ResultPart,
	ResultView,
	SourceText,
	SourceSelection,
	SuppliedContent,
	SuppliedToolResult,
} from "../presentation.ts";
import type { ResultFamily } from "./request.ts";
import { selectDiff } from "../diff/formats.ts";
import { structuredCodeParts } from "./structured-code.ts";
import { groupedSearchParts } from "./grouped-search.ts";
import { rankedSearchParts } from "./ranked-search.ts";
import { sourceOutlineParts } from "./source-outline.ts";
import { arrayItem, description, hasPhrase, hasType, nonblank, object, parseJson, propertyEntries, schemaProperty, stringAt, uniqueProperty } from "./schema.ts";

function originalContent(indexes?: readonly number[]): ResultPart {
	return { kind: "original-content", ...(indexes && { indexes }) };
}

function resultView(parts: readonly ResultPart[], extra: Omit<ResultView, "parts"> = {}): ResultView {
	const nonempty = parts.length === 0 ? [originalContent()] : parts;
	return { parts: nonempty as readonly [ResultPart, ...ResultPart[]], ...extra };
}

export function originalResult(result: SuppliedToolResult): ResultView {
	const diffs = suppliedDiffs(result, resultObjects(result)).filter(part => selectDiff(part.representations));
	if (!diffs.length) return withDiagnostics(resultView([]), result);
	const remaining = remainingContent(result, diffs);
	return withDiagnostics(resultView(remaining.length ? [...diffs, originalContent(remaining)] : diffs), result);
}

function allText(content: readonly SuppliedContent[]): readonly string[] | undefined {
	if (content.length === 0 || !content.every((item) => item.kind === "text")) return undefined;
	return content.map((item) => item.kind === "text" ? item.text : "");
}

function schemaAllowsString(schema: Json | undefined): boolean {
	const root = object(schema);
	if (!root) return false;
	if (root.type === "string") return true;
	for (const key of ["anyOf", "oneOf"] as const) {
		const branches = root[key];
		if (Array.isArray(branches) && branches.some((entry) => schemaAllowsString(entry))) return true;
	}
	return false;
}

function nativeTextRead(declaration: EffectiveDeclaration): boolean {
	if (declaration.input.kind !== "json") return false;
	return hasPhrase(declaration.description, "read the contents of a file")
		&& propertyEntries(object(declaration.input.schema)).some(([_key, property]) => hasPhrase(description(property), "path to the file to read"));
}

function sourceDetails(result: SuppliedToolResult, request: Extract<RequestView, { kind: "source.symbol" | "source.enclosing" }>) {
	const details = object(result.details);
	if (!details) return undefined;
	if (request.kind === "source.enclosing" && details.line !== undefined && details.line !== request.line1) return undefined;
	if (details.path !== undefined && details.path !== request.path) return undefined;
	return details;
}

function reportedSourceSelection(result: SuppliedToolResult, request: RequestView | undefined): SourceSelection | undefined {
	if (request?.kind !== "source.symbol" && request?.kind !== "source.enclosing") return undefined;
	const details = sourceDetails(result, request);
	if (!details) return undefined;
	const name = stringAt(details, "name"), kind = stringAt(details, "kind");
	const symbol = name?.trim() || kind?.trim() ? { ...(name?.trim() ? { name } : {}), ...(kind?.trim() ? { kind } : {}) } : undefined;
	const positive = (value: Json | undefined): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
	const first = positive(details.startLine), end = positive(details.endLine);
	const outerStart = positive(details.enclosingStartLine), outerEnd = positive(details.enclosingEndLine);
	const corroboratedFailure = details.found === false && request.kind === "source.enclosing" && details.line === request.line1
		&& Boolean(name?.trim()) && Boolean(kind?.trim()) && first !== undefined && end !== undefined
		&& first <= request.line1 && request.line1 <= end && outerStart === first && outerEnd === end;
	if (details.found === false && !object(details.selection) && !corroboratedFailure) return undefined;
	const last = first !== undefined && end !== undefined && end < first ? undefined : end;
	const range = first !== undefined || last !== undefined
		? { ...(first === undefined ? {} : { firstLine1: first }), ...(last === undefined ? {} : { lastLine1: last }) } : undefined;
	const partial = details.partial === true;
	const enclosingRange = partial && first !== undefined && last !== undefined && outerStart !== undefined && outerEnd !== undefined
		&& outerStart <= first && last <= outerEnd ? { firstLine1: outerStart, lastLine1: outerEnd } : undefined;
	const bounds = partial ? enclosingRange : first !== undefined && last !== undefined
		? { firstLine1: first, lastLine1: last } : undefined;
	if (request.kind === "source.enclosing" && bounds
		&& (request.line1 < bounds.firstLine1 || request.line1 > bounds.lastLine1)) return undefined;
	if (!symbol && !range && !partial) return undefined;
	return { path: request.path, ...(symbol ? { symbol } : {}), ...(range ? { range } : {}),
		...(partial ? { partial: true } : {}), ...(enclosingRange ? { enclosingRange } : {}) };
}

function locatedSourceResult(result: SuppliedToolResult, request: RequestView | undefined, selection: SourceSelection | undefined): ResultView | undefined {
	if (result.isError || (request?.kind !== "source.symbol" && request?.kind !== "source.enclosing")) return undefined;
	const details = object(result.details);
	if (!details || details.found === false || details.truncated === true || object(details.truncation)?.truncated === true) return undefined;
	const start = selection?.range?.firstLine1, end = selection?.range?.lastLine1;
	const kind = selection?.symbol?.kind, name = selection?.symbol?.name;
	if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 1
		|| typeof end !== "number" || !Number.isSafeInteger(end) || end < start || !kind || !name) return undefined;
	const texts = allText(result.content);
	if (!texts || texts.length !== 1) return undefined;
	const text = texts[0];
	if (text === undefined) return undefined;
	const lineCount = end - start + 1;
	if (!Number.isSafeInteger(lineCount) || lineCount > text.length + 1) return undefined;

	const basename = request.path.split(/[\\/]/).at(-1);
	const header = text.split("\n", 1)[0];
	const symbol = `${kind} ${name}`;
	if (!basename || !header || !(header.startsWith(`${symbol}  `) || header.startsWith(`${symbol} (`))
		|| !header.includes(`  ${basename}:${start}-${end}`)) return undefined;
	const footer = codeFooter(text);
	if (footer && (footer.failed || footer.truncated)) return undefined;
	if (!footer && /\n\nresult (?:ok|error)\n/.test(text)) return undefined;
	const sourceEnd = footer?.offset ?? text.length;
	let sourceStart = sourceEnd;
	for (let index = 0; index < lineCount; index++) {
		const newline = text.lastIndexOf("\n", sourceStart - 1);
		if (newline < 0) return undefined;
		sourceStart = newline;
	}
	sourceStart += 1;
	const prefix = text.slice(0, sourceStart);
	const gap = prefix.slice(header.length);
	if (gap !== "\n\n" && !(details.readRecorded === false && /^\n\nWarning: [^\n]+\n\n$/.test(gap))) return undefined;
	const source = text.slice(sourceStart, sourceEnd);
	const suffix = text.slice(sourceEnd);
	const partial = selection?.partial === true;
	const enclosingRange = selection?.enclosingRange;
	const ordinaryHeader = `${symbol}  ${basename}:${start}-${end}`;
	const partialHeader = enclosingRange ? `${ordinaryHeader} (partial of ${enclosingRange.firstLine1}-${enclosingRange.lastLine1})` : undefined;
	const redundant = header === ordinaryHeader || (partial && header === partialHeader);
	const retainedPrefix = redundant ? gap.slice(2) : prefix;
	return resultView([...(retainedPrefix ? [{ kind: "text" as const, text: retainedPrefix }] : []),
		{ kind: "source", path: request.path, source: { text: source, firstLine1: start } },
		...(suffix && footer ? footer.parts : [])]);
}

function nativeStart(request: RequestView | undefined): number | null {
	if (request?.kind !== "source.lines") return null;
	return request.firstLine1 === undefined ? 1 : request.firstLine1;
}

// Pi splits on LF. At a confirmed cut, the preceding CR belongs to the omitted separator.
function beforeLineBreak(text: string): string {
	return text.endsWith("\r") ? text.slice(0, -1) : text;
}

function sourceResult(
	result: SuppliedToolResult,
	declaration: EffectiveDeclaration | undefined,
	request: RequestView | undefined,
	selection: SourceSelection | undefined,
): ResultView | undefined {
	const located = locatedSourceResult(result, request, selection);
	if (located) return located;
	const anchored = anchoredRead(result, request);
	if (anchored) return resultView(anchored);
	if (request?.kind === "source.lines" && request.lineEncoding !== undefined) return undefined;
	const native = declaration ? nativeTextRead(declaration) : request?.kind === "source.lines";
	if (result.isError || (!native && !schemaAllowsString(declaration?.outputSchema))) return undefined;
	const texts = allText(result.content);
	if (!texts || texts.length !== 1) return undefined;
	const text = texts[0];
	if (text === undefined) return undefined;
	if (native && /^Read image file \[image\/[^\]\r\n]+\]\r?\n\[Image omitted: [^\r\n]+\]/.test(text)) return undefined;
	const truncation = object(object(result.details)?.truncation);
	const suppliedSource = truncation ? stringAt(truncation, "content") : undefined;
	if (suppliedSource !== undefined && text.startsWith(suppliedSource)) {
		const parts: ResultPart[] = [];
		const remainder = text.slice(suppliedSource.length);
		const body = native && truncation?.truncated === true ? beforeLineBreak(suppliedSource) : suppliedSource;
		if (remainder) {
			const footer = native && truncation?.truncated === true
				? /^\n\n\[Showing lines (\d+)-(\d+) of (\d+)(?: \([\d.]+ ?[kKmMgG]?[bB] limit\))?\. Use offset=(\d+) to continue\.\]$/.exec(remainder) : null;
			const start = nativeStart(request);
			const count = footer && (suppliedSource.length || truncation?.outputLines === 1) ? body.split("\n").length : 0;
			const valid = footer && count > 0 && request?.kind === "source.lines" && !/\r(?!\n)/.test(body)
				&& footer.slice(1).every(value => Number.isSafeInteger(Number(value)) && Number(value) > 0)
				&& (start === null || Number(footer[1]) === start)
				&& (truncation?.outputLines == null || truncation.outputLines === count)
				&& Number(footer[2]) - Number(footer[1]) + 1 === count
				&& Number(footer[3]) >= Number(footer[2]) && Number(footer[4]) === Number(footer[2]) + 1;
			if (suppliedSource || valid) parts.push({ kind: "source", source: { text: body,
				...(valid && start === null ? { firstLine1: Number(footer[1]) } : {}) } });
			parts.push(valid ? { kind: "coverage", reason: "truncated", producerText: remainder }
				: { kind: "notice", text: remainder, severity: "info", origin: "producer" });
		}
		else if (suppliedSource) parts.push({ kind: "source", source: { text: body } });
		return resultView(parts);
	}
	if (truncation?.truncated === true) return undefined;
	const footer = native ? /\n\n\[(\d+) more lines in file\. Use offset=(\d+) to continue\.\]$/.exec(text) : null;
	if (footer) {
		if (request?.kind !== "source.lines") return undefined;
		const firstLine = nativeStart(request);
		if (firstLine === null) return undefined;
		const limit = request.lineLimit;
		const body = text.slice(0, footer.index);
		if (typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 && Number.isSafeInteger(firstLine) && firstLine > 0
			&& Number.isSafeInteger(Number(footer[1])) && Number(footer[1]) > 0
			&& Number.isSafeInteger(firstLine + limit) && Number(footer[2]) === firstLine + limit
			&& body.split("\n").length === limit) {
			return resultView([{ kind: "source", source: { text: beforeLineBreak(body) } },
				{ kind: "coverage", reason: "continuation", producerText: text.slice(footer.index) }]);
		}
		if (limit !== undefined && (limit === null || !Number.isSafeInteger(limit) || text.split("\n").length > limit)) return undefined;
	}
	if (native && /\n\n\[(?:Showing lines |Line \d+ is )[^\n]*\]$/.test(text)) return undefined;
	const source: SourceText = { text };
	return resultView([{ kind: "source", source }]);
}

function textMatches(content: readonly SuppliedContent[], candidate: string): readonly number[] {
	const indexes: number[] = [];
	for (let index = 0; index < content.length; index++) {
		const item = content[index];
		if (item?.kind === "text" && item.text === candidate) indexes.push(index);
	}
	return indexes;
}

function nonNegativeInteger(value: Json | undefined): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function captureFacts(
	family: ResultFamily,
	content: readonly SuppliedContent[],
	details: JsonObject | undefined,
): ContentCaptureObservation | undefined {
	if (!["shell", "session", "search", "search-text", "source"].includes(family) || !content.length) return undefined;
	if (details) {
		const candidate = details;
		const truncation = object(candidate.truncation);
		const fullOutputPath = nonblank(candidate.full_output_path, candidate.fullOutputPath);
		const output = stringAt(candidate, "output");
		const contentLinked = output !== undefined && textMatches(content, output).length > 0;
		const explicitlyContentScoped = typeof candidate.content_truncated === "boolean"
			|| typeof candidate.contentTruncated === "boolean";
		const nested = typeof truncation?.truncated === "boolean" ? truncation.truncated : undefined;
		if (nested === undefined && !contentLinked && !explicitlyContentScoped) return undefined;
		const logPath = nonblank(candidate.log_path, candidate.logPath);
		const omittedBytes = truncation?.truncated === true && nonNegativeInteger(truncation.totalBytes)
			&& nonNegativeInteger(truncation.outputBytes) && truncation.totalBytes >= truncation.outputBytes
			? truncation.totalBytes - truncation.outputBytes : candidate.omittedBytes ?? candidate.omitted_bytes;
		const truncated = candidate.content_truncated === true || candidate.contentTruncated === true || (contentLinked && candidate.truncated === true);
		const capture: ContentCaptureObservation = {
			...(truncated ? { producerTruncated: true } : nested !== undefined ? { producerTruncated: nested } : {}),
			...(nonNegativeInteger(omittedBytes) ? { omittedBytes } : {}),
			...(fullOutputPath === undefined ? {} : { fullOutputPath }),
			...(logPath === undefined ? {} : { logPath }),
		};
		if (Object.keys(capture).length > 0) return capture;
	}
	return undefined;
}

function failureMessage(candidate: JsonObject): boolean {
	return candidate.error === true || !!nonblank(candidate.error, object(candidate.error)?.message, candidate.failure_message, candidate.failureMessage);
}

function shellFailure(candidate: JsonObject): boolean {
	return failureMessage(candidate) || reportedOutcome(candidate.status) === "reported-failure";
}

function reportedFailure(family: ResultFamily, objects: readonly JsonObject[]): true | undefined {
	if ((family === "shell" || family === "session") && objects.some(shellFailure)) return true;
	if ((family === "web" || family === "web-fetch") && objects.some(candidate => candidate.error === true
		|| nonblank(candidate.error, object(candidate.error)?.message))) return true;
	return undefined;
}

function reportsRunning(candidate: JsonObject): boolean {
	return candidate.running === true || [candidate.status, candidate.state].some(state => state === "running" || state === "active");
}

function processInteger(first: Json | undefined, second: Json | undefined): number | null | undefined {
	if (first != null && second != null && first !== second) return null;
	const value = first ?? second;
	if (value == null) return undefined;
	return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

function shellChannels(result: SuppliedToolResult) {
	return resultObjects(result).map(fields => {
		const id = processInteger(fields.session_id, fields.sessionId);
		return { fields, id: id !== undefined && !nonNegativeInteger(id) ? null : id };
	});
}

function inSessionScope(id: number | null | undefined, target: number | null | undefined): boolean {
	return id === undefined || (id !== null && id === target);
}

export function scopedShellFailure(result: SuppliedToolResult, requestedId: number | undefined): boolean {
	return shellChannels(result).some(({ fields, id }) => inSessionScope(id, requestedId) && shellFailure(fields));
}

function shellReports(family: "shell" | "session", request: RequestView | undefined, result: SuppliedToolResult) {
	const channels = shellChannels(result);
	const ids = new Set(channels.flatMap(({ id }) => id === undefined ? [] : [id]));
	const [first] = ids;
	const reportedId = ids.size > 1 ? null : first;
	const requestedId = request && "sessionId" in request ? request.sessionId : null;
	const target = family === "session" ? requestedId : reportedId;

	// Diagnostics belong to individual channels. Process facts require agreement across them.
	const local = channels.flatMap(({ fields, id }) => inSessionScope(id, target) ? [fields] : []);
	const canObserveProcess = family === "shell"
		? request === undefined || request.kind === "shell.launch"
		: request?.kind === "session.poll" || request?.kind === "session.send" || request?.kind === "session.terminate";
	const bound = canObserveProcess && reportedId !== null && (reportedId === undefined || reportedId === target);

	const output = bound ? reportedValue(local, "output", value => typeof value === "string")
		: channels.some(({ fields }) => fields.output !== undefined) ? null : undefined;
	const producerFailure = reportedFailure(family, local);
	const callSucceeded = !result.isError && !producerFailure;
	const processTarget = bound ? { sessionId: reportedId } : canObserveProcess && family === "shell" ? null : undefined;
	return { local, processTarget, output, producerFailure, callSucceeded };
}

function processObservation(reports: ReturnType<typeof shellReports>): ResultView["process"] {
	const { local, processTarget, output, producerFailure, callSucceeded } = reports;
	if (!processTarget) return processTarget;
	const { sessionId } = processTarget;

	let exitCode: number | undefined;
	let signal: string | undefined;
	for (const candidate of local) {
		const code = processInteger(candidate.exit_code, candidate.exitCode);
		const reportedSignal = nonblank(candidate.signal);
		if (code === null || (exitCode !== undefined && code !== undefined && exitCode !== code)) return null;
		if (signal && reportedSignal && signal !== reportedSignal) return null;
		exitCode ??= code;
		signal ??= reportedSignal;
	}

	const running = local.some(reportsRunning);
	const inactive = local.some(candidate => candidate.running === false);
	const exited = exitCode !== undefined || signal !== undefined
		|| (!producerFailure && local.some(candidate => candidate.status === "exited" || candidate.state === "exited"));
	if (running && (inactive || exited)) return null;
	if (exited) return { state: "exited", ...(exitCode === undefined ? {} : { exitCode }), ...(signal ? { signal } : {}) };
	if (running) return { state: "active", ...(sessionId === undefined ? {} : { sessionId }) };

	// Only a successful call can imply continuation without an explicit process report.
	if (!callSucceeded) return undefined;
	if (inactive) return null;
	if (sessionId === undefined) return undefined;
	const states = local.flatMap(candidate => [candidate.status, candidate.state]).filter(value => value != null);
	if (states.length) return states.every(value => value === "completed" || value === "complete") ? undefined : null;
	const chunk = local.some(candidate => nonblank(candidate.chunkId) !== undefined && nonNegativeInteger(candidate.originalTokenCount)
		&& typeof candidate.wallTimeSeconds === "number" && Number.isFinite(candidate.wallTimeSeconds) && candidate.wallTimeSeconds >= 0);
	return output != null || chunk ? { state: "active", sessionId } : null;
}

function reportedValue<T extends string | boolean>(
	objects: readonly JsonObject[], key: "output" | "applied", isValue: (value: Json) => value is T,
): T | null | undefined {
	let agreed: T | null | undefined;
	for (const candidate of objects) {
		const value = candidate[key];
		if (value === undefined) continue;
		if (value === null || key === "output" && !isValue(value)) { agreed ??= null; continue; }
		if (!isValue(value) || (agreed != null && value !== agreed)) return null;
		agreed = value;
	}
	return agreed;
}

function terminationReceipt(objects: readonly JsonObject[], process: ResultView["process"]): ResultView["termination"] {
	const receipts = objects.map(candidate => candidate.termination).filter(value => value !== undefined);
	const first = receipts[0];
	if (first !== "requested" && first !== "already-exited") return undefined;
	if (first === "already-exited" && (process?.state === "active" || objects.some(reportsRunning))) return undefined;
	return receipts.every(value => value === first) ? first : undefined;
}

function resultObjects(result: SuppliedToolResult): readonly JsonObject[] {
	const candidates = [object(result.structuredContent), object(result.details)].filter((candidate): candidate is JsonObject => candidate !== undefined);
	return candidates;
}

function targetCoverageObservation(family: ResultFamily, objects: readonly JsonObject[], request: RequestView | undefined): TargetCoverageObservation | undefined {
	const kind = family === "web-fetch" ? "fetch"
		: family === "web" && request?.kind === "web.search" ? "search"
		: family === "code" && (request?.kind === "code.diagnostics" || request?.kind === "code.workspace-diagnostics") ? "diagnostics" : undefined;
	if (!kind) return undefined;
	let observation: TargetCoverageObservation | undefined;
	for (const candidate of objects) {
		let completedTargets: Json | undefined;
		let attemptedTargets: Json | undefined;
		if (kind === "fetch") {
			if (!("successful" in candidate) || !("urlCount" in candidate)) continue;
			completedTargets = candidate.successful;
			attemptedTargets = candidate.urlCount;
		} else if (kind === "search") {
			if (!("successfulQueries" in candidate) || !("queryCount" in candidate)) continue;
			completedTargets = candidate.successfulQueries;
			attemptedTargets = candidate.queryCount;
		} else {
			const counts = object(candidate.outcomeCounts);
			if (!counts || !("filesChecked" in candidate)) continue;
			const outcomes = ["clean", "findings", "unsupported", "unavailable", "failed", "too_large", "inconclusive"];
			if (!nonNegativeInteger(counts.clean) || !nonNegativeInteger(counts.findings) || !nonNegativeInteger(candidate.filesChecked)) return undefined;
			let total = 0;
			for (const key of outcomes) {
				const value = counts[key];
				if (value === undefined) continue;
				if (!nonNegativeInteger(value)) return undefined;
				total += value;
			}
			if (total > candidate.filesChecked) return undefined;
			completedTargets = counts.clean + counts.findings;
			attemptedTargets = candidate.filesChecked;
		}
		if (!nonNegativeInteger(completedTargets) || !nonNegativeInteger(attemptedTargets) || attemptedTargets < completedTargets) return undefined;
		if (observation && (observation.completedTargets !== completedTargets || observation.attemptedTargets !== attemptedTargets)) return undefined;
		observation = { kind, completedTargets, attemptedTargets };
	}
	return observation;
}

function applicationEffect(objects: readonly JsonObject[], request: RequestView | undefined,
	empty = false, preview = false): ResultView["effect"] {
	const applied = reportedValue(objects, "applied", value => typeof value === "boolean");
	if (applied === null) return "unknown";
	if (applied) return "applied";
	if (preview && applied === undefined || (applied === false || empty) && request && "intent" in request && request.intent === "preview") return "preview";
	return applied === false ? "not-applied" : empty ? "no-changes" : undefined;
}

function editResult(family: "replacement" | "patch", result: SuppliedToolResult, request?: RequestView): ResultView {
	const objects = resultObjects(result).flatMap(channel => {
		const nested = object(channel.result);
		if (!nested) return [channel];
		return [channel, previewReport(channel) ? { ...nested, preview: true } : nested];
	});
	const change = changeReports(objects);
	const diffs = suppliedDiffs(result, objects);
	const remaining = remainingContent(result, diffs, request);
	const parts: ResultPart[] = [...diffs, ...change.diffs, ...change.parts];
	const { callOutcome, canFold } = applicationFacts(change.parts);
	const reported = parts.some(part => part.kind === "diff" && part.origin === "reported");
	const preview = !reported && !change.files.size && !change.empty && callOutcome !== "reported-complete"
		&& (objects.some(previewReport) || parts.some(part => part.kind === "diff" && part.origin === "preview"));
	const effect = applicationEffect(change.actual, request, change.empty && !reported, preview);

	const limited = !canFold || effect === "not-applied" || effect === "no-changes";
	const reason = result.isError && !hasResultContent(result.content) && nonblank(result.details);
	const failure = objects.some(failureMessage);
	const notes = diagnosticParts(reason ? [...objects, { error: reason }] : objects, [],
		limited ? "limited" : result.isError || failure ? "failure" : "errors");
	const clean = !failure && !notes.length && !result.isError && !limited && (!effect || effect === "applied")
		&& !(request && "intent" in request && request.intent === "preview")
		&& !(request?.kind === "change.replacements" && request.incomplete)
		&& !objects.some(candidate => [candidate.status, candidate.outcome].some(value => value !== undefined && !reportedOutcome(value))
			|| candidate.partial === true || candidate.truncated === true || object(candidate.truncation)?.truncated === true || previewReport(candidate));
	const { body, complete } = editContent(result, request, { family, objects, parts, remaining, clean });
	const extra = notes.filter(note => note.kind !== "notice" || !change.parts.some(p => p.kind === "notice" && p.text === note.text)
		&& !remaining.some(index => {
			const block = result.content[index];
			return block?.kind === "text" && block.text.includes(note.text);
		}));
	return resultView([...parts, ...body, ...extra], {
		...(failure && { reportedFailure: true }),
		...(change.files.size && { fileOutcomes: change.files }),
		...(effect && { effect }),
		...(complete && { completeEditReceipt: true }),
	});
}

const saveErrorFields = ["fullOutputError", "full_output_error"] as const;
const errors = ["failure_message", "failureMessage", "error", "errors"] as const;
const warnings = ["warning", "warnings"] as const;
const explanations = ["reason", "message"] as const;
const sessionNotes = [...explanations, "note", "diagnostics"] as const;

// A diagnostic has a role in a particular report. Unclaimed fields stay in inspection.
function diagnosticParts(objects: readonly JsonObject[], body: readonly SuppliedContent[],
	scope: "errors" | "failure" | "limited" | "session"): ResultPart[] {
	const parts: ResultPart[] = [];
	const seen = new Map<string, number>();
	const collect = (severity: "error" | "warning" | "info", fields: readonly string[]) => {
		for (const candidate of objects) for (const field of fields) {
			const value = candidate[field];
			if (value == null) continue;
			// Two channels can repeat a list. Keep repeated entries within the list itself.
			const counts = Array.isArray(value) ? new Map<string, number>() : undefined;
			for (const item of Array.isArray(value) ? value : [value]) {
				const text = nonblank(item, object(item)?.message);
				if (!text || body.some(block => block.kind === "text" && block.text.includes(text))) continue;
				const count = (counts?.get(text) ?? 0) + 1;
				counts?.set(text, count);
				if (count <= (seen.get(text) ?? 0)) continue;
				seen.set(text, count);
				parts.push({ kind: "notice", severity, text, origin: "producer" });
			}
		}
	};
	collect("error", errors);
	if (scope === "session" || scope === "limited") collect("warning", warnings);
	if (scope === "session") collect("info", sessionNotes);
	else if (scope !== "errors") collect("info", explanations);
	return parts;
}

function withDiagnostics(view: ResultView, result: SuppliedToolResult, family?: ResultFamily): ResultView {
	const limited = family === "code" && view.parts.some(part => part.kind === "coverage" && part.reason === "truncated");
	const failed = result.isError || view.reportedFailure;
	if (!limited && (!failed || !family && hasResultContent(result.content))) return view;
	const objects = resultObjects(result);
	const reason = failed && !hasResultContent(result.content) && nonblank(result.details);
	const notes = diagnosticParts(reason ? [...objects, { error: reason }] : objects, result.content,
		limited ? "limited" : failed ? "failure" : "errors").filter(note => note.kind !== "notice"
			|| !view.parts.some(part => part.kind === "notice" && part.text === note.text));
	if (!notes.length) return view;
	return { ...view, parts: [...view.parts, ...notes] };
}

function processCapture(family: "shell" | "session", body: readonly SuppliedContent[], details: JsonObject | undefined,
	local: readonly JsonObject[]): ContentCaptureObservation | undefined {
	const capture = details && local.includes(details) ? captureFacts(family, body, details) : undefined;
	const reasons = new Set<string>();
	for (const channel of local) for (const key of saveErrorFields) {
		const reason = nonblank(channel[key]);
		if (reason) reasons.add(reason);
	}
	if (!reasons.size) return capture;

	const fullOutputErrors = Array.from(reasons, reason => {
		const notice = `Could not save the full output: ${reason}`;
		const inBody = body.some(item => item.kind === "text" && (item.text.includes(`${notice}]`) || item.text.endsWith(notice)));
		return { reason, inBody };
	});
	return { ...capture, fullOutputErrors };
}

function shellResult(family: "shell" | "session", result: SuppliedToolResult, request: RequestView | undefined): ResultView {
	const reports = shellReports(family, request, result);
	const { local, processTarget, output, producerFailure, callSucceeded } = reports;
	const outputReceipt = request?.kind === "session.poll" && callSucceeded && output != null
		? (output.length ? "received" : "empty") : undefined;
	const process = processObservation(reports);
	const termination = processTarget && request?.kind === "session.terminate" && callSucceeded
		? terminationReceipt(local, process) : undefined;

	const hasContent = hasResultContent(result.content);
	const body: readonly SuppliedContent[] = !hasContent && output != null ? [{ kind: "text", text: output }] : result.content;
	const details = object(result.details);
	const capture = processCapture(family, body, details, local);
	const failed = !callSucceeded || process?.state === "exited" && (process.signal || (process.exitCode ?? 0) !== 0);
	const reason = result.isError && !hasContent && nonblank(result.details);
	const parts = diagnosticParts(reason ? [...local, { error: reason }] : local, body,
		family === "session" ? "session" : failed ? "limited" : "errors");
	if (hasContent) parts.push(originalContent());
	else if (output) parts.push({ kind: "text", text: output });
	const textBody = body.flatMap(item => item.kind === "text" && item.text ? [item.text] : []);
	for (const field of ["stdout", "stderr", "code"]) {
		if (field === "stdout" && textBody.length || field === "code" && !failed) continue;
		const texts = new Set(local.map(fields => nonblank(fields[field])));
		for (const text of texts) if (text && !textBody.some(line => line.includes(text.trim()))) {
			parts.push({ kind: "text", text: field + ": " + text });
		}
	}

	return resultView(parts, {
		...(producerFailure && { reportedFailure: producerFailure }),
		...(process !== undefined && { process }),
		...(termination && { termination }),
		...(output === undefined ? {} : { output }),
		...(outputReceipt && { outputReceipt }),
		...(capture && { contentCapture: capture }),
	});
}

function queryResultsField(declaration: EffectiveDeclaration): string | undefined {
	return uniqueProperty(object(declaration.outputSchema), (_key, field) => {
		const item = arrayItem(field);
		return hasType(schemaProperty(item, "query"), "string")
			&& (hasType(schemaProperty(item, "answer"), "string") || arrayItem(schemaProperty(item, "results")) !== undefined
				|| hasType(schemaProperty(item, "error"), "string"));
	})?.[0];
}

function queryReport(root: JsonObject, field: string): Extract<ResultPart, { kind: "query-results" }> | undefined {
	if (!Array.isArray(root[field])) return undefined;
	const items: QueryObservation[] = [];
	for (const value of root[field]) {
		const item = object(value);
		if (!item) continue;
		const query = nonblank(item.query), answer = nonblank(item.answer), error = nonblank(item.error, object(item.error)?.message);
		const sources = Array.isArray(item.results) ? item.results.flatMap(entry => {
			const source = object(entry);
			const url = nonblank(source?.url), title = nonblank(source?.title), snippet = nonblank(source?.snippet);
			return url || title || snippet ? [{ ...(url && { url }), ...(title && { title }), ...(snippet && { snippet }) }] : [];
		}) : undefined;
		const reported = sources && (sources.length || Array.isArray(item.results) && item.results.length === 0);
		if (query || answer || error || reported) items.push({ ...(query && { query }), ...(answer && { answer }),
			...(error && { error }), ...(reported && { sources }) });
	}
	const responseId = nonblank(root.responseId), fetchId = nonblank(root.fetchId);
	return { kind: "query-results", items, ...(responseId && { responseId }), ...(fetchId && { fetchId }) };
}

function queryResults(result: SuppliedToolResult, candidates: readonly JsonObject[], field: string, consumed: Set<number>) {
	const parts: ResultPart[] = [];
	const shared = candidates.flatMap(root => queryReport(root, field) ?? []);
	if (shared.length === 2 && isDeepStrictEqual(shared[0], shared[1])) shared.pop();
	parts.push(...shared);
	const decoded: JsonObject[] = [];
	for (const [index, content] of result.content.entries()) {
		if (content.kind !== "text") continue;
		const root = object(parseJson(content.text));
		if (!root) continue;
		const report = queryReport(root, field);
		if (!report) continue;
		consumed.add(index);
		decoded.push(root);
		if (!shared.some(p => isDeepStrictEqual(p.items, report.items) && (!report.responseId || report.responseId === p.responseId)
			&& (!report.fetchId || report.fetchId === p.fetchId))) parts.push(report);
	}
	parts.push(...diagnosticParts(decoded, result.content.filter((_, i) => !consumed.has(i)), "errors"));
	const reports = [...candidates, ...decoded];
	const failed = reportedFailure("web", reports);
	const explicitlyEmpty = reports.some(root => Array.isArray(root[field]) && !root[field].length);
	if (explicitlyEmpty && !result.isError && !failed && !parts.some(p => p.kind === "notice" || p.kind === "query-results" && p.items.length)) {
		parts.unshift({ kind: "text", text: "No results" });
	}
	return { parts, failed };
}

function makeResult(
	family: ResultFamily,
	declaration: EffectiveDeclaration | undefined,
	result: SuppliedToolResult,
	request?: RequestView,
	queryField?: string,
): ResultView {
	const candidates = resultObjects(result);
	const parts: ResultPart[] = [];
	const consumed = new Set<number>();
	const sourceSelection = family === "source" ? reportedSourceSelection(result, request) : undefined;
	const queries = family === "web" && queryField !== undefined ? queryResults(result, candidates, queryField, consumed) : undefined;
	if (queries) for (const part of queries.parts) parts.push(part);

	if (family === "search" && request?.kind === "search.symbols") {
		const ranked = rankedSearchParts(result, request);
		if (ranked) return resultView(ranked);
	}

	if (family === "code" && request?.kind === "search.ast") {
		const groups = groupedSearchParts(result);
		if (groups) return resultView(groups);
	}

	if (family === "code" && (request?.kind === "code.outline" || request?.kind === "code.document-symbols" || request?.kind === "code.module-report" || request?.kind === "code.navigation")) {
		const structured = structuredCodeParts(result, request.kind, request.kind === "code.navigation" ? request.operation : undefined);
		if (structured) return resultView(structured.parts, structured.reportedFailure ? { reportedFailure: true } : {});
	}

	if (family === "source") {
		const outline = sourceOutlineParts(result, request);
		if (outline) {
			const capture = captureFacts(family, result.content, object(result.details));
			return resultView(outline, { ...(sourceSelection ? { sourceSelection } : {}), ...(capture ? { contentCapture: capture } : {}) });
		}

		const source = sourceResult(result, declaration, request, sourceSelection);
		if (source) {
			const capture = captureFacts(family, result.content, object(result.details));
			return { ...source, ...(capture ? { contentCapture: capture } : {}), ...(sourceSelection ? { sourceSelection } : {}) };
		}
	}

	if (family === "search-text" || request?.kind === "search.text" || request?.kind === "search.literal-any") {
		const decoded = searchTextParts(result, declaration, request);
		if (decoded) {
			const capture = captureFacts(family, result.content, object(result.details));
			return resultView(decoded, capture ? { contentCapture: capture } : {});
		}
	}

	if (family === "search") {
		const listing = fileListParts(result, declaration, request);
		const capture = listing ? captureFacts(family, result.content, object(result.details)) : undefined;
		if (listing) return resultView(listing, capture ? { contentCapture: capture } : {});
	}

	const targetCoverage = targetCoverageObservation(family, candidates, request);
	const failure = queries ? queries.failed : reportedFailure(family, candidates);

	const capture = captureFacts(family, result.content, object(result.details));

	const remaining = result.content.flatMap((_item, index) => consumed.has(index) ? [] : [index]);
	if (remaining.length || !result.content.length) parts.push(originalContent(remaining.length === result.content.length ? undefined : remaining));
	const effect = request && "intent" in request ? applicationEffect(candidates, request) : undefined;
	return resultView(parts, {
		...(capture === undefined ? {} : { contentCapture: capture }),
		...(targetCoverage === undefined ? {} : { targetCoverage }),
		...(failure === undefined ? {} : { reportedFailure: failure }),
		...(effect && { effect }),
		...(sourceSelection === undefined ? {} : { sourceSelection }),
	});
}

export function compileResult(family: ResultFamily, declaration: EffectiveDeclaration | undefined,
	fixedLaunch = false): (result: SuppliedToolResult, request?: RequestView) => ResultView {
	if (family === "shell" || family === "session") return (result, request) => {
		const explicitExit = fixedLaunch && request?.kind === "uninterpreted"
			&& resultObjects(result).some(row => typeof processInteger(row.exit_code, row.exitCode) === "number");
		return shellResult(family, result, explicitExit ? undefined : request);
	};

	if (family === "replacement" || family === "patch") return (result, request) => editResult(family, result, request);
	const queryField = declaration && queryResultsField(declaration);
	return (result, request) => {
		const view = makeResult(family, declaration, result, request, queryField);
		const projected = withDiagnostics(resultMetadata(view, result, codeEnvelope(result, request)), result, family);
		if (family === "source" && (request?.kind === "source.symbol" || request?.kind === "source.enclosing")) {
			const details = sourceDetails(result, request);
			const warnings = Array.isArray(details?.warnings)
				? details.warnings.filter((value): value is string => typeof value === "string" && value.length > 0) : [];
			const text = result.content.flatMap(item => item.kind === "text" ? [item.text] : []).join("\n");
			const alreadyReported = details?.found === false && warnings.length > 0 && text.includes(`Warnings: ${warnings.join("; ")}`);
			if (warnings.length > 0 && !alreadyReported) {
				const notices: ResultPart[] = warnings.map(warning => ({ kind: "notice", severity: "warning", origin: "producer", text: `Warning: ${warning}` }));
				return { ...projected, parts: [notices[0]!, ...notices.slice(1), ...projected.parts] };
			}
		}
		if (request?.kind !== "source.lines") return projected;

		const withRequestSource = (part: ResultPart): ResultPart => {
			if (part.kind !== "source") return part;
			const path = part.path ?? request.path;
			const firstLine1 = !declaration || nativeTextRead(declaration) ? nativeStart(request) : null;
			const numberable = path === request.path && firstLine1 !== null && part.source.firstLine1 === undefined
				&& !/\r(?!\n)/.test(part.source.text) && (part.source.text !== "" || projected.parts.some(item => item.kind === "coverage"));
			return { ...part, path, source: numberable ? { ...part.source, firstLine1 } : part.source };
		};
		return { ...projected, parts: [withRequestSource(projected.parts[0]), ...projected.parts.slice(1).map(withRequestSource)] };
	};
}
