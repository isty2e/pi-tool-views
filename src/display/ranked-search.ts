import { visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { ResultPart } from "../presentation.ts";
import { compactTarget, wrap, wrapPrefixed } from "./text.ts";

export function rankedSearchLines(part: Extract<ResultPart, { kind: "ranked-files" }>, width: number, theme: Theme, home: string): string[] {
	const lines = wrap(part.total !== undefined ? `Top ${part.total} file(s) for "${part.query}":` : `Files for "${part.query}":`, width);
	for (const [index, item] of part.items.entries()) {
		const facts: string[] = [];
		if (item.firstLine1 !== undefined) facts.push(`L${item.firstLine1}` + (item.lastLine1 !== undefined
			&& item.firstLine1 !== item.lastLine1 ? `–${item.lastLine1}` : ""));
		if (item.hits !== undefined) facts.push(`${item.hits} hit(s)`);
		if (item.score !== undefined) facts.push(`score ${item.score.toPrecision(3)}`);
		const suffix = facts.length ? ` (${facts.join(", ")})` : "";
		const prefix = `  ${item.rank ?? index + 1}. `;
		const target = compactTarget(item.path, Math.max(1, width - visibleWidth(prefix + suffix)), home);
		lines.push(...wrapPrefixed(theme.bold(target) + suffix, width, prefix));
	}
	if (part.coverage.files !== undefined) {
		lines.push(...wrap(`Index covers ${part.coverage.files} files${part.coverage.truncated ? " (capped — results may be incomplete)" : ""}.`, width));
	} else if (part.coverage.truncated) lines.push(...wrap("Index capped — results may be incomplete.", width));
	return lines;
}
