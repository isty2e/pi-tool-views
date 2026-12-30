import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type { Json, JsonObject, OutlineEntry, ResultPart } from "../presentation.ts";
import { object, stringAt } from "./schema.ts";
import { lspEnvelopeParts } from "./lsp-envelope.ts";
import { outlineRange } from "./lsp-range.ts";
import { symbolEntries } from "./reported-symbol.ts";

const kinds = ["", "file", "module", "namespace", "package", "class", "method", "property", "field", "constructor",
	"enum", "interface", "function", "variable", "constant", "string", "number", "boolean", "array", "object", "key", "null",
	"enum member", "struct", "event", "operator", "type parameter"];

function symbolTarget(item: JsonObject, documentPath: string | undefined): string | undefined {
	if (item.location === undefined) return documentPath;
	const location = object(item.location), uri = location && stringAt(location, "uri");
	if (!uri) return undefined;
	if (documentPath && isAbsolute(documentPath)) {
		try { if (pathToFileURL(documentPath).href === new URL(uri).href) return documentPath; } catch { /* retain the URI */ }
	}
	return uri;
}

function symbol(value: Json, target: string | undefined): OutlineEntry[] {
	const item = object(value);
	if (!item) return typeof value === "string" ? [{ kind: "text", text: value }] : [];
	const name = stringAt(item, "name"), detail = stringAt(item, "detail"), containerName = stringAt(item, "containerName");
	const range = symbolTarget(item, target) === target ? outlineRange(object(item.location)?.range ?? item.range) : undefined;
	const symbolKind = typeof item.kind === "number" ? kinds[item.kind] : undefined;
	const children = Array.isArray(item.children) ? item.children.flatMap(child => symbol(child, target)) : [];
	return symbolEntries(item, { ...(name && { name }), ...(symbolKind && { symbolKind }), ...(containerName && { containerName }),
		...(detail && { detail }), ...(range && { range }) }, children);
}

export function documentSymbolsObject(root: JsonObject): ResultPart[] | undefined {
	if (root.operation != null && root.operation !== "documentSymbol") return undefined;
	if (!Array.isArray(root.result) && root.status !== "empty" && root.status !== "error" && root.status !== "unavailable" && root.ok !== false
		&& root.resultCount === undefined) return undefined;
	const documentPath = stringAt(root, "filePath");
	const groups: { path?: string; items: OutlineEntry[] }[] = [];
	if (Array.isArray(root.result)) for (const entry of root.result) {
		const item = object(entry), path = item ? symbolTarget(item, documentPath) : documentPath;
		const symbols = symbol(entry, path);
		if (!symbols.length) continue;
		const group = groups.at(-1);
		if (group && group.path === path) group.items.push(...symbols);
		else groups.push({ ...(path && { path }), items: symbols });
	}
	return lspEnvelopeParts(root, groups.map(group => ({ kind: "code-outline", ...group })), "symbols");
}
