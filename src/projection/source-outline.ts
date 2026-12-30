import type { RequestView, ResultPart, SuppliedToolResult } from "../presentation.ts";
import { reportedSymbol } from "./reported-symbol.ts";
import { object, parseJson } from "./schema.ts";

export function sourceOutlineParts(result: SuppliedToolResult, request: RequestView | undefined): readonly ResultPart[] | undefined {
	if (request?.kind !== "source.enclosing" || !result.isError) return undefined;
	const details = object(result.details);
	const path = (details?.path == null || details.path === request.path) && (details?.line == null || details.line === request.line1)
		? request.path : undefined;
	const marker = "\n\nNested outline:\n";
	const parts: ResultPart[] = [];
	let found = false;
	for (const [index, content] of result.content.entries()) {
		const text = content.kind === "text" ? content.text : "";
		const offset = text.indexOf(marker), start = offset + marker.length;
		const newline = text.indexOf("\n", start);
		const end = newline < 0 ? text.length : newline;
		const outline = offset < 0 ? undefined : parseJson(text.slice(start, end));
		if (!Array.isArray(outline)) {
			parts.push({ kind: "original-content", indexes: [index] });
			continue;
		}
		found = true;
		parts.push({ kind: "text", text: text.slice(0, start - 1) },
			{ kind: "code-outline", ...(path && { path }), items: outline.flatMap(reportedSymbol) });
		if (end < text.length) parts.push({ kind: "text", text: text.slice(end) });
	}
	return found ? parts : undefined;
}
