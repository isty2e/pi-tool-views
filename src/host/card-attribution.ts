import { isDeepStrictEqual } from "node:util";
import { toJson } from "../json.ts";
import type { EffectiveDeclaration, Json, SuppliedToolResult } from "../presentation.ts";
import type { ActivityOutcome } from "../projection/code-cell.ts";
import type { CardEvidence, Invocation, Progress, ReplayCandidate } from "./invocation-continuity.ts";
import { compatibleSample, jsonDigest, type DirectReport, type Sample } from "./result.ts";

export interface Supply {
  readonly input: Json | undefined;
  readonly result: SuppliedToolResult | undefined;
  readonly argsComplete: boolean;
  readonly executionStarted: boolean;
  readonly isPartial: boolean;
  readonly isError: boolean;
  readonly durationMs: number | undefined;
  readonly statusUnknown?: true;
}

interface DisplayOwner {
  readonly kind: "direct" | "child";
  readonly recordedOmission?: true;
  readonly source: { readonly key: string; readonly declaration: EffectiveDeclaration | undefined };
}

function owner(binding: Invocation): DisplayOwner {
  const { key, declaration } = binding.source;
  return { kind: binding.kind, source: { key, declaration },
    ...(binding.kind === "child" && binding.source.omittedBytes !== undefined ? { recordedOmission: true } : {}) };
}

export type CardFrame =
  | { readonly kind: "hidden" }
  | ({ readonly kind: "ordinary" } & Supply)
  | ({ readonly kind: "attributed"; readonly invocation: DisplayOwner; readonly recordedOutcome?: ActivityOutcome | undefined } & Supply);

export type CardObservation =
  | { readonly kind: "refresh" }
  | { readonly kind: "capture"; readonly supply: Supply; readonly sample?: Sample | undefined };

interface Receipt { readonly sample: Sample; readonly supply: Supply }

export interface CardState {
  readonly receipt: Sample | undefined;
  readonly pending: Receipt | undefined;
  readonly replay?: { readonly candidate: ReplayCandidate; readonly receipt: Sample | undefined } | undefined;
  readonly event: symbol | undefined;
  readonly granted: symbol | undefined;
  readonly discarded: readonly Sample[];
  readonly revision: number | "local" | undefined;
  readonly suspended: ReadonlySet<string | symbol>;
  readonly binding: Invocation | undefined;
  readonly retired: boolean;
  readonly tied: boolean;
  readonly edition: number;
  readonly supply: Supply | undefined;
  readonly frame: CardFrame;
}

const hidden = { kind: "hidden" } as const;
const noHolds: ReadonlySet<string | symbol> = new Set();
const noDiscards: readonly Sample[] = [];

export function newCard(): CardState {
  return { receipt: undefined, pending: undefined, event: undefined, granted: undefined, discarded: noDiscards,
    revision: undefined, suspended: noHolds, binding: undefined, retired: false, tied: false, edition: 0,
    supply: undefined, frame: hidden };
}

function retire(state: CardState): CardState {
  return { ...newCard(), retired: true, edition: state.edition + 1 };
}

function remember(discarded: readonly Sample[], sample: Sample | undefined): readonly Sample[] {
  if (!sample || discarded.some(old => old.identity === sample.identity
      && old.digest === sample.digest && old.duration === sample.duration)) return discarded;
  return [...discarded, sample];
}

function discard(state: CardState, revoked: boolean): CardState {
  const discarded = remember(remember(state.discarded, state.receipt), state.pending?.sample);
  return { ...state, discarded, receipt: undefined, pending: undefined, supply: undefined, frame: hidden,
    revision: revoked ? (state.revision ?? "local") : state.revision, edition: state.edition + 1 };
}

function revoke(state: CardState): CardState { return discard(state, true); }

function sameOwner(previous: Invocation, next: Invocation): boolean {
  if (previous.kind !== next.kind || previous.source.key !== next.source.key) return false;
  const pinned = previous.kind === "direct" ? previous.source : previous.parent;
  const current = next.kind === "direct" ? next.source : next.parent;
  return pinned.resultEntryId === undefined || pinned.resultEntryId === current.resultEntryId;
}

function contradictsOutcome(binding: Invocation | undefined, signal: Sample | Progress): boolean {
  if (binding?.kind !== "child" || binding.source.isError === undefined) return false;
  return signal.partial || signal.error !== binding.source.isError;
}

function requestChanged(previous: Invocation, next: Invocation, supply: Supply | undefined): boolean {
  if (previous.kind !== "child" || next.kind !== "child") return false;
  const input = next.source.arguments;
  const prior = previous.source.arguments === undefined ? supply?.input : previous.source.arguments;
  return input !== undefined && !isDeepStrictEqual(input, prior);
}

function match(sample: Sample, progress: Progress): boolean {
  if (sample.partial !== progress.partial || sample.error !== progress.error
      || (sample.duration !== undefined && progress.duration !== undefined && sample.duration !== progress.duration)) return false;
  const event = sample.identity.event;
  if (event !== undefined && event !== progress.event
      && !(event === false && progress.sample?.identity === sample.identity)) return false;
  return !progress.sample || compatibleSample(sample, progress.sample);
}

function provesRequest(state: CardState, progress: Progress | undefined): boolean {
  const proof = progress?.proof;
  return !!proof && state.binding?.kind === "child" && proof.key === state.binding.source.key && proof.edition === state.revision;
}

// Another array carrying the visible update is a possible replay. Give
// a changed body or a final result priority while its event is pending.
function hasPendingChange(state: CardState): boolean {
  return !!state.pending && (!state.receipt || !compatibleSample(state.pending.sample, state.receipt));
}

export function repeatsDelivery(state: CardState, input: Json | undefined, sample: Sample | undefined): boolean {
  if (!sample) return !!state.supply?.result && isDeepStrictEqual(input, state.supply.input);
  if (!state.receipt || !compatibleSample(sample, state.receipt)) return false;

  // A copy can still match the next update by value. An array already
  // tied to a previous event cannot stand in for a different array.
  return !sample.partial || sample.identity === state.receipt.identity
    || state.receipt.identity.event === undefined || hasPendingChange(state);
}

function accept(state: CardState, receipt: Receipt, evidence: CardEvidence): CardState {
  const { sample, supply } = receipt;
  if (evidence.overlap || contradictsOutcome(state.binding, sample)) return state;
  const progress = evidence.progress;
  const event = sample.identity.event;
  const exact = progress && progress.sample?.identity === sample.identity && event === progress.event;
  const fresh = exact && provesRequest(state, progress);
  if (state.discarded.some(prior => (state.revision !== undefined && prior.identity === sample.identity)
      || (!fresh && compatibleSample(sample, prior)))) return state;
  // Compatible text can be redelivered with new evidence before the reply is indexed.
  const confirming = evidence.check.kind === "ambiguous" && evidence.check.reason === "confirming";
  if (!confirming && repeatsDelivery(state, supply.input, sample)) return state;
  const competing = !exact && evidence.competing?.(sample);
  if ((progress ? !match(sample, progress) : event !== undefined) || competing
      || (state.revision !== undefined && !fresh)) {
    // A callback may precede even the update of an already observed array.
    // Prior text alone cannot confirm it or displace a better candidate.
    if (!sample.digest || ((competing || event !== undefined) && hasPendingChange(state))) return state;
    return { ...state, pending: receipt };
  }
  if (state.revision !== undefined && state.granted === event) return state;
  return { ...state, receipt: sample, pending: undefined, granted: event || undefined,
    supply: state.revision !== undefined ? { ...supply, input: undefined } : supply };
}

// Pi also invokes renderCall while replaying a result. Its context
// describes that result, not an independent observation of completion.
function requestOnly(supply: Supply): Supply {
  return { ...supply, result: undefined, isPartial: true, isError: false, durationMs: undefined };
}

function capture(state: CardState, observation: CardObservation, evidence: CardEvidence): CardState {
  const { progress } = evidence;
  if (progress && progress.event !== state.event) {
    const pending = state.pending;
    state = { ...state, event: progress.event, pending: undefined };
    if (state.supply?.result && (!state.receipt || !match(state.receipt, progress))) {
      state = { ...state, supply: requestOnly(state.supply), receipt: undefined };
    }
    if (pending && match(pending.sample, progress)) state = accept(state, pending, evidence);
  }
  if (observation.kind !== "capture") return state;
  const { supply, sample } = observation;
  if (sample && supply.result) return accept(state, { sample, supply }, evidence);
  if (state.revision !== undefined || supply.result) return state;
  if (repeatsDelivery(state, supply.input, undefined)) return state;
  const ordinary = !state.binding && !evidence.overlap && !progress;
  return { ...state, supply: ordinary ? supply : requestOnly(supply) };
}

function frame(state: CardState, stored: SuppliedToolResult | undefined, progress: Progress | undefined,
  liveInputDigest: string | undefined, report: DirectReport | undefined, prepared?: { readonly args: Json | undefined }): CardFrame {
  const { binding, supply } = state;
  if (!binding) {
    if (!supply || (supply.input === undefined && !supply.result)) return hidden;
    return { kind: "ordinary", ...supply };
  }

  if (binding.kind === "direct") {
    const { source } = binding;
    const saved = source.resultEntryId !== undefined;
    const callback = supply?.result;
    const result = saved ? stored
      : callback && callback.structuredContent === undefined && report && progress && state.receipt && match(state.receipt, progress)
        ? { ...callback, structuredContent: report.structuredContent } : callback;
    return {
      kind: "attributed", invocation: owner(binding), input: prepared ? prepared.args : toJson(source.call.arguments), argsComplete: source.eligible,
      result, executionStarted: saved || !!progress || !!supply?.executionStarted,
      isPartial: !saved && (progress?.partial ?? supply?.isPartial ?? true),
      isError: result?.isError ?? (!saved && (progress?.error ?? !!supply?.isError)),
      durationMs: saved ? result?.durationMs : progress?.duration ?? supply?.durationMs,
    };
  }

  const child = binding.source;
  const input = child.arguments === undefined ? supply?.input : child.arguments;
  if (input === undefined && !supply?.result) return hidden;
  const restricted = state.revision !== undefined;
  const argsComplete = child.arguments !== undefined || (!restricted && child.omittedBytes !== undefined
    && input !== undefined && liveInputDigest !== undefined && jsonDigest(input) === liveInputDigest);
  return {
    kind: "attributed", invocation: owner(binding), input, argsComplete,
    result: supply?.result, executionStarted: !restricted || !!progress || child.settled, isPartial: progress?.partial ?? !child.settled,
    isError: child.isError ?? progress?.error ?? supply?.isError ?? false,
    durationMs: progress?.duration ?? (restricted ? undefined : child.recordedDurationMs) ?? supply?.durationMs,
  };
}

// One state belongs to one placement. Only the host adapter resolves branch
// references and observes deliveries; evaluating a frame has no side effects.
export function advanceCard(
  previous: CardState, observation: CardObservation, evidence: CardEvidence, stored?: SuppliedToolResult,
  prepared?: { readonly args: Json | undefined },
): CardState {
  if (previous.retired) return previous;
  const { check, disputed } = evidence;
  // An intermediate summary may omit a child during a write. A pinned
  // entry leaving the observed branch ends the placement even then.
  if (check.kind === "gone" && check.reason === "departure") return retire(previous);

  // Layout may repeat the final callback between a failed read and its retry.
  const retry = check.kind === "unavailable" && !disputed && !evidence.held?.size
    && (observation.kind === "refresh" || check.timing === previous.replay?.candidate.timing);
  let state = previous.replay && !retry ? { ...previous, replay: undefined } : previous;
  if (evidence.held?.size) {
    let discarded = remember(state.discarded, state.pending?.sample);
    if (observation.kind === "capture") discarded = remember(discarded, observation.sample);
    if (evidence.progress?.event !== state.event) discarded = remember(discarded, evidence.progress?.sample);
    return { ...state, suspended: evidence.held, discarded, pending: undefined, frame: hidden };
  }
  if (check.kind === "unavailable" && (state.binding || check.restricted)) {
    if (disputed && state.supply) state = revoke(state);
    return { ...state, frame: hidden };
  }
  if (state.suspended.size) {
    const unrelated = !state.binding && check.kind === "present" && check.invocation.kind === "child"
      && !state.suspended.has(check.invocation.parent.key)
      && !(evidence.continuation && state.suspended.has(evidence.continuation));
    state = { ...state, suspended: noHolds, tied: state.tied || unrelated };
    if (unrelated) state = revoke(state);
  }
  if (evidence.revoked && evidence.revoked !== state.revision) {
    state = { ...revoke(state), revision: evidence.revoked };
  }
  if (check.kind === "gone") return retire(state);
  if (check.kind === "ambiguous" && check.reason === "conflict") state = { ...state, tied: true };
  if (state.binding && (state.tied || check.kind !== "present")) return { ...state, frame: hidden };

  if (check.kind === "present" && !state.tied) {
    const next = check.invocation;
    if (state.binding && !sameOwner(state.binding, next)) return retire(state);
    if (state.binding) {
      if (requestChanged(state.binding, next, state.supply)) state = revoke(state);
      else if (state.receipt && contradictsOutcome(next, state.receipt)) {
        // Progress text has no final outcome. Retire it without revoking
        // the matching terminal delivery, which may already be pending.
        state = state.receipt.partial && state.supply
          ? { ...state, supply: requestOnly(state.supply), receipt: undefined } : revoke(state);
      }
    } else if (state.supply?.result || state.pending) {
      // A receipt on this placement must pass the confirmed owner’s delivery
      // checks too. An earlier, unrelated callback cannot travel with it.
      if (check.replay && previous.replay?.receipt && previous.replay.receipt === state.receipt
          && state.supply?.result && !state.pending && observation.kind === "refresh") {
        observation = { kind: "capture", supply: state.supply, sample: state.receipt };
        state = { ...state, supply: undefined, receipt: undefined };
      } else state = discard(state, false);
    }
    if (next.kind === "child" && next.omitted && state.revision !== undefined) {
      // Incompleteness preserves an existing permission; it cannot grant one.
      const { isError: _outcome, recordedDurationMs: _duration, ...child } = next.source;
      const source = { ...child, arguments: undefined, declaration: undefined, settled: false };
      state = { ...state, binding: { ...next, source } };
    } else state = { ...state, binding: next };
  }

  const saved = state.binding?.kind === "direct" && state.binding.source.resultEntryId !== undefined;
  if (saved) {
    // Confirmation is not revocation. Keep compatible delegate state while
    // replacing the entire callback projection, including optional timing.
    state = { ...state, supply: undefined, receipt: undefined, pending: undefined };
  } else if (disputed) {
    if (state.supply || state.pending) state = revoke(state);
  } else {
    state = capture(state, observation, evidence);
    if (check.kind === "ambiguous" && check.reason === "confirming" && !state.tied) {
      const received = observation.kind === "capture" && observation.sample === state.receipt;
      const retained = previous.replay?.receipt === state.receipt && isDeepStrictEqual(previous.replay?.candidate, check.candidate);
      state = { ...state, replay: { candidate: check.candidate, receipt: received || retained ? state.receipt : undefined } };
    }
    if (!state.binding && state.revision !== undefined && !evidence.hideInput && evidence.revoked
        && observation.kind === "capture" && observation.supply.input !== undefined) {
      state = { ...state, supply: { ...requestOnly(observation.supply), executionStarted: false } };
    }
  }
  const progress = disputed || saved || (state.revision !== undefined && !provesRequest(state, evidence.progress))
    || (evidence.progress && contradictsOutcome(state.binding, evidence.progress)) ? undefined : evidence.progress;
  const selected = frame(state, stored, progress, evidence.liveInputDigest, evidence.directReport, prepared);
  // An unbound card cannot claim a terminal event's outcome. It must
  // also stop its timer when that event displaces the last receipt.
  const awaiting = check.kind === "unavailable"
    || (check.kind === "ambiguous" && (check.reason === "waiting" || check.reason === "confirming"));
  const finalCall = awaiting && selected.kind === "ordinary" && !selected.isPartial;
  const unknown = progress
    ? selected.kind === "ordinary" && !progress.partial
    : finalCall || disputed || evidence.overlap || state.tied || state.revision !== undefined;
  if (unknown && !saved && selected.kind !== "hidden" && !selected.result
      && (selected.kind === "ordinary" || selected.isPartial)) {
    return { ...state, frame: { ...selected,
      executionStarted: false, statusUnknown: true, isPartial: true, isError: false, durationMs: undefined } };
  }
  return { ...state, frame: selected };
}
