import type { Json, JsonObject, NavigationOperation, ReportedLocation, ResultPart } from "../presentation.ts";
import { lspEnvelopeParts } from "./lsp-envelope.ts";
import { lspLocation } from "./lsp-range.ts";
import { object, stringAt } from "./schema.ts";
import { hoverObject } from "./hover.ts";

function location(value: Json | undefined, base: 0 | 1): ReportedLocation | string | undefined {
	const entry = object(value);
	if (!entry) return undefined;
	const path = stringAt(entry, "filePath"), uri = stringAt(entry, "uri");
	const target = path ? { kind: "file" as const, path } : uri ? { kind: "uri" as const, uri } : undefined;
	if (!target) return undefined;
	return lspLocation(target, entry.range, base) ?? (path || uri);
}

export function navigationObject(root: JsonObject, operation: NavigationOperation): ResultPart[] | undefined {
	if (root.operation != null && root.operation !== operation) return undefined;
	if (operation === "hover") {
		const hover = hoverObject(root);
		if (hover) return hover;
	}
	const originals = Array.isArray(root.result) ? root.result : [];
	const reported = Array.isArray(root.locations) ? root.locations : [];
	if (!Array.isArray(root.result) && !Array.isArray(root.locations) && root.status !== "empty" && root.status !== "error" && root.status !== "unavailable"
		&& root.ok !== false && root.resultCount === undefined) return undefined;
	const parts: ResultPart[] = [];
	let positions: ReportedLocation[] = [];
	// Unequal copies may have omitted different rows. Never zip them by index.
	const entries = reported.length === originals.length
		? reported.map((entry, index) => {
			const preferred = location(entry, 1);
			if (preferred && typeof preferred !== "string") return preferred;
			return location(originals[index], 0) ?? preferred;
		})
		: fullerList(reported, originals);
	for (const entry of entries) {
		if (typeof entry === "string") {
			parts.push({ kind: "text", text: entry });
			positions = [];
		} else if (entry) {
			if (!positions.length) parts.push({ kind: "locations", items: positions });
			positions.push(entry);
		}
	}
	return lspEnvelopeParts(root, parts, "locations");
}

function fullerList(reported: readonly Json[], originals: readonly Json[]) {
	const normalized = reported.flatMap(entry => location(entry, 1) ?? []);
	const raw = originals.flatMap(entry => location(entry, 0) ?? []);
	return raw.length > normalized.length ? raw : normalized;
}
