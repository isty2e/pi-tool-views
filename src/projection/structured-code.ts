import type { Json, JsonObject, NavigationOperation, OutlineEntry, ResultPart, SuppliedToolResult } from "../presentation.ts";
import { leadingObject, object, stringAt } from "./schema.ts";
import { documentSymbolsObject } from "./document-symbols.ts";
import { moduleReportObject } from "./module-report.ts";
import { navigationObject } from "./navigation.ts";
import { symbolEntries } from "./reported-symbol.ts";
import { reportNotices } from "./result-metadata.ts";
import { outlineRange } from "./lsp-range.ts";

function symbolEntry(value: Json, path: string | undefined): OutlineEntry[] {
	const item = object(value);
	if (!item) return typeof value === "string" ? [{ kind: "text", text: value }] : [];
	const name = stringAt(item, "name"), symbolKind = stringAt(item, "symbolType"), signature = stringAt(item, "signature");
	const read = object(item.read), offset = read?.offset;
	const range = outlineRange(item.range, "column") ?? (read?.path === path && typeof offset === "number"
		&& Number.isSafeInteger(offset) && offset > 0 ? { firstLine1: offset } : undefined);
	const children = Array.isArray(item.members) ? item.members.flatMap(child => symbolEntry(child, path)) : [];
	return symbolEntries(item, { ...(name && { name }), ...(symbolKind && { symbolKind }), ...(signature && { signature }),
		...(range && { range }), ...(typeof item.isExported === "boolean" && { exported: item.isExported }),
		...(typeof item.isImport === "boolean" && { imported: item.isImport }),
		...(typeof item.isPublic === "boolean" && { public: item.isPublic }) }, children);
}

function outlineObject(root: JsonObject): ResultPart[] | undefined {
	if (!Array.isArray(root.outline)) return undefined;
	const parts: ResultPart[] = [];
	for (const entry of root.outline) {
		const group = object(entry);
		if (!group) continue;
		const path = stringAt(group, "path"), language = stringAt(group, "language");
		const items = Array.isArray(group.items) ? group.items.flatMap(item => symbolEntry(item, path)) : [];
		if (path || items.length) parts.push({ kind: "code-outline", ...(path && { path }), ...(language && { language }), items });
		parts.push(...reportNotices(group));
	}
	return parts;
}

export function structuredCodeParts(result: SuppliedToolResult, kind: "code.outline" | "code.document-symbols" | "code.module-report" | "code.navigation", operation?: NavigationOperation): { readonly parts: readonly ResultPart[]; readonly reportedFailure?: true } | undefined {
	const parts: ResultPart[] = [];
	let found = false;
	let reportedFailure: true | undefined;
	const details = object(result.details);
	function decode(root: JsonObject, fromText: boolean) {
		const body = kind === "code.outline" ? outlineObject(root)
			: kind === "code.module-report" ? moduleReportObject(root)
			: kind === "code.document-symbols" ? documentSymbolsObject(root)
			: operation ? navigationObject(root, operation) : undefined;
		if (!body) return undefined;
		if (!found && kind === "code.outline" && details?.syntaxOnly === true) parts.push({ kind: "notice",
			severity: "info", origin: "producer", text: "Syntax-only outline" });
		found = true;
		const notices = reportNotices(root, fromText);
		if ((kind === "code.document-symbols" || kind === "code.navigation") && (root.ok === false || root.status === "error")) {
			reportedFailure = true;
			if (!notices.some(note => note.severity === "error")) notices.push({ kind: "notice",
				origin: "producer", severity: "error", text: "Operation reported failure." });
		}
		return notices.length ? [...notices, ...body] : body;
	}
	for (const [index, content] of result.content.entries()) {
		const document = content.kind === "text" ? leadingObject(content.text) : undefined;
		const outline = document && decode(document.value, true);
		if (!document || !outline || content.kind !== "text") {
			parts.push({ kind: "original-content", indexes: [index] });
			continue;
		}
		if (document.start) parts.push({ kind: "text", text: content.text.slice(0, document.start) });
		for (const part of outline) parts.push(part);
		if (document.end < content.text.length) parts.push({ kind: "text", text: content.text.slice(document.end) });
	}
	if (!found) for (const channel of [object(result.structuredContent), details]) {
		const body = channel && decode(channel, false);
		if (!body?.length) continue;
		for (const part of body) parts.push(part);
		break;
	}
	if (!found) return undefined;
	if (details?.truncated === true) parts.push({ kind: "coverage", reason: "truncated" });
	return { parts: parts.length ? parts : [{ kind: "original-content", indexes: [] }], ...(reportedFailure ? { reportedFailure } : {}) };
}
