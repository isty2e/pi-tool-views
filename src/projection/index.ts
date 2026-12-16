import type { EffectiveDeclaration, FamilyProjection } from "../presentation.ts";
import { compileRequest } from "./request.ts";
import { compileResult } from "./result.ts";
import { attachFileContext, operationArguments } from "./file-context.ts";
import { object } from "./schema.ts";

function uninterpreted(): { readonly kind: "uninterpreted" } {
	return { kind: "uninterpreted" };
}

function originalResult() {
	return { parts: [{ kind: "original-content" as const }] as const };
}

/** Compile the advertised declaration and invocation name together; names alone never select a view. */
export function compileProjection(declaration: EffectiveDeclaration | undefined, name?: string): FamilyProjection {
	const match = declaration && compileRequest(declaration, name);
	if (!declaration || !match) return { request: uninterpreted, result: originalResult };

	const result = compileResult(match.family, declaration);
	const schema = declaration.input.kind === "json" ? object(declaration.input.schema) : undefined;
	return {
		request(args) {
			if (args === undefined) return match.incompleteRequest ?? uninterpreted();
			const input = match.family === "replacement" || match.family === "patch" ? operationArguments(schema, args) : args;
			return attachFileContext(match.construct(input) ?? uninterpreted(), schema, args, declaration.description);
		},
		result,
	};
}
