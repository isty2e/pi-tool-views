import type { Json, JsonObject, OutlineEntry } from "../presentation.ts";
import { reportNotices } from "./result-metadata.ts";
import { object, stringAt } from "./schema.ts";

function positiveLine(value: Json | undefined): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

type SymbolInfo = Omit<Extract<OutlineEntry, { kind: "symbol" }>, "kind" | "children" | "notes">;

export function symbolEntries(item: JsonObject, info: SymbolInfo, children: OutlineEntry[], notes: string[] = []): OutlineEntry[] {
	for (const notice of reportNotices(item)) notes.push(notice.text);
	if (!info.name && !info.symbolKind && !info.signature?.trim() && !info.detail) {
		return [...notes.map(text => ({ kind: "text" as const, text })), ...children];
	}
	return [{ kind: "symbol", ...info, children, ...(notes.length && { notes }) }];
}

export function reportedSymbol(value: Json): OutlineEntry[] {
	const item = object(value);
	if (!item) return typeof value === "string" ? [{ kind: "text", text: value }] : [];
	const name = stringAt(item, "name"), symbolKind = stringAt(item, "kind"), detail = stringAt(item, "signature");
	const firstLine1 = positiveLine(item.startLine), last = positiveLine(item.endLine);
	const containerName = Array.isArray(item.parentChain) ? item.parentChain.filter(part => typeof part === "string").join(".") : undefined;
	const children = Array.isArray(item.members) ? item.members.flatMap(reportedSymbol) : [];
	const notes: string[] = [];
	if (Array.isArray(item.usedBy)) for (const entry of item.usedBy) {
		const ref = object(entry);
		const file = ref && stringAt(ref, "file"), line = positiveLine(ref?.line);
		if (file) notes.push("Used by " + file + (line ? ":" + line : ""));
	}
	return symbolEntries(item, { ...(name && { name }), ...(symbolKind && { symbolKind }), ...(detail && { detail }),
		...(containerName && { containerName }), ...(firstLine1 && { range: { firstLine1,
			...(last && last >= firstLine1 && { lastLine1: last }) } }),
		...(typeof item.exported === "boolean" && { exported: item.exported }) }, children, notes);
}
