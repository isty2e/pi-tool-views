import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { toJson } from "../json.ts";
import type { Json } from "../presentation.ts";
import { SourceIndex } from "./source.ts";
import type { CallSource, ChildSource, Prefix, RowIdentity } from "./source.ts";
import { jsonDigest, Samples, type DirectReport, type Sample, type SampleHistory } from "./result.ts";
import { ParentWrites } from "./parent-writes.ts";

interface Stream {
  readonly handle: symbol;
  readonly routes: Map<string, Route>;
  stamp?: number;
  entryId: string | undefined;
}

interface Occurrence {
  readonly anchor: Prefix | undefined;
  readonly stream: Stream;
  generation: "unobserved" | "open" | "closed";
  calls: readonly { readonly ordinal: number; readonly id: string; readonly name: string; readonly args: unknown }[];
}

interface ReplayCallback {
  readonly input: Json | undefined;
  readonly isPartial: boolean;
  readonly executionStarted: boolean;
  readonly durationMs: number | undefined;
}

type ReplayTiming = "timed" | "untimed";

export interface ReplayCandidate {
  readonly childKey: string;
  readonly pin: string;
  readonly timing: ReplayTiming;
}

type ReplayEvidence = ReplayCallback | ReplayCandidate;
type ReplayPhase = "blocked" | "ready" | { readonly timing: ReplayTiming };

function replayTiming(input: Json | undefined, replay?: ReplayEvidence): ReplayTiming | undefined {
  if (!replay || input === undefined) return;
  if ("childKey" in replay) return replay.timing;
  if (replay.isPartial !== false || replay.executionStarted !== false || !isDeepStrictEqual(input, replay.input)) return;
  const { durationMs } = replay;
  return durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0 ? "timed" : "untimed";
}

interface Route {
  readonly slots: Set<number>;
  sender?: Delivery;
  collided: boolean;
  started?: boolean;
  closed: boolean;
}

function routeFor(stream: Stream, id: string): Route {
  let route = stream.routes.get(id);
  if (!route) {
    route = { slots: new Set(), collided: false, closed: false };
    stream.routes.set(id, route);
  }
  return route;
}

interface Run {
  readonly nested: Set<string>;
}

export interface CardOrigin {
  readonly id: string;
  readonly name: string;
  readonly reference: object | undefined;
  readonly prefix: Prefix | undefined;
  readonly stream: Stream | undefined;
  readonly awaitingParent: boolean;
  readonly duplicate: boolean;
  readonly restored: Run | undefined;
}

export type Invocation =
  | { readonly kind: "direct"; readonly source: CallSource }
  | { readonly kind: "child"; readonly source: ChildSource; readonly parent: CallSource; readonly omitted?: true };

export type SourceCheck =
  | { readonly kind: "unavailable"; readonly restricted?: true; readonly timing?: ReplayTiming | undefined }
  | { readonly kind: "gone"; readonly reason: "departure" | "removal" }
  | { readonly kind: "ambiguous"; readonly reason: "waiting" | "unlinked" | "conflict" }
  | { readonly kind: "ambiguous"; readonly reason: "confirming"; readonly candidate: ReplayCandidate }
  | { readonly kind: "present"; readonly invocation: Invocation; readonly replay?: CardOrigin };

export interface CardEvidence {
  readonly check: SourceCheck;
  readonly disputed: boolean;
  readonly held?: ReadonlySet<string | symbol>;
  readonly continuation?: symbol | undefined;
  readonly revoked?: number;
  readonly hideInput?: boolean;
  readonly liveInputDigest?: string;
  readonly progress?: Progress;
  readonly directReport?: DirectReport;
  readonly competing?: (sample: Sample) => boolean;
  readonly overlap?: boolean;
}

function couldBeCopy(value: unknown, input: Json | undefined): boolean {
  if (input === undefined) return true;
  try {
    const stored = toJson(value);
    return stored === undefined || isDeepStrictEqual(stored, input);
  } catch { return true; }
}

function callsOf(message: AssistantMessage): Occurrence["calls"] {
  return message.content.flatMap((part, ordinal) => part.type === "toolCall"
    ? [{ ordinal, id: part.id, name: part.name, args: part.arguments }]
    : []);
}

export interface Progress {
  readonly event: symbol;
  readonly partial: boolean;
  readonly error: boolean;
  readonly duration: number | undefined;
  readonly sample: Sample | undefined;
  readonly proof: { readonly key: string; readonly edition: number } | undefined;
}

// Only this small projection survives dispatch. Live input and child
// declarations stay on the attempt until its sender and stream release it.
interface Delivery {
  readonly ticket: symbol;
  readonly reference: object | undefined;
  readonly descendant: boolean;
  stamp?: number;
  pin?: string;
  liveInputDigest?: string;
  progress?: Progress;
  contested?: true;
}

interface Attempt {
  readonly delivery: Delivery;
  readonly id: string;
  readonly name: string;
  readonly parentId: string | undefined;
  readonly stream: Stream | undefined;
  readonly ordinal: number | undefined;
  readonly input: Json | undefined;
  disputed: boolean;
  child?: ChildSource;
}

function observedMember({ id, name, input, delivery }: Attempt) {
  const { progress, contested } = delivery;
  const terminal = !contested && progress && !progress.partial;
  return { id, name, arguments: input, settled: !!terminal, ...(terminal ? { isError: progress.error } : {}) };
}

interface UnfinishedMember {
  readonly name: string;
  readonly rootId: string;
  readonly stream: Stream;
  readonly ordinal: number;
  readonly input: Json | undefined;
}

export interface ReloadHistory {
  readonly unconfirmed: ReadonlySet<string>;
  readonly outstanding: readonly { route: string; id: string; count: number }[];
  readonly samples: SampleHistory;
  readonly gap: boolean;
}

interface Senders {
  readonly id: string;
  readonly inherited: boolean;
  readonly attempts: Attempt[];
  outstanding: number;
}

function routeKey(id: string, name: string, parentId: string | undefined): string {
  return JSON.stringify([id, name, parentId]);
}

function childKey(parent: string, id: string, name: string): string {
  return JSON.stringify([parent, "child", id, name]);
}

// One session. A stream can acquire a verified slot after several failed
// reads. A sender can outlive both that stream and its UI dispatch interval.
export class InvocationContinuity {
  readonly branch = new SourceIndex();
  private readonly writes = new ParentWrites();
  private readonly slots = new WeakMap<object, WeakMap<Stream, Map<number, { id: string; name: string }>>>();
  private occurrence: Occurrence | undefined;
  private run: Run | undefined;
  private readonly senders = new Map<string, Senders>();
  private readonly active = new Map<string, Attempt[]>();
  private readonly unfinished = new Map<string, UnfinishedMember[]>();
  private readonly unconfirmed: ReadonlySet<string>;
  private readonly deliveries = new Map<string, Delivery>();
  readonly samples: Samples;
  // Only a live stream (not the session delivery ledger) owns these extra fields.
  private directReports = new WeakMap<Route, DirectReport>();
  private readonly closedRoots = new WeakMap<Stream, Set<number>>();

  // An earlier instance can still have nested events in flight. Its
  // stored outcomes do not prove that the UI received those events.
  private readonly priorRoutes = new Set<string>();
  private reloading: boolean;
  private readonly gap: boolean;
  private reloadLimit = 0;

  constructor(reload?: ReloadHistory | "unknown") {
    this.reloading = reload !== undefined;
    const history = reload === "unknown" ? undefined : reload;
    this.gap = reload === "unknown" || !!history?.gap;
    this.samples = new Samples(history?.samples);
    this.unconfirmed = history?.unconfirmed ?? new Set();
    for (const { route, id, count } of history?.outstanding ?? []) {
      this.priorRoutes.add(id);
      this.senders.set(route, { id, inherited: true, attempts: [], outstanding: count });
    }
  }

  forReload(): ReloadHistory {
    const outstanding = Array.from(this.senders, ([route, group]) => ({ route, id: group.id, count: group.outstanding }));
    const unconfirmed = new Set([...this.unconfirmed, ...this.unfinished.keys()]);
    return { outstanding, unconfirmed, samples: this.samples.history, gap: this.gap };
  }

  clearDirectReports(): void { this.directReports = new WeakMap(); }

  beginRun(): void {
    this.run = { nested: new Set() };
    this.occurrence = undefined;
    this.active.clear();
  }

  endRun(): void {
    this.run = undefined;
    this.occurrence = undefined;
    this.active.clear();
  }

  private newOccurrence(generation: "open" | "unobserved"): Occurrence {
    this.active.clear();
    const stream: Stream = { handle: Symbol(), routes: new Map(), entryId: undefined };
    return { anchor: this.branch.boundary(), stream, calls: [], generation };
  }

  start(message: AssistantMessage): void {
    this.occurrence = this.newOccurrence("open");
    this.observe(message);
  }

  observe(message: AssistantMessage, event: "update" | "end" = "update"): readonly RowIdentity[] {
    this.occurrence ??= this.newOccurrence("unobserved");
    if (event === "end" && this.occurrence.generation === "open") this.occurrence.generation = "closed";

    const { stream } = this.occurrence;
    this.occurrence.calls = callsOf(message);
    for (const { ordinal, args, id, name } of this.occurrence.calls) {
      routeFor(stream, id).slots.add(ordinal);
      const link = this.branch.reference(args);
      if (!link) continue;
      const slots = this.slots.get(link) ?? new WeakMap();
      this.slots.set(link, slots);
      const ordinals = slots.get(stream) ?? new Map();
      ordinals.set(ordinal, { id, name });
      slots.set(stream, ordinals);
    }
    return this.occurrence.calls;
  }

  // The host dispatches by ID alone. A nested end can consume that route
  // without completing its direct occupant, even if no child view exists.
  noteDelivery(id: string, name: string, parentId: string | undefined, phase: "start" | "update" | "end"): void {
    const route = this.occurrence?.stream.routes.get(id);
    const matches = this.occurrence?.calls.some(slot => slot.id === id && slot.name === name);
    if (parentId !== undefined || !matches || (phase === "start" && route?.started)) {
      this.run?.nested.add(id);
      if (route && !route.closed) route.collided = true;
    } else if (route && phase === "start") route.started = true;
    else if (route && phase === "end") route.closed = true;
  }

  commitOccurrence(assistantId?: string): void {
    const occurrence = this.occurrence;
    if (!occurrence?.anchor || occurrence.stream.entryId !== undefined) return;
    const id = this.branch.continuation(occurrence.anchor, occurrence.calls, assistantId);
    if (id === undefined) return;
    occurrence.stream.entryId = id;
    occurrence.stream.stamp = this.branch.position(id)!;
    for (const attempt of this.activeAttempts()) this.attach(attempt);
  }

  private slot(stream: Stream | undefined, ordinal: number | undefined): CallSource | undefined {
    if (stream?.entryId === undefined || ordinal === undefined || this.branch.position(stream.entryId) !== stream.stamp) return undefined;
    return this.branch.source(this.branch.key(stream.entryId, ordinal));
  }

  private current = (id: string, name?: string): CallSource[] => {
    const occurrence = this.occurrence;
    if (!occurrence) return [];
    return occurrence.calls.flatMap(call => {
      if (call.id !== id || (name !== undefined && call.name !== name)) return [];
      const slot = this.slot(occurrence.stream, call.ordinal);
      return slot && slot.call.id === id && slot.call.name === call.name ? [slot] : [];
    });
  };

  associate(row: RowIdentity): CallSource | undefined {
    if (!this.occurrence) return this.branch.associate(row);
    const matches = this.current(row.id, row.name);
    return matches.length === 1 ? matches[0] : undefined;
  }

  private delivery(key: string, owner: CallSource | undefined): Delivery | undefined {
    const delivery = this.deliveries.get(key);
    if (!delivery || !owner || delivery.stamp !== this.branch.position(owner.entryId)) return undefined;
    return delivery.pin === undefined || delivery.pin === owner.resultEntryId ? delivery : undefined;
  }

  private root(attempt: Attempt): CallSource | undefined {
    const root = this.slot(attempt.stream, attempt.ordinal);
    if (!root || (attempt.delivery.pin !== undefined && attempt.delivery.pin !== root.resultEntryId)) return undefined;
    return root;
  }

  private attach(attempt: Attempt): void {
    const parent = this.root(attempt);
    if (!parent || attempt.disputed) return;
    attempt.delivery.stamp = this.branch.position(parent.entryId)!;
    if (parent.resultEntryId !== undefined) attempt.delivery.pin = parent.resultEntryId;
    const { id, name, parentId } = attempt;
    if (parentId !== undefined && !attempt.child) {
      attempt.child = { key: childKey(parent.key, id, name), parentKey: parent.key, rootParentId: parent.call.id, parentId,
        declaration: this.branch.liveDeclaration(parent.key, name), ...observedMember(attempt) };
    }

    // Layouts can first mount a child after the run has released its inputs.
    const key = attempt.child?.key ?? parent.key;
    if (attempt.child && attempt.delivery.pin !== undefined && this.branch.parentIncomplete(parent.key)
        && attempt.input !== undefined && !attempt.delivery.contested) {
      const stored = this.branch.children(id).find(child => child.key === key);
      if (stored?.omittedBytes !== undefined && stored.omittedBytes === Buffer.byteLength(JSON.stringify(attempt.input))) {
        attempt.delivery.liveInputDigest = jsonDigest(attempt.input);
      }
    }
    this.deliveries.set(key, attempt.delivery);
  }

  private *activeAttempts(): Iterable<Attempt> {
    for (const attempts of this.active.values()) yield* attempts;
  }

  // Raw ID selects recipients, not the membership of a parent record.
  private track(attempt: Attempt): void {
    const { id, parentId, stream } = attempt;
    const bucket = this.active.get(id) ?? [];
    if (bucket.some(other => other.parentId === parentId && other.stream === stream)) attempt.disputed = true;
    bucket.push(attempt);
    this.active.set(id, bucket);
  }

  private launch(parentId: string | undefined, id: string, name: string, args: unknown): void {
    const key = routeKey(id, name, parentId);
    const group: Senders = this.senders.get(key) ?? { id, inherited: false, attempts: [], outstanding: 0 };
    const input = toJson(args);
    const roots = this.occurrence?.calls.filter(call => call.id === (parentId ?? id)
      && (parentId !== undefined || call.name === name)) ?? [];

    const ancestors = parentId === undefined ? [] : [...this.senders.values()].flatMap(route =>
      route.attempts.filter(a => a.id === parentId && a.parentId !== undefined && !a.disputed));
    const ancestor = ancestors.length === 1 && !roots.length ? ancestors[0] : undefined;

    const pending = this.unfinished.get(id);
    const matches = pending?.filter(member => member.name === name && couldBeCopy(member.input, input)
      && (ancestor ? member.stream === ancestor.stream && member.ordinal === ancestor.ordinal : member.rootId === parentId));
    const delayed = matches?.length === 1 ? matches[0] : undefined;

    // An unrelated assistant message can start while a listener is paused.
    const prior = !roots.length && !ancestors.length ? delayed : undefined;
    const stream = ancestor?.stream ?? prior?.stream ?? this.occurrence?.stream;
    const ordinal = ancestor?.ordinal ?? prior?.ordinal ?? (roots.length === 1 && !ancestors.length ? roots[0]!.ordinal : undefined);
    const continuation = delayed && delayed.stream === stream && delayed.ordinal === ordinal;
    const ambiguous = !!matches?.length && !continuation;
    if (ambiguous) {
      // No owner can carry this dispute. Guard the recipients even if a
      // layout forwards the end before the event reaches this listener.
      if (stream) routeFor(stream, id).collided = true;
      for (const member of matches) routeFor(member.stream, id).collided = true;
    } else if (pending && continuation) {
      pending.splice(pending.indexOf(delayed), 1);
      if (!pending.length) this.unfinished.delete(id);
    }

    const closed = parentId !== undefined && !ancestor && ordinal !== undefined && stream && this.closedRoots.get(stream)?.has(ordinal);
    const delivery: Delivery = { ticket: Symbol(), reference: this.branch.reference(args), descendant: !!ancestor };
    const attempt: Attempt = { delivery, id, name, parentId, stream, ordinal, input,
      disputed: ambiguous || ordinal === undefined || (!!closed && !continuation) };
    const route = stream?.routes.get(id);
    if (route && parentId === undefined && !route.sender) route.sender = delivery;

    // An end never identifies which of several senders remains. Keep
    // the dispute on those attempts even after the last end frees the route.
    if (group.outstanding) {
      delivery.contested = true;
      for (const other of group.attempts) other.delivery.contested = true;
    }
    if (this.unconfirmed.has(id) || ambiguous) delivery.contested = true;
    if (this.gap && parentId !== undefined && (this.reloading || this.priorRoutes.has(id)
        || this.branch.namedCalls(parentId).some(call => (this.branch.position(call.entryId) ?? Infinity) <= this.reloadLimit))) {
      delivery.contested = true;
    }

    group.outstanding++;
    group.attempts.push(attempt);
    this.senders.set(key, group);
    this.track(attempt);
    this.attach(attempt);
  }

  startChild(parentId: string, id: string, name: string, args: unknown): void {
    this.launch(parentId, id, name, args);
  }

  startExecution(parentId: string | undefined, id: string, name: string, args: unknown): void {
    this.noteDelivery(id, name, parentId, "start");
    this.launch(parentId, id, name, args);
  }

  execution(parentId: string | undefined, id: string, name: string, partial: boolean, error: boolean,
    sample?: Sample, duration?: number, structuredContent?: Json): boolean {
    this.noteDelivery(id, name, parentId, partial ? "update" : "end");
    const key = routeKey(id, name, parentId);
    const group = this.senders.get(key);
    const sender = group && !group.inherited && group.attempts.length === 1 ? group.attempts[0] : undefined;
    const event = Symbol();
    if (sample) this.samples.record(id, sample, event,
      sender && !sender.disputed && !sender.delivery.contested ? sender.delivery.ticket : false);

    if (!group || !sender) {
      if (group && !partial && --group.outstanding === 0) this.senders.delete(key);
      const active = this.active.get(id);
      if (!group && active) for (const attempt of active) attempt.delivery.contested = true;
      return false;
    }

    sender.delivery.progress = { event, partial, error, sample, duration, proof: undefined };
    if (!partial && parentId === undefined && sample?.digest && !sample.opaque && structuredContent !== undefined) {
      const route = sender.stream?.routes.get(id);
      if (route?.sender === sender.delivery && !sender.disputed && !sender.delivery.contested) {
        this.directReports.set(route, { sample, structuredContent });
      }
    }
    if (!partial) {
      this.senders.delete(key);
      if (sender.child) sender.child = { ...sender.child, ...observedMember(sender) };
    }
    return !sender.disputed && !sender.delivery.contested;
  }

  endChild(parentId: string, id: string, name: string, error: boolean): void {
    this.execution(parentId, id, name, false, error);
  }

  updateChild(parentId: string, id: string, name: string): boolean {
    return this.execution(parentId, id, name, true, false);
  }

  private live = (slot: string): ChildSource[] => {
    const live: ChildSource[] = [];
    for (const attempt of this.activeAttempts()) {
      const child = attempt.child;
      if (child?.parentKey === slot && !this.branch.children(child.id).some(c => c.key === child.key)) live.push(child);
    }
    return live;
  };

  associateChild(id: string, name: string): ChildSource | undefined {
    const bucket = this.active.get(id);
    if (bucket && bucket.length !== 1) return undefined;
    const active = bucket?.[0];
    if (active?.delivery.contested) return undefined;
    const child = active?.child;
    const stored = this.branch.children(id);
    if (!child) return this.branch.associateChild(id, name);
    if (child.name !== name || !this.root(active)) return undefined;
    if (stored.length) return stored.length === 1 && stored[0]!.key === child.key ? stored[0] : undefined;
    return this.root(active)?.resultEntryId === undefined || active.delivery.descendant ? child : undefined;
  }

  finishChildren(): void { this.active.clear(); }

  announce(message: ToolResultMessage, end: boolean): void {
    const { toolCallId: id, toolName: name } = message;
    const open = this.current(id, name).filter(call => call.resultEntryId === undefined);
    if (!end && open.length === 1 && this.occurrence) {
      const stream = this.occurrence.stream;
      const closed = this.closedRoots.get(stream) ?? new Set();
      if (!closed.has(open[0]!.ordinal)) {
        // Pi records the child before notifying start listeners. A still
        // unfinished member can therefore precede our first event for it.
        for (const member of message.nestedCalls?.calls ?? []) {
          const ordinal = open[0]!.ordinal;
          if (member.status !== "unfinished" || this.active.get(member.id)?.some(attempt =>
            attempt.parentId !== undefined && attempt.name === member.name && attempt.stream === stream && attempt.ordinal === ordinal)) continue;
          const list = this.unfinished.get(member.id) ?? [];
          list.push({ rootId: id, name: member.name, stream, ordinal, input: toJson(member.arguments) });
          this.unfinished.set(member.id, list);
        }
        closed.add(open[0]!.ordinal);
        this.closedRoots.set(stream, closed);
      }
    }
    const occurrence = this.occurrence;
    const slots = occurrence?.calls.filter(call => call.id === id && call.name === name);
    const ordinal = slots?.length === 1 ? slots[0]!.ordinal : undefined;
    const stream = occurrence?.stream;
    const pending = stream && ordinal !== undefined && !this.slot(stream, ordinal) ? {
      handle: stream.handle, anchor: occurrence?.anchor,
      resolve: () => this.slot(stream, ordinal)?.key,
      children: [...this.activeAttempts()].flatMap(attempt =>
        attempt.stream === stream && attempt.ordinal === ordinal && attempt.parentId !== undefined && !attempt.disputed
          ? [observedMember(attempt)] : []),
    } : undefined;
    this.writes.announce(this.branch, message, end, open, this.live, pending);
  }

  closeWrites(turn?: TurnEndEvent): void { this.writes.close(turn); }

  rechecks(): Set<string> { return this.writes.rechecks(this.branch); }

  // A delayed attachment can reveal an alias even without a new stored result.
  activeIds(): Iterable<string> { return this.active.keys(); }

  reconcile(assistantId?: string): Set<string> {
    if (this.reloading && this.branch.available) {
      this.reloadLimit = this.branch.boundary()?.limit ?? 0;
      for (const id of this.branch.childIds()) this.priorRoutes.add(id);
      this.reloading = false;
    }
    this.commitOccurrence(assistantId);
    for (const attempt of this.activeAttempts()) {
      if (attempt.delivery.pin === undefined) this.attach(attempt);
    }
    return this.writes.settle(this.branch);
  }

  origin(row: RowIdentity): CardOrigin {
    const { id, name, args } = row;
    const prefix = this.branch.boundary();
    const stream = this.occurrence?.stream;
    const entryId = stream?.entryId;
    const awaitingParent = !!stream && (entryId === undefined || !!this.occurrence?.calls.some(slot => {
      const parent = this.branch.source(this.branch.key(entryId, slot.ordinal));
      return parent?.eligible && parent.resultEntryId === undefined;
    }));

    const pending = this.branch.namedCalls(id).filter(call => call.restorable && call.resultEntryId === undefined);
    const restored = pending.some(slot => slot.entryId !== stream?.entryId) ? this.run : undefined;
    const duplicate = pending.length > 1 && (restored !== undefined || new Set(pending.map(call => call.entryId)).size < pending.length);
    return { id, name, reference: this.branch.reference(args), prefix, stream, awaitingParent, restored, duplicate };
  }

  // Pi awaits the assistant end before executing tools, and the nested start
  // listeners before running each child. A duration comes from a final result.
  // These boundaries can exclude the current reply, never identify the old one.
  private replayPhase(origin: CardOrigin, input: Json | undefined, replay?: ReplayEvidence): ReplayPhase {
    const { stream, id } = origin;
    const occurrence = this.occurrence;
    if (!replay || !stream || stream !== occurrence?.stream || occurrence.generation === "unobserved"
        || !this.branch.contains(occurrence.anchor) || !this.branch.contains(origin.prefix)) return "blocked";
    if (stream.routes.has(id) || this.active.has(id) || origin.restored || this.unfinished.has(id)
        || this.unconfirmed.has(id) || (this.gap && this.priorRoutes.has(id))) return "blocked";

    if ("childKey" in replay && occurrence.generation !== "closed") return "blocked";
    const timing = replayTiming(input, replay);
    if (!timing) return "blocked";

    for (const sender of this.senders.values()) if (sender.id === id) return "blocked";
    // A chain of message_end handlers can replace even a text-only reply.
    // Only the committed assistant tells us which direct slots survived.
    for (const call of this.branch.namedCalls(id)) {
      if ((this.branch.position(call.entryId) ?? Infinity) > occurrence.anchor.limit) return "blocked";
    }
    const canStart = stream.entryId !== undefined || this.active.size > 0;
    if (occurrence.generation === "open") return canStart ? "blocked" : "ready";

    const reply = this.branch.replyAfter(occurrence.anchor.limit);
    if (reply === "pending") return { timing };
    return timing === "timed" || (reply === "without-tools" && !canStart) ? "ready" : "blocked";
  }

  private matchesRecording(child: ChildSource, input: Json | undefined): boolean {
    if (!child.settled || input === undefined) return false;
    if (child.arguments !== undefined) return isDeepStrictEqual(input, child.arguments);
    const live = this.delivery(child.key, this.branch.source(child.parentKey));
    return child.omittedBytes !== undefined && !live?.contested && live?.liveInputDigest === jsonDigest(input);
  }

  evidence(origin: CardOrigin, input: Json | undefined, bound?: Invocation, displayed = input, replay?: ReplayEvidence): CardEvidence {
    const route = origin.stream?.routes.get(origin.id);
    const disputed = origin.duplicate || !!route?.collided || (route?.slots.size ?? 0) > 1
      || !!origin.restored?.nested.has(origin.id);
    let check: SourceCheck = !this.branch.available ? { kind: "unavailable", timing: replayTiming(input, replay) }
      : bound ? this.revalidate(origin, bound) : this.discover(origin, input, replay);
    const invocation = check.kind === "present" ? check.invocation : bound;
    const root = invocation?.kind === "child" ? invocation.parent : invocation?.source;
    const live = invocation && this.delivery(invocation.source.key, root);
    // On a bridge, the event and callback can both be copies. The route
    // can rule out a rival without identifying a saved invocation.
    const sender = live ?? (!invocation && !disputed ? route?.sender : undefined);
    const overlap = this.reloading || this.unconfirmed.has(origin.id) || (!sender && this.priorRoutes.has(origin.id));
    const competing = (sample: Sample) => this.samples.competing(origin.id, sample, sender?.ticket);
    const blocked = disputed || !!sender?.contested;
    const delivery = { disputed: blocked, overlap, competing,
      ...(!blocked && !overlap && sender?.progress ? { progress: sender.progress } : {}) };
    if (invocation?.kind === "direct") {
      const source = invocation.source;
      const pin = source.resultEntryId;
      const livePlacement = origin.stream?.entryId === source.entryId
        && (pin === undefined || (this.branch.position(pin) ?? -1) > (origin.prefix?.limit ?? Infinity));
      const report = livePlacement && route && live && route.sender === live ? this.directReports.get(route) : undefined;
      return { check, ...delivery, ...(report && report.sample === delivery.progress?.sample ? { directReport: report } : {}) };
    }

    const { held, restrictions, unchecked } = this.writes.assessment(this.branch, origin,
      bound?.kind === "child" ? bound.parent : undefined, source => origin.prefix?.limit === undefined || this.inWindow(origin, source), origin.stream?.handle);
    if (unchecked) return { check: { kind: "unavailable", restricted: true }, ...delivery, held };

    let revoked = 0, hideInput = false;
    const digest = restrictions.length && input !== undefined ? jsonDigest(input) : undefined;
    const offered = displayed === input ? digest : restrictions.length && displayed !== undefined ? jsonDigest(displayed) : undefined;
    for (const rule of restrictions) {
      const matches = rule.unknownInput || digest === undefined || rule.inputs.has(digest);
      if (invocation?.kind === "child" && rule.slot !== invocation.parent.key) {
        if (bound || live?.reference === origin.reference && live?.reference !== undefined) continue;
        if (!matches) continue;
        check = { kind: "ambiguous", reason: "conflict" };
      }
      if (rule.removed && bound?.kind === "child" && bound.parent.key === rule.slot) {
        check = { kind: "gone", reason: "removal" };
      }
      if (rule.removed && !bound && invocation?.kind === "child" && invocation.parent.key === rule.slot) {
        check = { kind: "ambiguous", reason: "conflict" };
      }
      hideInput ||= rule.unknownInput || offered === undefined || rule.inputs.has(offered);
      revoked = Math.max(rule.edition, revoked);
    }
    const continuation = invocation?.parent.entryId === origin.stream?.entryId ? origin.stream?.handle : undefined;
    return { check, ...delivery, held, continuation, revoked, hideInput,
      ...(!blocked && !overlap && !revoked && live?.liveInputDigest ? { liveInputDigest: live.liveInputDigest } : {}) };
  }

  private inWindow(origin: CardOrigin, call: CallSource): boolean {
    if (origin.prefix && origin.prefix.session !== this.branch.boundary()?.session) return false;
    const stamp = this.branch.position(call.entryId);
    return stamp !== undefined && (stamp === origin.stream?.stamp || stamp <= (origin.prefix?.limit ?? -1));
  }

  private children(origin: CardOrigin): ChildSource[] {
    const children = this.branch.children(origin.id).filter(child => {
      const parent = this.branch.source(child.parentKey);
      return child.name === origin.name && parent && this.inWindow(origin, parent)
        && (parent.entryId === origin.stream?.entryId || (parent.resultEntryId !== undefined
          && (this.branch.position(parent.resultEntryId) ?? Infinity) <= (origin.prefix?.limit ?? -1)));
    });
    for (const live of this.active.get(origin.id) ?? []) {
      const parent = this.root(live);
      const child = live.child;
      if (child && parent && child.name === origin.name && this.inWindow(origin, parent)
          && (parent.resultEntryId === undefined || live.delivery.descendant || this.branch.parentIncomplete(parent.key))
          && !children.some(c => c.key === child.key)) children.push(child);
    }
    return children;
  }

  private matchesReference(origin: CardOrigin, source: CallSource): boolean {
    const link = origin.reference;
    if (!link) return false;
    if (link === this.branch.reference(source.call.arguments)) return true;
    if (source.entryId !== origin.stream?.entryId) return false;
    const observed = this.slots.get(link)?.get(origin.stream)?.get(source.ordinal);
    return observed?.id === origin.id && observed.name === origin.name;
  }

  private aliasesChild(origin: CardOrigin, children: ChildSource[]): boolean {
    return origin.reference !== undefined && children.some(child => this.branch.childReference(child) === origin.reference
      || this.delivery(child.key, this.branch.source(child.parentKey))?.reference === origin.reference);
  }

  private pendingParent(stream: Stream): boolean {
    for (const route of stream.routes.values()) for (const ordinal of route.slots) {
      const parent = this.slot(stream, ordinal);
      if (!parent || (parent.eligible && parent.resultEntryId === undefined)) return true;
    }
    return false;
  }

  private discover(origin: CardOrigin, input: Json | undefined, replay?: ReplayEvidence): SourceCheck {
    const conflict = { kind: "ambiguous", reason: "conflict" } as const;
    const waiting = { kind: "ambiguous", reason: "waiting" } as const;
    const direct = this.branch.namedCalls(origin.id).filter(call => call.call.name === origin.name && this.inWindow(origin, call));
    const matches = direct.filter(call => this.matchesReference(origin, call));
    const children = this.children(origin);
    if (matches.length > 1 || (matches.length && this.aliasesChild(origin, children))) return conflict;
    if (matches.length === 1) return { kind: "present", invocation: { kind: "direct", source: matches[0]! } };

    const stream = origin.stream;
    const uncommitted = stream && stream.entryId === undefined;
    const phase = origin.awaitingParent ? this.replayPhase(origin, input, replay) : "blocked";
    if (uncommitted && phase === "blocked") return waiting;
    const active = this.active.get(origin.id);
    if (stream && this.occurrence?.stream === stream && active?.some(a =>
      a.stream === stream && a.name === origin.name && a.disputed)) return conflict;
    if (!children.length) return { kind: "ambiguous", reason: "unlinked" };

    const current = children.filter(child => this.branch.source(child.parentKey)?.entryId === stream?.entryId);
    if (direct.some(call => call.entryId === stream?.entryId || couldBeCopy(call.call.arguments, input))) return conflict;

    const linked = children.filter(child => this.aliasesChild(origin, [child]));
    // A closed parent alone cannot disprove a delayed start.
    const pending = origin.awaitingParent && !current.length && stream && (uncommitted || linked.length !== 1 || this.pendingParent(stream));
    if (pending && phase === "blocked") return waiting;

    const possible = children.filter(child => couldBeCopy(child.arguments, input));
    const source = linked.length === 1 ? linked[0] : current.length === 1 ? current[0]
      : children.length === 1 ? children[0] : possible.length === 1 ? possible[0] : undefined;
    if (!source || linked.length > 1 || (!linked.length && possible.some(other => other !== source))) return conflict;
    const parent = this.branch.source(source.parentKey)!;
    const invocation = { kind: "child", source, parent } as const;
    if (!pending) return { kind: "present", invocation };

    const pin = parent.resultEntryId;
    if (pin === undefined || !this.matchesRecording(source, input)) return waiting;
    if (replay && "childKey" in replay && (replay.childKey !== source.key || replay.pin !== pin)) return conflict;
    if (typeof phase === "object") {
      return { kind: "ambiguous", reason: "confirming", candidate: { childKey: source.key, pin, timing: phase.timing } };
    }
    return { kind: "present", invocation, replay: { ...origin, stream: undefined, awaitingParent: false } };
  }

  private revalidate(origin: CardOrigin, bound: Invocation): SourceCheck {
    const owner = bound.kind === "child" ? bound.parent : bound.source;
    const current = this.branch.source(owner.key);
    if (!current || !this.inWindow(origin, current) || current.call.id !== owner.call.id || current.call.name !== owner.call.name
        || (owner.resultEntryId !== undefined && current.resultEntryId !== owner.resultEntryId)) {
      const departed = !this.branch.position(owner.entryId)
        || (owner.resultEntryId !== undefined && !this.branch.position(owner.resultEntryId));
      return { kind: "gone", reason: departed ? "departure" : "removal" };
    }

    const children = this.children(origin);
    const conflict = { kind: "ambiguous", reason: "conflict" } as const;
    if (bound.kind === "direct") {
      if (this.aliasesChild(origin, children)) return conflict;
      return { kind: "present", invocation: { kind: "direct", source: current } };
    }
    if (this.branch.namedCalls(origin.id).some(call => call.call.name === origin.name && this.inWindow(origin, call)
        && this.matchesReference(origin, call))) return conflict;
    const matches = children.filter(child => child.key === bound.source.key);
    if (matches.length > 1) return conflict;
    const source = matches[0];
    if (!source || (current.resultEntryId !== undefined && source.parentId !== undefined && !this.delivery(source.key, current)?.descendant)) {
      if (current.resultEntryId === undefined) return conflict;
      const unobserved = !this.branch.recordedParents(current.call.id)?.has(current.key)
        && (owner.resultEntryId === undefined || bound.omitted);
      if (!unobserved && !this.branch.parentIncomplete(current.key)) return { kind: "gone", reason: "removal" };
      return { kind: "present", invocation: { kind: "child", source: bound.source, parent: current, omitted: true } };
    }
    return { kind: "present", invocation: { kind: "child", source, parent: current } };
  }
}
