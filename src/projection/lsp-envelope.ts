import type { JsonObject, ResultPart } from "../presentation.ts";
import { object } from "./schema.ts";

export function lspEnvelopeParts(root: JsonObject, body: ResultPart[], unit: "symbols" | "locations" | "results"): ResultPart[] {
	const parts: ResultPart[] = [];
	if (object(root.metadata)?.supported === false) {
		parts.push({ kind: "notice", origin: "producer", severity: "warning", text: "Operation reported as unsupported." });
	}
	if (root.status === "unavailable" || root.status === "error" && typeof root.reason === "string") {
		const reason = typeof root.reason === "string" && root.reason.trim() ? ": " + root.reason : ".";
		parts.push({ kind: "notice", origin: "producer", severity: root.status === "error" ? "error" : "warning",
			text: (root.status === "error" ? "Operation failed" : "Operation unavailable") + reason });
	}
	const count = root.resultCount;
	if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) {
		parts.push({ kind: "text", text: count + " " + (count === 1 ? unit.slice(0, -1) : unit) + " reported" });
	} else if (root.status === "empty" && !body.length && !parts.length) {
		parts.push({ kind: "text", text: "No " + unit + " reported" });
	}
	return parts.concat(body);
}
