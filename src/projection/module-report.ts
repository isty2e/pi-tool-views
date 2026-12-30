import type { JsonObject, ResultPart } from "../presentation.ts";
import { reportedSymbol } from "./reported-symbol.ts";
import { object, stringAt } from "./schema.ts";

export function moduleReportObject(root: JsonObject): ResultPart[] | undefined {
	if (!Array.isArray(root.api) && !Array.isArray(root.internal) && root.available !== false) return undefined;
	const path = stringAt(root, "path"), language = stringAt(root, "language");
	const parts: ResultPart[] = [];
	if (root.available === false) parts.push({ kind: "notice", origin: "producer", severity: "warning",
		text: "Module report unavailable" + (typeof root.reason === "string" && root.reason.trim() ? ": " + root.reason : ".") });
	else if (root.staleness === "stale") parts.push({ kind: "notice", origin: "producer", severity: "warning", text: "Module report is stale." });
	for (const key of ["api", "internal"]) {
		const value = root[key];
		const items = Array.isArray(value) ? value.flatMap(reportedSymbol) : [];
		if (items.length) parts.push({ kind: "code-outline", ...(path && { path }), ...(language && { language }),
			section: key === "api" ? "API" : "Internal", items });
	}
	const graph = object(root.callGraph);
	if (graph?.available === false) parts.push({ kind: "notice", origin: "producer", severity: "warning",
		text: "Call graph unavailable" + (typeof graph.reason === "string" ? ": " + graph.reason : ".") });
	return parts;
}
