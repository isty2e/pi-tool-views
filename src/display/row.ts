import { Box, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import type { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { isDeepStrictEqual } from "node:util";
import type { CardFrame, Supply } from "../host/card-attribution.ts";
import { toJson } from "../json.ts";
import { applicationFacts, isBashCompatible } from "../presentation.ts";
import type { CommittedPresentation, DirectPreparation } from "../host/prepared.ts";
import type { ObservedHunks } from "../diff/observed-context.ts";
import type { PresentationOptions } from "../diff/compose.ts";
import type { EffectiveDeclaration, FamilyProjection, Json, RequestView, ResultPart, ResultView, SourceText, SuppliedToolResult } from "../presentation.ts";
import type { DiffPresentation } from "../diff/model.ts";
import { buildOperationPresentation, requestedWeb } from "../operations.ts";
import { projectCell, type CellView } from "../projection/code-cell.ts";
import type { OperationPresentation } from "../operations.ts";
import type { Settings } from "../settings/model.ts";
import { applicationText, clipRows, compactTarget, isolateStyles, layoutResultSource, PreviewEdges, previewJson, safeText, sourceLines, wrap } from "./text.ts";
import type { ClippedRows, ResultSource } from "./text.ts";
import { outputLabel, titleFacts, type TitleFacts } from "./title.ts";
import { operationTitle, queryObservationLines } from "./operations.ts";
import { outlineLines } from "./outline.ts";
import { structuredLines } from "./structured.ts";
import { locationLines } from "./locations.ts";
import { rankedSearchLines } from "./ranked-search.ts";
import { structuralRequestLines } from "./structural.ts";
import { markupLines } from "./markup.ts";
import { locationLabel } from "../location-label.ts";
import { coverageLabels, visibleResultParts } from "./result-visibility.ts";
import type { InspectionView } from "./inspection.ts";
import { SourcePaintCache } from "./source-cache.ts";
import type { renderToolDiff } from "./diff.ts";
import type { DiffSyntax, DiffSyntaxPool } from "./diff-syntax.ts";

export type RenderContext = Omit<Parameters<NonNullable<ToolRenderers["renderCall"]>>[2], "args" | "state"> & {
  readonly args: unknown;
  readonly state: Record<string, unknown>;
};
export interface LocalChoices {
  readonly argsFull: boolean;
  readonly resultFull: boolean;
  readonly shellSource: boolean;
  readonly codeSource: boolean;
}

function executionSource(request: RequestView): SourceText | null {
  if (request.kind === "program.javascript" || request.kind === "program.typescript") {
    return { text: request.source, language: request.kind === "program.javascript" ? "javascript" : "typescript", firstLine1: 1 };
  }
  if (request.kind !== "shell.launch" || request.command === null) return null;
  const bash = request.shell === undefined || (request.shell !== null && isBashCompatible(request.shell));
  return { text: request.command, firstLine1: 1, ...(bash ? { language: "bash" } : {}) };
}

const initialVisibility = [false, true].flatMap(shellSource => [false, true].map(codeSource =>
  Object.freeze({ argsFull: false, resultFull: false, shellSource, codeSource })));

export interface RowServices {
  readonly settings: () => Settings;
  readonly initialSettings: () => Settings;
  readonly choices: Map<string, LocalChoices>;
  readonly compile: (declaration: EffectiveDeclaration | undefined, name?: string) => FamilyProjection;
  readonly indexedProjection?: RowServices["compile"];
  readonly compare: (request: RequestView, result: ResultView | undefined, options?: PresentationOptions) => DiffPresentation;
  readonly renderDiff: typeof renderToolDiff;
  readonly diffSyntax?: DiffSyntaxPool;
  readonly home: string;
  readonly now: () => number;
}

export interface NestedSnapshot {
  readonly identity: string;
  readonly arguments: Json;
  readonly complete: boolean;
  readonly declaration?: EffectiveDeclaration;
  readonly result?: SuppliedToolResult;
}

/**
 * Render parts directly for redraws and resizes. Calling invalidate() on any
 * part signals a change to shared paint inputs, such as newly loaded grammars.
 */
export interface CompositionParts {
  readonly header: Component;
  readonly source: Component;
  readonly result: Component;
  readonly bottom: Component;
  admitNested(snapshot: NestedSnapshot): boolean;
  withdraw(): void;
}

export interface ObservationMaterial {
  readonly request: RequestView;
  readonly result: SuppliedToolResult;
  readonly plan: DiffPresentation;
  readonly inline: readonly DiffPresentation[];
}

export const compositionParts = Symbol.for("pi-tool-views.composition.v1");

type Part = "call" | "result" | "header" | "source" | "result-body" | "edge";
interface Button { readonly x: number; readonly y: number; readonly width: number; readonly choice: keyof LocalChoices }
interface NativeRegion { readonly component: Component; readonly y: number; readonly height: number; readonly width: number }
interface Rendered { readonly lines: string[]; readonly buttons: Button[]; readonly native: NativeRegion[] }
interface OperationLines { readonly lines: string[]; readonly resultRows: number; readonly omitted: number }
interface ResultBody extends ClippedRows {
  readonly activity: { readonly titleMode: Settings["titleMode"]; readonly commandPreview: boolean; readonly lines: readonly string[] } | undefined;
  readonly facts: Facts;
  readonly width: number;
  readonly settled: boolean;
  readonly limit: number | null;
  readonly window: Settings["shellWindow"];
  readonly diffKey: string | undefined;
  readonly showChanges: boolean;
  readonly theme: Theme;
  readonly total: number;
  readonly lineNumbers: boolean;
  readonly sources: ResultSource[] | undefined;
}
interface Facts {
  readonly cell: CellView | undefined;
  readonly args: Json | undefined;
  readonly request: RequestView;
  readonly result: SuppliedToolResult | undefined;
  readonly resultView: ResultView | undefined;
  readonly plan: DiffPresentation;
  readonly operations: OperationPresentation;
  readonly observed?: ObservedHunks;
  readonly committed?: CommittedPresentation;
}

function cardLine(text: string, width: number): string {
  const value = text.replace(/\n/g, " ");
  // Even wide characters use at most two columns per UTF-16 unit. Tabs can use more.
  return value.length * 2 <= width && !value.includes("\t") ? value : truncateToWidth(value, width);
}

function argumentPreview(facts: Facts, width: number, surface: "card" | "list") {
  if (facts.request.kind !== "uninterpreted") return undefined;
  return facts.args === undefined ? { text: "[Arguments unavailable]", clipped: false }
    : previewJson(facts.args, Math.max(8, width * 2), surface === "list" ? width : undefined);
}

function diffLayoutKey(settings: Settings): string {
  return `${settings.diffMode}:${settings.diffSplitDivider}:${settings.diffContext}:${settings.diffEmphasisGap}:${settings.lineNumbers}:${settings.diffRowBackground}`;
}

type VisibleFrame = Exclude<CardFrame, { kind: "hidden" }> | (Supply & {
  readonly kind: "snapshot";
  readonly declaration: EffectiveDeclaration | undefined;
});

type Authority = { kind: "pi" } | { kind: "external"; identity: string | undefined } | { kind: "retired" };
const piAuthority = { kind: "pi" } as const;
interface Attachment { detach(): void }

export class ToolViewRow {
  readonly name: string;
  readonly id: string;
  private readonly services: RowServices;
  private readonly attachment: Attachment | undefined;
  private readonly home: string;
  private readonly native: ToolRenderers | undefined;
  readonly callComponent: RowComponent;
  readonly resultComponent: RowComponent;
  private composition: CompositionParts | undefined;
  private authority: Authority = piAuthority;
  private frame: VisibleFrame | undefined;
  private suspended: VisibleFrame | undefined;
  private prepared: DirectPreparation | undefined;
  private edition = 0;
  private nativeState: Record<string, unknown> | undefined;
  private publication = 0;
  private resultSlot: "initial" | "waiting" | "inline" | "mounted" = "initial";
  private context: RenderContext;
  private theme: Theme;
  private selection: LocalChoices | string;
  private inlineDiffPlans: WeakMap<Extract<ResultPart, { kind: "diff" }>, DiffPresentation> | undefined;
  private dirty = true;
  private facts: Facts | undefined;
  private fullArguments: { readonly args: Json; readonly text: string } | undefined;
  private paintCache: SourcePaintCache | undefined;
  private syntax: DiffSyntax | undefined;
  private syntaxContext: number | undefined;
  private bodyCache: ResultBody | undefined;
  private requestingRedraw = false;
  private diffCache: ({ readonly facts: Facts; readonly width: number; readonly key: string; readonly theme: Theme } & OperationLines) | undefined;
  private inspectionCache: { readonly facts: Facts; readonly width: number; readonly key: string; readonly theme: Theme; readonly lines: readonly string[] } | undefined;
  private nativeCall: Component | undefined;
  private nativeResult: Component | undefined;
  private nativeCallPrevious: Component | undefined;
  private nativeResultPrevious: Component | undefined;
  private invalidatingNative = false;
  private startedAt: number | undefined;

  constructor(name: string, id: string, context: RenderContext,
    theme: Theme, services: RowServices, native: ToolRenderers | undefined,
    attachment?: Attachment) {
    this.name = name;
    this.id = id;
    this.services = services;
    this.attachment = attachment;
    this.home = services.home;
    this.native = native;
    this.context = context;
    this.theme = theme;
    this.selection = this.initialChoices();
    this.callComponent = new RowComponent(this, "call");
    this.resultComponent = new RowComponent(this, "result");
  }

  private initialChoices(): LocalChoices {
    const initial = this.services.initialSettings();
    return initialVisibility.find(choice => choice.shellSource === initial.shellSourceInitiallyVisible
      && choice.codeSource === initial.codeInitiallyVisible)!;
  }

  private get choices(): LocalChoices {
    return typeof this.selection === "string" ? this.services.choices.get(this.selection)! : this.selection;
  }

  private bindChoices(key: string): void {
    if (!this.services.choices.has(key)) this.services.choices.set(key, this.choices);
    this.selection = key;
  }

  private get sourcePaint(): SourcePaintCache {
    return this.paintCache ??= new SourcePaintCache();
  }

  initializeVisibility(): void {
    if (this.authority.kind === "pi" && !this.frame) this.selection = this.initialChoices();
  }

  get parts(): CompositionParts {
    return this.composition ??= {
      header: new RowComponent(this, "header"), source: new RowComponent(this, "source"),
      result: new RowComponent(this, "result-body"), bottom: new RowComponent(this, "edge"),
      admitNested: snapshot => {
        if (this.authority.kind === "retired") return false;
        if (this.authority.kind === "external" && this.authority.identity !== undefined
            && this.authority.identity !== snapshot.identity) {
          this.parts.withdraw();
          return false;
        }
        this.detach(snapshot.identity);
        this.bindChoices(JSON.stringify(["nested", snapshot.identity]));
        this.stage({
          kind: "snapshot", input: toJson(snapshot.arguments), argsComplete: snapshot.complete,
          declaration: snapshot.declaration, result: snapshot.result, executionStarted: true,
          isPartial: snapshot.result === undefined, isError: snapshot.result?.isError ?? false,
          durationMs: snapshot.result?.durationMs,
        });
        this.invalidate();
        return true;
      },
      withdraw: () => {
        if (this.authority.kind === "retired") return;
        this.detach(this.authority.kind === "external" ? this.authority.identity : undefined);
        this.stage(undefined);
        this.invalidate();
      },
    };
  }

  private detach(identity: string | undefined): void {
    if (this.authority.kind === "pi") this.attachment?.detach();
    this.authority = { kind: "external", identity };
  }

  get sourceKey(): string | undefined {
    return this.frame?.kind === "attributed" ? this.frame.invocation.source.key : undefined;
  }

  sameInspection(other: ToolViewRow): boolean {
    return this.frame?.kind === "attributed" && isDeepStrictEqual(this.frame, other.frame)
      && isDeepStrictEqual(this.facts?.observed, other.facts?.observed);
  }

  get acceptsInput(): boolean { return this.frame !== undefined; }
  get running(): boolean { return !!this.frame?.executionStarted && this.frame.isPartial; }
  get redrawing(): boolean { return this.requestingRedraw; }
  get version(): number { return this.publication; }

  mountResult(): void { this.resultSlot = "mounted"; }

  private useInlineResult(): boolean {
    if (this.resultSlot === "mounted") return false;
    if (this.resultSlot === "inline" || !this.context.isPartial) return true;

    // HTML export serializes a partial call before mounting either result
    // layout. Only redraw if this call is still alone after that pass.
    if (this.resultSlot === "initial") {
      this.resultSlot = "waiting";
      queueMicrotask(() => {
        if (this.resultSlot !== "waiting" || this.authority.kind !== "pi") return;
        this.resultSlot = "inline";
        if (this.prepared?.result) this.invalidate();
      });
    }
    return false;
  }

  layout(context: RenderContext, theme: Theme): void {
    if (this.authority.kind === "retired") return;
    if (this.context.expanded !== context.expanded || this.context.outputPad !== context.outputPad) {
      this.nativeCall = undefined;
      this.nativeResult = undefined;
    }
    this.context = context;
    this.theme = theme;
  }

  publish(frame: CardFrame, edition: number, prepared?: DirectPreparation, hold = false): boolean {
    if (this.authority.kind !== "pi") return false;
    const next = frame.kind === "hidden" ? undefined : frame;
    // A placement that predates settlement may already have lost its callback route.
    if (this.resultSlot === "initial" && !prepared?.result) this.resultSlot = "inline";
    if (edition === this.edition && prepared === this.prepared && isDeepStrictEqual(next, this.frame)
        && (!this.suspended || hold)) return false;
    if (next?.kind === "attributed" && this.sourceKey !== next.invocation.source.key) {
      this.bindChoices(next.invocation.source.key);
    }
    this.stage(next, edition, prepared, hold);
    return true;
  }

  private stage(next: VisibleFrame | undefined, edition = this.edition, prepared?: DirectPreparation, hold = false): void {
    const old = this.frame ?? this.suspended;
    this.suspended = hold && !next && edition === this.edition ? old : undefined;
    this.publication++;
    if (!this.suspended && (!next || next.kind !== old?.kind || edition !== this.edition
        || (old.result && (!next.result || (!old.isPartial && !isDeepStrictEqual(old.result, next.result)))))) {
      this.nativeState = undefined;
      this.nativeCallPrevious = undefined;
      this.nativeResultPrevious = undefined;
      this.startedAt = undefined;
      this.paintCache?.clear();
    }
    this.frame = next;
    this.edition = edition;
    this.prepared = prepared;
    if (this.running) this.startedAt ??= this.services.now();
    else if (!this.suspended) this.startedAt = undefined;
    this.facts = undefined;
    this.fullArguments = undefined;
    this.nativeCall = undefined;
    this.nativeResult = undefined;
    this.bodyCache = undefined;
    this.diffCache = undefined;
    this.inspectionCache = undefined;
    this.markDirty();
  }

  markDirty(): void {
    this.dirty = true;
    this.syntax?.clear();
  }

  invalidate(): void {
    if (this.authority.kind === "retired") return;
    // Only a synchronous callback can be identified as our own timer or button redraw.
    const previous = this.requestingRedraw;
    this.requestingRedraw = true;
    try { this.context.invalidate(); }
    finally { this.requestingRedraw = previous; }
  }

  invalidatePaint(): void {
    // Deferred callbacks, like other host invalidations, may signal newly loaded grammars.
    if (!this.requestingRedraw) this.clearPaint();
  }

  private clearPaint(): void {
    this.paintCache?.clear();
    this.clearLayouts();
  }

  private clearFactLayouts(): void {
    this.syntax?.clear();
    this.bodyCache = undefined;
    this.diffCache = undefined;
    this.inspectionCache = undefined;
  }

  private clearLayouts(): void {
    this.clearFactLayouts();
    this.nativeCall = undefined;
    this.nativeResult = undefined;
    if (this.suspended) return;
    if (!this.acceptsInput) {
      this.nativeCallPrevious = undefined;
      this.nativeResultPrevious = undefined;
      return;
    }

    // A delegate may synchronously request another redraw from invalidate().
    if (this.invalidatingNative) return;
    this.invalidatingNative = true;
    try { this.nativeCallPrevious?.invalidate(); } catch { this.nativeCallPrevious = undefined; }
    try { this.nativeResultPrevious?.invalidate(); } catch { this.nativeResultPrevious = undefined; }
    this.invalidatingNative = false;
  }

  retire(): void {
    this.authority = { kind: "retired" };
    this.stage(undefined);
    this.context = { ...this.context, args: undefined, state: {}, lastComponent: undefined, invalidate() {} };
  }

  private title(frame: VisibleFrame, facts: Facts, settings: Settings): TitleFacts {
    const complete = this.resultSettled(facts.result)
      || (frame.kind === "attributed" && frame.executionStarted && !frame.isPartial && !facts.result);
    const report = facts.resultView ?? (frame.kind === "attributed" ? frame.recordedOutcome : undefined);
    const title = titleFacts(this.name, facts.request, report, frame.executionStarted, complete,
      frame.isError, settings.titleMode === "tool", settings.commandPreview, facts.operations.items);
    if (frame.statusUnknown) return { ...title, label: `${this.name} · status unknown` };
    const cell = facts.cell;
    if (!cell) return title;
    const state = cell.outcome === "failed" ? "error" : cell.yielded ? "active" : title.state;
    if (settings.titleMode === "tool" || !cell.outcome) return { ...title, state };
    if (!cell.continuation && (cell.outcome === "received" || cell.outcome === "empty")) return { ...title, state };
    const label = cell.outcome === "failed" ? "Script failed" : cell.outcome === "terminated" ? "Script terminated"
      : cell.outcome === "stop-requested" ? "Requested stop" : outputLabel(cell.outcome);
    return { state, label: state === "active" ? `${label} · still running` : label };
  }

  private titleLine(title: TitleFacts, width: number, settings: Settings, showDuration = settings.showDuration): string {
    const theme = this.theme;
    const color = title.state === "error" ? "error" : title.state === "partial" || title.warning ? "warning"
      : title.state === "complete" ? "success" : title.state === "pending" ? "muted" : "accent";
    const icon = title.state === "error" ? "×" : title.state === "partial" || title.warning ? "!" : title.state === "complete" ? "✓" : "•";
    const timing = showDuration ? this.duration() : "";
    const label = theme.fg(color, `${icon} ${safeText(title.label, false)}`);
    const available = Math.max(1, width - visibleWidth(label) - visibleWidth(timing) - 2);
    const target = title.target ? compactTarget(title.target, available, this.home) : "";
    const note = title.detail && safeText(title.detail, false).replace(/\n/g, " ");
    const detail = note && visibleWidth(target) + visibleWidth(note) + 3 <= available ? theme.fg("dim", ` · ${note}`) : "";
    return label + (target ? ` ${target}` : "") + detail + (timing ? ` ${theme.fg("dim", timing)}` : "");
  }

  render(part: Part, width: number): Rendered {
    if (!this.frame) return { lines: [], buttons: [], native: [] };
    this.refreshPaintTheme();
    width = Math.max(1, Math.floor(width));
    const facts = this.interpret();
    const settings = this.services.settings();
    const output: Rendered = { lines: [], buttons: [], native: [] };
    const theme = this.theme;
    const line = (text: string) => output.lines.push(cardLine(text, width));
    const button = (text: string, choice: keyof LocalChoices) => {
      const label = truncateToWidth(`[${text}]`, width);
      output.buttons.push({ x: 0, y: output.lines.length, width: visibleWidth(label), choice });
      output.lines.push(theme.fg("accent", label));
    };
    const rule = () => output.lines.push(theme.fg("dim", "─".repeat(width)));
    const hasImage = facts.result?.content.some(content => content.kind === "image" || content.kind === "unavailable") ?? false;
    const bottom = () => { if (!hasImage && (settings.horizontalRules === "bottom" || settings.horizontalRules === "both")) rule(); };
    const knownDiff = facts.plan.units.length > 0;
    const title = this.title(this.frame, facts, settings);
    let nativeMode = !this.frame.statusUnknown && settings.diffMode === "native" && knownDiff && !!this.native?.renderCall;
    const nativeCall = nativeMode ? this.nativeComponent("call", facts) : undefined;
    const delegate = (component: Component): boolean => {
      try {
        const lines = component.render(width);
        output.native.push({ component, y: output.lines.length, height: lines.length, width });
        output.lines.push(...lines);
        return true;
      } catch { return false; }
    };
    if (!nativeCall) nativeMode = false;

    if (part === "call" || part === "header") {
      if (settings.horizontalRules === "top" || settings.horizontalRules === "both") rule();
      if (!nativeCall || !delegate(nativeCall)) {
        nativeMode = false;
        line(this.titleLine(title, width, settings));
        const previewed = argumentPreview(facts, width, "card");
        if (previewed) {
          if (this.choices.argsFull && facts.args !== undefined && this.fullArguments?.args !== facts.args) {
            this.fullArguments = { args: facts.args, text: JSON.stringify(facts.args, null, 2) };
          }
          const argsText = this.choices.argsFull ? this.fullArguments?.text ?? previewed.text : previewed.text;
          if (this.choices.argsFull) {
            output.lines.push(...this.sourcePaint.paint("arguments", { text: argsText, language: "json" }, undefined, width, false, theme));
            button("Collapse arguments", "argsFull");
          } else {
            output.lines.push(theme.fg("muted", truncateToWidth(safeText(argsText), width)));
            if (previewed.clipped || visibleWidth(argsText) > width || argsText.includes("\n")) button("Show full arguments", "argsFull");
          }
        }
      }
      if (knownDiff && settings.diffMode === "native" && !this.native?.renderCall) line(theme.fg("muted", "Native view unavailable; showing supplied changes."));
    }

    if ((part === "call" || part === "source") && !nativeMode) {
      const request = facts.request;
      const source = executionSource(request);
      if (source) {
        const shell = request.kind === "shell.launch";
        const visible = shell ? this.choices.shellSource : this.choices.codeSource;
        button(`${visible ? "Hide" : "Show"} ${shell ? "command" : "source"}`, shell ? "shellSource" : "codeSource");
        if (visible) output.lines.push(...this.sourcePaint.paint("source", source, undefined, width, settings.lineNumbers, theme));
      } else if (request.kind === "change.write" && !knownDiff) {
        output.lines.push(...this.sourcePaint.paint("source", { text: request.content, firstLine1: 1 }, request.path, width, settings.lineNumbers, theme));
      } else if (request.kind === "code.ast-dump") {
        output.lines.push(...this.sourcePaint.paint("source", { text: request.source, language: request.language }, undefined, width, settings.lineNumbers, theme));
      } else if (request.kind === "change.structural" || request.kind === "search.ast") {
        output.lines.push(...structuralRequestLines(request, width, theme));
      }
      if (knownDiff || facts.operations.items.length) {
        const key = `${diffLayoutKey(settings)}:${settings.resultRows}:${this.choices.resultFull}`;
        if (this.diffCache?.facts !== facts || this.diffCache.width !== width || this.diffCache.key !== key || this.diffCache.theme !== theme) {
          this.diffCache = { facts, width, key, theme, ...(facts.operations.items.length
            ? this.operationLines(facts, width, settings, this.choices.resultFull)
            : { lines: this.drawDiff(facts, facts.plan, width, settings, "source", title.target), resultRows: 0, omitted: 0 }) };
        }
        output.lines.push(...this.diffCache.lines);
        if (this.diffCache.omitted) button("Show full results", "resultFull");
        else if (this.choices.resultFull && settings.resultRows !== null && this.diffCache.resultRows > settings.resultRows) {
          button("Collapse results", "resultFull");
        }
      }
    }

    const inlineResult = part === "call" && !!facts.committed && this.useInlineResult();
    if (part === "result" || part === "result-body" || inlineResult) {
      const component = nativeMode && this.native?.renderResult ? this.nativeComponent("result", facts) : undefined;
      if ((!component || !delegate(component)) && facts.result) {
        const clipped = this.resultLines(facts, width, settings, nativeMode);
        if (clipped.activity) for (const text of clipped.activity.lines) output.lines.push(text);
        if (part === "result" && !nativeMode && clipped.lines.length
          && (facts.request.kind === "change.structural" || facts.request.kind === "search.ast")) output.lines.push("");
        if (facts.operations.items.length && clipped.lines.length && !nativeMode) {
          if (part === "result") {
            const key = `${diffLayoutKey(settings)}:${settings.resultRows}:${this.choices.resultFull}`;
            const preceding = this.diffCache?.facts === facts && this.diffCache.width === width && this.diffCache.key === key && this.diffCache.theme === theme
              ? this.diffCache : this.operationLines(facts, width, settings, this.choices.resultFull);
            const hasButton = preceding.omitted > 0 || (this.choices.resultFull && settings.resultRows !== null && preceding.resultRows > settings.resultRows);
            if (hasButton || (preceding.lines.length && stripTerminalSequences(preceding.lines.at(-1)!).trim())) output.lines.push("");
          }
          line(theme.fg("dim", "Result"));
        }
        output.lines.push(...clipped.lines);
        if ((facts.operations.collapsedReported || facts.operations.collapsedInline) && !nativeMode) {
          button(this.choices.resultFull ? "Hide reported changes" : "Show reported changes", "resultFull");
        } else if (this.choices.resultFull && settings.resultRows !== null && clipped.total > settings.resultRows) {
          button("Collapse result", "resultFull");
        } else if (clipped.omitted) button(`Show full result (${clipped.total} rows)`, "resultFull");
      }
    }

    if (part === "edge") {
      if (settings.horizontalRules === "bottom" || settings.horizontalRules === "both") rule();
    } else if (part === "result" || inlineResult || (part === "call" && this.resultSlot !== "mounted" && !facts.result)) bottom();
    if (settings.backdrop && output.lines.length) {
      const color = title.state === "error" ? "toolErrorBg" : title.state === "complete" && !title.warning ? "toolSuccessBg" : "toolPendingBg";
      output.lines.splice(0, output.lines.length, ...output.lines.map(text => theme.bg(color,
        text.replace(/\x1b\[(?:0|49)m/g, sequence => sequence + (typeof theme.getBgAnsi === "function" ? theme.getBgAnsi(color) : "\x1b[49m"))
        + " ".repeat(Math.max(0, width - visibleWidth(text))))));
    }
    return output;
  }

  inspectionSummary(width: number): string {
    if (!this.frame) return "[Inactive]";
    const facts = this.interpret();
    const settings = this.services.settings();
    const title = this.titleLine(this.title(this.frame, facts, settings), width, settings);
    const remaining = width - visibleWidth(title) - 1;
    const preview = remaining > 0 ? argumentPreview(facts, remaining, "list") : undefined;
    return preview ? `${title} ${this.theme.fg("muted", preview.text)}` : title;
  }

  inspectionLines(view: InspectionView, width: number): readonly string[] {
    if (!this.acceptsInput) return ["This card is no longer active."];
    width = Math.max(1, Math.floor(width));
    this.refreshPaintTheme();
    const facts = this.interpret();
    const settings = this.services.settings();
    const key = `${view}:${diffLayoutKey(settings)}`;
    if (this.inspectionCache?.facts === facts && this.inspectionCache.width === width
      && this.inspectionCache.key === key && this.inspectionCache.theme === this.theme) return this.inspectionCache.lines;

    let lines: readonly string[];
    if (view === "arguments") {
      if (facts.args !== undefined && this.fullArguments?.args !== facts.args) {
        this.fullArguments = { args: facts.args, text: JSON.stringify(facts.args, null, 2) };
      }
      return this.fullArguments ? this.sourcePaint.paint("arguments", { text: this.fullArguments.text, language: "json" }, undefined, width, false, this.theme)
        : ["Arguments are unavailable."];
    } else if (view === "result") {
      const result = facts.result;
      lines = result ? this.partLines({ kind: "original-content" }, result, width, settings, facts).map(isolateStyles) : [];
      if (result) {
        const imageData = new Set(result.content.flatMap(content => content.kind === "image" && content.data ? [content.data] : []));
        for (const [label, value] of [["Details", result.details], ["Structured content", result.structuredContent]] as const) {
          if (value === undefined) continue;
          const text = JSON.stringify(value, (_key: string, entry: unknown) => typeof entry === "string" && imageData.has(entry)
            ? "[Native image data remains in the transcript]" : entry, 2);
          lines = [...lines, this.theme.fg("dim", label), ...sourceLines({ text, language: "json" }, undefined, width, false, this.theme)];
        }
      }
      if (facts.result?.content.some(content => content.kind === "image")) lines = [...lines, "[Native images remain in the transcript]"];
      if (!lines.length) lines = [facts.result ? "No text was supplied in this result." : "No result has been supplied."];
    } else if (facts.operations.items.length) {
      const operations = this.operationLines(facts, width, settings, true).lines;
      const remainder = [...this.drawDiff(facts, facts.operations.collapsedReported ?? facts.operations.remainder, width, settings, "result"),
        ...facts.operations.remainder.context.flatMap(part => part.kind === "diff" && facts.result ? this.partLines(part, facts.result, width, settings, facts) : [])];
      const separator = operations.length && stripTerminalSequences(operations.at(-1)!).trim() ? [""] : [];
      lines = remainder.length ? [...operations, ...separator, this.theme.fg("dim", "Result"), ...remainder] : operations;
    } else if (facts.plan.units.length) {
      lines = this.drawDiff(facts, facts.plan, width, settings, "source");
    } else {
      const request = facts.request;
      const source = executionSource(request);
      if (source) {
        return this.sourcePaint.paint("source", source, undefined, width, settings.lineNumbers, this.theme);
      } else if (request.kind === "change.write") {
        return this.sourcePaint.paint("source", { text: request.content, firstLine1: 1 }, request.path, width, settings.lineNumbers, this.theme);
      } else if (request.kind === "code.ast-dump") {
        return this.sourcePaint.paint("source", { text: request.source, language: request.language }, undefined, width, settings.lineNumbers, this.theme);
      } else lines = ["No source or diff was interpreted. Full supplied values are available in arguments and result."];
    }
    this.inspectionCache = { facts, width, key, theme: this.theme, lines };
    return lines;
  }

  private refreshPaintTheme(): void {
    if (this.sourcePaint.observeTheme(this.theme)) this.clearLayouts();
  }

  private drawDiff(facts: Facts, plan: DiffPresentation, width: number, settings: Settings,
    placement: "source" | "operation" | "result", captionedPath?: string): string[] {
    if (this.syntaxContext !== settings.diffContext) {
      this.syntax?.clear();
      this.syntaxContext = settings.diffContext;
    }
    this.syntax ??= this.services.diffSyntax?.forRow();
    return this.services.renderDiff(plan, width, settings, this.theme, captionedPath,
      placement === "operation", placement === "result", facts.observed, this.syntax);
  }

  private resultSettled(result: SuppliedToolResult | undefined): boolean {
    return !!result && !!this.frame && !this.frame.isPartial && result.isError === this.frame.isError;
  }

  private interpret(): Facts {
    if (!this.dirty && this.facts) return this.facts;
    const frame = this.frame!;
    const invocation = frame.kind === "attributed" ? frame.invocation : undefined;
    const admitted = frame.kind !== "ordinary" && frame.argsComplete;
    const prepared = this.prepared?.prepare();
    const committed = prepared && "result" in prepared && prepared.result === frame.result ? prepared : undefined;
    const args = frame.input;
    const declaration = frame.kind === "snapshot" ? frame.declaration : invocation?.source.declaration;
    // Only the branch index owns stable declaration copies. A consumer can revise a snapshot in place.
    const compile = (invocation && this.services.indexedProjection) ?? this.services.compile;
    const projection = prepared?.projection ?? compile(declaration, this.name);
    const request: RequestView = prepared?.request ?? (frame.kind === "ordinary"
      ? { kind: "uninterpreted" } : projection.request(admitted ? args : undefined, invocation?.recordedOmission ? "recorded" : undefined));
    const result = frame.result;
    const resultView = committed?.resultView ?? (result ? projection.result(result, request) : undefined);
    const plan = committed?.plan ?? this.services.compare(request, resultView, prepared?.changes ? { prepared: prepared.changes } : {});
    const complete = this.resultSettled(result);
    const cell = admitted && result && (frame.isPartial || (complete && invocation?.kind === "direct"))
      ? committed ? this.prepared!.cell()
        : projectCell({ name: this.name, declaration, request, input: args, partial: frame.isPartial }, result, undefined, compile)
      : undefined;
    const observed = this.facts?.plan === plan && this.facts.result === result ? this.facts.observed : undefined;
    this.facts = { cell, args, request, result, resultView, plan, operations: buildOperationPresentation(request, plan, {}, complete),
      ...(committed ? { committed } : {}), ...(observed ? { observed } : {}) };
    this.dirty = false;
    this.nativeCall = undefined;
    this.nativeResult = undefined;
    return this.facts;
  }

  observationMaterial(): ObservationMaterial | undefined {
    if (this.frame?.kind !== "attributed" || !this.frame.argsComplete || !this.resultSettled(this.frame.result)) return undefined;
    const facts = this.interpret();
    if (!facts.result) return undefined;
    const inline = facts.resultView?.parts.flatMap(part => part.kind === "diff" && part.placement === "inline" ? [this.inlinePlan(part, facts)] : []) ?? [];
    return { request: facts.request, result: facts.result, plan: facts.plan, inline };
  }

  publishObservations(material: ObservationMaterial, observed: ObservedHunks): boolean {
    if (!observed.size || this.facts?.plan !== material.plan || this.facts.result !== material.result) return false;
    this.clearFactLayouts();
    this.facts = { ...this.facts, observed };
    return true;
  }

  clearObservations(): void {
    if (!this.facts?.observed) return;
    const { observed: _observed, ...facts } = this.facts;
    this.facts = facts;
    this.clearFactLayouts();
    // Budget eviction can happen inside a renderer callback.
    queueMicrotask(() => { if (this.authority.kind === "pi") this.invalidate(); });
  }

  private inlinePlan(part: Extract<ResultPart, { kind: "diff" }>, facts: Facts): DiffPresentation {
    let plan = facts.committed?.inline?.get(part) ?? this.inlineDiffPlans?.get(part);
    if (!plan) {
      const { placement: _placement, ...detached } = part;
      plan = this.services.compare({ kind: "uninterpreted" }, { parts: [detached] });
      (this.inlineDiffPlans ??= new WeakMap()).set(part, plan);
    }
    return plan;
  }

  private duration(): string {
    const elapsed = this.frame?.durationMs ?? (this.startedAt !== undefined ? this.services.now() - this.startedAt : undefined);
    if (elapsed === undefined || !Number.isFinite(elapsed)) return "";
    return elapsed < 1000 ? `${Math.max(0, Math.round(elapsed))}ms` : `${(elapsed / 1000).toFixed(1)}s`;
  }

  toggle(key: keyof LocalChoices): void {
    if (this.authority.kind === "retired") return;
    const current = this.choices;
    const next = { ...current, [key]: !current[key] };
    if (typeof this.selection === "string") this.services.choices.set(this.selection, next);
    else this.selection = next;
    this.invalidate();
  }

  private cellLines(cell: CellView, width: number, settings: Settings): string[] {
    const lines: string[] = [];
    const line = (text: string) => lines.push(cardLine(text, width));

    if (cell.incomplete) line(this.theme.fg("dim", "Recorded activity (incomplete)"));
    for (const [child, { request, outcome }] of cell.activity) {
      const operations = requestedWeb(request);
      const title = titleFacts(child.name, request, outcome, true, child.settled, child.isError === true,
        settings.titleMode === "tool", settings.commandPreview, operations);
      line(this.titleLine(title, width, settings, false));
      for (const operation of operations) {
        const { label, target } = operationTitle(operation);
        const available = Math.max(1, width - visibleWidth(label) - 3);
        line(`  ${label}` + (target ? ` ${compactTarget(target, available, this.home)}` : ""));
      }
    }
    if (!cell.continuation && (cell.outcome === "received" || cell.outcome === "empty")) {
      const caption = outputLabel(cell.outcome);
      line(this.theme.fg("dim", cell.activity.size ? `Script · ${caption}` : caption));
    } else if (cell.activity.size || cell.incomplete) line(this.theme.fg("dim", "Result"));
    return lines;
  }

  private operationLines(facts: Facts, width: number, settings: Settings, full: boolean): OperationLines {
    let remaining = full ? null : settings.resultRows;
    let resultRows = 0;
    let omitted = 0;
    const lines = facts.operations.items.flatMap((operation, index) => {
      const title = operationTitle(operation);
      const label = this.theme.bold(this.theme.fg("text", title.label));
      const completed = this.resultSettled(facts.result);
      const preview = operation.kind === "edit" && completed && operation.diff.units.some(unit => unit.origin !== "reported") ? " · preview" : "";
      const available = Math.max(1, width - visibleWidth(label) - visibleWidth(preview) - 1);
      const heading = truncateToWidth(label + (title.target ? ` ${compactTarget(title.target, available, this.home)}` : "") + preview, width);
      let body: readonly string[] = [];
      if (operation.kind === "edit") body = this.drawDiff(facts, operation.diff, width, settings, "operation", operation.path);
      else if (operation.kind === "web" && operation.observation) {
        const observed = queryObservationLines(operation.observation, width, this.theme);
        resultRows += observed.length;
        const clipped = clipRows(observed, remaining, "head");
        body = clipped.lines;
        omitted += clipped.omitted;
        if (remaining !== null) remaining = Math.max(0, remaining - clipped.lines.length);
      }
      return [...(index ? [""] : []), heading, ...body];
    });
    return { lines, resultRows, omitted };
  }

  private resultLines(facts: Facts, width: number, settings: Settings, nativeMode: boolean): ResultBody {
    const result = facts.result!;

    const settled = this.resultSettled(result);
    const limit = this.choices.resultFull ? null : settings.resultRows;
    const window = facts.request.kind === "shell.launch" || facts.request.kind.startsWith("session.")
      ? settings.shellWindow : "head";
    const showChanges = nativeMode || this.choices.resultFull;
    const lineNumbers = settings.lineNumbers;
    const cached = this.bodyCache?.facts === facts && this.bodyCache.theme === this.theme ? this.bodyCache : undefined;
    let activity = cached?.width === width ? cached.activity : undefined;
    if (facts.cell && (activity?.titleMode !== settings.titleMode || activity.commandPreview !== settings.commandPreview)) {
      activity = { titleMode: settings.titleMode, commandPreview: settings.commandPreview,
        lines: this.cellLines(facts.cell, width, settings) };
    }

    if (cached?.width === width && cached.settled === settled && cached.lineNumbers === lineNumbers
      && (cached.diffKey === undefined || (cached.showChanges === showChanges && cached.diffKey === diffLayoutKey(settings)))) {
      const sameWindow = cached.limit === limit && cached.window === window;
      if (sameWindow && cached.activity === activity) return cached;
      if (sameWindow || !cached.omitted) {
        this.bodyCache = { ...cached, activity, limit, window, ...(sameWindow ? {} : clipRows(cached.lines, limit, window)) };
        return this.bodyCache;
      }
    }

    const hideReceipts = settled && !result.isError && !facts.resultView?.reportedFailure && applicationFacts(facts.resultView?.parts).canFold;
    const parts = visibleResultParts(facts.operations.remainder.context, hideReceipts);
    const preview = limit === null ? undefined : new PreviewEdges(limit, window);
    const resultDiff = showChanges && facts.operations.collapsedReported
      ? facts.operations.collapsedReported : facts.operations.remainder;
    const lines = facts.operations.items.length
      ? this.drawDiff(facts, resultDiff, width, settings, "result") : [];

    // Count only source blocks: hiding a receipt can move all later part indexes.
    let sourceIndex = 0;
    let sources = cached?.lineNumbers === lineNumbers ? cached.sources : undefined;
    let fallback = false;
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index]!;
      const previous = parts[index - 1];
      if (part.kind === "diff" && part.placement === "inline" && facts.operations.collapsedInline && !showChanges) {
        if (previous?.kind === "text" && previous.text.endsWith("\n") && lines.at(-1) === "") lines.pop();
        continue;
      }
      let rendered: string[];
      if (part.kind === "text") {
        const paint = (fragment: Extract<ResultPart, { kind: "text" }>) => fragment.role
          ? this.theme.fg("muted", safeText(fragment.text)) : safeText(fragment.text);
        let text = paint(part), last = part.text;
        while (parts[index + 1]?.kind === "text") {
          const next = parts[++index] as Extract<ResultPart, { kind: "text" }>;
          text += (/[\r\n]$/.test(last) || /^[\r\n]/.test(next.text) ? "" : "\n") + paint(next);
          last = next.text;
        }
        rendered = wrap(text, width, preview);
      } else if (part.kind === "source") {
        const slot = sourceIndex++;
        const layout = layoutResultSource(part, width, lineNumbers, this.theme, preview, sources?.[slot]);
        if (layout.retained) (sources ??= [])[slot] = layout.retained;
        else fallback = true;
        rendered = layout.lines;
      } else rendered = this.partLines(part, result, width, settings, facts, preview);

      if (previous === undefined && lines.length && rendered.length && stripTerminalSequences(lines.at(-1)!).trim()
        && stripTerminalSequences(rendered[0]!).trim()) lines.push("");
      if ((part.kind === "source" || part.kind === "diff" || part.kind === "locations" || part.kind === "ranked-files" || part.kind === "code-outline" || part.kind === "structured-data" || part.kind === "file-matches" || part.kind === "file-list")
        && previous?.kind === "text" && previous.text.endsWith("\n") && stripTerminalSequences(lines.at(-1) ?? "") === "") lines.pop();
      if (part.kind === "text" && part.text.startsWith("\n") && previous?.kind === "source" && stripTerminalSequences(rendered[0] ?? "") === "") rendered.shift();
      lines.push(...rendered);
    }
    for (const report of facts.plan.applicationReports) {
      if (hideReceipts && report.outcome === "reported-complete") continue;
      lines.push(...wrap(applicationText(report), width));
    }
    const fallbackDetails = facts.cell ? facts.cell.fallbackDetails : facts.resultView?.fallbackDetails;
    if (!lines.length && parts.length && !result.content.length && fallbackDetails !== undefined) {
      lines.push(...sourceLines({ text: JSON.stringify(fallbackDetails, null, 2), language: "json" }, undefined, width, false, this.theme));
    }
    const capture = facts.resultView?.contentCapture;
    if ((capture?.producerTruncated || (capture?.omittedBytes ?? 0) > 0) && !parts.some(part => part.kind === "coverage" && part.reason === "truncated"))
      lines.push(...wrap(coverageLabels.truncated, width).map(text => this.theme.fg("muted", text)));
    if (capture?.fullOutputPath) lines.push(...wrap(`Full output: ${capture.fullOutputPath}`, width));
    for (const error of capture?.fullOutputErrors ?? []) {
      if (!error.inBody) lines.push(...wrap(`Could not save the full output: ${safeText(error.reason)}`, width)
        .map(text => this.theme.fg("warning", text)));
    }
    if (capture?.logPath) lines.push(...wrap(`Log: ${capture.logPath}`, width));

    const diffKey = facts.operations.items.length || parts.some(part => part.kind === "diff") ? diffLayoutKey(settings) : undefined;
    const total = lines.length + (preview?.skipped ?? 0);
    const body: ResultBody = { facts, width, theme: this.theme, settled, limit, window, diffKey, showChanges, lineNumbers, sources, activity,
      total, ...clipRows(lines, limit, window, total) };
    if (!fallback) this.bodyCache = body;
    return body;
  }

  private partLines(part: Exclude<ResultPart, { kind: "source" }>, result: SuppliedToolResult, width: number, settings: Settings,
    facts: Facts, preview?: PreviewEdges): string[] {
    switch (part.kind) {
      case "diff": {
        const plan = this.inlinePlan(part, facts);
        return this.drawDiff(facts, plan, width, settings, "result");
      }
      case "original-content": return (part.indexes ?? result.content.map((_, index) => index)).flatMap(index => {
        const content = result.content[index];
        if (content?.kind === "unavailable") return wrap("[Content block unavailable to the renderer]", width).map(line => this.theme.fg("muted", line));
        return !content || content.kind === "image" ? [] : content.kind === "text" ? wrap(content.text, width, preview)
          : sourceLines({ text: JSON.stringify(content.value, null, 2), language: "json" }, undefined, width, false, this.theme);
      });
      case "edit-receipt": return wrap(part.prefix + part.separator + this.theme.fg("muted", safeText(part.summary)) + part.suffix, width);
      case "text": return wrap(part.text, width).map(text => part.role ? this.theme.fg("muted", text) : text);
      case "coverage": return wrap(coverageLabels[part.reason], width).map(text => this.theme.fg("muted", text));
      case "markup": return markupLines(part, width, this.theme);
      case "notice": return wrap(part.text, width).map(text => this.theme.fg(part.severity === "error" ? "error" : part.severity === "warning" ? "warning" : "muted", text));
      case "changes": return [...part.changes.flatMap(change => wrap(`${change.activity}: ${change.path}${change.moveTo ? ` → ${change.moveTo}` : ""}`, width)),
        ...(part.application ? wrap(applicationText(part.application), width) : [])];
      case "locations": return locationLines(part.items, width, this.theme, this.home);
      case "ranked-files": return rankedSearchLines(part, width, this.theme, this.home);
      case "code-outline": return outlineLines(part, width, this.theme, this.home);
      case "structured-data": return structuredLines(part.value, width);
      case "file-list": return part.entries.flatMap(entry => wrap(entry.path + (entry.directory ? "/" : "")
        + (entry.annotation ? `  ${entry.annotation}` : ""), width));
      case "file-matches": return part.groups.flatMap(group => {
        const labelWidth = group.rows.reduce((max, entry) => entry.kind === "line" && entry.line1 !== undefined
          ? Math.max(max, visibleWidth(locationLabel(entry.line1, entry.identifier))) : max, 0);
        return [...wrap(this.theme.bold(group.path) + (group.annotation ? `  ${group.annotation}` : ""), width),
          ...group.rows.flatMap(row => {
            if (row.kind === "gap") return wrap(row.text, width).map(text => this.theme.fg("muted", text));
            const gutter = width > 2 ? 2 : 0;
            const marker = row.role === "match" ? this.theme.bold("›") : " ";
            return sourceLines({ text: row.text,
              ...(row.line1 !== undefined ? { firstLine1: row.line1 } : {}),
              ...(row.identifier !== undefined ? { lineIdentifiers: [row.identifier] } : {}) },
              group.path, Math.max(1, width - gutter), settings.lineNumbers, this.theme, labelWidth)
              .map((text, index) => gutter ? `${index === 0 ? marker : " "} ${text}` : text);
          })];
      });
      case "query-results": return [...part.items.flatMap(item => [
        ...wrap(`Search ${item.query}`, width), ...queryObservationLines(item, width, this.theme),
      ]), ...(part.responseId ? wrap(`Stored search: ${part.responseId}`, width) : []),
      ...(part.fetchId ? wrap(`Stored content: ${part.fetchId}`, width) : [])];
    }
  }

  private nativeComponent(slot: "call" | "result", facts: Facts): Component | undefined {
    const cached = slot === "call" ? this.nativeCall : this.nativeResult;
    if (cached) return cached;
    const args = facts.args;
    const frame = this.frame!;
    const previous = slot === "call" ? this.nativeCallPrevious : this.nativeResultPrevious;
    const state = this.nativeState ??= {};
    const version = this.publication;
    const context = {
      ...this.context, args, state, lastComponent: previous,
      argsComplete: frame.argsComplete, executionStarted: frame.executionStarted, isPartial: frame.isPartial,
      isError: frame.isError, durationMs: frame.durationMs,
      invalidate: () => { if (version === this.publication && this.acceptsInput) this.invalidate(); },
    };
    try {
      const component = slot === "call" ? this.native?.renderCall?.(args, this.theme, context)
        : facts.result ? this.native?.renderResult?.({
          content: facts.result.content.flatMap<TextContent | ImageContent>(content => content.kind === "text" ? [{ type: "text" as const, text: content.text }]
            : content.kind === "image" ? [{ type: "image" as const, data: content.data, mimeType: content.mimeType }] : []),
          // A Native delegate must not mutate the receipt used for redraws.
          details: toJson(facts.result.details),
        }, { expanded: this.context.expanded, isPartial: frame.isPartial }, this.theme, context) : undefined;
      if (!component) return undefined;
      if (slot === "call") this.nativeCallPrevious = component;
      else this.nativeResultPrevious = component;
      if (this.native?.renderShell !== "self") {
        const box = new Box(this.context.outputPad ?? 1, 1, text => this.theme.bg(facts.result?.isError ? "toolErrorBg" : facts.result ? "toolSuccessBg" : "toolPendingBg", text));
        box.addChild(component);
        if (slot === "call") this.nativeCall = box;
        else this.nativeResult = box;
        return box;
      }
      if (slot === "call") this.nativeCall = component;
      else this.nativeResult = component;
      return component;
    } catch { return undefined; }
  }
}

export class RowComponent implements Component {
  private readonly row: ToolViewRow;
  private readonly part: Part;
  private version = -1;
  private buttons: readonly Button[] | undefined;
  private native: Rendered["native"] | undefined;

  constructor(row: ToolViewRow, part: Part) { this.row = row; this.part = part; }
  get [compositionParts](): CompositionParts { return this.row.parts; }
  render(width: number): string[] {
    this.version = this.row.version;
    const { lines, buttons, native } = this.row.render(this.part, width);
    this.buttons = buttons.length ? buttons : undefined;
    this.native = native.length ? native : undefined;
    return lines;
  }

  invalidate(): void { this.row.invalidatePaint(); }
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.row.acceptsInput || this.row.version !== this.version) return undefined;
    if (event.button !== "left") return undefined;
    const button = this.buttons?.find(button => event.y === button.y && event.x >= button.x && event.x < button.x + button.width);
    if (button) {
      if (event.type === "click") this.row.toggle(button.choice);
      return { handled: true };
    }
    const native = this.native?.find(region => event.y >= region.y && event.y < region.y + region.height);
    if (native && event.x >= 0 && event.x < native.width) {
      return native.component.handleMouse?.({ ...event, y: event.y - native.y, width: native.width, height: native.height });
    }
    return undefined;
  }
}
