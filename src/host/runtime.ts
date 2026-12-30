import { homedir } from "node:os";
import { join } from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, Theme, ToolRenderers, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { ToolViewRow } from "../display/row.ts";
import { DiffSyntaxPool } from "../display/diff-syntax.ts";
import type { LocalChoices, ObservationMaterial, RenderContext, RowServices } from "../display/row.ts";
import { SettingsStore } from "../settings/store.ts";
import { defaults } from "../settings/model.ts";
import { SettingsMenu } from "../settings/menu.ts";
import { InspectionMenu } from "../display/inspection.ts";
import { toJson } from "../json.ts";
import type { Json } from "../presentation.ts";
import { InvocationContinuity, type CardOrigin, type ReloadHistory } from "./invocation-continuity.ts";
import { advanceCard, newCard, repeatsDelivery } from "./card-attribution.ts";
import type { CardObservation, CardState, Supply } from "./card-attribution.ts";
import { captureSample, structuredChannel, suppliedResult } from "./result.ts";
import { CallPreparations } from "./prepared.ts";
import type { CallbackInput, CommittedPresentation, PreparedRequest } from "./prepared.ts";
import type { BranchUpdate, CallSource, ChildSource } from "./source.ts";
import { FileObservations, type CapturedFiles } from "./file-observations.ts";
import { prepareFiles } from "./file-targets.ts";
import { MatchedContext } from "./observed-material.ts";
import type { DiffPresentation } from "../diff/model.ts";
import { settingsChoices } from "../settings/model.ts";

export type PresentationEngine = Pick<RowServices, "compile" | "compare" | "renderDiff">;
interface Placement {
  origin: CardOrigin;
  input: Json | undefined;
  state: CardState;
}

function hasStoredResult(pi: Placement): boolean {
  const binding = pi.state.binding;
  return binding?.kind === "direct" && binding.source.resultEntryId !== undefined;
}

// Pi can mount both slots before this runtime receives its first session.
// Only the first argument object is identity evidence. Never reread its fields.
interface EarlyMount {
  readonly args: unknown;
  readonly input: Json | undefined;
  readonly slots: { supply: Supply; sample: ReturnType<typeof captureSample> }[];
}

interface RuntimeServices extends RowServices {
  readonly stopWatching: (ref: RowRef) => void;
}

class RowRecord {
  readonly row: ToolViewRow;
  readonly ref: RowRef;
  private readonly services: RuntimeServices;
  pi: Placement | EarlyMount | undefined;
  queued = false;

  constructor(name: string, context: RenderContext, theme: Theme, native: ToolRenderers | undefined,
    services: RuntimeServices, pi: Placement | EarlyMount) {
    this.services = services;
    this.pi = pi;
    this.ref = { id: context.toolCallId, record: new WeakRef(this) };
    this.row = new ToolViewRow(name, this.ref.id, context, theme, services, native, this);
  }

  detach(): void {
    this.services.stopWatching(this.ref);
    this.pi = undefined;
  }
}

interface RowRef {
  readonly id: string;
  readonly record: WeakRef<RowRecord>;
}
type CaptureBinding =
  | { readonly kind: "direct"; readonly source: CallSource; readonly id: string; readonly name: string; readonly key: string }
  | { readonly kind: "child"; readonly source: ChildSource; readonly parent: CallSource; readonly parentId: string; readonly id: string; readonly name: string; readonly key: string };
interface RetainedObservation {
  readonly source: WeakRef<CallSource | ChildSource>;
  readonly id: string;
  readonly matches: MatchedContext;
  bytes: number;
}

// Pi replaces the extension modules on reload, but keeps its session
// manager. Only negative delivery evidence crosses that boundary.
type Manager = ExtensionContext["sessionManager"];
// Bump the key for incompatible handoffs so reload treats prior deliveries as unknown.
const reloadKey = Symbol.for("pi-tool-views.pending-deliveries.v1");
const realm = globalThis as typeof globalThis & { [reloadKey]?: WeakMap<Manager, ReloadHistory> };

export class ToolViewsRuntime {
  private readonly pi: ExtensionAPI;
  private readonly services: RuntimeServices;
  private source = new InvocationContinuity();
  private manager: Manager | undefined;
  private readonly diffSyntax = new DiffSyntaxPool();
  private readonly preparations: CallPreparations;
  private readonly observations: FileObservations;
  private readonly captures = new Map<string, CaptureBinding>();
  private readonly scheduledCaptures = new Map<string, number>();
  private readonly retainedObservations = new Map<string, RetainedObservation>();
  private observationBytes = 0;
  private observationEpoch = 0;
  private enrichment = Promise.resolve();
  private readonly localChoices = new Map<string, LocalChoices>();
  private readonly rows = new WeakMap<object, RowRecord>();
  private readonly activeRows = new Set<RowRef>();
  private readonly unsettledRows = new Set<RowRef>();
  private readonly releasedRows = new FinalizationRegistry<RowRef>(ref => this.release(ref));
  private readonly rowsById = new Map<string, RowRef | Set<RowRef>>();
  private readonly timedRows = new Set<RowRef>();
  private readonly stops: (() => void)[] = [];
  private store: SettingsStore | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private lastDiagnostic: string | undefined;
  private stopped = false;

  constructor(pi: ExtensionAPI, engine: PresentationEngine, observations = new FileObservations()) {
    this.pi = pi;
    this.preparations = new CallPreparations(engine);
    this.services = {
      ...engine, indexedProjection: this.preparations.indexedProjection,
      diffSyntax: this.diffSyntax, choices: this.localChoices,
      settings: () => this.store?.effective ?? defaults, initialSettings: () => this.store?.committed ?? defaults,
      get home() { return homedir(); }, now: () => Date.now(),
      stopWatching: ref => {
        this.timedRows.delete(ref);
        this.unsettledRows.delete(ref);
      },
    };
    this.observations = observations;
  }

  install(): void {
    this.pi.registerToolRenderer((name, next) => {
      const native = next();
      if (native && !native.renderCall && !native.renderResult && this.store?.effective.diffMode === "native") return native;
      return {
        renderShell: "self",
        renderCall: (args: unknown, theme: Theme, context: RenderContext) => {
          return this.receive(name, args, context, theme, native).callComponent;
        },
        renderResult: (result, _options, theme: Theme, context: RenderContext) => {
          return this.receive(name, context.args, context, theme, native, result).resultComponent;
        },
      };
    });

    const commandName = "tool-views";
    const subcommands = [
      { value: "inspect", description: "Inspect full tool arguments, source and results" },
      { value: "help", description: "Show command usage" },
    ] as const;
    const usage = [
      `/${commandName} — Preview settings`,
      ...subcommands.map(command => `/${commandName} ${command.value} — ${command.description}`),
    ].join("\n");

    this.pi.registerCommand(commandName, {
      description: `Preview settings; subcommands: ${subcommands.map(command => command.value).join(", ")}`,
      getArgumentCompletions: argumentPrefix => {
        const prefix = argumentPrefix.trimStart();
        return subcommands.filter(command => command.value.startsWith(prefix))
          .map(({ value, description }) => ({ value, label: value, description }));
      },
      handler: async (args, ctx) => {
        if (!ctx.hasUI) return;
        const argument = args.trim();
        const subcommand = subcommands.find(command => command.value === argument);
        if (argument && !subcommand) {
          ctx.ui.notify(`Unknown /${commandName} subcommand.\n${usage}`, "warning");
          return;
        }
        if (subcommand?.value === "help") {
          ctx.ui.notify(usage, "info");
          return;
        }

        this.ensure(ctx);
        if (!this.store) return;
        if (subcommand?.value === "inspect") {
          const items = this.inspectionRows();
          await ctx.ui.custom<void>((tui, theme, _keys, done) => new InspectionMenu(items, theme,
            () => tui.requestRender(), () => done(), () => tui.terminal?.rows ?? 24));
          return;
        }
        const store = this.store;
        await ctx.ui.custom<void>((tui, theme, _keys, done) => new SettingsMenu(store, theme, () => tui.requestRender(), () => done(),
          () => tui.terminal?.rows ?? 24, () => this.lastDiagnostic));
      },
    });

    this.stops.push(this.pi.on("session_start", (event, ctx) => {
      const manager = ctx.sessionManager;
      const previous = event?.reason === "reload"
        ? realm[reloadKey]?.get(manager) ?? (this.manager === manager ? this.source.forReload() : "unknown")
        : undefined;
      realm[reloadKey]?.delete(manager);
      if (this.manager) this.retire(previous);
      else this.source = new InvocationContinuity(previous);
      this.manager = manager;
      this.refresh(ctx);
      this.attachMounts();
    }));
    this.stops.push(this.pi.on("message_start", (event, ctx) => {
      if (event.message.role === "toolResult") this.announce(ctx, event.message, false);
      else {
        const update = this.refresh(ctx);
        if (event.message.role === "assistant") this.source.start(event.message);
        this.reconcile(this.affected(update));
      }
    }));
    this.stops.push(this.pi.on("message_update", (event, ctx) => {
      this.ensure(ctx);
      if (event.message.role !== "assistant") return;
      const ids = new Set(this.source.observe(event.message).map(call => call.id));
      this.reconcile(this.byId(ids));
    }));
    this.stops.push(this.pi.on("message_end", (event, ctx) => {
      if (event.message.role === "assistant") {
        const ids = new Set(this.source.observe(event.message, "end").map(call => call.id));
        this.reconcile(this.affected(ids));
      } else if (event.message.role === "toolResult") this.announce(ctx, event.message, true);
    }));
    this.stops.push(this.pi.on("tool_execution_start", (event, ctx) => {
      const { parentToolCallId: parent, toolCallId: id, toolName: name } = event;
      const update = this.refresh(ctx);
      this.source.startExecution(parent, id, name, event.args);
      if (update !== "all") update.add(id);
      this.reconcile(this.affected(update));
    }));
    this.stops.push(this.pi.on("tool_execution_update", event => {
      const { parentToolCallId: parent, toolCallId: id, toolName: name } = event;
      this.source.execution(parent, id, name, true, false, this.source.samples.observe(event.partialResult, true, false));
      this.reconcile(this.byId([id]));
    }));
    this.stops.push(this.pi.on("tool_call", async (event, ctx) => {
      this.reconcile(this.affected(this.refresh(ctx)));
      if (event.parentToolCallId === undefined) this.recheckPreparation(event.toolCallId, event.toolName, event.input);
      const binding = this.captureBinding(event.toolCallId, event.toolName, event.input, event.parentToolCallId);
      if (!binding) return;
      const prepared = this.executionPreparation(binding, event.input);
      if (!prepared.changes?.targets.some(target => target?.path)) return;
      this.forgetObservations(binding.key);
      this.captures.set(binding.key, binding);
      await this.observations.preflight(binding.key, prepareFiles(prepared, ctx.cwd));
      if (this.observations.directory(binding.key) === undefined && this.captures.get(binding.key) === binding) this.captures.delete(binding.key);
    }));
    this.stops.push(this.pi.on("tool_result", async event => {
      if (event.parentToolCallId === undefined) this.recheckPreparation(event.toolCallId, event.toolName, event.input);
      const binding = this.activeCapture(event.toolCallId, event.toolName, event.parentToolCallId);
      if (!binding || !this.captureSource(binding)) return;
      const directory = this.observations.directory(binding.key);
      if (directory === undefined) return;
      await this.observations.executed(binding.key, prepareFiles(this.executionPreparation(binding, event.input), directory));
    }));
    this.stops.push(this.pi.on("tool_execution_end", (event, ctx) => {
      const binding = this.activeCapture(event.toolCallId, event.toolName, event.parentToolCallId);
      if (binding) {
        this.observations.finish(binding.key);
        if (this.observations.directory(binding.key) === undefined) this.captures.delete(binding.key);
      }
      const { parentToolCallId: parent, toolCallId: id, toolName: name } = event;
      this.source.execution(parent, id, name, false, event.isError,
        this.source.samples.observe(event.result, false, event.isError, event.durationMs), event.durationMs,
        parent === undefined ? structuredChannel(event.result) : undefined);
      this.reconcile(this.byId([id]));
    }));
    this.stops.push(this.pi.on("turn_end", (event, ctx) => this.finishTurn(ctx, event)));
    this.stops.push(this.pi.on("agent_end", (_event, ctx) => {
      this.finishTurn(ctx);
      this.source.endRun();
      this.stopTimer();
    }));
    this.stops.push(this.pi.on("agent_start", (_event, ctx) => {
      this.ensure(ctx);
      this.source.beginRun();
      this.stopTimer();
      this.timer = setInterval(() => this.each(({ row }) => {
        if (row.running) row.invalidate();
      }, this.timedRows), 200);
      this.timer.unref();
    }));
    this.stops.push(this.pi.on("session_compact", (_event, ctx) => this.reconcile(this.affected(this.refresh(ctx)))));
    this.stops.push(this.pi.on("session_tree", (event, ctx) => {
      this.source.clearDirectReports();
      this.refresh(ctx, event.oldLeafId !== event.newLeafId ? "navigate" : undefined);
      this.reconcile(this.activeRows);
    }));
    this.stops.push(this.pi.on("session_shutdown", event => {
      if (event?.reason === "reload" && this.manager) {
        (realm[reloadKey] ??= new WeakMap()).set(this.manager, this.source.forReload());
      }
      this.dispose();
    }));
  }

  dispose(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.retire();
    for (const stop of this.stops) stop();
    this.stops.length = 0;
  }

  private inspectionRows(): ToolViewRow[] {
    const rows: ToolViewRow[] = [];
    const positions = new Map<string, number[]>();
    this.each(({ row }) => {
      if (!row.acceptsInput) return;
      const key = row.sourceKey;
      if (key !== undefined) {
        // A rebuild need not release old components. Keep the newest equivalent
        // placement in its original position, never a different local receipt.
        const group = positions.get(key);
        const index = group?.find(i => row.sameInspection(rows[i]!));
        if (index !== undefined) {
          rows[index] = row;
          return;
        }
        if (group) group.push(rows.length);
        else positions.set(key, [rows.length]);
      }
      rows.push(row);
    });
    return rows;
  }

  private ensure(ctx: ExtensionContext): void {
    if (!this.store) {
      this.store = new SettingsStore(join(getAgentDir(), "tool-views.json"), join(ctx.cwd, ".pi", "tool-views.json"));
      this.store.subscribe(() => this.each(record => record.row.invalidate()));
    }
  }

  private receive(name: string, args: unknown, context: RenderContext, theme: Theme, native: ToolRenderers | undefined,
    result?: { content: unknown }): ToolViewRow {
    const state = context.state;
    let record = state && typeof state === "object" ? this.rows.get(state) : undefined;
    let current: CallbackInput | undefined;
    if (!record) {
      current = { raw: args, input: toJson(args) };
      record = this.mount(name, current, context, theme, native);
    } else if (record.pi) record.row.layout(context, theme);

    const { row, pi } = record;
    if (result && pi) row.mountResult();
    if (!pi || row.redrawing) return row;

    // A pinned direct result supersedes even a large image passed back on every layout.
    if ("origin" in pi && hasStoredResult(pi)) {
      if (this.unsettledRows.has(record.ref)) this.advance(record, pi, { kind: "refresh" });
    } else {
      this.capture(record, pi, context, current ?? { raw: args, input: toJson(args) }, result);
    }
    return row;
  }

  private mount(name: string, current: CallbackInput, context: RenderContext, theme: Theme, native: ToolRenderers | undefined): RowRecord {
    const { raw: args, input } = current;
    const { state, toolCallId: id } = context;
    const record = new RowRecord(name, context, theme, native, this.services, this.manager
      ? { origin: this.source.origin({ id, name, args }), input, state: newCard() }
      : { args, input, slots: [] });
    if (state && typeof state === "object") this.rows.set(state, record);
    const ref = record.ref;
    this.activeRows.add(ref);
    this.releasedRows.register(record, ref);
    // An ID narrows dispatch, not identity. Most IDs need only one weak reference.
    const group = this.rowsById.get(id);
    if (group instanceof Set) group.add(ref);
    else this.rowsById.set(id, group ? new Set([group, ref]) : ref);
    if (this.stopped) {
      record.row.retire();
      record.pi = undefined;
    }
    return record;
  }

  private attachMounts(): void {
    const notify: ToolViewRow[] = [];
    this.each(record => {
      const early = record.pi;
      if (!early || "origin" in early) return;
      const { row } = record;
      const origin = this.source.origin({ id: row.id, name: row.name, args: early.args });
      const pi: Placement = { origin, input: early.input, state: newCard() };
      record.pi = pi;
      row.initializeVisibility();

      for (const { supply, sample } of early.slots) {
        this.advance(record, pi, { kind: "capture", supply, sample: this.source.samples.identify(sample) });
        if (record.pi !== pi || hasStoredResult(pi)) break;
      }
      if (row.acceptsInput) notify.push(row);
    });

    for (const row of notify) row.invalidate();
  }

  private capture(record: RowRecord, pi: Placement | EarlyMount, context: RenderContext, current: CallbackInput,
    result?: { content: unknown }): void {
    const supply: Supply = {
      input: current.input, result: result && suppliedResult(result, context.isError, context.durationMs),
      argsComplete: context.argsComplete, executionStarted: context.executionStarted,
      isPartial: context.isPartial, isError: context.isError, durationMs: context.durationMs,
    };
    // Layout can redeliver both slots. Only coalesce a repeat while the
    // index routes changes to this exact child and the receipt is current.
    const state = "origin" in pi && pi.state.binding?.kind === "child" && !this.unsettledRows.has(record.ref)
      ? pi.state : undefined;
    const prior = state?.receipt && state.supply?.result ? { sample: state.receipt, result: state.supply.result } : undefined;
    const sample = result && captureSample(result, context.isPartial, context.isError, context.durationMs, supply.result, prior);

    if (!("origin" in pi)) {
      // Keep the latest call and result in receipt order. Rejecting a
      // replayed result must not erase an independent call.
      const previous = pi.slots.findIndex(slot => !!slot.supply.result === !!result);
      if (previous >= 0) pi.slots.splice(previous, 1);
      pi.slots.push({ supply, sample });
      return;
    }

    const identified = this.source.samples.identify(sample);
    if (state && prior && (!result || identified) && repeatsDelivery(state, current.input, identified)) return;

    const changed = this.advance(record, pi, { kind: "capture", supply, sample: identified }, current);
    // In Pi 1.10 the callback itself can run inside render(width).
    if (!result || !changed || record.queued) return;
    record.queued = true;
    queueMicrotask(() => {
      record.queued = false;
      if (record.pi === pi && record.row.acceptsInput) record.row.invalidate();
    });
  }

  private advance(record: RowRecord, pi: Placement, observation: CardObservation, current?: CallbackInput): boolean {
    const { row } = record;
    const callback = observation.kind === "capture" ? observation.supply : undefined;
    const input = (callback ?? pi.state.supply)?.input;
    const evidence = this.source.evidence(pi.origin, pi.input, pi.state.binding, input, callback ?? pi.state.replay?.candidate);
    const check = evidence.check;
    const direct = check.kind === "present" && check.invocation.kind === "direct" ? check.invocation.source : undefined;
    const prepared = direct && this.preparations.capture(direct, this.source.branch.readResult, current, evidence.directReport);
    const state = advanceCard(pi.state, observation, evidence, prepared?.result, prepared);
    if (state.retired) {
      row.retire();
      record.pi = undefined;
      this.release(record.ref);
      return true;
    }
    pi.state = state;
    if (state.binding && check.kind === "present" && check.replay) pi.origin = check.replay;
    if (state.binding?.kind === "direct") pi.input = undefined;

    if (this.canSkipUnrelated(pi)) this.unsettledRows.delete(record.ref);
    else this.unsettledRows.add(record.ref);

    let frame = state.frame;
    const { binding } = state;
    if (frame.kind === "attributed" && !frame.result && !frame.isPartial && binding?.kind === "child"
        && binding.parent.resultEntryId !== undefined) {
      const parent = this.preparations.capture(binding.parent, this.source.branch.readResult);
      const child = binding.source;
      // Capture now, but do not project the parent and all its children at mount.
      frame = { ...frame, get recordedView() { return parent.cell()?.activity.get(child); } };
    }

    const changed = row.publish(frame, state.edition, frame.kind === "attributed" ? prepared : undefined,
      state.suspended.size > 0 || check.kind === "unavailable");
    if (changed && state.binding && state.frame.kind === "attributed" && state.frame.result && this.retainedObservations.size) {
      this.applyObservations(row, state.binding.source);
    }
    if (row.running) this.timedRows.add(record.ref);
    else this.timedRows.delete(record.ref);
    return changed;
  }

  private canSkipUnrelated(pi: Placement): boolean {
    const { binding, frame } = pi.state;
    if (frame.kind !== "attributed" || (pi.origin.stream && pi.origin.stream.entryId === undefined)) return false;
    if (hasStoredResult(pi)) return !!frame.result;

    // A recorded child still needs its own renderer callbacks. Only skip
    // background refreshes while the index can route changes to this exact member.
    return binding?.kind === "child" && binding.source.settled
      && (!frame.result || frame.result.isError === frame.isError)
      && this.source.branch.associateChild(pi.origin.id, pi.origin.name) === binding.source;
  }

  private *byId(ids: Iterable<string>): Iterable<RowRef> {
    for (const id of ids) {
      const group = this.rowsById.get(id);
      if (group instanceof Set) yield* group;
      else if (group) yield group;
    }
  }

  private *affected(update: BranchUpdate): Iterable<RowRef> {
    if (update === "all") {
      yield* this.activeRows;
      return;
    }
    for (const ref of this.unsettledRows) if (!update.has(ref.id)) yield ref;
    yield* this.byId(update);
  }

  private reconcile(refs: Iterable<RowRef>): void {
    const notify: ToolViewRow[] = [];
    this.each(record => {
      const pi = record.pi;
      if (pi && "origin" in pi && this.advance(record, pi, { kind: "refresh" })) notify.push(record.row);
    }, refs);

    for (const row of notify) row.invalidate();
  }

  private announce(ctx: ExtensionContext, message: ToolResultMessage, end: boolean): void {
    const before = end ? undefined : this.refresh(ctx);
    this.source.announce(message, end);
    if (before && before !== "all") {
      // A write can suspend the previous children before the replacement
      // exists. At message_end, refresh already includes old and new IDs.
      const { branch } = this.source;
      for (const key of branch.recordedParents(message.toolCallId) ?? []) {
        for (const id of branch.childIds(key)) before.add(id);
      }
    }
    this.reconcile(this.affected(before ?? this.refresh(ctx)));
  }

  private refresh(ctx: ExtensionContext, cause?: TurnEndEvent | "navigate"): BranchUpdate {
    this.ensure(ctx);
    const { branch } = this.source;
    let update: BranchUpdate;
    try {
      update = branch.refresh(ctx.sessionManager, this.source.rechecks(), cause === "navigate");
      this.lastDiagnostic = undefined;
    } catch (error) {
      this.lastDiagnostic = error instanceof Error ? error.message : "Session source lookup is unavailable.";
      this.preparations.reset();
      this.resetObservations();
      return "all";
    }
    if (update === "all") {
      this.resetObservations();
      this.preparations.reset();
    }
    const invalidated = this.source.reconcile(cause === "navigate" ? undefined : cause?.messageEntryId);
    if (invalidated.size) for (const [key, entry] of this.retainedObservations) {
      const source = entry.source.deref();
      if (!source || invalidated.has("parentKey" in source ? source.parentKey : key)) this.forgetObservations(key);
    }
    if (invalidated.size) for (const [key, binding] of this.captures) {
      if (!invalidated.has(binding.kind === "child" ? binding.parent.key : binding.key)) continue;
      this.captures.delete(key);
      this.observations.discard(key);
    }
    if (update !== "all") for (const id of this.source.activeIds()) update.add(id);
    return update;
  }

  private finishTurn(ctx: ExtensionContext, turn?: TurnEndEvent): void {
    this.observations.completeTurn();
    this.source.closeWrites(turn);
    this.reconcile(this.affected(this.refresh(ctx, turn)));
    this.scheduleObservations();
  }

  private recheckPreparation(id: string, name: string, args: unknown): void {
    const source = this.source.associate({ id, name, args });
    if (!source) return;
    this.preparations.invalidate(source);
    this.reconcile(this.byId([id]));
  }

  private captureBinding(id: string, name: string, args: unknown, parentId?: string): CaptureBinding | undefined {
    if (parentId !== undefined) {
      const child = this.source.associateChild(id, name);
      const parent = child && this.source.branch.source(child.parentKey);
      return child && child.parentId === parentId && child.arguments !== undefined && parent?.eligible ? { kind: "child", source: child, parent, parentId, id, name, key: child.key } : undefined;
    }
    const source = this.source.associate({ id, name, args });
    return source?.eligible ? { kind: "direct", source, id, name, key: source.key } : undefined;
  }

  private activeCapture(id: string, name: string, parentId?: string): CaptureBinding | undefined {
    const matches = [...this.captures.values()].filter(binding => binding.id === id && binding.name === name
      && (binding.kind === "child" ? binding.parentId === parentId : parentId === undefined));
    return matches.length === 1 ? matches[0] : undefined;
  }

  private captureSource(binding: CaptureBinding): CallSource | ChildSource | undefined {
    if (binding.kind === "direct") {
      const source = this.source.branch.source(binding.key);
      return source?.call === binding.source.call ? source : undefined;
    }
    if (this.source.branch.source(binding.source.parentKey)?.call !== binding.parent.call) return undefined;
    const source = this.source.associateChild(binding.id, binding.name);
    return source?.key === binding.key ? source : undefined;
  }

  private executionPreparation(binding: CaptureBinding, input: unknown): PreparedRequest {
    return binding.kind === "direct" ? this.preparations.execution(binding.source, input)
      : this.preparations.prepare(binding.source.declaration, input, binding.source.name);
  }

  private scheduleObservations(): void {
    for (const key of this.observations.keys()) {
      const epoch = this.observationEpoch;
      if (this.scheduledCaptures.get(key) === epoch) continue;
      this.scheduledCaptures.set(key, epoch);
      this.enrichment = this.enrichment.then(() => new Promise<void>(done => setTimeout(done, 0)))
        .then(() => this.enrichObservation(key, epoch)).catch(() => {}).finally(() => {
          if (this.scheduledCaptures.get(key) === epoch) this.scheduledCaptures.delete(key);
        });
    }
  }

  private async enrichObservation(key: string, epoch: number): Promise<void> {
    if (epoch !== this.observationEpoch) return;
    const binding = this.captures.get(key);
    const directory = this.observations.directory(key);
    let captured: CapturedFiles | undefined;
    try {
      const source = binding && this.captureSource(binding);
      if (!binding || directory === undefined || !source) return;
      // A size-only record can nominate the executed input for matching,
      // but only card attribution can admit that input for display.
      const prepared = "call" in source
        ? this.preparations.capture(source, this.source.branch.readResult).prepare()
        : this.preparations.prepare(source.declaration,
          source.omittedBytes !== undefined && binding.kind === "child" ? binding.source.arguments : source.arguments, source.name);
      const files = prepareFiles(prepared, directory);
      captured = this.observations.take(key, files);
      if (!captured || (!captured.before.size && !captured.after.size)) return;

      const current = () => epoch === this.observationEpoch && this.captures.get(key) === binding && this.captureSource(binding) === source;
      const preset = Math.max(...settingsChoices("diffContext").filter((value): value is number => typeof value === "number"));
      const radius = Math.min(1000, Math.max(preset, this.store?.effective.diffContext ?? defaults.diffContext));
      const materials = new Map<DiffPresentation, ObservationMaterial>();
      this.each(({ row, pi }) => {
        const material = pi && "origin" in pi && pi.state.binding?.source === source && row.observationMaterial();
        if (material) materials.set(material.plan, material);
      }, this.byId([binding.id]));

      const candidates = materials.size ? materials.values() : [this.observationPreview(prepared)];
      const matches = await MatchedContext.locate(files, captured, candidates, radius, current);
      const payload = matches.bytes;
      if (!current() || !payload) return;

      const bytes = payload + 256 + 2 * (key.length + binding.id.length);
      this.retainedObservations.set(key, { source: new WeakRef(source), id: binding.id, matches, bytes });
      this.observationBytes += bytes;
      this.pruneObservations();

      // Matching can yield. Publish to the placements that exist now, not
      // the ones that happened to be present when the job started.
      const notify: ToolViewRow[] = [];
      this.each(({ row, pi }) => {
        if (pi && "origin" in pi && pi.state.binding?.source === source && this.applyObservations(row, source)) notify.push(row);
      }, this.byId([binding.id]));
      for (const row of notify) row.invalidate();
    } finally {
      if (this.captures.get(key) === binding && epoch === this.observationEpoch) {
        if (captured) captured.release();
        else this.observations.discard(key);
        this.captures.delete(key);
      }
    }
  }

  private observationPreview(prepared: PreparedRequest | CommittedPresentation) {
    const { request, changes } = prepared;
    if ("result" in prepared) return { request, plan: prepared.plan, inline: [...prepared.inline?.values() ?? []] };
    return { request, plan: this.services.compare(request, undefined, changes ? { prepared: changes } : {}), inline: [] };
  }

  private applyObservations(row: ToolViewRow, source: CallSource | ChildSource): boolean {
    const entry = this.retainedObservations.get(source.key);
    if (!entry || entry.source.deref() !== source) return false;
    const material = row.observationMaterial();
    if (!material) return false;

    const observed = entry.matches.project(material);
    if (!row.publishObservations(material, observed)) return false;
    const bytes = [...observed.values()].reduce((total, hunk) => total + 128 + hunk.blocks.reduce((size, block) => size
      + (block.kind === "change" ? 64 + block.pairs.length * 192 : 128), 0), 160);
    entry.bytes += bytes;
    this.observationBytes += bytes;
    this.pruneObservations();
    return true;
  }

  private forgetObservations(key: string): void {
    const entry = this.retainedObservations.get(key);
    if (!entry) return;
    this.retainedObservations.delete(key);
    this.observationBytes -= entry.bytes;
    this.each(({ row }) => {
      if (row.sourceKey === key) row.clearObservations();
    }, this.byId([entry.id]));
  }

  private pruneObservations(): void {
    for (const key of this.retainedObservations.keys()) {
      if (this.observationBytes <= 16 * 1024 * 1024) break;
      this.forgetObservations(key);
    }
  }

  private resetObservations(): void {
    this.observationEpoch++;
    this.observations.reset();
    this.captures.clear();
    for (const key of this.retainedObservations.keys()) this.forgetObservations(key);
  }

  private release(ref: RowRef): void {
    if (!this.activeRows.delete(ref)) return;
    this.services.stopWatching(ref);
    const group = this.rowsById.get(ref.id);
    if (group instanceof Set) {
      group.delete(ref);
      if (group.size) return;
    }
    this.rowsById.delete(ref.id);
  }

  private each(visit: (record: RowRecord, ref: RowRef) => void, refs: Iterable<RowRef> = this.activeRows): void {
    for (const ref of refs) {
      const record = ref.record.deref();
      if (record) visit(record, ref);
      else this.release(ref);
    }
  }

  private stopTimer(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  private retire(reload?: ReloadHistory | "unknown"): void {
    this.manager = undefined;
    this.stopTimer();
    this.each(record => {
      record.pi = undefined;
      record.row.retire();
    });
    this.activeRows.clear();
    this.unsettledRows.clear();
    this.rowsById.clear();
    this.timedRows.clear();
    this.diffSyntax.clear();
    this.localChoices.clear();
    this.source = new InvocationContinuity(reload);
    this.preparations.reset();
    this.resetObservations();
    this.store?.dispose();
    this.store = undefined;
  }

}
