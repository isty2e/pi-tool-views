import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { asObject, toJson } from "../json.ts";
import type { EffectiveDeclaration, Json, SuppliedContent, SuppliedToolResult } from "../presentation.ts";

function ownValue(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  const field = Object.getOwnPropertyDescriptor(value, key);
  return field && "value" in field ? field.value : undefined;
}

function suppliedContent(value: unknown): SuppliedContent {
  const type = ownValue(value, "type");
  const text = ownValue(value, "text");
  if (type === "text" && typeof text === "string") return { kind: "text", text };
  const data = ownValue(value, "data");
  const mimeType = ownValue(value, "mimeType");
  if (type === "image" && typeof data === "string" && typeof mimeType === "string") return { kind: "image", data, mimeType };
  const json = toJson(value);
  return json === undefined ? { kind: "unavailable" } : { kind: "other", value: json };
}

export function suppliedResult(value: unknown, isError: boolean, durationMs?: number): SuppliedToolResult {
  const raw = ownValue(value, "content");
  const content: SuppliedContent[] = Array.isArray(raw)
    ? Array.from({ length: raw.length }, (_, index) => suppliedContent(ownValue(raw, String(index))))
    : [{ kind: "unavailable" }];
  const details = toJson(ownValue(value, "details"));
  const structuredContent = structuredChannel(value);

  return {
    content,
    isError,
    ...(details !== undefined ? { details } : {}),
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    ...(durationMs !== undefined && Number.isFinite(durationMs) ? { durationMs } : {}),
  };
}

export function effectiveDeclaration(value: unknown): EffectiveDeclaration | undefined {
  if (!value || typeof value !== "object") return undefined;
  const fields = Object.getOwnPropertyDescriptors(value);
  const selected: Record<string, unknown> = {};
  for (const key of ["description", "parameters", "constrainedSampling", "outputSchema"]) {
    const field = fields[key];
    if (field && !("value" in field)) return undefined;
    if (field) selected[key] = field.value;
  }
  const object = asObject(toJson(selected));
  if (!object || typeof object.description !== "string" || object.parameters === undefined) return undefined;

  return {
    description: object.description,
    input: { kind: "json", schema: object.parameters },
    ...(object.constrainedSampling !== undefined ? { sampling: object.constrainedSampling } : {}),
    ...(object.outputSchema !== undefined ? { outputSchema: object.outputSchema } : {}),
  };
}

// Pi wraps events and callbacks separately but normally shares content.
// The weak token identifies an array, not an immutable observation of it.
interface SampleIdentity {
  sender?: symbol | false;
  event?: symbol | false;
}

export interface Sample {
  readonly identity: SampleIdentity;
  readonly digest: string | undefined;
  readonly lossless: boolean;
  readonly opaque: boolean;
  readonly partial: boolean;
  readonly error: boolean;
  readonly duration: number | undefined;
}

export interface DirectReport {
  readonly sample: Sample;
  readonly structuredContent: Json;
}

export function structuredChannel(value: unknown): Json | undefined {
  return toJson(ownValue(value, "structuredContent"));
}

// Pi can drop the additional channel while recording. A corrected message wins as a whole.
export function recordedResult(value: unknown, isError: boolean, duration: number | undefined, report?: DirectReport): SuppliedToolResult {
  const result = suppliedResult(value, isError, duration);
  if (!report || result.structuredContent !== undefined) return result;
  const saved = captureSample(value, false, isError, duration);
  if (!saved?.digest || saved.opaque || saved.digest !== report.sample.digest || saved.duration !== report.sample.duration) return result;
  return { ...result, structuredContent: report.structuredContent };
}

// A bridge may reorder object keys, but not array elements.
export function jsonDigest(value: Json): string {
  const encoded = JSON.stringify(value, (_key, item: Json) => {
    const object = asObject(item);
    return object ? Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]])) : item;
  });
  return createHash("sha256").update(encoded).digest("base64");
}

type Owner = symbol | false;

function combine(previous: Owner | undefined, sender: Owner): Owner {
  return previous === undefined || previous === sender ? sender : false;
}

export interface SampleHistory {
  readonly identities: WeakMap<object, SampleIdentity>;
  readonly origins: Map<string, Map<string, Owner>>;
}

export interface SampledResult {
  readonly sample: Sample;
  readonly result: SuppliedToolResult;
}

interface CapturedSample extends Omit<Sample, "identity"> {
  readonly content: readonly unknown[];
}

// The display projection drops extra fields. Only borrow a digest when
// both snapshots retain all the fields that went into it.
function represents(result: SuppliedToolResult, parts: Json, details: Json | undefined): boolean {
  if (!Array.isArray(parts) || parts.length !== result.content.length || !isDeepStrictEqual(details, result.details)) return false;
  return result.content.every((item, i) => {
    const raw = asObject(parts[i]);
    if (!raw || raw.type !== item.kind) return false;
    if (item.kind === "text") return raw.text === item.text && Object.keys(raw).length === 2;
    return item.kind === "image" && raw.data === item.data && raw.mimeType === item.mimeType && Object.keys(raw).length === 3;
  });
}

// A callback can precede the session's reload handoff. Freeze the values
// now, but resolve the array's identity against the receiving history.
export function captureSample(value: unknown, partial: boolean, error: boolean, duration?: number,
  result?: SuppliedToolResult, prior?: SampledResult): CapturedSample | undefined {
  const content = ownValue(value, "content");
  if (!Array.isArray(content)) return undefined;
  const field = Object.getOwnPropertyDescriptor(value, "details");
  const details = toJson(field?.value);
  const opaque = !!field && (!("value" in field) || (field.value !== undefined && details === undefined));
  const parts = toJson(content);

  const lossless = !opaque && !!result && parts !== undefined && represents(result, parts, details);
  const same = lossless && prior?.sample.lossless && partial === prior.sample.partial && error === prior.sample.error
    && represents(prior.result, parts, details);
  const digest = parts === undefined ? undefined
    : same ? prior.sample.digest
    : jsonDigest([partial, error, parts, opaque, details !== undefined, details ?? null]);
  return { content, digest, opaque, partial, error, duration, lossless };
}

export class Samples {
  readonly history: SampleHistory;

  constructor(history?: SampleHistory) {
    this.history = history ?? { identities: new WeakMap(), origins: new Map() };
  }

  observe(value: unknown, partial: boolean, error: boolean, duration?: number): Sample | undefined {
    return this.identify(captureSample(value, partial, error, duration));
  }

  identify(capture: CapturedSample | undefined): Sample | undefined {
    if (!capture) return undefined;
    const { content, digest, opaque, partial, error, duration, lossless } = capture;
    const { identities } = this.history;
    const identity = identities.get(content) ?? {};
    identities.set(content, identity);
    return { identity, digest, opaque, partial, error, duration, lossless };
  }

  record(id: string, sample: Sample, event: symbol, sender: Owner): void {
    const { identity, digest, duration } = sample;
    identity.sender = combine(identity.sender, sender);
    identity.event = identity.sender === false ? false : event;
    if (!digest) return;

    const origins = this.history.origins.get(id) ?? new Map<string, Owner>();
    origins.set(digest, combine(origins.get(digest), sender));
    // Execution updates carry no duration. Their phase is already in the
    // digest, so the aggregate is also the only possible time bucket.
    if (!sample.partial) {
      const timed = digest + ":" + (duration ?? "");
      origins.set(timed, combine(origins.get(timed), sender));
    }
    this.history.origins.set(id, origins);
  }

  competing(id: string, sample: Sample, sender: symbol | undefined): boolean {
    const origins = this.history.origins.get(id);
    const { digest, duration } = sample;
    if (!origins || !digest) return false;
    const rival = (key: string) => {
      const owner = origins.get(key);
      return owner !== undefined && owner !== sender;
    };
    return sample.partial || duration === undefined ? rival(digest) : rival(digest + ":") || rival(digest + ":" + duration);
  }
}

export function compatibleSample(left: Sample, right: Sample): boolean {
  return left.digest !== undefined && left.digest === right.digest
    && (!left.opaque || (left.identity === right.identity && !!left.identity.event))
    && (left.duration === undefined || right.duration === undefined || left.duration === right.duration);
}
