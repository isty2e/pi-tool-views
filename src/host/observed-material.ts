import { createHash } from "node:crypto";
import type { DiffCell, DiffHunk, DiffPresentation, DiffViewUnit } from "../diff/model.ts";
import { displayHunk, observationBasis, observeDiffContext } from "../diff/observed-context.ts";
import type { DisplayHunk, FileObservations, HunkMatch, ObservedHunks } from "../diff/observed-context.ts";
import type { CapturedFiles } from "./file-observations.ts";
import type { PreparedFiles, PreparedFileTarget } from "./file-targets.ts";
import type { ObservationMaterial } from "../display/row.ts";
import { fileReference } from "../projection/file-context.ts";

type Material = Pick<ObservationMaterial, "request" | "plan" | "inline">;

function digest(value: Material["request"] | readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64");
}

function visitHunks(material: Material,
  visit: (hunk: DiffHunk, path: string, moveTo: string | undefined, operation: number | undefined) => void): void {
  const seen = new Set<DiffHunk>();
  const append = (unit: DiffViewUnit, operation?: number) => {
    if (unit.ambiguousAssociation || unit.scope.kind !== "file") return;
    for (const section of unit.sections) {
      if (section.kind !== "hunks") continue;
      const path = section.target?.path ?? unit.scope.path;
      const moveTo = section.target?.moveTo ?? unit.scope.moveTo;
      for (const hunk of section.hunks) {
        if (seen.has(hunk)) continue;
        seen.add(hunk);
        visit(hunk, path, moveTo, operation);
      }
    }
  };
  material.plan.compoundRequest?.units.forEach(append);
  for (const unit of material.plan.units) append(unit);
  for (const plan of material.inline) for (const unit of plan.units) append(unit);
}

function observedMaterial(material: Material, files: PreparedFiles, captured: CapturedFiles): {
  readonly plan: DiffPresentation;
  readonly observations: ReadonlyMap<DiffHunk, FileObservations>;
} {
  const observations = new Map<DiffHunk, FileObservations>();
  const shared = new Map<string, FileObservations>();
  const context = "fileContext" in files.request ? files.request.fileContext : undefined;
  const observation = (target: Pick<PreparedFileTarget, "before" | "after">): FileObservations => {
    const key = JSON.stringify([target.before, target.after]);
    let value = shared.get(key);
    if (!value) {
      const before = target.before.kind === "local" ? captured.before.get(target.before.absolutePath)?.text : undefined;
      const after = target.after.kind === "local" ? captured.after.get(target.after.absolutePath)?.text : undefined;
      value = { ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) };
      shared.set(key, value);
    }
    return value;
  };
  const byOperation = new Map<number, FileObservations>();
  const byPath = new Map<string, FileObservations | null>();
  for (const target of files.targets) {
    const value = observation(target);
    byOperation.set(target.operationIndex, value);
    for (const path of [target.path, target.moveTo]) {
      if (!path) continue;
      const prior = byPath.get(path);
      byPath.set(path, prior === undefined || prior === value ? value : null);
    }
  }
  visitHunks(material, (hunk, path, moveTo, operation) => {
    const explicit = operation === undefined ? undefined : byOperation.get(operation);
    const value = explicit ?? byPath.get(path);
    if (value === null) return;
    observations.set(hunk, value ?? observation({ before: fileReference(path, files.directory, context),
      after: fileReference(moveTo ?? path, files.directory, context) }));
  });
  return { plan: { ...material.plan, units: [...material.plan.units, ...material.inline.flatMap(plan => plan.units)] }, observations };
}

// Under one normalized request the occurrence, path and move select the same
// endpoints. Never keep the request, comparison plan or file buffers alive.
function hunkKey(hunk: DiffHunk, path: string, moveTo: string | undefined, operation: number | undefined): string {
  return digest([operation, path, moveTo, observationBasis(hunk)]);
}

export class MatchedContext {
  private readonly request: string;
  private readonly matches = new Map<string, HunkMatch>();

  private constructor(files: PreparedFiles) { this.request = digest(files.request); }

  static async locate(files: PreparedFiles, captured: CapturedFiles, materials: Iterable<Material>,
    radius: number, current: () => boolean): Promise<MatchedContext> {
    const result = new MatchedContext(files);
    for (const material of materials) {
      if (!current()) break;
      if (digest(material.request) !== result.request) continue;
      const { plan, observations } = observedMaterial(material, files, captured);
      const located = await observeDiffContext(plan, observations, radius, current);
      visitHunks(material, (hunk, path, moveTo, operation) => {
        const match = located.get(hunk);
        if (match) result.matches.set(hunkKey(hunk, path, moveTo, operation), match);
      });
    }
    return result;
  }

  project(material: Material): ObservedHunks {
    const observed = new Map<DiffHunk, DisplayHunk>();
    if (digest(material.request) !== this.request) return observed;
    visitHunks(material, (hunk, path, moveTo, operation) => {
      const match = this.matches.get(hunkKey(hunk, path, moveTo, operation));
      if (match) observed.set(hunk, displayHunk(hunk, match));
    });
    return observed;
  }

  get bytes(): number {
    const cells = new Set<DiffCell>();
    let bytes = this.matches.size * 448;
    for (const match of this.matches.values()) for (const side of [match.before, match.after]) {
      if (!side) continue;
      for (const lines of [side.leading, side.trailing]) for (const cell of lines) {
        bytes += 8;
        if (cells.has(cell)) continue;
        cells.add(cell);
        bytes += 80 + cell.text.length * 2;
      }
    }
    return bytes;
  }
}
