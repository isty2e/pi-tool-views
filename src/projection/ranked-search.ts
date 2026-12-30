import type { Json, JsonObject, ResultPart, SearchRequest, SuppliedToolResult } from "../presentation.ts";
import { leadingObject, object } from "./schema.ts";
import { reportNotices } from "./result-metadata.ts";

type RankedPart = Extract<ResultPart, { kind: "ranked-files" }>;

function nonnegative(value: Json | undefined): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function rankedBlock(input: string | JsonObject, query: string, failed: boolean): ResultPart[] | undefined {
	const text = typeof input === "string" ? input : "";
	const start = text.search(/^[ \t]*\{/m);
	const document = start < 0 ? undefined : leadingObject(text.slice(start));
	const payload = typeof input === "string" ? document?.value : input;
	if (!payload || !Array.isArray(payload.results) && payload.available !== false) return undefined;
	const results = Array.isArray(payload.results) ? payload.results : [];
	const coverage = object(payload.coverage);
	const summary = start > 0 ? text.slice(0, start).trimEnd().split(/\r?\n/) : [];
	const count = /^Top (\d+) file\(s\) for /.exec(summary[0] ?? "")?.[1];
	if (count) summary.shift();
	const footer = /^Index covers (\d+) files( \(capped — results may be incomplete\))?\.$/.exec(summary.at(-1) ?? "");
	if (footer) summary.pop();
	const files = coverage?.files ?? (footer && Number(footer[1]));
	const truncated = coverage?.truncated ?? (footer && !!footer[2]);
	const rest: ResultPart[] = [];
	const fallback = new Map<number, RegExpExecArray>();
	for (const line of summary) {
		const match = /^  (\d+)\. (.+) \(score ([-+\d.e]+), (\d+) hit\(s\), line (\d+)\)$/.exec(line);
		if (match) fallback.set(Number(match[1]), match);
		else rest.push({ kind: "text", text: line });
	}
	const items: RankedPart["items"][number][] = [];
	for (const [index, value] of results.entries()) {
		const hit = object(value);
		const rank = index + 1, row = fallback.get(rank);
		const path = typeof hit?.file === "string" && hit.file.trim() ? hit.file : row?.[2];
		if (typeof path !== "string" || !path.trim()) continue;
		const same = row && row[2] === path;
		if (same) fallback.delete(rank);
		const first = hit?.startLine ?? (same && Number(row[5]));
		const last = hit?.endLine;
		const hits = hit?.hits ?? (same && Number(row[4]));
		const score = hit?.score ?? (same && Number(row[3]));
		items.push({ path, rank,
			...(typeof score === "number" && Number.isFinite(score) && { score }),
			...(nonnegative(hits) && { hits }),
			...(nonnegative(first) && first > 0 && { firstLine1: first,
				...(nonnegative(last) && last >= first && { lastLine1: last }) }),
		});
	}
	const label = typeof payload.query === "string" && payload.query.trim() ? payload.query : query;
	const part: RankedPart = { kind: "ranked-files", query: label, items, ...(count && { total: Number(count) }),
		coverage: { ...(nonnegative(files) && { files }), ...(typeof truncated === "boolean" && { truncated }) } };
	for (const row of fallback.values()) rest.push({ kind: "text", text: row[0] });
	const errors = reportNotices(payload, false);
	if (payload.available === false && !errors.length) {
		const reason = typeof payload.reason === "string" && payload.reason.trim();
		errors.push({ kind: "notice", origin: "producer", severity: "warning", text: reason || "Search unavailable." });
	}
	if (!failed && !payload.error && !errors.length && !results.length && !fallback.size) rest.unshift({ kind: "text", text: "No matches" });
	const suffix = document ? text.slice(start + document.end) : "";
	return [...errors, part, ...rest, ...(suffix ? [{ kind: "text" as const, text: suffix }] : [])];
}

export function rankedSearchParts(result: SuppliedToolResult, request: SearchRequest): readonly ResultPart[] | undefined {
	if (request.kind !== "search.symbols") return undefined;
	let found = false;
	const parts = result.content.flatMap((content, index): ResultPart[] => {
		const block = content.kind === "text" ? rankedBlock(content.text, request.query, result.isError) : undefined;
		if (!block) return [{ kind: "original-content", indexes: [index] }];
		found = true;
		return block;
	});
	if (found) return parts;
	for (const value of [result.structuredContent, result.details]) {
		const fields = object(value);
		const reported = fields && rankedBlock(fields, request.query, result.isError);
		if (reported) return parts.concat(reported);
	}
	return undefined;
}
