import type { JsonObject, ShellRequest } from "../presentation.ts";
import { accepts, activeControls, directObject, possible, scalar, stringFacet, type Control } from "./control-options.ts";
import type { RequestMatch } from "./request.ts";
import { numberAt, object, required, schemaProperties, stringAt, type Schema } from "./schema.ts";

const options = new Map<string, Control>([
	["terminate", "boolean"], ["yield_time_ms", "number"], ["yield_until", "deadline"],
	["max_output_tokens", "number"], ["max_output_bytes", "number"],
]);
const unknownSession = { kind: "session.unknown", sessionId: null } as const;

export function matchStdin(schema: Schema): RequestMatch | undefined {
	const properties = schemaProperties(schema);
	if (!properties || (!required(schema, "session_id") && !required(schema, "sessionId"))) return undefined;
	const controls = new Map(options);
	let id: string | undefined, text: string | undefined, bytes: string | undefined;
	let ambiguousTarget = false, ambiguousInput = false;
	for (const [key, raw] of Object.entries(properties)) {
		if (raw === false) continue;
		const field = object(raw) ?? {};
		if (key === "session_id" || key === "sessionId") {
			if (!possible(field, "number")) continue;
			if (id || !required(schema, key)) ambiguousTarget = true;
			if (required(schema, key)) id = key;
			controls.set(key, "number");
			continue;
		}

		if (!["chars", "chars_b64", "data", "input", "stdin", "binary"].includes(key) || !possible(field, "string")) continue;
		if (key === "chars") {
			text = key;
			controls.set(key, "text");
		} else if (key === "chars_b64" || (key === "binary" && stringFacet(field, "contentEncoding") === "base64")) {
			if (bytes) ambiguousInput = true;
			bytes = key;
			controls.set(key, "bytes");
		} else {
			ambiguousInput = true;
		}
	}
	if (!id || (!text && !bytes)) return undefined;
	const target = id;
	const targetField = object(properties[target]);
	const targetKnown = !ambiguousTarget && directObject(schema) && scalar(targetField, "number");
	const alternate = target === "session_id" ? "sessionId" : "session_id";

	return {
		family: "session", recordedAction: null,
		incompleteRequest: unknownSession,
		construct(args): ShellRequest {
			const supplied = object(args);
			if (!targetKnown || !supplied || supplied[alternate] != null) return unknownSession;
			const sessionId = numberAt(supplied, target);
			if (sessionId === undefined || !Number.isSafeInteger(sessionId) || sessionId < 0 || !accepts(targetField, sessionId)) return unknownSession;
			return sessionAction(sessionId, supplied, ambiguousInput ? undefined : controls, text, bytes, schema);
		},
	};
}

const savedControls = new Map<string, Control>([...options, ["session_id", "number"], ["sessionId", "number"], ["chars", "text"], ["chars_b64", "bytes"]]);

export function savedSession(args: JsonObject): ShellRequest | undefined {
	if (args.session_id != null && args.sessionId != null) return unknownSession;
	const id = args.session_id ?? args.sessionId;
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) return undefined;
	return sessionAction(id, args, savedControls, "chars", "chars_b64");
}

function sessionAction(sessionId: number, args: JsonObject, controls: ReadonlyMap<string, Control> | undefined,
	text?: string, bytes?: string, schema?: Schema): ShellRequest {
	const unresolved = { kind: "session.unknown", sessionId } as const;
	if (!controls || args.cmd != null || args.command != null) return unresolved;
	const values = activeControls(schema, args, controls);
	if (!values) return unresolved;
	if (values.terminate === true) {
		return (text && values[text] != null) || (bytes && values[bytes] != null) ? unresolved : { kind: "session.terminate", sessionId };
	}

	const chars = text && stringAt(values, text), encoded = bytes && stringAt(values, bytes);
	const until = stringAt(values, "yield_until"), ms = numberAt(values, "yield_time_ms");
	if (until !== undefined) {
		if (ms !== undefined || chars || encoded?.trim() || !isRfc3339Utc(until)) return unresolved;
		return { kind: "session.poll", sessionId, wait: { untilUtc: until } };
	}
	const wait = ms !== undefined ? { wait: { milliseconds: ms } } : {};
	if (chars && encoded?.trim()) return unresolved;
	if (chars) return { kind: "session.send", sessionId, input: { encoding: "utf8", text: chars }, ...wait };
	if (encoded?.trim()) return { kind: "session.send", sessionId, input: { encoding: "base64", text: encoded }, ...wait };
	return { kind: "session.poll", sessionId, ...wait };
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
