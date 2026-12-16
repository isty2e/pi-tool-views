import type { ShellRequest } from "../presentation.ts";
import { activeControls, possible, scalar, stringFacet, type Control } from "./control-options.ts";
import type { RequestMatch } from "./request.ts";
import { actionArguments, numberAt, object, required, schemaProperties, stringAt, type Schema } from "./schema.ts";

const options = new Map<string, Control>([
	["terminate", "boolean"], ["yield_time_ms", "number"], ["yield_until", "deadline"],
	["max_output_tokens", "number"], ["max_output_bytes", "number"],
]);
const unknownSession = { kind: "session.unknown" } as const;

export function matchStdin(schema: Schema): RequestMatch | undefined {
	const properties = schemaProperties(schema);
	if (!properties || (!required(schema, "session_id") && !required(schema, "sessionId"))) return undefined;
	const controls = new Map(options);
	let id: string | undefined, text: string | undefined, bytes: string | undefined;
	let ambiguous = false;
	for (const [key, raw] of Object.entries(properties)) {
		if (raw === false) continue;
		const field = object(raw) ?? {};
		if (key === "session_id" || key === "sessionId") {
			if (!possible(field, "number")) continue;
			if (id || !required(schema, key) || !scalar(field, "number")) ambiguous = true;
			if (required(schema, key)) id = key;
			controls.set(key, "number");
			continue;
		}

		if (!["chars", "chars_b64", "data", "input", "stdin", "binary"].includes(key) || !possible(field, "string")) continue;
		if (key === "chars") {
			text = key;
			controls.set(key, "text");
		} else if (key === "chars_b64" || (key === "binary" && stringFacet(field, "contentEncoding") === "base64")) {
			if (bytes) ambiguous = true;
			bytes = key;
			controls.set(key, "bytes");
		} else {
			ambiguous = true;
		}
	}
	if (!id || (!text && !bytes)) return undefined;
	const target = id;

	return {
		family: "session",
		incompleteRequest: unknownSession,
		construct(args): ShellRequest {
			const supplied = actionArguments(args, schema);
			if (ambiguous || !supplied) return unknownSession;
			const values = activeControls(schema, supplied, controls);
			if (!values) return unknownSession;
			const sessionId = numberAt(values, target);
			if (sessionId === undefined || !Number.isSafeInteger(sessionId)) return unknownSession;
			if (values.terminate === true) {
				return Object.keys(values).length === 2 ? { kind: "session.terminate", sessionId } : unknownSession;
			}

			const chars = text && stringAt(values, text), encoded = bytes && stringAt(values, bytes);
			const until = stringAt(values, "yield_until"), ms = numberAt(values, "yield_time_ms");
			if (until !== undefined) {
				if (ms !== undefined || chars || encoded?.trim() || !isRfc3339Utc(until)) return unknownSession;
				return { kind: "session.poll", sessionId, wait: { untilUtc: until } };
			}
			const wait = ms !== undefined ? { wait: { milliseconds: ms } } : {};
			if (chars && encoded?.trim()) return unknownSession;
			if (chars) return { kind: "session.send", sessionId, input: { encoding: "utf8", text: chars }, ...wait };
			if (encoded?.trim()) return { kind: "session.send", sessionId, input: { encoding: "base64", text: encoded }, ...wait };
			return { kind: "session.poll", sessionId, ...wait };
		},
	};
}

function isRfc3339Utc(value: string): boolean {
	const match = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?Z$/.exec(value);
	if (!match) return false;
	const [, year, month, day, hour, minute, second] = match;
	if (!year || !month || !day || !hour || !minute || !second) return false;
	const date = new Date(value);
	return Number.isFinite(date.getTime())
		&& date.getUTCFullYear() === Number(year)
		&& date.getUTCMonth() + 1 === Number(month)
		&& date.getUTCDate() === Number(day)
		&& date.getUTCHours() === Number(hour)
		&& date.getUTCMinutes() === Number(minute)
		&& date.getUTCSeconds() === Number(second);
}
