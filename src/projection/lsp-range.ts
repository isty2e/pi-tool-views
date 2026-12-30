import type { Json, ReportedLocation, ResourceReference } from "../presentation.ts";
import { object } from "./schema.ts";

function coordinate(value: Json | undefined, minimum: number): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value < Number.MAX_SAFE_INTEGER;
}

function point(value: Json | undefined, minimum: number, column: string) {
	const p = object(value);
	if (!p || !coordinate(p.line, minimum)) return undefined;
	const character = p[column];
	return { line: p.line, ...(coordinate(character, minimum) && { character }) };
}

function range(value: Json | undefined, base: 0 | 1, column: string) {
	const fields = object(value);
	const start = point(fields?.start, base, column), end = point(fields?.end, base, column);
	if (!start) return undefined;
	const ordered = end && (end.line > start.line || end.line === start.line
		&& (end.character === undefined || start.character === undefined || end.character >= start.character));
	return { start, end: ordered ? end : undefined };
}

export function lspLocation(target: ResourceReference, value: Json | undefined, indexBase: 0 | 1): ReportedLocation | undefined {
	const position = range(value, indexBase, "character");
	if (!position) return undefined;
	return { target, ...position.start, indexBase, characterUnit: "utf16", ...(position.end && { endExclusive: position.end }) };
}

export function outlineRange(value: Json | undefined, column = "character") {
	const position = range(value, 0, column);
	if (!position) return undefined;
	const { start, end } = position;
	const firstLine1 = start.line + 1;
	if (!end || end.character === undefined) return { firstLine1 };
	return { firstLine1, lastLine1: end.line + (end.character > 0 || end.line === start.line ? 1 : 0) };
}
