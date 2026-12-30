import type { ApplicationOutcome, FileOutcome, Json, JsonObject, ReportedChange, RequestView, ResultPart, SuppliedToolResult } from "../presentation.ts";
import { patchRepresentation, sameChanges, selectDiff } from "../diff/formats.ts";
import { anchoredDiffIdentifiers } from "./anchored-diff.ts";
import { nonblank, object } from "./schema.ts";
import { reportedOutcome } from "./result-metadata.ts";

type DiffPart = Extract<ResultPart, { kind: "diff" }>;

export function previewReport(report: JsonObject): boolean {
	return report.preview === true || report.origin === "preview";
}

function renderedCopy(text: string, diff: DiffPart, request: RequestView | undefined): boolean {
	const formats = diff.representations;
	if (text !== formats.numbered && text !== formats.unified && text !== formats.codex) return false;
	if (!formats.numbered || !formats.unified && !formats.codex) return true;
	const selected = selectDiff(formats);
	if (!selected || selected.parsed.scopeConflict || selected.text === text) return true;
	const other = selectDiff(representations(text))?.parsed;
	if (!other || other.scopeConflict) return false;
	if (request?.kind === "change.replacements") {
		const named = selected.parsed.sections[0]?.target ?? other.sections[0]?.target;
		if (named && request.requestedEdits.some(edit => edit.path !== named.path)) return false;
	}
	return sameChanges(selected.parsed.sections, other.sections);
}

function representations(text: string) {
	const format = patchRepresentation(text);
	return format === "unified" ? { unified: text } : format === "codex" ? { codex: text } : { numbered: text };
}

function aggregateDiffs(candidate: JsonObject, result: SuppliedToolResult): DiffPart[] {
	const origin = previewReport(candidate) ? "preview" : "reported";
	const diff = nonblank(candidate.diff), patch = nonblank(candidate.patch);
	const parts: DiffPart[] = [];
	if (patch && patchRepresentation(patch)) {
		const part: DiffPart = { kind: "diff", origin, representations: representations(patch) };
		if (!diff || patch === diff) return [part];
		const other = representations(diff);
		const display = selectDiff(other)?.parsed;
		const primary = other.numbered && selectDiff(part.representations)?.parsed;
		if (!display || other.numbered && (!primary || sameChanges(display.sections, primary.sections))) {
			return [{ ...part, representations: { ...part.representations, numbered: diff } }];
		}
		// Conflicting numbered output already has a place in the body, in its original order.
		if (other.numbered && result.content.some(block => block.kind === "text" && block.text === diff)) return [part];
		parts.push(part);
	}
	if (diff) parts.push({ kind: "diff", origin, representations: representations(diff) });
	return parts;
}

export function suppliedDiffs(result: SuppliedToolResult, objects: readonly JsonObject[]): DiffPart[] {
	const parts: DiffPart[] = [];
	for (const candidate of objects) for (const part of aggregateDiffs(candidate, result)) {
		const formats = part.representations;
		if (parts.some(p => p.origin === part.origin && p.representations.numbered === formats.numbered
			&& p.representations.unified === formats.unified && p.representations.codex === formats.codex)) continue;
		const identifiers = anchoredDiffIdentifiers(result, part);
		parts.push(identifiers.length ? { ...part, lineIdentifiers: identifiers } : part);
	}
	return parts;
}

export function remainingContent(result: SuppliedToolResult, parts: readonly DiffPart[], request?: RequestView) {
	return result.content.flatMap((block, i) => block.kind === "text"
		&& parts.some(part => renderedCopy(block.text, part, request)) ? [] : [i]);
}

function fileDiffParts(objects: readonly JsonObject[]): DiffPart[] {
	const repeated = new Set<string>();
	const parts: DiffPart[] = [];
	const seen = new Map<string, Map<string, number[]>>();
	for (const [index, candidate] of objects.entries()) {
		if (!Array.isArray(candidate.changes)) continue;
		const paths = new Set<string>();
		for (const value of candidate.changes) {
			const change = object(value);
			if (!change) continue;
			const path = nonblank(change.path), moveTo = nonblank(change.moveTo), numbered = nonblank(change.displayDiff);
			const origin = previewReport(change) || previewReport(candidate) ? "preview" : "reported";
			if (path && paths.has(path)) repeated.add(path);
			if (path) paths.add(path);
			if (objects.length > 1 && numbered) {
				const key = JSON.stringify([path, moveTo, origin]);
				const copies = seen.get(key) ?? new Map<string, number[]>();
				// Keep repetitions in a single list; collapse only the corresponding copies in other channels.
				const repeats = copies.get(numbered) ?? [];
				const occurrence = (repeats[index] ?? 0) + 1;
				repeats[index] = occurrence;
				copies.set(numbered, repeats);
				seen.set(key, copies);
				if (repeats.some((n, other) => other !== index && n >= occurrence)) continue;
			}
			if (numbered) parts.push({ kind: "diff", origin, representations: { numbered },
				...(path ? { path } : { ambiguousAssociation: true }), ...(moveTo && { moveTo }) });
		}
	}
	return parts.map(part => part.path && repeated.has(part.path) ? { ...part, ambiguousAssociation: true } : part);
}

function reportedPaths(value: Json | undefined): string[] {
	return Array.isArray(value) ? value.filter((path): path is string => typeof path === "string" && !!path.trim()) : [];
}

function fileOutcomes(objects: readonly JsonObject[], changes: readonly ReportedChange[]) {
	const files = new Map<string, FileOutcome>();
	const problems = new Set<string>();
	let partial = false;
	for (const { path } of changes) files.set(path, "applied");
	for (const candidate of objects) {
		for (const path of reportedPaths(candidate.committedPaths)) if (!files.has(path)) files.set(path, "applied");
		for (const rows of [candidate.files, candidate.instructions, candidate.changes]) {
			if (!Array.isArray(rows)) continue;
			for (const row of rows) {
				const item = object(row);
				if (!item || previewReport(item)) continue;
				const path = nonblank(item.path, item.file);
				const statuses = [reportedOutcome(item.status), reportedOutcome(item.outcome)];
				const reason = nonblank(item.error, object(item.error)?.message);
				const failed = statuses.includes("reported-failure") || item.error === true || reason;
				const incomplete = statuses.includes("reported-partial") || item.partialFailure === true;
				partial ||= incomplete;
				if (failed || item.applied === false || incomplete) {
					const outcome = failed ? "failed" : item.applied === false ? "not-applied" : "partial";
					const label = { failed: "Failed", "not-applied": "Not applied", partial: "Partially applied" }[outcome];
					problems.add(label + (path ? ": " + path : "") + (reason ? " — " + reason : ""));
					if (path) files.set(path, outcome);
				} else if (path && !files.has(path) && (item.applied === true || item.status === "applied" || statuses.includes("reported-complete"))) {
					files.set(path, "applied");
				}
			}
		}
	}
	const notices: ResultPart[] = [];
	for (const text of problems) notices.push({ kind: "notice", severity: "error", origin: "producer", text });
	if (problems.size) for (const [path, outcome] of files) {
		if (outcome === "applied") notices.push({ kind: "notice", severity: "info", origin: "producer", text: "Applied: " + path });
	}
	return { notices, files, failed: problems.size > 0, partial: partial || notices.length > problems.size };
}

function changeList(objects: readonly JsonObject[]): ReportedChange[] {
	const changes: ReportedChange[] = [];
	const seen = new Set<string>();
	const changed = new Set<string>();
	for (const candidate of objects) {
		for (const path of reportedPaths(candidate.changedFiles)) changed.add(path);
		for (const activity of ["added", "updated", "deleted", "moved"] as const) {
			const paths = reportedPaths(candidate[activity + "Files"]);
			if (activity === "added") paths.push(...reportedPaths(candidate.createdFiles));
			if (activity !== "moved") paths.push(...reportedPaths(candidate[activity]));
			for (const path of paths) {
				const key = activity + ":" + path;
				if (!seen.has(key)) changes.push({ path, activity });
				seen.add(key);
			}
		}
	}
	for (const { path } of changes) changed.delete(path);
	for (const path of changed) changes.push({ path, activity: "changed" });
	return changes;
}

export function changeReports(objects: readonly JsonObject[]) {
	const actual = objects.filter(candidate => !previewReport(candidate));
	const previews = objects.filter(previewReport);
	const changes = changeList(actual);
	const outcomes = new Set<ApplicationOutcome>();
	for (const candidate of objects) {
		for (const field of [candidate.status, candidate.outcome]) {
			const outcome = reportedOutcome(field);
			if (outcome && (!previewReport(candidate) || outcome === "reported-failure")) outcomes.add(outcome);
		}
	}
	const files = fileOutcomes(actual, changes);
	if (files.failed && !files.partial && !changes.length && !outcomes.has("reported-complete")) outcomes.add("reported-failure");
	const partial = actual.some(candidate => candidate.partialFailure === true) || files.partial || files.failed && !outcomes.has("reported-failure");
	if (partial && !outcomes.has("reported-failure")) {
		outcomes.delete("reported-complete");
		outcomes.add("reported-partial");
	}
	const parts: ResultPart[] = files.notices;
	if (!outcomes.size && changes.length) parts.push({ kind: "changes", changes });
	for (const [index, outcome] of [...outcomes].entries()) {
		parts.push({ kind: "changes", changes: index === 0 ? changes : [], application: { scope: { kind: "call" }, outcome,
			...(partial && outcome === "reported-failure" ? { partialEffects: true } : {}) } });
	}
	const proposed = changeList(previews).filter(change => !files.files.has(change.path));
	if (proposed.length) parts.push({ kind: "changes", changes: proposed, origin: "preview" });
	const empty = !files.files.size && actual.some(candidate => Array.isArray(candidate.changedFiles) && candidate.changedFiles.length === 0);
	return { parts, files: files.files, actual, empty, diffs: fileDiffParts(objects) };
}
