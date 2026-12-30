import type { Theme } from "@earendil-works/pi-coding-agent";
import type { OutlineEntry, ResultPart } from "../presentation.ts";
import { compactTarget, wrapPrefixed } from "./text.ts";

export function outlineLines(part: Extract<ResultPart, { kind: "code-outline" }>, width: number, theme: Theme, home: string): string[] {
	const title = [part.path, part.section].filter(Boolean).join(" · ");
	const lines = title ? [theme.bold(compactTarget(title, width, home))] : [];
	const pending: { readonly item: OutlineEntry; readonly depth: number }[] = [];
	for (let index = part.items.length - 1; index >= 0; index--) pending.push({ item: part.items[index]!, depth: 0 });
	while (pending.length) {
		const { item, depth } = pending.pop()!;
		const indent = "  ".repeat(depth + 1);
		if (item.kind === "text") {
			lines.push(...wrapPrefixed(item.text, width, indent));
			continue;
		}
		const location = item.range ? `L${item.range.firstLine1}${item.range.lastLine1 !== undefined && item.range.lastLine1 !== item.range.firstLine1
			? `–${item.range.lastLine1}` : ""} ` : "";
		const base = [item.symbolKind, item.name].filter(value => value !== undefined).join(" ");
		const label = item.signature?.trim() ? item.signature : base + (item.detail === undefined ? "" : (item.detail.startsWith("(") ? "" : " ") + item.detail);
		lines.push(...wrapPrefixed(`${label}${item.containerName === undefined ? "" : ` (in ${item.containerName})`}`, width, indent + location));
		for (const note of item.notes ?? []) lines.push(...wrapPrefixed(note, width, indent + "  "));
		for (let index = item.children.length - 1; index >= 0; index--) pending.push({ item: item.children[index]!, depth: depth + 1 });
	}
	return lines;
}
