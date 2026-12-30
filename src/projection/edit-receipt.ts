import { embeddedUnifiedSpans, parseUnified } from "../diff/formats.ts";
import type { JsonObject, RequestView, ResultPart, SuppliedToolResult } from "../presentation.ts";
import { anchorSectionRemainder } from "./anchored-lines.ts";
import { object } from "./schema.ts";

function editReceipt(result: SuppliedToolResult, request: RequestView | undefined, parts: readonly ResultPart[]): ResultPart | undefined {
  if (result.isError || request?.kind !== "change.replacements" || request.requestedEdits.length !== 1 || result.content.length !== 1) return undefined;
  const edit = request.requestedEdits[0]!;
  const path = "kind" in edit && edit.kind === "transfer" ? edit.destination.path : edit.path;
  if (!path) return undefined;

  const details = object(result.details), receipt = object(details?.ptcValue), diffData = object(details?.diffData), stats = object(diffData?.stats);
  if (!receipt || receipt.tool !== "edit" || receipt.ok !== true || receipt.summary !== `Updated ${path}`
    || typeof details?.diff !== "string" || receipt.diff !== details.diff || diffData?.version !== 1
    || typeof stats?.added !== "number" || !Number.isSafeInteger(stats.added) || stats.added < 0
    || typeof stats.removed !== "number" || !Number.isSafeInteger(stats.removed) || stats.removed < 0) return undefined;
  const diffs = parts.filter(part => part.kind === "diff");
  if (diffs.length !== 1 || diffs[0]?.origin !== "reported" || diffs[0].representations.numbered !== details.diff) return undefined;

  const patch = diffs[0].representations.unified;
  const parsed = patch === undefined ? undefined : parseUnified(patch);
  const section = parsed?.sections[0];
  if (!parsed || parsed.scopeConflict || parsed.sections.length !== 1 || section?.kind !== "hunks"
    || section.target?.path !== path || section.target.moveTo !== undefined || section.hunks.length === 0) return undefined;
  let added = 0, removed = 0;
  for (const hunk of section.hunks) {
    for (const block of hunk.blocks) {
      if (block.kind === "change") {
        for (const pair of block.pairs) {
          if (pair.before) removed += 1;
          if (pair.after) added += 1;
        }
      } else if (block.kind !== "context") return undefined;
    }
  }
  if (added !== stats.added || removed !== stats.removed || added + removed === 0) return undefined;

  const content = result.content[0];
  if (content?.kind !== "text") return undefined;
  const text = content.text;
  const lineWord = Math.max(stats.added, stats.removed) === 1 ? "line" : "lines";
  const summary = `Edited ${path} (1 change, +${stats.added} -${stats.removed} ${lineWord})`;
  let prefix = "", separator = "", offset = 0;
  if (!text.startsWith(summary)) {
    if (!text.startsWith("[Context hygiene] ") || !object(details.contextHygiene)) return undefined;
    separator = text.includes("\r\n\r\n---\r\n") ? "\r\n\r\n---\r\n" : "\n\n---\n";
    const boundary = text.indexOf(separator);
    if (boundary < 0) return undefined;
    prefix = text.slice(0, boundary);
    offset = boundary + separator.length;
  }
  if (!text.startsWith(summary, offset)) return undefined;
  const suffix = text.slice(offset + summary.length);
  if (suffix && !suffix.startsWith("\n") && !suffix.startsWith("\r\n")) return undefined;
  return { kind: "edit-receipt", path, prefix, separator, summary, suffix };
}

function replacementReceipt(text: string, request: RequestView | undefined): string | undefined {
  if (request?.kind === "change.write") {
    const receipt = /^(?:Successfully wrote|Wrote)(?: \d+ bytes?)? to (.+)$/.exec(text.trimEnd());
    return receipt?.[1] === request.path ? text : undefined;
  }
  if (request?.kind !== "change.replacements" || !request.requestedEdits.length) return undefined;
  const paths = [...new Set(request.requestedEdits.map(edit => edit.path))];
  const path = paths.length === 1 ? paths[0] : undefined;
  if (!path) return undefined;
  const message = text.replace(/\r?\n$/, "");
  return message === `Edited ${path}.` || message === `Successfully replaced ${request.requestedEdits.length} block(s) in ${path}.`
    ? text : undefined;
}

function compactEditReceipt(text: string, request: RequestView | undefined): string | undefined {
  if (request?.kind !== "change.replacements" || request.requestedEdits.length < 2) return undefined;
  const headline = /^Applied (\d+) edit\(s\) successfully\.(\r?\n)/.exec(text);
  if (!headline || Number(headline[1]) !== request.requestedEdits.length) return undefined;
  let offset = headline[0].length;
  for (let index = 0; index < request.requestedEdits.length; index++) {
    const expected = `${index + 1}. Edited ${request.requestedEdits[index]!.path}.`;
    if (!text.startsWith(expected, offset)) return undefined;
    offset += expected.length;
    const ending = text.startsWith("\r\n", offset) ? "\r\n" : text[offset] === "\n" ? "\n" : "";
    if (!ending && (index < request.requestedEdits.length - 1 || offset !== text.length)) return undefined;
    if (index < request.requestedEdits.length - 1) offset += ending.length;
  }
  return headline[0].slice(0, -headline[2]!.length) + text.slice(offset);
}

function patchReceiptParts(text: string, objects: readonly JsonObject[]): readonly ResultPart[] | undefined {
  const native = /^Success\. Updated the following files:\r?\n(?=[MAD] .)/.exec(text);
  if (native) return [{ kind: "text", text: native[0], role: "receipt" }, { kind: "text", text: text.slice(native[0].length) }];
  const summary = text.trimEnd();
  if (summary === "Applied patch" || summary === "Applied patch successfully") return [{ kind: "text", text, role: "receipt" }];
  const header = /^Applied patch successfully(\r?\n)Changed files: (\d+)(?:\r?\n|$)/.exec(text);
  if (!header || !objects.some(({ changedFiles }) => Array.isArray(changedFiles) && changedFiles.length > 0
    && Number(header[2]) === changedFiles.length && changedFiles.every(path => typeof path === "string"))) return undefined;
  const boundary = "Applied patch successfully".length + header[1]!.length;
  return [{ kind: "text", text: text.slice(0, boundary), role: "receipt" }, { kind: "text", text: text.slice(boundary) }];
}

function embeddedEditReceipt(result: SuppliedToolResult, request: RequestView | undefined, parts: readonly ResultPart[]): boolean {
  if (request?.kind !== "change.replacements" || request.requestedEdits.length < 2
    || result.content.length !== 1 || parts.length !== 2 || parts[0]?.kind !== "text"
    || parts[1]?.kind !== "diff" || parts[1].placement !== "inline") return false;
  const match = /^Replaced (\d+) occurrences in ([^\r\n]+)\r?\n$/.exec(parts[0].text);
  return !!match && Number(match[1]) === request.requestedEdits.length
    && request.requestedEdits.every(edit => edit.path === match[2]);
}

function embeddedDiffParts(result: SuppliedToolResult, indexes: readonly number[]): readonly ResultPart[] | undefined {
  const parts: ResultPart[] = [];
  let found = false;
  for (const index of indexes) {
    const content = result.content[index];
    const spans = content?.kind === "text" ? embeddedUnifiedSpans(content.text) : [];
    if (content?.kind !== "text" || spans.length === 0) {
      parts.push({ kind: "original-content", indexes: [index] });
      continue;
    }
    found = true;
    let offset = 0;
    for (const span of spans) {
      if (span.start > offset) parts.push({ kind: "text", text: content.text.slice(offset, span.start) });
      parts.push({ kind: "diff", origin: "reported", placement: "inline", representations: { unified: content.text.slice(span.start, span.end) } });
      offset = span.end;
    }
    if (offset < content.text.length) parts.push({ kind: "text", text: content.text.slice(offset) });
  }
  return found ? parts : undefined;
}

export function editContent(result: SuppliedToolResult, request: RequestView | undefined,
  { family, objects, parts, remaining, clean }: {
    family: "patch" | "replacement"; objects: readonly JsonObject[]; parts: readonly ResultPart[];
    remaining: readonly number[]; clean: boolean;
  }): { body: readonly ResultPart[]; complete?: boolean } {
  if (!remaining.length && result.content.length) return { body: [] };
  const single = remaining.length === 1 ? result.content[remaining[0]!] : undefined;
  if (single?.kind === "text" && clean) {
    const compact = compactEditReceipt(single.text, request) ?? replacementReceipt(single.text, request);
    if (compact !== undefined) return { body: [{ kind: "text", text: compact, role: "receipt" }],
      complete: /^Applied \d+ edit\(s\) successfully\.(?:\r?\n)?$/.test(compact) };
    if (family === "patch" || request?.kind === "change.patch") {
      const patch = patchReceiptParts(single.text, objects);
      if (patch) return { body: patch };
    }
  }
  const embedded = !parts.some(part => part.kind === "diff") && embeddedDiffParts(result, remaining);
  if (embedded) {
    const complete = clean && embeddedEditReceipt(result, request, embedded);
    return { body: embedded.map(part => complete && part.kind === "text" ? { ...part, role: "receipt" as const } : part), complete };
  }
  if (single && family === "replacement" && request?.kind === "change.replacements" && !request.incomplete) {
    const tail = anchorSectionRemainder(result, request, parts);
    if (tail !== undefined) return { body: tail ? [{ kind: "text", text: tail }] : [] };
    const receipt = clean && editReceipt(result, request, parts);
    if (receipt) return { body: [receipt] };
  }
  return { body: [{ kind: "original-content", ...(remaining.length !== result.content.length && { indexes: remaining }) }] };
}
