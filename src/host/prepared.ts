import { toJson } from "../json.ts";
import type { EffectiveDeclaration, FamilyProjection, Json, RequestView, ResultPart, ResultView, SuppliedToolResult } from "../presentation.ts";
import { projectCell, type CellView } from "../projection/code-cell.ts";
import type { DiffPresentation } from "../diff/model.ts";
import type { CallSource, StoredResult } from "./source.ts";
import type { DirectReport } from "./result.ts";
import { prepareRequestedChanges } from "../diff/requested.ts";
import type { PreparedRequestedChanges } from "../diff/requested.ts";
import type { PresentationOptions } from "../diff/compose.ts";

export interface PreparationEngine {
  readonly compile: (declaration: EffectiveDeclaration | undefined, name?: string) => FamilyProjection;
  readonly compare: (request: RequestView, result: ResultView | undefined, options?: PresentationOptions) => DiffPresentation;
}

export interface PreparedRequest {
  readonly args: Json | undefined;
  readonly projection: FamilyProjection;
  readonly request: RequestView;
  readonly changes?: PreparedRequestedChanges;
}

export interface CommittedPresentation extends PreparedRequest {
  readonly result: StoredResult;
  readonly resultView: ResultView;
  readonly plan: DiffPresentation;
  readonly inline: ReadonlyMap<ResultPart, DiffPresentation> | undefined;
}

export interface CallbackInput {
  readonly raw: unknown;
  readonly input: Json | undefined;
}

export interface DirectPreparation {
  readonly args: Json | undefined;
  readonly result: SuppliedToolResult | undefined;
  prepare(): PreparedRequest | CommittedPresentation;
  cell(): CellView | undefined;
}

/** Placements share the publication, not the host objects that produced it. */
export class CallPreparations {
  private readonly engine: PreparationEngine;
  private projections = new WeakMap<EffectiveDeclaration, { name: string | undefined; projection: FamilyProjection }>();
  private calls = new WeakMap<CallSource, WeakRef<DirectPreparation & { report: DirectReport | undefined }>>();

  constructor(engine: PreparationEngine) { this.engine = engine; }

  capture(source: CallSource, readResult?: (source: CallSource, report?: DirectReport) => StoredResult | undefined,
    current?: CallbackInput, live?: DirectReport): DirectPreparation {
    const prior = this.calls.get(source)?.deref();
    const saved = source.resultEntryId !== undefined && readResult !== undefined;
    const report = saved ? live : undefined;
    if (prior && prior.report === report && (!saved || prior.result)) return prior;

    const { declaration, eligible } = source;
    const { name, arguments: raw } = source.call;
    const args = current && current.raw === raw ? current.input : toJson(raw);
    const result = saved ? readResult(source, report) : undefined;
    let request: PreparedRequest | undefined;
    let cell: CellView | undefined;
    const project = () => {
      if (!request) {
        request = this.project(declaration, args, eligible, name);
        if (eligible && result) {
          cell = projectCell({ name, declaration, request: request.request, input: args, partial: false },
            result, result.recorded, this.indexedProjection);
        }
      }
      return request;
    };

    let prepared: PreparedRequest | CommittedPresentation | undefined;
    const snapshot = {
      args, result, report,
      cell: () => { project(); return cell; },
      prepare: () => prepared ??= result ? this.committed(project(), result) : project(),
    };
    this.calls.set(source, new WeakRef(snapshot));
    return snapshot;
  }

  request(source: CallSource): PreparedRequest {
    return this.capture(source).prepare();
  }

  private committed(request: PreparedRequest, result: StoredResult): CommittedPresentation {
    const resultView = request.projection.result(result, request.request);
    let inline: Map<ResultPart, DiffPresentation> | undefined;
    for (const part of resultView.parts) {
      if (part.kind !== "diff" || part.placement !== "inline") continue;
      const { placement: _placement, ...detached } = part;
      (inline ??= new Map()).set(part, this.engine.compare({ kind: "uninterpreted" }, { parts: [detached] }));
    }
    const plan = this.engine.compare(request.request, resultView, request.changes ? { prepared: request.changes } : {});
    return { ...request, result, resultView, plan, inline };
  }

  reset(): void {
    this.projections = new WeakMap();
    this.calls = new WeakMap();
  }

  invalidate(source: CallSource): void { this.calls.delete(source); }

  execution(source: CallSource, input: unknown): PreparedRequest {
    return this.project(source.declaration, toJson(input), source.eligible, source.call.name, this.request(source).projection);
  }

  prepare(declaration: EffectiveDeclaration | undefined, input: unknown, name?: string): PreparedRequest {
    return this.project(declaration, toJson(input), true, name);
  }

  readonly indexedProjection: PreparationEngine["compile"] = (declaration, name) => {
    const prior = declaration && this.projections.get(declaration);
    if (prior && prior.name === name) return prior.projection;

    const projection = this.engine.compile(declaration, name);
    if (declaration) this.projections.set(declaration, { name, projection });
    return projection;
  };

  private project(declaration: EffectiveDeclaration | undefined, args: Json | undefined, eligible: boolean,
    name: string | undefined, compiled?: FamilyProjection): PreparedRequest {
    const projection = compiled ?? this.indexedProjection(declaration, name);
    const request = projection.request(eligible ? args : undefined);
    const changes = prepareRequestedChanges(request);
    return { args, projection, request, ...(changes ? { changes } : {}) };
  }
}
