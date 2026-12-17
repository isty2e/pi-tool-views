import { deflateRawSync, inflateRawSync } from "node:zlib";
import { sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { getLanguageFromPath, highlightCode } from "@earendil-works/pi-coding-agent";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Json, ReportedLocation, ResultPart, ScopedApplicationReport, SourceText } from "../presentation.ts";
import type { Settings } from "../settings/model.ts";
import { locationLabel } from "../location-label.ts";
import { terminalControls } from "./terminal-controls.ts";

export function applicationText(report: ScopedApplicationReport): string {
  const target = report.scope.kind === "call" ? "Call" : report.scope.path + (report.scope.moveTo ? ` → ${report.scope.moveTo}` : "");
  const outcome = report.outcome === "reported-complete" ? "reported complete"
    : report.outcome === "reported-partial" ? "reported partial result" : report.partialEffects ? "reported failure with possible partial changes" : "reported failure";
  return `${target}: ${outcome}`;
}

export function locationQualifier(location: ReportedLocation, plural: boolean): string {
  const hasColumn = location.character !== undefined || location.endExclusive?.character !== undefined;
  const unit = hasColumn && location.characterUnit === "utf16" ? `UTF-16 column${plural ? "s" : ""}` : "";
  return [unit, location.endExclusive ? "end exclusive" : ""].filter(Boolean).join("; ");
}

export function locationText(location: ReportedLocation): string {
  const target = location.target.kind === "file" ? location.target.path : location.target.uri;
  const adjustment = location.indexBase === 0 ? 1 : 0;
  const character = location.character === undefined ? "" : `:${location.character + adjustment}`;
  const end = location.endExclusive ? `–${location.endExclusive.line + adjustment}${location.endExclusive.character === undefined ? "" : `:${location.endExclusive.character + adjustment}`}` : "";
  const note = locationQualifier(location, location.endExclusive !== undefined);
  return `${target}:${location.line + adjustment}${character}${end}${note ? ` (${note})` : ""}`;
}

const jsonGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function compactJsonString(value: string, columns: number, limit: number): string | undefined {
  const room = columns - visibleWidth('"…"');
  if (room < 2 || limit < 5) return undefined;

  // Sample bounded ends and add whole graphemes, measuring them after JSON escaping.
  const start = Array.from(jsonGraphemes.segment(value.slice(0, limit)), part => part.segment);
  const end = Array.from(jsonGraphemes.segment(value.slice(-limit)), part => part.segment);
  let head = "", tail = "";
  let headWidth = 0, tailWidth = 0;
  let index = 0;
  while (headWidth + tailWidth < room) {
    const fromStart = !head || (tail !== "" && headWidth < tailWidth);
    const part = fromStart ? start[index++] : end.pop();
    if (!part) break;
    const escaped = JSON.stringify(part).slice(1, -1);
    const width = visibleWidth(escaped);
    if (headWidth + tailWidth + width > room || head.length + tail.length + escaped.length + 3 > limit) break;

    if (fromStart) {
      head += escaped;
      headWidth += width;
    } else {
      tail = escaped + tail;
      tailWidth += width;
    }
  }
  return head && tail ? `"${head}…${tail}"` : undefined;
}

export function previewJson(value: Json, limit: number, columns?: number): { readonly text: string; readonly clipped: boolean } {
  let text = "";
  let clipped = false;
  let shortened = false;
  let available = columns;
  const append = (piece: string) => {
    const remaining = Math.max(0, limit - text.length);
    if (piece.length > remaining) clipped = true;
    text += piece.slice(0, remaining);
    if (available !== undefined) available -= visibleWidth(piece);
  };
  const full = () => text.length >= limit || (available !== undefined && available <= 0);

  const visit = (item: Json, depth: number): void => {
    if (full() || depth > 128) { clipped = true; return; }
    if (typeof item === "string") {
      const remaining = limit - text.length;
      let prefix = item.slice(0, remaining);
      if (columns === undefined && /[\uD800-\uDBFF]$/.test(prefix)) prefix = prefix.slice(0, -1);
      const quoted = JSON.stringify(prefix);
      const space = available === undefined ? undefined : available - depth; // Leave room for closing brackets.
      if (space !== undefined && (prefix.length < item.length || quoted.length > remaining || visibleWidth(quoted) > space)) {
        const compact = compactJsonString(item, space, remaining);
        if (compact !== undefined) {
          shortened = true;
          append(compact);
          return;
        }
      }
      if (prefix.length < item.length) clipped = true;
      append(quoted);
    } else if (item === null || typeof item !== "object") append(JSON.stringify(item));
    else if (Array.isArray(item)) {
      append("[");
      for (let index = 0; index < item.length; index++) {
        if (full()) { clipped = true; break; }
        if (index) append(",");
        visit(item[index]!, depth + 1);
      }
      append("]");
    } else {
      append("{");
      let first = true;
      for (const key of Object.keys(item)) {
        if (full()) { clipped = true; break; }
        if (!first) append(",");
        first = false;
        visit(key, depth + 1);
        append(":");
        visit((item as { readonly [key: string]: Json })[key]!, depth + 1);
      }
      append("}");
    }
  };
  visit(value, 0);
  const preview = text + (clipped ? "…" : "");
  const fitted = columns === undefined ? preview : truncateToWidth(preview, columns, "…");
  return { text: fitted, clipped: clipped || shortened || fitted !== preview };
}

const nonSingleCell = visibleWidth("│") === 1 ? /[^\x20-\x7e│]/ : /[^\x20-\x7e]/;

/** Exact width for printable single-cell text with optional SGR; other input needs the host's text handling. */
export function singleCellLineWidth(text: string): number | undefined {
  const plain = text.includes("\x1b") ? text.replace(/\x1b\[[0-9;]*m/g, "") : text;
  return nonSingleCell.test(plain) ? undefined : plain.length;
}

export function safeText(text: string, keepColor = true): string {
  const parts: string[] = [];
  let previous = 0;
  for (const { startUtf16, endUtf16 } of terminalControls(text)) {
    const sequence = text.slice(startUtf16, endUtf16);
    parts.push(text.slice(previous, startUtf16));
    if (sequence === "\x1b" || (keepColor && /^\x1b\[[\d;:]*m$/.test(sequence))) parts.push(sequence);
    else if (sequence === "\t") parts.push("    ");
    else if (sequence[0] === "\r") parts.push("\n");
    previous = endUtf16;
  }
  parts.push(text.slice(previous));
  // Stray ESC cleanup follows control removal, preserving the established malformed-input interpretation.
  return parts.join("").replace(/\x1b(?!\[[\d;:]*m)/g, "");
}

function headRows(count: number, mode: Settings["shellWindow"]): number {
  return mode === "head" ? count : mode === "tail" ? 0 : Math.ceil(count / 2);
}

/** Keep the requested window plus a possible separator at each join. */
export class PreviewEdges {
  readonly head: number;
  readonly tail: number;
  skipped = 0;

  constructor(limit: number, mode: Settings["shellWindow"]) {
    const split = headRows(limit, mode);
    this.head = split + 1;
    this.tail = limit - split + 1;
  }

  countOnly(index: number, length: number, rows: number): boolean {
    if (index < this.head || index >= length - this.tail) return false;
    this.skipped += rows;
    return true;
  }
}

export function wrap(text: string, width: number, preview?: PreviewEdges): string[] {
  const safe = safeText(text);
  const available = Math.max(1, width);
  // Only plain lines are independent: ANSI state can span literal newlines.
  if (!preview || !safe.includes("\n") || safe.includes("\x1b")) return wrapTextWithAnsi(safe, available);

  const input = safe.split("\n");
  const lines: string[] = [];
  for (let index = 0; index < input.length; index++) {
    const line = input[index]!;
    // With tabs expanded, even wide text takes at most two cells per UTF-16 unit.
    const fits = line.length * 2 <= available || (singleCellLineWidth(line) ?? visibleWidth(line)) <= available;
    const wrapped = fits ? undefined : wrapTextWithAnsi(line, available);
    if (preview.countOnly(index, input.length, wrapped?.length ?? 1)) continue;
    if (wrapped) {
      for (const row of wrapped) lines.push(row);
    } else {
      lines.push(line);
    }
  }
  return lines;
}

/** Hang continuations under a renderer-owned prefix; fall back if that layout cannot fit. */
export function wrapPrefixed(text: string, width: number, prefix: string): string[] {
  const label = safeText(prefix);
  const full = label + safeText(text);
  const columns = visibleWidth(label);
  const available = Math.max(1, width);
  if (!columns || columns >= available || label.includes("\n")) return wrapTextWithAnsi(full, available);
  const body = sliceByColumn(full, columns, Number.MAX_SAFE_INTEGER);
  const rows = wrapTextWithAnsi(body, available - columns);
  if (rows.some(row => visibleWidth(row) > available - columns)) return wrapTextWithAnsi(full, available);
  return rows.map((row, index) => (index === 0 ? label : " ".repeat(columns)) + row);
}

export function isolateStyles(text: string): string {
  return `\x1b[0m${text}\x1b[0m`;
}

export function compactTarget(text: string, width: number, home = ""): string {
  let value = safeText(text, false).replace(/\n/g, " ");
  if (home && (value === home || value.startsWith(`${home}/`))) value = `~${value.slice(home.length)}`;
  if (visibleWidth(value) <= width) return value;
  if (width < 3) return truncateToWidth(value, Math.max(1, width));
  const first = Math.min(Math.floor(width / 3), Math.max(1, value.indexOf("/") + 1));
  const tail = Math.max(1, width - first - 1);
  return `${sliceByColumn(value, 0, first)}…${sliceByColumn(value, Math.max(0, visibleWidth(value) - tail), tail)}`;
}

export function sourceLines(source: SourceText, path: string | undefined, width: number,
  numbered: boolean, theme: Theme, minimumLabelWidth = 0): string[] {
  return layoutSource(prepareSource(source, path, numbered, theme, minimumLabelWidth), width, theme);
}

export interface PreparedSource {
  readonly lines: readonly string[];
  readonly columns: readonly number[];
  readonly numbering: {
    readonly start: number;
    readonly identifiers: readonly string[] | undefined;
    readonly prefixes: string[];
  } | undefined;
  readonly prefix: string;
  readonly gutter: number;
  readonly minimumWidth: number;
  readonly fallback: boolean;
}

// Pi’s Bash grammar looks for a function declaration at every word character.
// On a plain line, a long, space-delimited word cannot be a keyword or affect its neighbors.
function highlightLiteralBash(text: string): string[] | undefined {
  const marker = "__TOOL_VIEWS_BARE_WORD__";
  if (text.length < 512 || /[^\w ./+~:,@%=-]/.test(text) || text.includes(marker)) return undefined;

  const words: string[] = [];
  const compact = text.replace(/(^| )(\w{512,})(?= |$)/g, (_, space: string, word: string) => {
    words.push(word);
    return space + marker;
  });
  if (!words.length) return undefined;

  const [line] = highlightCode(compact, "bash");
  let index = 0;
  const restored = line?.replaceAll(marker, () => words[index++] ?? marker);
  return restored && stripTerminalSequences(restored) === text ? [restored] : undefined;
}

export function prepareSource(source: SourceText, path: string | undefined, numbered: boolean, theme: Theme,
  minimumLabelWidth = 0): PreparedSource {
  const raw = safeText(source.text, false);
  const language = source.language ?? (path ? getLanguageFromPath(path) : undefined);
  let highlighted: string[];
  let fallback = false;
  try {
    const literal = language === "bash" ? highlightLiteralBash(raw) : undefined;
    highlighted = literal ?? (language ? highlightCode(raw, language) : raw.split("\n"));
  } catch { highlighted = raw.split("\n"); fallback = true; }

  return measureSource(source, numbered, theme, minimumLabelWidth, highlighted, fallback);
}

function measureSource(source: SourceText, numbered: boolean, theme: Theme, minimumLabelWidth: number,
  highlighted: readonly string[], fallback: boolean): PreparedSource {
  const start = source.firstLine1;
  const numbering: PreparedSource["numbering"] = numbered && typeof start === "number" && Number.isSafeInteger(start) && start > 0
    ? { start, prefixes: [], identifiers: source.lineIdentifiers?.length === highlighted.length ? source.lineIdentifiers.slice() : undefined }
    : undefined;
  let digits = 0;
  if (numbering) {
    digits = Math.max(minimumLabelWidth, String(numbering.start + (highlighted.length - 1)).length);
    numbering.identifiers?.forEach((id, index) => {
      digits = Math.max(digits, visibleWidth(locationLabel(numbering.start + index, id)));
    });
  }
  const gutter = digits ? digits + 1 : 0;
  const prefix = gutter ? "" : isolateStyles(theme.fg("dim", ""));

  let minimumWidth = gutter + 1;
  const columns = highlighted.map(text => {
    const width = singleCellLineWidth(text) ?? visibleWidth(text);
    minimumWidth = Math.max(minimumWidth, gutter + width);
    return width;
  });
  return { lines: highlighted, columns, numbering, gutter, prefix, minimumWidth, fallback };
}

type SourcePart = Extract<ResultPart, { kind: "source" }>;

interface HiddenLines {
  readonly head: number;
  readonly tail: number;
  readonly count: number;
  readonly maxColumns: number;
  readonly packed: Uint8Array | undefined;
}

export interface ResultSource {
  readonly part: SourcePart;
  readonly paint: PreparedSource;
  readonly hidden?: HiddenLines;
}

function sourceWidth(width: number, gutter: number): number {
  return Math.max(1, width > gutter ? width - gutter : width);
}

function retainSource(part: SourcePart, paint: PreparedSource, width: number, preview?: PreviewEdges): ResultSource {
  if (!preview || paint.fallback) return { part, paint };
  const { head, tail } = preview;
  const end = paint.lines.length - tail;
  if (head >= end) return { part, paint };

  const available = sourceWidth(width, paint.gutter);
  let maxColumns = 0, characters = 0, styled = false;
  for (let i = head; i < end; i++) {
    maxColumns = Math.max(maxColumns, paint.columns[i]!);
    if (maxColumns > available) return { part, paint };
    const line = paint.lines[i]!;
    characters += line.length;
    styled ||= line.includes("\x1b");
  }

  let packed: Uint8Array | undefined;
  if (styled) {
    try {
      // Preserve exact JS strings, including lone surrogates. Do not pin a zlib slab per card.
      const buffer = deflateRawSync(JSON.stringify(paint.lines.slice(head, end)), { level: 1 });
      if (buffer.byteLength >= characters) return { part, paint };
      packed = new Uint8Array(buffer);
    } catch { return { part, paint }; }
  }

  const ends = <T>(items: readonly T[]) => items.slice(0, head).concat(items.slice(end));
  // Substrings can keep the entire highlighted block alive. Repack only the retained lines.
  const lines = ends(paint.lines).join("\n").split("\n");
  const numbers = paint.numbering;
  const numbering = numbers && { ...numbers, identifiers: numbers.identifiers && ends(numbers.identifiers) };
  return { part, paint: { ...paint, lines, columns: ends(paint.columns), numbering },
    hidden: { head, tail, count: end - head, maxColumns, packed } };
}

function restoreSource(part: SourcePart, paint: PreparedSource, hidden: HiddenLines, numbered: boolean, theme: Theme): PreparedSource {
  if (!hidden.packed) return prepareSource(part.source, part.path, numbered, theme);

  let middle: string[];
  try { middle = JSON.parse(inflateRawSync(hidden.packed).toString("utf8")); }
  catch { return prepareSource(part.source, part.path, numbered, theme); }

  const lines = paint.lines.slice(0, hidden.head).concat(middle, paint.lines.slice(hidden.head));
  return measureSource(part.source, numbered, theme, 0, lines, false);
}

export function layoutResultSource(part: SourcePart, width: number, numbered: boolean, theme: Theme,
  preview: PreviewEdges | undefined, previous?: ResultSource): { lines: string[]; retained: ResultSource | undefined } {
  let source = previous?.part === part ? previous : undefined;
  if (!source) {
    const paint = prepareSource(part.source, part.path, numbered, theme);
    source = retainSource(part, paint, width, preview);
  } else if (source.hidden) {
    const { head, tail, maxColumns } = source.hidden;
    if (!preview || preview.head > head || preview.tail > tail || sourceWidth(width, source.paint.gutter) < maxColumns) {
      // Promote once. Collapsing the same result must not restart the highlighter.
      source = { part, paint: restoreSource(part, source.paint, source.hidden, numbered, theme) };
    }
  }

  if (preview && source.hidden) preview.skipped += source.hidden.count;
  const lines = layoutMeasured(source.paint, width, theme, preview, source.hidden);
  return { lines, retained: source.paint.fallback ? undefined : source };
}

export function layoutSource(source: PreparedSource, width: number, theme: Theme, preview?: PreviewEdges): string[] {
  return layoutMeasured(source, width, theme, preview);
}

function layoutMeasured(source: PreparedSource, width: number, theme: Theme, preview?: PreviewEdges, hidden?: HiddenLines): string[] {
  const showGutter = width > source.gutter;
  const contentWidth = sourceWidth(width, source.gutter);
  const continuation = showGutter && width < source.minimumWidth ? isolateStyles(theme.fg("dim", " ".repeat(source.gutter))) : "";
  const lines: string[] = [];

  for (let index = 0; index < source.lines.length; index++) {
    const line = source.lines[index]!;
    const rows = source.columns[index]! > contentWidth ? wrapTextWithAnsi(line, contentWidth) : undefined;
    if (preview?.countOnly(index, source.lines.length, rows?.length ?? 1)) continue;

    let prefix = showGutter ? source.prefix : "";
    if (showGutter && source.numbering) {
      const { start, identifiers, prefixes } = source.numbering;
      if (prefixes[index] === undefined) {
        const original = hidden && index >= hidden.head ? index + hidden.count : index;
        const label = locationLabel(start + original, identifiers?.[index]);
        const padding = " ".repeat(source.gutter - 1 - visibleWidth(label));
        prefixes[index] = isolateStyles(theme.fg("dim", padding + label + " "));
      }
      prefix = prefixes[index]!;
    }
    if (!rows) {
      lines.push(prefix + isolateStyles(line));
      continue;
    }
    for (let i = 0; i < rows.length; i++) {
      const lead = i === 0 ? prefix : continuation;
      lines.push(lead + isolateStyles(rows[i]!));
    }
  }
  return lines;
}

export interface ClippedRows { readonly lines: readonly string[]; readonly omitted: number }

export function clipRows(lines: readonly string[], budget: number | null, mode: Settings["shellWindow"], total = lines.length): ClippedRows {
  if (budget === null || total <= budget) return { lines, omitted: 0 };
  if (budget <= 0) return { lines: [], omitted: total };
  const kept = Math.max(0, budget - 1);
  const omitted = total - kept;
  const marker = `… ${omitted} rows hidden by preview`;
  const head = headRows(kept, mode);
  const tail = kept - head;
  return { lines: [...lines.slice(0, head), marker, ...(tail ? lines.slice(-tail) : [])], omitted };
}
