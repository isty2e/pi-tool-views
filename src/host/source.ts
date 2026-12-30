import { createInitialSystemMessage, getCurrentTools } from "@earendil-works/pi-ai";
import type { AssistantMessage, SystemMessage, Tool, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { buildSessionProjection } from "@earendil-works/pi-coding-agent";
import type { CompactionEntry, ContextEditEntry, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { effectiveDeclaration, recordedResult, type DirectReport } from "./result.ts";
import { toJson } from "../json.ts";
import type { EffectiveDeclaration, Json, SuppliedToolResult } from "../presentation.ts";

export interface SessionReader {
  getSessionId(): string;
  getLeafId(): string | null;
  getEntry(id: string): SessionEntry | undefined;
  getBranch(): SessionEntry[];
}

export interface CallSource {
  readonly key: string;
  readonly entryId: string;
  readonly ordinal: number;
  readonly call: ToolCall;
  readonly eligible: boolean;
  readonly declaration: EffectiveDeclaration | undefined;
  readonly resultEntryId: string | undefined;
}

interface IndexedCall extends CallSource {
  readonly restorable: boolean;
  readonly declarations: DeclarationSnapshot;
  readonly resultConflicts?: ReadonlySet<string> | undefined;
}

export interface ChildSource {
  readonly key: string;
  readonly parentKey: string;
  readonly rootParentId: string;
  readonly id: string;
  readonly name: string;
  readonly parentId?: string;
  readonly arguments: Json | undefined;
  readonly omittedBytes?: number;
  readonly declaration: EffectiveDeclaration | undefined;
  readonly settled: boolean;
  readonly isError?: boolean;
  readonly recordedDurationMs?: number;
}

export interface StoredResult extends SuppliedToolResult {
  readonly recorded?: { readonly calls: readonly ChildSource[]; readonly complete: boolean };
}

export interface RawResult {
  readonly entryId: string;
  readonly assistantId: string | undefined;
  readonly position: number;
  readonly id: string;
  readonly name: string;
  readonly message: WeakRef<ToolResultMessage>;
}

export interface Prefix {
  readonly session: string;
  readonly tip: string | null;
  limit: number | undefined;
  readonly previousLimit?: number;
}

export interface RowIdentity {
  readonly id: string;
  readonly name: string;
  readonly args: unknown;
}

function assistant(entry: SessionEntry | undefined): entry is SessionMessageEntry & { message: AssistantMessage } {
  return entry?.type === "message" && entry.message.role === "assistant";
}

function toolResult(entry: SessionEntry | undefined): entry is SessionMessageEntry & { message: ToolResultMessage } {
  return entry?.type === "message" && entry.message.role === "toolResult";
}

class DeclarationSnapshot {
  private readonly tools: Tool[];
  private readonly normalized = new Map<string, EffectiveDeclaration | undefined>();

  constructor(tools: Tool[]) {
    this.tools = tools;
  }

  get(name: string): EffectiveDeclaration | undefined {
    if (this.normalized.has(name)) return this.normalized.get(name);
    const tool = this.tools.find(tool => tool.name === name);
    if (!tool) return undefined;

    let declaration: EffectiveDeclaration | undefined;
    try { declaration = effectiveDeclaration(tool); } catch { declaration = undefined; }
    this.normalized.set(name, declaration);
    return declaration;
  }

  append(delta: SystemMessage): DeclarationSnapshot {
    const previous = createInitialSystemMessage(undefined, this.tools);
    const next = new DeclarationSnapshot(getCurrentTools(previous ? [previous, delta] : [delta]));

    // Re-announcing a tool can change its definition even if the host reuses the object.
    for (const [name, declaration] of this.normalized) next.normalized.set(name, declaration);
    for (const tool of delta.toolsRemoved ?? []) next.normalized.delete(tool.name);
    for (const tool of delta.toolsAdded ?? []) next.normalized.delete(tool.name);
    return next;
  }
}

type EntryPosition = (id: string) => number | undefined;

class BranchDeclarations {
  private readonly sources = new Map<string, {
    entry: CompactionEntry | SessionMessageEntry;
    edit: ContextEditEntry | undefined;
  }>();
  private readonly pending = new Map<string, ContextEditEntry>();
  private checkpoint: CompactionEntry | undefined;
  private snapshot: DeclarationSnapshot | undefined = new DeclarationSnapshot([]);

  private retained(edit: ContextEditEntry, positionOf: EntryPosition): boolean {
    if (!this.checkpoint) return true;

    const checkpoint = positionOf(this.checkpoint.id);
    const position = positionOf(edit.id);
    if (checkpoint === undefined || position === undefined) {
      throw new Error("The active branch changed during declaration lookup.");
    }
    const kept = positionOf(this.checkpoint.firstKeptEntryId);
    return position > checkpoint || (kept !== undefined && position >= kept);
  }

  private edit(edit: ContextEditEntry, positionOf: EntryPosition): void {
    // Replacing message content cannot change tool declarations. It only
    // cancels a previous omission, even when both edits precede their target.
    const omission = edit.replacement === null ? edit : undefined;
    const source = this.sources.get(edit.targetId);
    if (!source) {
      // A past entry outside the declaration sources cannot become one
      // later. Positions also include the unprocessed suffix of this batch.
      const target = positionOf(edit.targetId);
      if (target !== undefined && target <= positionOf(edit.id)!) return;
      if (omission) this.pending.set(edit.targetId, omission);
      else this.pending.delete(edit.targetId);
      return;
    }
    if (!!source.edit === !!omission) return;
    source.edit = omission;
    this.snapshot = undefined;
  }

  observe(entry: SessionEntry, positionOf: EntryPosition): void {
    const pending = this.pending.size ? this.pending.get(entry.id) : undefined;
    if (pending) this.pending.delete(entry.id);
    if (entry.type === "context_edit") return this.edit(entry, positionOf);
    if (entry.type !== "compaction" && !(entry.type === "message" && entry.message.role === "system"
        && (entry.message.toolsAdded?.length || entry.message.toolsRemoved?.length))) return;

    if (entry.type === "compaction") {
      // Even an omitted checkpoint supersedes all earlier declarations.
      this.sources.clear();
      this.checkpoint = entry;
      this.snapshot = undefined;
    }

    const edit = pending && this.retained(pending, positionOf) ? pending : undefined;
    this.sources.set(entry.id, { entry, edit });

    if (edit) this.snapshot = undefined;
    else if (entry.type === "message" && entry.message.role === "system") {
      this.snapshot = this.snapshot?.append(entry.message);
    }
  }

  get current(): DeclarationSnapshot {
    if (this.snapshot) return this.snapshot;

    // Pi follows parent IDs. Link just the contributing sources and their last
    // retained edits so the SDK can project them without revisiting chat history.
    const entries: SessionEntry[] = [];
    for (const { entry, edit } of this.sources.values()) {
      entries.push({ ...entry, parentId: entries.at(-1)?.id ?? null });
      if (edit) entries.push({ ...edit, parentId: entry.id });
    }
    this.snapshot = new DeclarationSnapshot(getCurrentTools(buildSessionProjection(entries).messages));
    return this.snapshot;
  }
}

// A set narrows revalidation of saved calls and their recorded children.
// A rebuild cannot use the previous branch's dependency information.
export type BranchUpdate = Set<string> | "all";

type Keys = string | Set<string>;

function addKey(keys: Keys | undefined, key: string): Keys {
  if (keys === undefined || keys === key) return key;
  return typeof keys === "string" ? new Set([keys, key]) : keys.add(key);
}

export class SourceIndex {
  private session = "";
  private leaf: string | null = null;
  private reader: SessionReader | undefined;
  private readonly resultEntries = new WeakMap<CallSource, WeakRef<SessionEntry>>();
  private calls = new Map<string, IndexedCall>();
  // While the branch is unreadable, the prior index can identify cards to
  // suspend on a write notice. It cannot authorize a binding or a delivery.
  private writeHints: {
    readonly calls: ReadonlyMap<string, IndexedCall>;
    readonly children: ReadonlyMap<string, readonly ChildSource[]>;
  } | undefined;
  private references = new WeakMap<object, Keys>();
  private currentCalls: string[] = [];
  private storedChildren = new Map<string, ChildSource[]>();
  private storedChildIdsByParent = new Map<string, Set<string>>();
  private recordedParentKeys = new Map<string, Set<string>>();
  private incompleteParents = new Set<string>();
  private currentConflicts = new Set<string>();
  private declarations = new BranchDeclarations();
  // An entry keeps its arrival stamp only while it remains on the branch.
  // Stamps are ordered, but not depths: a returned suffix gets new stamps.
  private positions = new Map<string, number>();
  private indexedFrom: string | undefined;
  private sequence = 0;
  private readonly results = new Map<string, RawResult>();
  private messages = new WeakMap<ToolResultMessage, Keys>();
  private window: string | undefined;
  private lastToolPosition = 0;
  private readonly duplicateResults = new Set<string>();
  private prefix: Prefix | undefined;
  private verified: Prefix | undefined;
  private readonly retries = new Set<WeakRef<Prefix>>();
  private readonly argumentsByObject = new WeakMap<object, object>();
  private readonly childReferences = new WeakMap<ChildSource, object>();
  private readonly callsById = new Map<string, Keys>();

  refresh(reader: SessionReader, recheck: boolean | ReadonlySet<string> = false, navigating = false): BranchUpdate {
    const before = this.sequence;
    this.prefix = undefined;
    const priorSession = this.session;
    const calls = this.calls;
    const children = this.storedChildren;
    // A tree move ends the live index range even if reading the new branch fails.
    if (navigating) {
      this.reader = undefined;
      this.indexedFrom = undefined;
    }
    try {
      const session = reader.getSessionId();
      const tip = reader.getLeafId();
      if (typeof session !== "string" || (tip !== null && typeof tip !== "string")) {
        throw new Error("Synchronous session source lookup is unavailable.");
      }
      this.prefix = { session, tip, limit: undefined };
      const changed = this.refreshBranch(reader, session, tip, recheck);
      this.prefix.limit = tip === null ? this.sequence : this.positions.get(tip);
      this.verified = this.prefix;
      for (const ref of this.retries) {
        const prefix = ref.deref();
        if (!prefix || prefix.session !== session) continue;
        const limit = prefix.tip === null ? 0 : this.positions.get(prefix.tip);
        if (prefix.previousLimit === undefined || limit === prefix.previousLimit) prefix.limit = limit;
      }
      this.retries.clear();
      this.writeHints = undefined;
      return changed;
    } catch (error) {
      // Discard a partially indexed suffix. An unsuccessful read is not
      // evidence of a fork, so keep the last verified prefix for recovery.
      for (const [id, stamp] of this.positions) if (stamp > before) this.positions.delete(id);
      const prior = this.verified;
      if (!this.prefix && prior && prior.limit !== undefined) {
        this.prefix = { session: prior.session, tip: prior.tip, limit: undefined, previousLimit: prior.limit };
      }
      this.writeHints ??= { calls, children };
      this.clearSources();
      this.session = priorSession;
      this.reader = undefined;
      throw error;
    }
  }

  private refreshBranch(reader: SessionReader, session: string, leaf: string | null,
    recheck: boolean | ReadonlySet<string>): BranchUpdate {
    const affected = new Set<string>();
    const sameSession = session === this.session;
    const indexed = sameSession && this.reader !== undefined;
    this.reader = reader;
    const force = typeof recheck === "boolean" ? recheck : recheck.size > 0;
    if (indexed && leaf === this.leaf) {
      if (!force) return affected;
      if (typeof recheck !== "boolean" && this.recheckParents(recheck, affected)) return affected;
    }

    let appended: SessionEntry[] = [];
    let parent = leaf;
    const visited = new Set<string>();
    if (indexed) {
      while (parent !== this.leaf && parent !== null && !visited.has(parent)) {
        visited.add(parent);
        const entry = reader.getEntry(parent);
        if (!entry || entry.id !== parent) break;
        // An imported checkpoint can bring back an earlier, previously summarized interval.
        if (entry.type === "compaction" && this.indexedFrom !== undefined
          && (this.positions.get(entry.firstKeptEntryId) ?? Infinity) < this.positions.get(this.indexedFrom)!) break;
        appended.push(entry);
        parent = entry.parentId;
      }
    }

    const extendsBranch = indexed && parent === this.leaf
      && (!force || (leaf !== this.leaf && typeof recheck !== "boolean" && this.recheckParents(recheck, affected)));
    if (!extendsBranch) {
      appended = reader.getBranch();
      if ((appended.at(-1)?.id ?? null) !== leaf) throw new Error("The active branch changed during source lookup.");
      const positions = new Map<string, number>();
      let shared = sameSession;
      let previous: string | null = null;
      let from = appended[0]?.id;
      for (const entry of appended) {
        if (entry.parentId !== previous || positions.has(entry.id)) throw new Error("Inconsistent session branch.");
        shared = shared && this.positions.has(entry.id);
        positions.set(entry.id, shared ? this.positions.get(entry.id)! : ++this.sequence);
        // Match Pi’s buildContextEntries without building another branch and ID map.
        if (entry.type === "compaction") from = positions.has(entry.firstKeptEntryId) ? entry.firstKeptEntryId : entry.id;
        previous = entry.id;
      }
      // Compaction alone does not end a live placement or its pending result correction.
      if (sameSession && this.indexedFrom !== undefined && from !== undefined
        && (positions.get(this.indexedFrom) ?? Infinity) < positions.get(from)!) from = this.indexedFrom;
      this.clearSources();
      this.session = session;
      this.indexSources(appended, positions, undefined, from);
      this.indexedFrom = from;
      this.positions = positions;
      this.leaf = leaf;
      return "all";
    }

    appended.reverse();
    for (const entry of appended) this.positions.set(entry.id, ++this.sequence);
    this.indexSources(appended, this.positions, affected);
    this.indexedFrom ??= appended[0]?.id;
    this.leaf = leaf;
    return affected;
  }

  boundary(): Prefix | undefined {
    const prefix = this.prefix;
    if (prefix && prefix.limit === undefined) this.retries.add(new WeakRef(prefix));
    return prefix;
  }

  get available(): boolean { return this.reader !== undefined; }

  position(id: string): number | undefined { return this.positions.get(id); }

  contains(prefix: Prefix | undefined): prefix is Prefix & { limit: number } {
    return !!this.reader && !!prefix && prefix.session === this.session && prefix.limit !== undefined
      && (prefix.tip === null || this.positions.get(prefix.tip) === prefix.limit);
  }

  replyAfter(limit: number): "pending" | "with-tools" | "without-tools" {
    if (this.window === undefined || (this.positions.get(this.window) ?? -1) <= limit) return "pending";
    return this.lastToolPosition > limit ? "with-tools" : "without-tools";
  }

  continuation(anchor: Prefix, slots: readonly (Pick<RowIdentity, "id" | "name"> & { ordinal: number })[], assistantId?: string): string | undefined {
    if (!this.contains(anchor) || !slots.length) return undefined;
    let current = this.leaf;
    let match: string | undefined;
    while (current !== anchor.tip) {
      if (current === null) return undefined;
      const entry = this.lookupEntry(current);
      if (!entry) return undefined;
      if (assistant(entry) && (assistantId === undefined || entry.id === assistantId)
          && slots.every(slot => {
            const part = entry.message.content[slot.ordinal];
            return part?.type === "toolCall" && part.id === slot.id && part.name === slot.name;
          })) {
        if (match !== undefined) return undefined;
        match = entry.id;
      }
      current = entry.parentId;
    }
    return match;
  }

  source(key: string): CallSource | undefined {
    return this.calls.get(key);
  }

  private lookupEntry(id: string): SessionEntry | undefined {
    const reader = this.reader;
    try {
      if (reader?.getSessionId() !== this.session) return undefined;
      const entry = reader.getEntry(id);
      return entry?.id === id ? entry : undefined;
    } catch { return undefined; }
  }

  readonly readResult = (source: CallSource, report?: DirectReport): StoredResult | undefined => {
    const id = source.resultEntryId;
    if (id === undefined || this.calls.get(source.key) !== source) return undefined;
    const message = this.results.get(id)?.message.deref();
    if (message?.toolCallId !== source.call.id || message.toolName !== source.call.name) return undefined;
    const result = recordedResult(message, message.isError, message.durationMs, report);
    if (!message.nestedCalls || this.writeHints) return result;
    const calls = [...this.knownChildren(source.key)];
    const complete = message.nestedCalls.complete === true && calls.length === message.nestedCalls.calls?.length;
    return { ...result, recorded: { calls, complete } };
  };

  associate(row: RowIdentity): CallSource | undefined {
    if (row.args === null || typeof row.args !== "object") return undefined;
    const matches = this.indexedCalls(this.references.get(row.args))
      .filter(source => source.call.id === row.id && source.call.name === row.name);
    return matches.length === 1 ? matches[0] : undefined;
  }

  reset(): void {
    this.session = "";
    this.leaf = null;
    this.indexedFrom = undefined;
    this.reader = undefined;
    this.prefix = this.verified = undefined;
    this.retries.clear();
    this.writeHints = undefined;
    this.positions.clear();
    this.clearSources();
  }

  rawResult(entryId: string): RawResult | undefined {
    return this.results.get(entryId);
  }

  appended(message: ToolResultMessage, boundary: Prefix): RawResult | undefined {
    if (!this.contains(boundary)) return undefined;
    const ids = this.messages.get(message);
    if (typeof ids !== "string") return undefined;
    const raw = this.results.get(ids);
    return raw && raw.position > boundary.limit ? raw : undefined;
  }

  private recordResult(entry: SessionMessageEntry & { message: ToolResultMessage }, assistantId: string | undefined, position: number): void {
    const prior = this.results.get(entry.id)?.message.deref();
    const { message } = entry;
    if (prior !== message) {
      if (prior) {
        const ids = this.messages.get(prior);
        if (ids === entry.id) this.messages.delete(prior);
        else if (ids instanceof Set && ids.delete(entry.id) && ids.size === 1) {
          this.messages.set(prior, ids.values().next().value!);
        }
      }
      this.messages.set(message, addKey(this.messages.get(message), entry.id));
    }

    this.results.set(entry.id, { entryId: entry.id, assistantId, position, id: message.toolCallId,
      name: message.toolName, message: new WeakRef(message) });
  }

  private clearSources(): void {
    this.results.clear();
    this.messages = new WeakMap();
    this.window = undefined;
    this.lastToolPosition = 0;
    this.duplicateResults.clear();
    this.calls = new Map();
    this.callsById.clear();
    this.references = new WeakMap();
    this.currentCalls = [];
    this.storedChildren = new Map();
    this.storedChildIdsByParent.clear();
    this.recordedParentKeys.clear();
    this.incompleteParents.clear();
    this.currentConflicts.clear();
    this.declarations = new BranchDeclarations();
  }

  reference(args: unknown): object | undefined {
    if (args === null || typeof args !== "object") return undefined;
    let link = this.argumentsByObject.get(args);
    if (!link) {
      link = {};
      this.argumentsByObject.set(args, link);
    }
    return link;
  }

  childReference(child: ChildSource): object | undefined { return this.childReferences.get(child); }

  childIds(parentKey?: string): Iterable<string> {
    return parentKey === undefined ? this.storedChildren.keys() : this.storedChildIdsByParent.get(parentKey) ?? [];
  }

  children(id: string): readonly ChildSource[] { return this.storedChildren.get(id) ?? []; }

  associateChild(id: string, name: string): ChildSource | undefined {
    const children = this.children(id);
    return children.length === 1 && children[0]!.name === name ? children[0] : undefined;
  }

  private indexedCalls(keys: Keys | undefined): IndexedCall[] {
    if (keys === undefined) return [];
    if (typeof keys === "string") return [this.calls.get(keys)!];
    return Array.from(keys, key => this.calls.get(key)!);
  }

  namedCalls(id: string): IndexedCall[] {
    return this.indexedCalls(this.callsById.get(id));
  }

  writeTargets(id: string, name: string): CallSource[] {
    if (this.writeHints) {
      return [...this.writeHints.calls.values()].filter(source => source.call.id === id && source.call.name === name);
    }
    return this.namedCalls(id).filter(source => source.call.name === name);
  }

  key(entryId: string, ordinal: number): string {
    return JSON.stringify([this.session, entryId, ordinal]);
  }

  private childDeclaration(parent: IndexedCall, name: string, conflicts: ReadonlySet<string> | undefined): EffectiveDeclaration | undefined {
    return conflicts?.has(name) ? undefined : parent.declarations.get(name);
  }

  liveDeclaration(key: string, name: string): EffectiveDeclaration | undefined {
    const parent = this.calls.get(key);
    return parent && this.childDeclaration(parent, name, this.currentConflicts);
  }

  recordedParents(id: string): ReadonlySet<string> | undefined { return this.recordedParentKeys.get(id); }

  *knownChildren(parentKey: string): Iterable<ChildSource> {
    if (this.writeHints) {
      for (const children of this.writeHints.children.values()) {
        for (const child of children) if (child.parentKey === parentKey) yield child;
      }
      return;
    }
    for (const id of this.childIds(parentKey)) {
      for (const child of this.storedChildren.get(id) ?? []) {
        if (child.parentKey === parentKey) yield child;
      }
    }
  }

  parentIncomplete(key: string | undefined): boolean { return key !== undefined && this.incompleteParents.has(key); }

  // An event ID is only a hint. Recheck every recorded occurrence in its
  // own assistant slot; never choose between them by order.
  private recheckParents(ids: ReadonlySet<string>, affected: Set<string>): boolean {
    const matches: IndexedCall[] = [];
    for (const id of ids) {
      const calls = this.namedCalls(id);
      if (!calls.length) return false;
      for (const call of calls) matches.push(call);
    }

    for (const source of matches) {
      if (source.resultEntryId === undefined) return false;
      const owner = this.lookupEntry(source.entryId);
      const entry = this.lookupEntry(source.resultEntryId);
      if (!assistant(owner) || owner.message.content[source.ordinal] !== source.call
        || !toolResult(entry)
        || entry !== this.resultEntries.get(source)?.deref()
        || entry.message.toolCallId !== source.call.id || entry.message.toolName !== source.call.name) return false;

      this.noteResult(source, entry.message, affected);
      this.recordResult(entry, source.entryId, this.positions.get(entry.id)!);
      this.indexResult(source, entry, source.resultConflicts);
    }
    return true;
  }

  private noteResult(source: IndexedCall, message: ToolResultMessage, affected: Set<string>): void {
    affected.add(source.call.id);
    for (const id of this.childIds(source.key)) affected.add(id);
    const children = message.nestedCalls?.calls;
    if (Array.isArray(children)) for (const child of children) affected.add(child.id);
  }

  private indexResult(previous: IndexedCall, entry: SessionMessageEntry & { message: ToolResultMessage },
    conflicts: ReadonlySet<string> | undefined): void {
    const nested = entry.message.nestedCalls;
    const source = { ...previous, resultEntryId: entry.id, resultConflicts: conflicts };
    this.resultEntries.set(source, new WeakRef(entry));
    this.calls.set(source.key, source);
    this.clearChildren(source);
    const keys = this.recordedParentKeys.get(source.call.id);
    if (nested) {
      if (keys) keys.add(source.key);
      else this.recordedParentKeys.set(source.call.id, new Set([source.key]));
      if (nested.complete === false) this.incompleteParents.add(source.key);
    }
    this.indexChildren(source, nested, conflicts);
  }

  private clearChildren(source: IndexedCall): void {
    for (const id of this.childIds(source.key)) {
      const children = this.storedChildren.get(id) ?? [];
      const retained = children.filter(child => child.parentKey !== source.key);
      if (retained.length) this.storedChildren.set(id, retained);
      else this.storedChildren.delete(id);
    }
    this.storedChildIdsByParent.delete(source.key);
    this.incompleteParents.delete(source.key);
    const keys = this.recordedParentKeys.get(source.call.id);
    if (keys?.delete(source.key) && !keys.size) this.recordedParentKeys.delete(source.call.id);
  }

  private indexChildren(source: IndexedCall, nested: ToolResultMessage["nestedCalls"], conflicts: ReadonlySet<string> | undefined): void {
    if (nested && Array.isArray(nested.calls)) for (const record of nested.calls) {
      if (typeof record.id !== "string" || typeof record.name !== "string") continue;
      const ids = this.storedChildIdsByParent.get(source.key) ?? new Set<string>();
      ids.add(record.id);
      this.storedChildIdsByParent.set(source.key, ids);
      let args: Json | undefined;
      try { args = toJson(record.arguments); } catch { args = undefined; }
      const settled = record.status === "ok" || record.status === "error";
      const { durationMs, argumentsBytes } = record;
      const omitted = nested.complete === false && record.arguments === undefined && argumentsBytes !== undefined
        && Number.isSafeInteger(argumentsBytes) && argumentsBytes > 0;
      const child: ChildSource = { key: JSON.stringify([source.key, "child", record.id, record.name]), parentKey: source.key, rootParentId: source.call.id,
        id: record.id, name: record.name, arguments: args,
        ...(omitted ? { omittedBytes: argumentsBytes } : {}),
        declaration: this.childDeclaration(source, record.name, conflicts),
        settled, ...(settled ? { isError: record.status === "error" } : {}),
        ...(settled && durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0
          ? { recordedDurationMs: durationMs } : {}) };
      const raw = this.reference(record.arguments);
      if (raw) this.childReferences.set(child, raw);
      const existing = this.storedChildren.get(record.id) ?? [];
      existing.push(child);
      this.storedChildren.set(record.id, existing);
    }
  }

  private indexSources(added: readonly SessionEntry[], positions: ReadonlyMap<string, number>, affected?: Set<string>, from?: string): void {
    const positionOf = (id: string) => positions.get(id);
    let include = from === undefined;

    for (const entry of added) {
      this.declarations.observe(entry, positionOf);
      include ||= entry.id === from;
      if (!include) continue;
      if (assistant(entry)) {
        this.window = entry.id;
        this.currentCalls = [];
        this.currentConflicts = new Set();
        for (const [ordinal, part] of entry.message.content.entries()) {
          if (part.type !== "toolCall") continue;
          const declarations = this.declarations.current;

          const source: IndexedCall = {
            key: this.key(entry.id, ordinal), entryId: entry.id, ordinal, call: part,
            restorable: entry.message.stopReason !== "aborted" && entry.message.stopReason !== "error",
            eligible: ["toolUse", "stop", "deferred"].includes(entry.message.stopReason)
              && part.argumentsError === undefined,
            declaration: declarations.get(part.name),
            declarations,
            resultEntryId: undefined,
          };
          this.currentCalls.push(source.key);
          this.calls.set(source.key, source);
          this.callsById.set(part.id, addKey(this.callsById.get(part.id), source.key));
          const args = part.arguments;
          if (args && typeof args === "object") {
            this.references.set(args, addKey(this.references.get(args), source.key));
          }
        }
        if (this.currentCalls.length) this.lastToolPosition = positions.get(entry.id)!;
      } else if (toolResult(entry)) {
        this.recordResult(entry, this.window, positions.get(entry.id)!);
        const message = entry.message;
        const candidates = this.currentCalls.flatMap(key => {
          const source = this.calls.get(key);
          return source?.call.id === message.toolCallId && source.call.name === message.toolName ? [source] : [];
        });
        if (candidates.length !== 1) continue;
        const slot = candidates[0]!;
        if (this.duplicateResults.has(slot.key)) continue;
        if (affected) this.noteResult(slot, message, affected);
        if (slot.resultEntryId !== undefined) {
          this.duplicateResults.add(slot.key);
          this.clearChildren(slot);
          this.calls.set(slot.key, { ...slot, resultEntryId: undefined, resultConflicts: undefined });
          continue;
        }
        this.indexResult(slot, entry, this.currentConflicts.size ? new Set(this.currentConflicts) : undefined);
      } else if (entry.type === "message" && entry.message.role === "system") {
        const { toolsAdded, toolsRemoved } = entry.message;
        if (!toolsAdded?.length && !toolsRemoved?.length) continue;
        for (const value of [...(toolsAdded ?? []), ...(toolsRemoved ?? [])]) {
          if (typeof value.name === "string") this.currentConflicts.add(value.name);
        }
      }
    }
  }
}
