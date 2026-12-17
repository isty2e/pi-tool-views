import type { EffectiveDeclaration, FamilyProjection } from "../presentation.ts";
import { compileRequest } from "./request.ts";
import { compileResult, originalResult } from "./result.ts";
import { attachFileContext, operationArguments } from "./file-context.ts";
import { effectiveOptions, object } from "./schema.ts";

function uninterpreted(): { readonly kind: "uninterpreted" } {
	return { kind: "uninterpreted" };
}

/** Compile the advertised declaration and invocation name together; names alone never select a view. */
export function compileProjection(declaration: EffectiveDeclaration | undefined, name?: string): FamilyProjection {
	const match = declaration && compileRequest(declaration, name);
	if (!declaration || !match) return { request: uninterpreted, result: originalResult };

	const result = compileResult(match.family, declaration);
	const action = match.recordedAction;
	const schema = declaration.input.kind === "json" ? object(declaration.input.schema) : undefined;
	return {
		allowsTraceInput: action !== null && !match.inputSelectsAction,
		request(args, origin) {
			if (args === undefined) {
				if (origin === "recorded" && action) {
					return typeof action === "string" ? { kind: "recorded", action } : action;
				}
				return match.incompleteRequest ?? uninterpreted();
			}
			const saved = object(args);
			const effective = saved && schema ? effectiveOptions(saved, schema) : args;
			const input = match.family === "replacement" || match.family === "patch" ? operationArguments(schema, effective) : effective;
			const request = match.construct(input, origin) ?? uninterpreted();
			if (request.kind === "source.lines" && match.readEncoding && saved) {
				return { ...request, lineEncoding: match.readEncoding(saved) };
			}
			return attachFileContext(request, schema, args, declaration.description);
		},
		result,
	};
}
