import { createInitialSystemMessage, getCurrentTools } from "@earendil-works/pi-ai";
import type { AssistantMessage, SystemMessage, Tool, ToolCall } from "@earendil-works/pi-ai";
import { buildSessionProjection } from "@earendil-works/pi-coding-agent";
import type { CompactionEntry, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { effectiveDeclaration, suppliedResult } from "./result.ts";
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
  readonly declarations: DeclarationSnapshot;
}

export interface ChildSource {
  readonly key: string;
  readonly parentKey: string;
  readonly rootParentId: string;
  readonly id: string;
  readonly name: string;
  readonly parentId?: string;
  readonly arguments: Json | undefined;
  readonly declaration: EffectiveDeclaration | undefined;
  readonly settled: boolean;
  readonly isError?: boolean;
}

interface Occurrence {
  readonly anchor: string | null;
  calls: readonly { readonly ordinal: number; readonly id: string; readonly name: string; readonly args: unknown }[];
  entryId: string | undefined;
}

export interface RowIdentity {
  readonly id: string;
  readonly name: string;
  readonly args: unknown;
}

function callsOf(message: AssistantMessage): Occurrence["calls"] {
  return message.content.flatMap((part, ordinal) => part.type === "toolCall"
    ? [{ ordinal, id: part.id, name: part.name, args: part.arguments }]
    : []);
}

function assistant(entry: SessionEntry | undefined): entry is SessionMessageEntry & { message: AssistantMessage } {
  return entry?.type === "message" && entry.message.role === "assistant";
}

class DeclarationSnapshot {
  private readonly tools: Map<string, Tool>;
  private readonly normalized = new Map<string, EffectiveDeclaration | undefined>();

  constructor(tools: Tool[]) {
    this.tools = new Map();
    for (const tool of tools) this.tools.set(tool.name, tool);
  }

  get(name: string): EffectiveDeclaration | undefined {
    if (this.normalized.has(name)) return this.normalized.get(name);
    const tool = this.tools.get(name);
    if (!tool) return undefined;

    let declaration: EffectiveDeclaration | undefined;
    try { declaration = effectiveDeclaration(tool); } catch { declaration = undefined; }
    this.normalized.set(name, declaration);
    return declaration;
  }

  append(delta: SystemMessage): DeclarationSnapshot {
    const previous = createInitialSystemMessage(undefined, [...this.tools.values()]);
    const next = new DeclarationSnapshot(getCurrentTools(previous ? [previous, delta] : [delta]));

    // Re-announcing a tool can change its definition even if the host reuses the object.
    for (const [name, declaration] of this.normalized) {
      if (next.tools.get(name) === this.tools.get(name)) next.normalized.set(name, declaration);
    }
    for (const tool of delta.toolsAdded ?? []) next.normalized.delete(tool.name);
    return next;
  }
}

class BranchDeclarations {
  private readonly sources = new Set<string>();
  private readonly editTargets = new Set<string>();
  private snapshot: DeclarationSnapshot | undefined = new DeclarationSnapshot([]);

  edit(targetId: string): void {
    // Imported edits can come before their target, even across a checkpoint.
    if (this.sources.has(targetId)) this.snapshot = undefined;
    else this.editTargets.add(targetId);
  }

  append(id: string, delta: SystemMessage): void {
    this.sources.add(id);
    this.snapshot = this.editTargets.delete(id) ? undefined : this.snapshot?.append(delta);
  }

  checkpoint(entry: CompactionEntry): void {
    // Pi suppresses older checkpoints and system messages even within the kept range.
    this.sources.clear();
    this.sources.add(entry.id);
    if (this.editTargets.delete(entry.id)) this.snapshot = undefined;
    else this.restore([entry]);
  }

  get current(): DeclarationSnapshot | undefined {
    return this.snapshot;
  }

  restore(entries: SessionEntry[]): DeclarationSnapshot {
    // Only Pi decides which edits survive compaction or override one another.
    this.snapshot = new DeclarationSnapshot(getCurrentTools(buildSessionProjection(entries).messages));
    return this.snapshot;
  }
}

export class SourceIndex {
  private session = "";
  private leaf: string | null = null;
  private reader: SessionReader | undefined;
  private readonly resultEntries = new WeakMap<CallSource, WeakRef<SessionEntry>>();
  private calls = new Map<string, IndexedCall>();
  private references = new WeakMap<object, string[]>();
  private currentCalls: string[] = [];
  private activeChildren = new Map<string, ChildSource | undefined>();
  private storedChildren = new Map<string, ChildSource[]>();
  private storedChildIdsByParent = new Map<string, Set<string>>();
  private childParentIds = new Set<string>();
  private recordedParentIds = new Set<string>();
  private incompleteParents = new Set<string>();
  private currentConflicts = new Set<string>();
  private declarations = new BranchDeclarations();
  private occurrence: Occurrence | undefined;
  revision = 0;
  generation = 0;

  refresh(reader: SessionReader, force = false): boolean {
    try {
      return this.refreshBranch(reader, force);
    } catch (error) {
      this.reset();
      throw error;
    }
  }

  private refreshBranch(reader: SessionReader, force: boolean): boolean {
    const session = reader.getSessionId();
    const leaf = reader.getLeafId();
    const sameSession = session === this.session;
    if (typeof session !== "string" || (leaf !== null && typeof leaf !== "string")) {
      throw new Error("Synchronous session source lookup is unavailable.");
    }
    this.reader = reader;
    if (!force && sameSession && leaf === this.leaf) return false;

    let appended: SessionEntry[] = [];
    let parent = leaf;
    const visited = new Set<string>();
    if (session === this.session) {
      while (parent !== this.leaf && parent !== null && !visited.has(parent)) {
        visited.add(parent);
        const entry = reader.getEntry(parent);
        if (!entry || entry.id !== parent) break;
        appended.push(entry);
        parent = entry.parentId;
      }
    }

    const extendsBranch = !force && session === this.session && parent === this.leaf;
    if (!extendsBranch) {
      const oldCalls = this.calls, oldChildren = this.activeChildren, oldOccurrence = this.occurrence;
      appended = reader.getBranch();
      this.session = session;
      this.occurrence = undefined;
      this.calls = new Map();
      this.references = new WeakMap();
      this.currentCalls = [];
      this.declarations = new BranchDeclarations();
      this.storedChildren = new Map();
      this.storedChildIdsByParent = new Map();
      this.childParentIds = new Set();
      this.recordedParentIds = new Set();
      this.incompleteParents = new Set();
      this.currentConflicts = new Set();
      this.activeChildren = new Map();
      this.generation++;
      this.indexSources(appended, reader, appended);
      this.leaf = leaf;
      if (force && sameSession) for (const [id, child] of oldChildren) {
        if (!child) { this.activeChildren.set(id, undefined); continue; }
        const oldParent = oldCalls.get(child.parentKey), parent = this.calls.get(child.parentKey);
        const oldResult = oldParent && this.resultEntries.get(oldParent)?.deref();
        const result = parent && this.resultEntries.get(parent)?.deref();
        if (oldParent && parent && oldParent.call === parent.call && oldParent.resultEntryId === parent.resultEntryId
          && (parent.resultEntryId === undefined || (oldResult !== undefined && oldResult === result))) {
          this.activeChildren.set(id, child);
          this.childParentIds.add(parent.call.id);
        }
      }
      if (force && sameSession && oldOccurrence?.entryId && oldOccurrence.calls.every(call => {
        const key = this.key(oldOccurrence.entryId!, call.ordinal);
        return oldCalls.get(key)?.call === this.calls.get(key)?.call && this.calls.has(key);
      })) this.occurrence = oldOccurrence;
      this.revision++;
      return true;
    }

    this.indexSources(appended.reverse(), reader);
    this.leaf = leaf;
    this.revision++;
    return true;
  }

  start(message: AssistantMessage): void {
    this.occurrence = { anchor: this.leaf, calls: callsOf(message), entryId: undefined };
  }

  observe(message: AssistantMessage): void {
    if (!this.occurrence) this.start(message);
    else this.occurrence.calls = callsOf(message);
  }

  commitOccurrence(): void {
    const occurrence = this.occurrence;
    if (!occurrence || occurrence.entryId) return;
    const suffix: SessionEntry[] = [];
    let current = this.leaf;
    while (current !== occurrence.anchor && current !== null) {
      const entry = this.lookupEntry(current);
      if (!entry) return;
      suffix.push(entry);
      current = entry.parentId;
    }
    if (current !== occurrence.anchor) return;

    const candidates = suffix.filter(assistant).filter(entry => occurrence.calls.length > 0 && occurrence.calls.every(slot => {
      const part = entry.message.content[slot.ordinal];
      return part?.type === "toolCall" && part.id === slot.id && part.name === slot.name;
    }));
    if (candidates.length === 1) occurrence.entryId = candidates[0]?.id;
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

  readonly readResult = (source: CallSource): SuppliedToolResult | undefined => {
    const id = source.resultEntryId;
    if (id === undefined || this.calls.get(source.key) !== source) return undefined;
    const entry = this.resultEntries.get(source)?.deref() ?? this.lookupEntry(id);
    if (entry?.id !== id || entry.type !== "message" || entry.message.role !== "toolResult") return undefined;
    const message = entry.message;
    if (message.toolCallId !== source.call.id || message.toolName !== source.call.name) return undefined;
    return suppliedResult(message, message.isError, message.durationMs);
  };

  observed(row: RowIdentity): boolean {
    return this.occurrence?.calls.some(slot => slot.id === row.id && slot.name === row.name && slot.args === row.args) ?? false;
  }

  associate(row: RowIdentity, allowLive: boolean): CallSource | undefined {
    const occurrence = this.occurrence;
    if (allowLive && occurrence) {
      if (occurrence.entryId) {
        const slots = occurrence.calls.filter(slot => slot.id === row.id && slot.name === row.name);
        if (slots.length === 1) return this.calls.get(this.key(occurrence.entryId, slots[0]!.ordinal));
      }
      return undefined;
    }

    if (row.args === null || typeof row.args !== "object") return undefined;
    const matches = (this.references.get(row.args) ?? []).flatMap(key => {
      const source = this.calls.get(key);
      return source?.call.id === row.id && source.call.name === row.name ? [source] : [];
    });
    return matches.length === 1 ? matches[0] : undefined;
  }

  finish(): void {
    this.commitOccurrence();
  }

  reset(): void {
    this.session = "";
    this.leaf = null;
    this.reader = undefined;
    this.calls.clear();
    this.references = new WeakMap();
    this.currentCalls = [];
    this.activeChildren.clear();
    this.storedChildren.clear();
    this.storedChildIdsByParent.clear();
    this.childParentIds.clear();
    this.recordedParentIds.clear();
    this.incompleteParents.clear();
    this.currentConflicts.clear();
    this.declarations = new BranchDeclarations();
    this.occurrence = undefined;
    this.generation++;
    this.revision++;
  }

  private key(entryId: string, ordinal: number): string {
    return JSON.stringify([this.session, entryId, ordinal]);
  }

  private childDeclaration(parent: IndexedCall, name: string): EffectiveDeclaration | undefined {
    return this.currentConflicts.has(name) ? undefined : parent.declarations.get(name);
  }

  startChild(parentId: string, id: string, name: string, args: unknown): void {
    if (this.activeChildren.has(id)) { this.activeChildren.set(id, undefined); return; }
    const occurrence = this.occurrence;
    const roots = occurrence?.entryId ? occurrence.calls.filter(call => call.id === parentId)
      .map(call => this.calls.get(this.key(occurrence.entryId!, call.ordinal))).filter(call => call !== undefined) : [];
    const parentChild = this.activeChildren.get(parentId);
    const parent = roots.length === 1 && !parentChild ? roots[0] : roots.length === 0 && parentChild ? this.calls.get(parentChild.parentKey) : undefined;
    if (!parent) return;
    this.childParentIds.add(parent.call.id);
    let observed: Json | undefined;
    try { observed = toJson(args); } catch { observed = undefined; }
    this.activeChildren.set(id, { key: JSON.stringify([parent.key, "child", id, name]), parentKey: parent.key, rootParentId: parent.call.id, id, name, parentId,
      arguments: observed, declaration: this.childDeclaration(parent, name), settled: false });
  }

  endChild(parentId: string, id: string, name: string, isError: boolean): void {
    const child = this.activeChildren.get(id);
    if (!child) return;
    if (child.parentId !== parentId || child.name !== name || child.settled) {
      this.activeChildren.set(id, undefined);
      return;
    }
    this.activeChildren.set(id, { ...child, settled: true, isError });
  }

  updateChild(parentId: string, id: string, name: string): boolean {
    const child = this.activeChildren.get(id);
    if (!child) return false;
    if (child.parentId !== parentId || child.name !== name || child.settled) {
      this.activeChildren.set(id, undefined);
      return false;
    }
    return true;
  }

  associateChild(id: string, name: string): ChildSource | undefined {
    if (this.activeChildren.has(id) && this.activeChildren.get(id) === undefined) return undefined;
    const live = this.activeChildren.get(id);
    const stored = this.storedChildren.get(id) ?? [];
    if (stored.length > 1 || (live && stored[0] && (live.key !== stored[0].key || live.name !== stored[0].name))) return undefined;
    const byKey = new Map<string, ChildSource>();
    if (live?.name === name && this.calls.get(live.parentKey)?.resultEntryId === undefined && this.calls.has(live.parentKey)) byKey.set(live.key, live);
    for (const child of stored) if (child.name === name) byKey.set(child.key, child);
    return byKey.size === 1 ? [...byKey.values()][0] : undefined;
  }

  finishChildren(): void { this.activeChildren.clear(); }

  hasChildParent(id: string): boolean { return this.childParentIds.has(id); }

  hasRecordedParent(id: string): boolean { return this.recordedParentIds.has(id); }

  parentIncomplete(key: string | undefined): boolean { return key !== undefined && this.incompleteParents.has(key); }

  private indexSources(added: readonly SessionEntry[], reader: SessionReader, branch?: readonly SessionEntry[]): void {
    for (const [offset, entry] of added.entries()) {
      if (assistant(entry)) {
        this.currentCalls = [];
        this.currentConflicts = new Set();
        for (const [ordinal, part] of entry.message.content.entries()) {
          if (part.type !== "toolCall") continue;
          let declarations = this.declarations.current;
          if (!declarations) {
            branch ??= reader.getBranch();
            const position = branch.length - added.length + offset;
            if (branch[position]?.id !== entry.id) throw new Error("The active branch changed during declaration lookup.");
            declarations = this.declarations.restore(branch.slice(0, position));
          }

          const source: IndexedCall = {
            key: this.key(entry.id, ordinal), entryId: entry.id, ordinal, call: part,
            eligible: ["toolUse", "stop", "deferred"].includes(entry.message.stopReason)
              && part.argumentsError === undefined,
            declaration: declarations.get(part.name),
            declarations,
            resultEntryId: undefined,
          };
          this.currentCalls.push(source.key);
          this.calls.set(source.key, source);
          const args = part.arguments;
          if (args && typeof args === "object") {
            this.references.set(args, [...(this.references.get(args) ?? []), source.key]);
          }
        }
      } else if (entry.type === "message" && entry.message.role === "toolResult") {
        const message = entry.message;
        const candidates = this.currentCalls.flatMap(key => {
          const source = this.calls.get(key);
          return source?.call.id === message.toolCallId && source.call.name === message.toolName ? [source] : [];
        });
        if (candidates.length !== 1) continue;
        const previous = candidates[0]!;
        const source = { ...previous, resultEntryId: entry.id };
        this.resultEntries.set(source, new WeakRef(entry));
        this.calls.set(source.key, source);
        for (const id of this.storedChildIdsByParent.get(source.key) ?? []) {
          const children = this.storedChildren.get(id) ?? [];
          const retained = children.filter(child => child.parentKey !== source.key);
          if (retained.length) this.storedChildren.set(id, retained);
          else this.storedChildren.delete(id);
        }
        this.storedChildIdsByParent.delete(source.key);
        const nested = message.nestedCalls;
        this.incompleteParents.delete(source.key);
        if (nested) {
          this.childParentIds.add(source.call.id);
          this.recordedParentIds.add(source.call.id);
          if (nested.complete === false) this.incompleteParents.add(source.key);
        }
        if (nested && Array.isArray(nested.calls)) for (const record of nested.calls) {
          if (typeof record.id !== "string" || typeof record.name !== "string") continue;
          this.childParentIds.add(source.call.id);
          this.recordedParentIds.add(source.call.id);
          const ids = this.storedChildIdsByParent.get(source.key) ?? new Set<string>();
          ids.add(record.id);
          this.storedChildIdsByParent.set(source.key, ids);
          let args: Json | undefined;
          try { args = toJson(record.arguments); } catch { args = undefined; }
          const child: ChildSource = { key: JSON.stringify([source.key, "child", record.id, record.name]), parentKey: source.key, rootParentId: source.call.id,
            id: record.id, name: record.name, arguments: args,
            declaration: this.childDeclaration(source, record.name),
            settled: record.status === "ok" || record.status === "error",
            ...(record.status === "ok" || record.status === "error" ? { isError: record.status === "error" } : {}) };
          const existing = this.storedChildren.get(record.id) ?? [];
          existing.push(child);
          this.storedChildren.set(record.id, existing);
        }
      } else if (entry.type === "message" && entry.message.role === "system") {
        const { toolsAdded, toolsRemoved } = entry.message;
        if (!toolsAdded?.length && !toolsRemoved?.length) continue;
        for (const value of [...(toolsAdded ?? []), ...(toolsRemoved ?? [])]) {
          if (typeof value.name === "string") this.currentConflicts.add(value.name);
        }
        this.declarations.append(entry.id, entry.message);
      } else if (entry.type === "compaction") {
        this.declarations.checkpoint(entry);
      } else if (entry.type === "context_edit") {
        this.declarations.edit(entry.targetId);
      }
    }
  }
}
