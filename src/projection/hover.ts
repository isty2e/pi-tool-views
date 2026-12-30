import type { Json, JsonObject, ResultPart } from "../presentation.ts";
import { lspEnvelopeParts } from "./lsp-envelope.ts";
import { lspLocation } from "./lsp-range.ts";
import { object, stringAt } from "./schema.ts";

function contentParts(value: Json): ResultPart[] {
	if (typeof value === "string") return [{ kind: "markup", format: "markdown", text: value }];
	const content = object(value);
	if (!content || typeof content.value !== "string") return [];
	const text = content.value, language = stringAt(content, "language");
	if (language && !content.kind) return [{ kind: "source", source: { text, language } }];
	return [{ kind: "markup", format: content.kind === "markdown" ? "markdown" : "plaintext", text }];
}

export function hoverObject(root: JsonObject): ResultPart[] | undefined {
	const result = object(root.result);
	if (!result || result.contents === undefined && result.range === undefined) return undefined;
	const contents = result.contents;
	const parts = contents === undefined ? [] : Array.isArray(contents) ? contents.flatMap(contentParts) : contentParts(contents);
	const path = stringAt(root, "filePath");
	const position = path && lspLocation({ kind: "file", path }, result.range, 0);
	if (position) parts.push({ kind: "locations", items: [position] });
	return lspEnvelopeParts(root, parts, "results");
}
