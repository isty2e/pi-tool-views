import { isDeepStrictEqual } from "node:util";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { toJson } from "../json.ts";
import { jsonDigest } from "./result.ts";
import type { CallSource, ChildSource, Prefix, SourceIndex } from "./source.ts";

type Identity = Pick<ChildSource, "id" | "name">;
type Member = Identity & Pick<ChildSource, "arguments" | "isError" | "settled">;
type Members = Map<string, Member | null>;

function key(child: Identity): string { return JSON.stringify([child.id, child.name]); }

function members(children: Iterable<Member>): Members {
  const result: Members = new Map();
  for (const child of children) {
    const id = key(child);
    result.set(id, result.has(id) ? null : child);
  }
  return result;
}

function snapshot(nested: ToolResultMessage["nestedCalls"]) {
  if (!nested) return undefined;
  const children: Member[] = [];
  if (Array.isArray(nested.calls)) for (const child of nested.calls) {
    if (typeof child?.id !== "string" || typeof child.name !== "string") continue;
    const settled = child.status === "ok" || child.status === "error";
    children.push({ id: child.id, name: child.name, arguments: toJson(child.arguments), settled,
      ...(settled ? { isError: child.status === "error" } : {}) });
  }
  return { complete: nested.complete, members: members(children) };
}

function contradicts(before: Member, after: Member): boolean {
  return (after.arguments !== undefined && !isDeepStrictEqual(before.arguments, after.arguments))
    || (before.isError !== undefined && after.isError !== undefined && before.isError !== after.isError);
}

interface PendingSlot {
  readonly handle: symbol;
  readonly anchor: Prefix | undefined;
  readonly children: readonly Member[];
  readonly resolve: () => string | undefined;
}

interface Target {
  readonly slot: string | PendingSlot;
  readonly pin: string | undefined;
  readonly before: Members;
}

interface Notice {
  readonly id: string;
  readonly name: string;
  readonly start: WeakRef<ToolResultMessage> | undefined;
  readonly boundary: Prefix | undefined;
  readonly initial: ReturnType<typeof snapshot>;
  readonly hints: Set<string>;
  readonly conflicts: Set<string>;
  readonly targets: Target[];
  readonly first: boolean;
  end?: WeakRef<ToolResultMessage>;
  closure?: Partial<Pick<TurnEndEvent, "messageEntryId" | "toolResultEntryIds">>;
}

interface Restriction {
  readonly slot: string;
  readonly pin: string;
  readonly edition: number;
  readonly removed: boolean;
  readonly inputs: Set<string>;
  readonly unknownInput: boolean;
}

// Pending notices are separate even when every lookup field coincides.
// The settled restrictions survive removal from the currently visible branch.
export class ParentWrites {
  private readonly pending = new Set<Notice>();
  private readonly restrictions = new Map<string, Map<string, Restriction>>();
  private edition = 0;

  announce(branch: SourceIndex, message: ToolResultMessage, end: boolean,
    open: readonly CallSource[], live: (slot: string) => Iterable<ChildSource>, pending?: PendingSlot): void {
    const { toolCallId: id, toolName: name } = message;
    const possible = [...this.pending].filter(write => write.id === id && write.name === name && !write.end && !write.closure);
    const identical = possible.filter(write => write.start?.deref() === message);
    const next = snapshot(message.nestedCalls);
    let write = end ? (identical.length === 1 ? identical[0] : possible.length === 1 ? possible[0] : undefined) : undefined;
    if (!write) {
      const first = !end && open.length === 1 && possible.length === 0;
      const targets: Target[] = (first ? open : branch.writeTargets(id, name)).map(slot => ({
        slot: slot.key, pin: slot.resultEntryId,
        before: members([...branch.knownChildren(slot.key), ...live(slot.key)]),
      }));
      if (pending) targets.push({ slot: pending, pin: undefined, before: members(pending.children) });
      write = { id, name, first, targets, start: end ? undefined : new WeakRef(message),
        boundary: branch.boundary() ?? pending?.anchor,
        initial: end ? undefined : next, hints: new Set(), conflicts: new Set() };
      this.pending.add(write);
    }
    if (end) write.end = new WeakRef(message);
    for (const child of next?.members.keys() ?? []) write.hints.add(child);
    for (const target of write.targets) {
      for (const [child, member] of target.before) {
        write.hints.add(child);
        const after = next?.members.get(child);
        if (after === null || (after && member && contradicts(member, after))
            || (!after && (next?.complete || write.initial?.members.has(child)))) write.conflicts.add(child);
      }
    }
    if (end && write.initial) for (const [child, member] of write.initial.members) {
      const after = next?.members.get(child);
      if (member && (!after || contradicts(member, after))) write.conflicts.add(child);
    }
  }

  close(turn?: TurnEndEvent): void {
    for (const write of this.pending) {
      if (!turn) write.closure = {};
      else write.closure ??= { messageEntryId: turn.messageEntryId, toolResultEntryIds: turn.toolResultEntryIds };
    }
  }

  rechecks(branch: SourceIndex): Set<string> {
    const ids = new Set<string>();
    for (const write of this.pending) {
      // An unpinned first write will be visited by the append itself.
      // Request a reread only for a result already in the indexed prefix.
      for (const target of write.targets) {
        const slot = typeof target.slot === "string" ? target.slot : target.slot.resolve();
        if (slot !== undefined && branch.source(slot)?.resultEntryId !== undefined) {
          ids.add(write.id);
          break;
        }
      }
    }
    return ids;
  }

  private record(slot: string, pin: string, child: string, removed: boolean, ...before: (Member | null | undefined)[]): void {
    const known = this.restrictions.get(child) ?? new Map<string, Restriction>();
    const address = JSON.stringify([slot, pin]);
    const previous = known.get(address);
    const inputs = previous?.inputs ?? new Set<string>();
    let unknownInput = previous?.unknownInput || before.every(member => member === undefined);
    for (const member of before) {
      if (member === undefined) continue;
      if (member?.arguments === undefined) unknownInput = true;
      else inputs.add(jsonDigest(member.arguments));
    }
    known.set(address, { slot, pin, edition: ++this.edition, removed, inputs, unknownInput });
    this.restrictions.set(child, known);
  }

  // Never zip turn_end arrays: a missing entry need not be the last one.
  settle(branch: SourceIndex): Set<string> {
    const invalidated = new Set<string>();
    for (const write of this.pending) {
      const notices = [write.start?.deref(), write.end?.deref()];
      const links = new Set(notices.flatMap(message => {
        const raw = message && write.start && write.boundary && branch.appended(message, write.boundary);
        return raw && raw.id === write.id && raw.name === write.name ? [raw] : [];
      }));
      const append = links.size === 1 ? [...links][0] : undefined;
      if (!append && !write.closure) continue;
      const remaining: Target[] = [];
      for (const target of write.targets) {
        const slot = typeof target.slot === "string" ? target.slot : target.slot.resolve();
        if (slot === undefined) {
          remaining.push(target);
          continue;
        }
        const source = branch.source(slot);
        const pin = source?.resultEntryId ?? (append?.assistantId === source?.entryId ? append?.entryId : undefined);
        if (append && target.pin !== undefined && source && target.pin === pin) continue;
        if (!source || (target.pin !== undefined && target.pin !== pin)) {
          remaining.push(target);
          continue;
        }
        if (append && append.assistantId !== source.entryId) continue;
        if (pin === undefined) {
          if (!append && write.closure?.messageEntryId === source.entryId) remaining.push(target);
          continue;
        }
        if (!append && !target.pin && write.closure?.messageEntryId !== undefined
            && (write.closure.messageEntryId !== source.entryId || !write.closure.toolResultEntryIds?.includes(pin))) {
          remaining.push(target);
          continue;
        }
        // A verified append can still have multiple candidate slots. Its
        // list can veto a delivery but cannot supply a direct result.
        const raw = source.resultEntryId === undefined ? snapshot(append?.message.deref()?.nestedCalls) : undefined;
        const saved = raw?.members ?? members(branch.knownChildren(source.key));
        const prior = target.before;
        const initial = write.initial?.members;
        const complete = raw?.complete ?? (!!branch.recordedParents(write.id)?.has(source.key) && !branch.parentIncomplete(source.key));
        const revision = target.pin !== undefined;
        for (const child of new Set([...prior.keys(), ...initial?.keys() ?? [], ...saved.keys()])) {
          const after = saved.get(child);
          const original = initial?.get(child);
          const observed = prior.get(child);
          const removed = after === undefined && (!!original || (!!observed && (revision || complete)));
          if (revision || removed || after === null || (after && ((original && contradicts(original, after))
              || (observed && contradicts(observed, after))))) {
            this.record(slot, pin, child, removed, observed, original);
            invalidated.add(slot);
          }
        }
        if (revision) invalidated.add(slot);
      }
      if (remaining.length) write.targets.splice(0, write.targets.length, ...remaining);
      else this.pending.delete(write);
    }
    return invalidated;
  }

  assessment(branch: SourceIndex, child: Identity, parent: CallSource | undefined, inScope: (source: CallSource) => boolean, stream?: symbol) {
    const member = key(child);
    const held = new Set<string | symbol>();
    for (const write of this.pending) {
      if (write.first && !write.conflicts.has(member)) continue;
      for (const target of write.targets) {
        if (typeof target.slot !== "string") {
          if (stream === target.slot.handle && write.hints.has(member)) held.add(stream);
          continue;
        }
        if (parent && target.slot !== parent.key) continue;
        const current = branch.source(target.slot);
        if (branch.available && (!current || (target.pin !== undefined && target.pin !== current.resultEntryId))) continue;
        if (parent || write.hints.has(member) || branch.children(child.id).some(c => c.parentKey === target.slot && c.name === child.name)) {
          held.add(target.slot);
        }
      }
    }
    const restrictions: Restriction[] = [];
    for (const rule of this.restrictions.get(member)?.values() ?? []) {
      const source = branch.source(rule.slot);
      if (!source || !inScope(source)) continue;
      if (source.resultEntryId === rule.pin || (source.resultEntryId === undefined
          && branch.rawResult(rule.pin)?.assistantId === source.entryId)) restrictions.push(rule);
    }
    return { held, restrictions, unchecked: !branch.available && this.restrictions.has(member) };
  }
}
