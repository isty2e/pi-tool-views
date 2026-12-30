import type { Json, ReportedLocation, ResultPart, SuppliedToolResult } from "../presentation.ts";
import { object } from "./schema.ts";

function positive(value: Json | undefined): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function groupedSearchParts(result: SuppliedToolResult): readonly ResultPart[] | undefined {
	const details = object(result.details) ?? {};
	if (details.groupByFile === false) return undefined;

	const decode = (text: string): ReportedLocation[] | undefined => {
		const match = /^(.+) \((\d+)\): (L\d+:\d+(?:, L\d+:\d+)*)$/.exec(text);
		if (!match) return undefined;
		const path = match[1]!;
		const positions = match[3]!.split(", ");
		if (Number(match[2]) !== positions.length) return undefined;
		const locations: ReportedLocation[] = [];
		for (const position of positions) {
			const [line, character] = position.slice(1).split(":").map(value => positive(Number(value)));
			if (line === undefined || character === undefined) return undefined;
			locations.push({ target: { kind: "file", path }, line, indexBase: 1, character, characterUnit: "unreported" });
		}
		return locations;
	};

	const parts: ResultPart[] = [];
	const skip = typeof details.skip === "number" && Number.isSafeInteger(details.skip) && details.skip >= 0 ? details.skip : undefined;
	const total = typeof details.totalMatches === "number" && Number.isSafeInteger(details.totalMatches) ? details.totalMatches : undefined;
	const count = positive(details.matchCount);
	const advice = details.hasMore === true && skip !== undefined && total !== undefined && count !== undefined && total - skip >= count
		? `(Showing ${count} of ${total - skip} remaining matches. Use skip=${skip + count} for the next page.)` : undefined;

	const pushRaw = (text: string) => {
		let ordinary = "";
		for (const supplied of text.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g)) {
			const line = supplied[0], body = line.replace(/\r\n$|[\r\n]$/, "");
			if (advice && body === advice) {
				if (ordinary.trim()) parts.push({ kind: "text", text: ordinary });
				parts.push({ kind: "coverage", reason: "continuation", producerText: body });
				ordinary = line.slice(body.length);
			} else ordinary += line;
		}
		if (ordinary) parts.push({ kind: "text", text: ordinary });
	};

	for (const [index, content] of result.content.entries()) {
		if (content.kind !== "text") { parts.push({ kind: "original-content", indexes: [index] }); continue; }
		let raw = "";
		for (const supplied of content.text.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g)) {
			const line = supplied[0];
			if (!line) continue;
			const text = line.replace(/\r\n$|[\r\n]$/, "");
			const locations = decode(text);
			if (!locations) { raw += line; continue; }
			if (raw) { pushRaw(raw); raw = ""; }
			parts.push({ kind: "locations", items: locations });
		}
		if (raw) pushRaw(raw);
	}
	if (!parts.some(part => part.kind === "locations")) return undefined;
	if (details.hasMore === true) {
		parts.push({ kind: "coverage", reason: "continuation" });
	} else if (details.truncated === true) {
		parts.push({ kind: "coverage", reason: "truncated" });
	}
	return parts;
}
