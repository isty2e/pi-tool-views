import { hasCompletionReceipt, type EffectiveDeclaration, type FamilyProjection, type JsonObject, type RecordedAction } from "../presentation.ts";
import { compileRequest, savedRequest } from "./request.ts";
import { compileResult, originalResult } from "./result.ts";
import { attachFileContext, operationArguments } from "./file-context.ts";
import { effectiveOptions, object } from "./schema.ts";
import { firstPatchPath } from "../diff/formats.ts";

function uninterpreted(): { readonly kind: "uninterpreted" } {
	return { kind: "uninterpreted" };
}

function preview(values: JsonObject | undefined): boolean {
	return values?.dry_run === true || values?.dryRun === true || values?.apply === false;
}

// A batch can supply a different target on each operation. The root is not a file receipt.
function targetHint(action: RecordedAction, values: JsonObject | undefined, field: string) {
	const path = values?.[field];
	if (!values || typeof path !== "string" || !path) return undefined;
	if (action === "read" || action === "write") return path;
	if (action === "edit" && values.edits == null && values.multi == null && values.patch == null) return path;
	return undefined;
}

/** Use the declaration when it establishes a role, otherwise read the invocation’s own payload. */
export function compileProjection(declaration: EffectiveDeclaration | undefined, name?: string): FamilyProjection {
	const schema = declaration?.input.kind === "json" ? object(declaration.input.schema) : undefined;
	const declared = declaration && compileRequest(declaration, name);
	const match = declared ?? savedRequest(name, schema);
	if (!match) return { request: uninterpreted, result: originalResult };

	const action = match.recordedAction;
	const edit = match.family === "replacement" || match.family === "patch";
	const pathField = match.pathField ?? "path";
	const result = compileResult(match.family, declaration, match.family === "shell" && action !== null);
	return {
		request(args, origin) {
			const saved = object(args);
			if (args === undefined || origin === "incomplete") {
				if (!origin || !action) return match.incompleteRequest ?? uninterpreted();
				if (typeof action !== "string") {
					const line = saved?.cmd ?? saved?.command;
					return typeof line === "string" && (saved?.command == null || saved.command === line) ? { ...action, commandPreview: line } : action;
				}
				const patch = action === "patch" && args !== undefined ? match.construct(args) : undefined;
				const path = patch?.kind === "change.patch" ? firstPatchPath(patch.text) : targetHint(action, saved, pathField);
				return { kind: "recorded", action, ...(edit && preview(saved) && { intent: "preview" }),
					...(path && { target: { path, partial: !!patch || !saved || Object.keys(saved).at(-1) === pathField } }) };
			}
			const effective = saved && schema ? effectiveOptions(saved, schema) : args;
			const input = edit ? operationArguments(schema, effective) : effective;
			const values = edit ? object(input) : undefined;
			const dryRun = preview(values);
			let request = match.construct(input) ?? uninterpreted();
			if (request.kind === "uninterpreted" && edit && typeof action === "string") {
				const path = targetHint(action, values, pathField);
				if (path || dryRun) return { kind: "recorded", action, ...(dryRun && { intent: "preview" }),
					...(path && { target: { path, partial: false } }) };
			}
			if (request.kind === "change.replacements" || request.kind === "change.patch" || request.kind === "change.write") {
				if (dryRun) request = { ...request, intent: "preview" };
				if (!declaration) return { ...request, fileContext: { kind: "unresolved" } };
			}
			if (request.kind === "source.lines" && match.readEncoding && saved) {
				return { ...request, lineEncoding: match.readEncoding(saved) };
			}
			return attachFileContext(request, schema, args, declaration?.description ?? "");
		},
		result(delivery, request) {
			const report = result(delivery, request);
			if (request?.kind !== "uninterpreted" || !edit) return report;
			if (!report.effect && !report.fileOutcomes && !report.reportedFailure && !hasCompletionReceipt(report)
				&& !report.parts.some(part => part.kind === "diff" || part.kind === "changes")) return report;
			const editAction = match.family === "patch" ? "patch" : action === "write" || name === "write" ? "write" : "edit";
			return { ...report, editAction };
		},
	};
}
