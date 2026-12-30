import type {
	AstConstraints,
	AstSelector,
	ApplyIntent,
	CodeRequest,
	EffectiveDeclaration,
	FileChangeRequest,
	ImageRequest,
	Json,
	PositionRequest,
	RecordedAction,
	RecordedLaunch,
	RequestView,
	RequestedReplacement,
	SearchRequest,
	SearchScope,
	LineEncoding,
} from "../presentation.ts";
import { isBashCompatible } from "../presentation.ts";
import { matchCompoundWeb } from "./compound-web.ts";
import { matchLocatedEdit, replacementRequest } from "./located-edit.ts";
import { matchStdin, savedSession } from "./shell-session.ts";
import { patchRepresentation } from "../diff/formats.ts";
import { declaresContinuation } from "./code-cell.ts";
import { accepts, defaultsMatch, directObject, isDisplayIntent, possible, scalar, sourceString, stringFacet } from "./control-options.ts";
import { normalizeFileContext } from "./file-context.ts";
import {
	arrayItem,
	booleanAt,
	description,
	effectiveOptions,
	enumValues,
	hasPhrase,
	hasType,
	isJson,
	numberAt,
	object,
	parseJson,
	propertyEntries,
	reconstructArray,
	required,
	schemaBranch,
	schemaProperties,
	schemaProperty,
	stringAt,
	type Schema,
	uniqueProperty,
} from "./schema.ts";

export type ResultFamily =
	| "original"
	| "source"
	| "replacement"
	| "patch"
	| "shell"
	| "session"
	| "program"
	| "search"
	| "search-text"
	| "code"
	| "web"
	| "web-fetch"
	| "image";

export interface RequestMatch {
	readonly family: ResultFamily;
	readonly recordedAction: RecordedAction | RecordedLaunch | null;
	readonly incompleteRequest?: RequestView;
	readonly pathField?: string;
	readonly readEncoding?: (saved: Args) => LineEncoding | null;
	readonly construct: (args: Json) => RequestView | undefined;
}

type Fields = Readonly<Record<string, string | undefined>>;
type Args = import("../presentation.ts").JsonObject;

function argsObject(args: Json): Args | undefined {
	return object(args);
}

function propertyByKey(schema: Schema, key: string, type: string): boolean {
	const property = schemaProperty(schema, key);
	return property !== undefined && hasType(property, type);
}

function stringValue(args: Args, fields: Fields, role: string): string | undefined {
	const key = fields[role];
	return key ? stringAt(args, key) : undefined;
}

function copyString(
	result: Record<string, unknown>,
	args: Args,
	fields: Fields,
	role: string,
	output: string = role,
): boolean {
	const value = stringValue(args, fields, role);
	if (value === undefined) return false;
	result[output] = value;
	return true;
}

function copyNumber(
	result: Record<string, unknown>,
	args: Args,
	fields: Fields,
	role: string,
	output: string = role,
): void {
	const key = fields[role];
	if (!key) return;
	const value = numberAt(args, key);
	if (value !== undefined) result[output] = value;
}

function hasInput(args: Args, key: string, field: Schema | undefined): boolean {
	return Object.hasOwn(args, key) && !(args[key] === null && field && hasType(field, "null") && accepts(field, null));
}

function declaredArray<T extends Json>(
	args: Args,
	key: string,
	field: Schema | undefined,
	acceptsElement: (value: Json, schema: Schema) => value is T,
): readonly T[] | undefined {
	const item = arrayItem(field);
	return item && args[key] != null ? reconstructArray(args[key], item, acceptsElement) : undefined;
}

function numberRole(property: Schema, marker: string): boolean {
	return hasType(property, "number") && description(property).toLowerCase().includes(marker);
}

function selectRole(
	schema: Schema,
	role: string,
	predicate: (key: string, property: Schema) => boolean,
	preferredKeys: readonly string[] = [],
): string | undefined {
	const explicit = preferredKeys.filter((key) => {
		const property = schemaProperty(schema, key);
		return property !== undefined && predicate(key, property);
	});
	if (explicit.length === 1) return explicit[0];
	if (explicit.length > 1) return undefined;

	const matches = propertyEntries(schema).filter(([key, property]) => predicate(key, property));
	const selected = matches[0];
	return matches.length === 1 && selected !== undefined ? selected[0] : undefined;
}

function byKeyAndType(schema: Schema, keys: readonly string[], type: string): string | undefined {
	const matches = keys.filter((key) => propertyByKey(schema, key, type));
	return matches.length === 1 ? matches[0] : undefined;
}

function hasObjectSchema(schema: Schema | undefined): boolean {
	return schema?.type === "object" || schema?.properties !== undefined;
}

function isObjectElement(value: Json, itemSchema: Schema): value is import("../presentation.ts").JsonObject {
	const candidate = object(value);
	if (!candidate || !hasObjectSchema(itemSchema)) return false;
	const props = itemSchema.properties;
	const requiredProps = itemSchema.required;
	if (Array.isArray(requiredProps)) {
		for (const key of requiredProps) {
			if (typeof key !== "string" || !(key in candidate)) return false;
			const property = object(props)?.[key];
			const itemValue = candidate[key];
			if (!property || itemValue === undefined || !valueConforms(itemValue, object(property))) return false;
		}
	}
	return true;
}

function valueConforms(value: Json, schema: Schema | undefined): boolean {
	if (!schema) return true;
	if (schema.type === "string") return typeof value === "string";
	if (schema.type === "number" || schema.type === "integer") {
		return typeof value === "number" && Number.isFinite(value)
			&& (schema.type !== "integer" || Number.isInteger(value));
	}
	if (schema.type === "boolean") return typeof value === "boolean";
	if (schema.type === "array") {
		const item = object(schema.items);
		return Array.isArray(value) && (item === undefined || value.every((entry) => valueConforms(entry, item)));
	}
	if (schema.type === "object") return object(value) !== undefined;
	for (const key of ["anyOf", "oneOf"] as const) {
		const branches = schema[key];
		if (Array.isArray(branches)) {
			return branches.some((branch) => valueConforms(value, object(branch)));
		}
	}
	return true;
}

function scalarOrArray<T extends Json>(
	args: Args,
	key: string,
	property: Schema,
	acceptsElement: (value: Json, schema: Schema) => value is T,
): { readonly kind: "none" } | { readonly kind: "invalid" } | { readonly kind: "value"; readonly values: readonly T[] } {
	if (!hasInput(args, key, property)) return { kind: "none" };
	const raw = args[key];
	if (typeof raw === "string" && hasType(property, "string")) return { kind: "value", values: [raw as T] };
	const arraySchema = schemaBranch(property, "array", "alternative");
	const item = arraySchema ? arrayItem(arraySchema) : undefined;
	if (!Array.isArray(raw) || !item || !raw.every((entry) => acceptsElement(entry, item))) return { kind: "invalid" };
	return { kind: "value", values: raw as readonly T[] };
}

function readPosition(schema: Schema, values: Args, key: string | undefined, standard: string): number | null | undefined {
	if (!key) return values[standard] === undefined ? undefined : null;
	const field = schemaProperty(schema, key);
	if (!field) return null;
	const raw = values[key];
	if (raw === undefined) {
		const neutral = defaultsMatch(schema, field, value => standard === "offset" && value === 1 && accepts(field, value));
		return !required(schema, key) && neutral ? undefined : null;
	}

	const value = typeof raw === "string" && /^\d+$/.test(raw) && scalar(field, "number") ? Number(raw) : raw;
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && accepts(field, value) ? value : null;
}

function matchRead(declaration: EffectiveDeclaration, schema: Schema): RequestMatch | undefined {
	const path = selectRole(schema, "path", (_key, property) => hasType(property, "string")
		&& hasPhrase(description(property), "path to the file to read"), ["path"]);
	const native = hasPhrase(declaration.description, "read the contents of a file");
	const position = (key: string, marker: string) => selectRole(schema, key, (name, field) =>
		numberRole(field, marker) || (native && name === key && !description(field) && scalar(field, "number")), [key]);
	const offset = position("offset", "line number to start"), limit = position("limit", "number of lines");
	if (!path || !required(schema, path)) return undefined;
	const raw = uniqueProperty(schema, (_key, field) => hasType(field, "boolean")
		&& hasPhrase(description(field), "plain text without line#hash"))?.[0];
	const lineEncoding = hasPhrase(declaration.description, "line#hash") ? "number-hash"
		: hasPhrase(declaration.description, "anchor│content") && hasPhrase(declaration.description, "5-character lowercase anchor") ? "anchor" : undefined;

	return {
		family: "source", recordedAction: "read", pathField: path,
		...(lineEncoding ? { readEncoding: (saved: Args) => {
			const flag = raw ? saved[raw] : undefined;
			return flag === true ? "plain" : flag === undefined || flag === false ? lineEncoding : null;
		} } : {}),
		construct: (args) => {
			const values = argsObject(args);
			const target = values && stringAt(values, path);
			if (!values || target === undefined) return undefined;
			const firstLine1 = readPosition(schema, values, offset, "offset");
			const lineLimit = readPosition(schema, values, limit, "limit");
			return {
				kind: "source.lines", path: target,
				...(firstLine1 === undefined ? {} : { firstLine1 }),
				...(lineLimit === undefined ? {} : { lineLimit }),
			};
		},
	};
}

function matchWrite(schema: Schema, name?: string): RequestMatch | undefined {
	const path = selectRole(schema, "path", (_key, property) => hasType(property, "string")
		&& (hasPhrase(description(property), "path to the file to write") || name === "write" && _key === "path" && !description(property)), ["path"]);
	const content = selectRole(schema, "content", (_key, property) => hasType(property, "string")
		&& (hasPhrase(description(property), "content to write to the file") || name === "write" && _key === "content" && !description(property)), ["content"]);
	if (!path || !content || !required(schema, path) || !required(schema, content)) return undefined;
	return writeRequest(path, content);
}

function writeRequest(path: string, content: string): RequestMatch {
	return {
		family: "replacement", recordedAction: "write", pathField: path,
		construct: (args) => {
			const values = argsObject(args);
			const target = values && stringAt(values, path);
			const body = values && stringAt(values, content);
			return target === undefined || body === undefined ? undefined : { kind: "change.write", path: target, content: body };
		},
	};
}

function replacementArraySchema(schema: Schema, key: string): Schema | undefined {
	const field = schemaProperty(schema, key);
	const item = arrayItem(field);
	if (!field || !item || !hasObjectSchema(item)) return undefined;
	const oldText = schemaProperty(item, "oldText");
	const newText = schemaProperty(item, "newText");
	if (!oldText || !newText || !hasType(oldText, "string") || !hasType(newText, "string")) return undefined;
	if (!required(item, "oldText") || !required(item, "newText")) return undefined;
	return field;
}

function replacementItems(raw: Json | undefined): readonly Json[] {
	if (raw === undefined) return [];
	const value = typeof raw === "string" ? parseJson(raw) : raw;
	return Array.isArray(value) ? value : [value ?? null];
}

function replacementEdit(
	value: Json, itemSchema: Schema | undefined, rootPath: string | undefined, suppliedItem?: Schema,
): RequestedReplacement | undefined {
	const item = object(value);
	if (!item || typeof item.oldText !== "string" || typeof item.newText !== "string") return undefined;
	const target = schemaProperty(itemSchema, "path");
	const fields = suppliedItem ? effectiveOptions(item, suppliedItem) : item;
	const ownsPath = itemSchema ? hasType(target, "string") && (required(itemSchema, "path") || hasInput(fields, "path", target))
		: fields.path != null;
	const path = ownsPath ? stringAt(fields, "path") : rootPath;
	if (path === undefined) return undefined;
	const fileContext = normalizeFileContext(itemSchema, item);
	return { path, oldText: item.oldText, newText: item.newText, ...(fileContext && { fileContext }) };
}

function matchReplacements(schema: Schema): RequestMatch | undefined {
	const candidates = propertyEntries(schema).filter(([key]) => replacementArraySchema(schema, key) !== undefined);
	if (candidates.length !== 1) return undefined;
	const selected = candidates[0];
	if (!selected) return undefined;
	const [editsKey, editsSchema] = selected;
	if (!hasPhrase(description(editsSchema), "replacement", "edit") && editsKey !== "edits") return undefined;
	const pathSchema = schemaProperty(schema, "path");
	if (!pathSchema || !hasType(pathSchema, "string")) return undefined;
	if (!required(schema, "path") || !required(schema, editsKey)) return undefined;
	const itemSchema = arrayItem(editsSchema);
	if (!itemSchema) return undefined;

	return {
		family: "replacement", recordedAction: "edit",
		construct: (args) => {
			const values = argsObject(args);
			const path = values && stringAt(values, "path");
			if (!values || path === undefined) return undefined;
			const edits = replacementItems(values[editsKey]).map(edit => replacementEdit(edit, itemSchema, path));
			if (values.oldText !== undefined || values.newText !== undefined) edits.push(replacementEdit(values, itemSchema, path));
			return replacementRequest(edits);
		},
	};
}

function describesPatch(field: Schema): boolean {
	return hasPhrase(description(field), "patch text", "patch payload", "codex-style patch", "codex apply_patch text",
		"apply_patch text", "*** begin patch", "*** end patch");
}

function patchField(schema: Schema): readonly [string, Schema] | undefined {
	if (schemaProperty(schema, "oldText") || schemaProperty(schema, "newText") || schemaProperty(schema, "multi")) return undefined;
	return uniqueProperty(schema, (key, field) => hasType(field, "string") && (key.toLowerCase() === "patch" || describesPatch(field)));
}

function patchInput(args: Json, field?: string): string | undefined {
	if (typeof args === "string") return args;
	const values = object(args);
	if (!values || [values.oldText, values.newText, values.multi, values.edits].some(value => value != null)) return undefined;
	const text = field ? values[field] : values.input ?? values.patch;
	if (typeof text !== "string") return undefined;
	return [values.patch, values.input].every(other => other == null || other === text) ? text : undefined;
}

function savedEdit(args: Json): RequestView | undefined {
	const values = object(args);
	if (!values) return undefined;
	const path = stringAt(values, "path");
	const items = [...replacementItems(values.edits), ...replacementItems(values.multi)];
	const edits = items.map(item => replacementEdit(item, undefined, path));
	if (values.oldText != null || values.newText != null) edits.push(replacementEdit(values, undefined, path));
	return replacementRequest(edits);
}

// A saved payload can identify a request without borrowing a declaration from another turn.
export function savedRequest(name: string | undefined, schema?: Schema): RequestMatch | undefined {
	switch (name) {
		case "apply_patch": case "patch": return { family: "patch", recordedAction: "patch", construct(args) {
			const text = patchInput(args);
			const format = text && patchRepresentation(text);
			return text && format ? { kind: "change.patch", text, format } : undefined;
		} };
		case "edit": case "replace_in_file": return { family: "replacement", recordedAction: "edit", construct: savedEdit };
		case "write": return writeRequest("path", "content");
		case "exec_command": case "bash": case "shell": case "run_command": return { family: "shell", recordedAction: { kind: "shell.launch", command: null }, construct(args) {
			const values = object(args);
			if (!values || values.dry_run || values.inspect || values.session_id != null || values.code != null) return undefined;
			const command = values.cmd ?? values.command;
			if (typeof command !== "string" || values.command != null && values.command !== command) return undefined;
			const field = schemaProperty(schema, values.cmd == null ? "command" : "cmd");
			if (field && !sourceString(field, "text")) return undefined;
			const shell = values.shell;
			return { kind: "shell.launch", command, ...(shell != null && { shell: typeof shell === "string" ? shell : null }) };
		} };
		case "write_stdin": return { family: "session", recordedAction: null, construct(args) {
			const values = object(args);
			return values && savedSession(values);
		} };
		case "exec": case "codemode": return { family: "program", recordedAction: "program", construct(args) {
			const values = object(args);
			const field = schemaProperty(schema, "code");
			if (field && !sourceString(field, "program")) return undefined;
			const source = typeof args === "string" ? args : values?.code;
			return typeof source === "string" && values?.cmd == null && values?.cell_id == null && values?.language == null
				? { kind: "program.javascript", source } : undefined;
		} };
		case "web_run": case "web.run": return matchCompoundWeb(undefined);
		case "read": return { family: "source", recordedAction: "read", construct(args) {
			const values = object(args);
			const field = schemaProperty(schema, "path");
			if (typeof values?.path !== "string" || (field && !possible(field, "string"))) return undefined;
			const position = (value: Json | undefined) => value == null ? undefined
				: typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
			const firstLine1 = position(values.offset), lineLimit = position(values.limit);
			return { kind: "source.lines", path: values.path, ...(firstLine1 !== undefined && { firstLine1 }), ...(lineLimit !== undefined && { lineLimit }) };
		} };
		case "ls": return { family: "search", recordedAction: "list", construct(args) {
			const root = object(args)?.path;
			return { kind: "search.list", ...(typeof root === "string" && { root }) };
		} };
		case "grep": case "rg": case "find": case "glob": {
			const files = name === "find" || name === "glob";
			return { family: files ? "search" : "search-text", recordedAction: "search", construct(args) {
				const values = object(args), query = values?.pattern ?? values?.query;
				if (typeof query !== "string") return undefined;
				const scope = typeof values?.path === "string" ? { root: values.path } : {};
				return files ? { kind: "search.files", query, scope, dialect: "glob" }
					: { kind: "search.text", query, scope, dialect: values?.literal === true ? "literal" : "auto",
						caseMode: values?.ignoreCase === true ? "insensitive" : "sensitive" };
			} };
		}
		case "view_image": case "view_media": return { family: "image", recordedAction: "view-image", construct(args) {
			const path = object(args)?.path;
			return typeof path === "string" ? { kind: "image.view", path } : undefined;
		} };
		case "web_search": case "fetch_content": {
			const fetch = name === "fetch_content";
			return { family: fetch ? "web-fetch" : "web", recordedAction: fetch ? "fetch" : "web-search", construct(args) {
				const values = object(args);
				const one = fetch ? values?.url : values?.query, many = fetch ? values?.urls : values?.queries;
				const targets = [one, ...(Array.isArray(many) ? many : [])].filter((item): item is string => typeof item === "string");
				if (!targets.length) return undefined;
				return fetch ? { kind: "web.fetch", targets: targets.length === 1 ? { kind: "single", url: targets[0]! } : { kind: "multiple", urls: targets } }
					: { kind: "web.search", input: targets.length === 1 ? { kind: "single", query: targets[0]! } : { kind: "multiple", queries: targets } };
			} };
		}
	}
}

function matchPatch(schema: Schema): RequestMatch | undefined {
	const selected = patchField(schema);
	if (!selected) return undefined;
	const [key, field] = selected;
	if (!required(schema, key)) return undefined;
	const format: "codex" | "unconfirmed" = hasPhrase(description(field), "codex", "*** begin patch", "apply_patch text")
		? "codex"
		: "unconfirmed";

	return {
		family: "patch", recordedAction: "patch",
		construct: (args) => {
			const text = patchInput(args, key);
			return text === undefined ? undefined : { kind: "change.patch", text, format };
		},
	};
}

function matchMitsupiEdit(schema: Schema): RequestMatch | undefined {
	const patch = schemaProperty(schema, "patch");
	const topPath = schemaProperty(schema, "path");
	const oldText = schemaProperty(schema, "oldText");
	const newText = schemaProperty(schema, "newText");
	const multi = replacementArraySchema(schema, "multi");
	if (!patch || !topPath || !oldText || !newText || !multi) return undefined;
	if (!hasType(patch, "string") || !hasType(topPath, "string") || !hasType(oldText, "string") || !hasType(newText, "string")) return undefined;
	if (!hasPhrase(description(patch), "codex-style", "codex-style apply_patch", "codex-style patch")) return undefined;
	const item = arrayItem(multi);
	if (!item || !schemaProperty(item, "path") || !required(item, "oldText") || !required(item, "newText")) return undefined;

	return {
		family: "replacement", recordedAction: "edit",
		construct: (args) => {
			const values = argsObject(args);
			if (!values) return undefined;
			const hasOld = hasInput(values, "oldText", oldText);
			const hasNew = hasInput(values, "newText", newText);
			const hasMulti = hasInput(values, "multi", multi);
			const hasPatch = hasInput(values, "patch", patch);
			if (hasPatch) {
				if (hasOld || hasNew || hasMulti) return undefined;
				const text = stringAt(values, "patch");
				return text === undefined ? undefined : { kind: "change.patch", text, format: "codex" };
			}

			const rootPath = stringAt(values, "path");
			const edits: (RequestedReplacement | undefined)[] = [];
			if (hasOld || hasNew) edits.push(replacementEdit(values, item, rootPath));
			const suppliedItem = Array.isArray(values.multi) ? object(multi.items) : undefined;
			if (hasMulti) for (const entry of replacementItems(values.multi)) {
				edits.push(replacementEdit(entry, item, rootPath, suppliedItem));
			}
			return replacementRequest(edits);
		},
	};
}

function sourceOptions(schema: Schema, keys: readonly string[]): boolean {
	if (!Array.isArray(schema.required) || schema.required.some(key => typeof key !== "string" || !schemaProperty(schema, key))) return false;
	return propertyEntries(schema).every(([key, field]) => keys.includes(key) || isDisplayIntent(key, field)
		|| (!required(schema, key) && defaultsMatch(schema, field, () => false)));
}

// A complete object can prove an option was unused. An omitted object cannot.
function fixedExecution(schema: Schema, source: Schema, executionKeys: readonly string[]): boolean {
	return !accepts(source, null) && Object.entries(schemaProperties(schema) ?? {}).every(([key, raw]) => {
		const field = object(raw);
		return raw === false || (!!field && executionKeys.includes(key)) || isDisplayIntent(key, field);
	});
}

function negative(value: Json | undefined): boolean {
	return typeof value === "number" && value < 0;
}

function allowsBashFallback(schema: Schema, field: Schema): boolean {
	const compatible = (value: Json) => typeof value === "string" && isBashCompatible(value) && accepts(field, value);
	return possible(field, "string", compatible) && defaultsMatch(schema, field, value => value === null || compatible(value));
}

function matchShellLaunch(schema: Schema, output: Schema | undefined, name?: string): RequestMatch | undefined {
	const command = byKeyAndType(schema, ["command", "cmd"], "string");
	if (!command || !required(schema, command) || !directObject(schema)) return undefined;
	const source = schemaProperty(schema, command);
	if (!sourceString(source, "text")) return undefined;

	const option = (kind: "string" | "boolean" | "number", ...keys: string[]) => {
		const matches = keys.filter(key => scalar(schemaProperty(schema, key), kind));
		return matches.length === 1 ? matches[0] : undefined;
	};
	const cwd = option("string", "workdir", "cwd"), shell = option("string", "shell");
	const login = option("boolean", "login"), pty = option("boolean", "tty", "pty");
	const wait = option("number", "yield_time_ms"), timeoutMs = option("number", "timeout_ms");
	const seconds = name === "bash" && command === "command" ? option("number", "timeout") : undefined;

	const captured = scalar(schemaProperty(output, "output"), "string") && scalar(schemaProperty(output, "truncated"), "boolean");
	if (!shell && !pty && !cwd && !wait && !captured && name !== "bash" && name !== "exec_command") return undefined;

	const interpreterField = schemaProperty(schema, "shell");
	const launchKeys = [command, cwd, interpreterField ? "shell" : undefined, login, pty, wait, timeoutMs, seconds,
		option("number", "max_output_tokens"), option("number", "max_output_bytes"),
		option("number", "cols"), option("number", "rows"), option("string", "on_exit")]
		.filter(key => key !== undefined);
	const inspectionFlags = ["dry_run", "inspect"].flatMap(key => {
		const field = schemaProperty(schema, key);
		if (!scalar(field, "boolean")) return [];
		const inactiveByDefault = defaultsMatch(schema, field, value => value === false && accepts(field, value));
		return [{ key, inactiveByDefault }];
	});
	const inputKeys = [...launchKeys, ...inspectionFlags.map(flag => flag.key)];
	if (!sourceOptions(schema, inputKeys)) return undefined;

	const timeoutKey = seconds && timeoutMs ? undefined : timeoutMs ?? seconds;
	const suppressBash = interpreterField && (!shell || !allowsBashFallback(schema, interpreterField));

	const fixed = fixedExecution(schema, source, launchKeys);
	return {
		family: "shell",
		recordedAction: fixed ? { kind: "shell.launch", command: null } : null,
		construct: args => {
			const values = argsObject(args);
			if (!values) return undefined;
			const line = stringAt(values, command);
			if (line === undefined || !accepts(source, line)) return undefined;
			const runsCommand = inspectionFlags.every(({ key, inactiveByDefault }) => {
				const flag = values[key];
				return flag === undefined ? !required(schema, key) && inactiveByDefault
					: flag === false && accepts(schemaProperty(schema, key)!, flag);
			});
			if (!runsCommand) return undefined;

			if (values[command === "cmd" ? "command" : "cmd"] != null || values.code != null
				|| !fixed && values.session_id != null || values.dry_run === true || values.inspect === true) return undefined;

			const option = (key: string | undefined) => {
				if (!key) return undefined;
				const value = values[key];
				return value !== undefined && !negative(value) && accepts(schemaProperty(schema, key)!, value) ? value : undefined;
			};
			const directory = option(cwd), interpreter = option(shell);
			const loginShell = option(login), terminal = option(pty);
			const timeout = option(timeoutKey), waitMs = option(wait);
			const processTimeoutMs = typeof timeout === "number" ? seconds ? timeout * 1000 : timeout : undefined;

			return {
				kind: "shell.launch", command: line,
				...(typeof directory === "string" ? { cwd: directory } : {}),
				...(typeof interpreter === "string" ? { shell: interpreter } : suppressBash || values.shell != null ? { shell: null } : {}),
				...(typeof loginShell === "boolean" ? { login: loginShell } : {}),
				...(typeof terminal === "boolean" ? { pty: terminal } : {}),
				...(processTimeoutMs !== undefined && Number.isFinite(processTimeoutMs) ? { processTimeoutMs } : {}),
				...(typeof waitMs === "number" ? { wait: { milliseconds: waitMs } } : {}),
			};
		},
	};
}

function programName(name: string | undefined): boolean {
	return name === "codemode" || name === "exec";
}

function matchProgram(schema: Schema, name?: string): RequestMatch | undefined {
	const code = schemaProperty(schema, "code");
	if (!required(schema, "code") || !directObject(schema) || !sourceString(code, "program")) return undefined;
	const keys = ["code", "strings", "resultFormat"];
	if (!sourceOptions(schema, keys)) return undefined;

	const strings = schemaProperty(schema, "strings");
	const bindingSchema = object(schemaBranch(strings, "object")?.additionalProperties);
	const resultFormat = schemaProperty(schema, "resultFormat");
	if (strings && !scalar(bindingSchema, "string")) return undefined;
	if (resultFormat && !scalar(resultFormat, "string")) return undefined;

	const format = enumValues(resultFormat) ?? enumValues(schemaBranch(resultFormat, "string"));
	const typed = bindingSchema && format?.includes("json") && format.includes("text");
	const media = stringFacet(code, "contentMediaType");
	const isTypeScript = media === "text/typescript" || media === "application/typescript" || (media === undefined && typed);
	const isJavaScript = media === "text/javascript" || media === "application/javascript" || (media === undefined && !typed && programName(name));
	if (!isJavaScript && !isTypeScript) return undefined;
	if (strings && !isTypeScript) return undefined;

	return {
		family: "program", recordedAction: fixedExecution(schema, code, keys) ? "program" : null,
		construct: (args) => {
			const values = argsObject(args);
			const source = values && stringAt(values, "code");
			if (!values || source === undefined || values.cmd != null || values.command != null || values.cell_id != null
				|| values.language != null || values.dry_run === true || values.inspect === true) return undefined;
			if (isJavaScript) return { kind: "program.javascript", source };

			const bindings = object(values.strings);
			if (!bindings || !bindingSchema) return { kind: "program.typescript", source };
			const entries = Object.entries(bindings);
			const valid = entries.filter((entry): entry is [string, string] => typeof entry[1] === "string" && accepts(bindingSchema, entry[1]));
			return { kind: "program.typescript", source,
				...((valid.length || !entries.length) && { strings: Object.fromEntries(valid) }) };
		},
	};
}

function matchFreeform(declaration: EffectiveDeclaration, name?: string): RequestMatch | undefined {
	if (declaration.input.kind !== "freeform" || !programName(name)) return undefined;
	const grammar = declaration.input.grammar;
	if (!grammar || grammar.syntax.toLowerCase() !== "lark") return undefined;
	const definition = grammar.definition;
	if (!hasPhrase(definition, "options_source") || !hasPhrase(definition, "plain_source")
		|| !hasPhrase(definition, "source") || !hasPhrase(definition, "@options", "options_line")) return undefined;
	return {
		family: "program", recordedAction: "program",
		construct: (args) => typeof args === "string" ? { kind: "program.javascript", source: args } : undefined,
	};
}

function matchSourceByDescription(schema: Schema): RequestMatch | undefined {
	const path = selectRole(schema, "path", (_key, property) => hasType(property, "string")
		&& hasPhrase(description(property), "path to the source", "source file", "source code file"), ["path"]);
	if (!path) return undefined;
	const symbol = selectRole(schema, "symbol", (key, property) => hasType(property, "string")
		&& hasPhrase(description(property), "symbol name", "exact symbol name"), ["symbol"]);
	const symbolKind = selectRole(schema, "symbolKind", (_key, property) => hasType(property, "string")
		&& hasPhrase(description(property), "kind filter", "filter by kind"), ["kind"]);
	const line = selectRole(schema, "line", (key, property) => hasType(property, "number")
		&& hasPhrase(description(property), "1-based line number", "line number inside"), ["line"]);
	const maxLines = selectRole(schema, "maxLines", (key, property) => hasType(property, "number")
		&& hasPhrase(description(property), "maximum lines", "maximum body size"), ["maxLines"]);
	if (symbol && !line && required(schema, path) && required(schema, symbol)) {
		return {
			family: "source", recordedAction: "read", pathField: path,
			construct: (args) => {
				const values = argsObject(args);
				const target = values && stringAt(values, path);
				const name = values && stringAt(values, symbol);
				const kindFilter = values && symbolKind ? stringAt(values, symbolKind) : undefined;
				return target === undefined || name === undefined ? undefined : { kind: "source.symbol", path: target, symbol: name,
					...(kindFilter === undefined ? {} : { kindFilter }) };
			},
		};
	}
	if (line && maxLines && required(schema, path) && required(schema, line)) {
		return {
			family: "source", recordedAction: "read", pathField: path,
			construct: (args) => {
				const values = argsObject(args);
				const target = values && stringAt(values, path);
				const line1 = values && numberAt(values, line);
				const maximum = values && numberAt(values, maxLines);
				return target === undefined || line1 === undefined ? undefined : {
					kind: "source.enclosing", path: target, line1,
					...(maximum === undefined ? {} : { maxLines: maximum }),
				};
			},
		};
	}
	return undefined;
}

function matchSearch(schema: Schema): RequestMatch | undefined {
	const pattern = selectRole(schema, "query", (_key, property) => hasType(property, "string")
		&& hasPhrase(description(property), "search pattern", "pattern to search", "fuzzy filename search", "glob pattern"), ["pattern"]);
	const patternProperty = pattern ? schemaProperty(schema, pattern) : undefined;
	const pathProperty = uniqueProperty(schema, (_key, property) => hasType(property, "string")
		&& hasPhrase(description(property), "path constraint", "full repo-relative path", "directory or file to search", "directory to search", "directory to list"));
	const fff = Boolean(patternProperty && hasPhrase(description(patternProperty), "fuzzy filename search"));
	const globPattern = Boolean(patternProperty && !fff && hasPhrase(description(patternProperty), "glob pattern"));
	const grepPattern = Boolean(patternProperty && hasPhrase(description(patternProperty), "search pattern", "pattern to search"));
	const excludeKey = selectRole(schema, "exclude", (key, property) => hasType(property, "string") || hasType(property, "array")
		? hasPhrase(description(property), "exclude paths", "exclude")
		: false, ["exclude"]);
	const excludeSchema = excludeKey ? schemaProperty(schema, excludeKey) : undefined;
	function addExclusions(scope: SearchScope, values: Args): boolean {
		if (!excludeKey || !hasInput(values, excludeKey, excludeSchema)) return true;
		const raw = values[excludeKey];
		if (typeof raw === "string" && hasType(excludeSchema, "string")) Object.assign(scope, { exclude: { kind: "text", text: raw } });
		else if (Array.isArray(raw) && hasType(excludeSchema, "array") && raw.every(entry => typeof entry === "string")) {
			Object.assign(scope, { exclude: { kind: "list", entries: raw } });
		} else return false;
		return true;
	}

	const pathExpression = pathProperty && hasPhrase(description(pathProperty[1]), "path constraint", "full repo-relative path") ? pathProperty[0] : undefined;
	const rootPath = pathProperty && hasPhrase(description(pathProperty[1]), "directory or file to search", "directory to search") ? pathProperty[0] : undefined;

	if (pattern && fff && pathExpression) {
		const limit = byKeyAndType(schema, ["limit"], "number");
		const cursor = byKeyAndType(schema, ["cursor"], "string");
		return {
			family: "search", recordedAction: "search",
			construct: (args) => {
				const values = argsObject(args);
				const query = values && stringAt(values, pattern);
				if (!values || query === undefined) return undefined;
				const scope: SearchScope = {};
				const pathValue = stringAt(values, pathExpression);
				if (pathValue !== undefined) Object.assign(scope, { pathExpression: pathValue });
				if (!addExclusions(scope, values)) return undefined;
				return {
					kind: "search.files",
					query,
					dialect: "fuzzy-glob",
					scope,
					...(limit && numberAt(values, limit) !== undefined ? { limit: numberAt(values, limit)! } : {}),
					...(cursor && stringAt(values, cursor) !== undefined ? { cursor: stringAt(values, cursor)! } : {}),
				};
			},
		};
	}
	if (pattern && globPattern && rootPath && !schemaProperty(schema, "literal")) {
		const fields = { query: pattern, root: rootPath };
		const limit = byKeyAndType(schema, ["limit"], "number");
		return {
			family: "search", recordedAction: "search",
			construct: (args) => {
				const values = argsObject(args);
				const query = values && stringAt(values, pattern);
				if (!values || query === undefined) return undefined;
				const root = stringAt(values, rootPath);
				const max = limit ? numberAt(values, limit) : undefined;
				return {
					kind: "search.files", query, dialect: "glob",
					scope: { ...(root === undefined ? {} : { root }) },
					...(max === undefined ? {} : { limit: max }),
				};
			},
		};
	}
	if (pattern && grepPattern) {
		const pathRole = pathExpression ? "pathExpression" : rootPath ? "root" : undefined;
		const literalKey = byKeyAndType(schema, ["literal"], "boolean");
		const ignoreKey = byKeyAndType(schema, ["ignoreCase"], "boolean");
		const smartCaseKey = byKeyAndType(schema, ["caseSensitive"], "boolean");
		const caseModeSchema = schemaProperty(schema, "caseMode");
		const caseModeValues = enumValues(caseModeSchema);
		const recognizedCaseModes = ["sensitive", "insensitive", "smart"];
		const caseModeKey = caseModeSchema && hasType(caseModeSchema, "string")
			&& caseModeValues?.length && caseModeValues.every((value) => typeof value === "string" && recognizedCaseModes.includes(value))
			? "caseMode"
			: undefined;
		const caseModeConflict = (caseModeSchema && !caseModeKey) || (ignoreKey && smartCaseKey)
			|| (caseModeKey && (ignoreKey || smartCaseKey));
		const context = byKeyAndType(schema, ["context"], "number");
		const limit = byKeyAndType(schema, ["limit"], "number");
		const cursor = byKeyAndType(schema, ["cursor"], "string");
		const includeGlob = byKeyAndType(schema, ["glob"], "string");
		const hasSearchDialect = Boolean(literalKey || smartCaseKey || ignoreKey || caseModeKey);
		if (!caseModeConflict && hasSearchDialect && (rootPath || pathExpression)) {
			return {
				family: "search-text", recordedAction: "search",
				construct: (args) => {
					const values = argsObject(args);
					const query = values && stringAt(values, pattern);
					if (!values || query === undefined) return undefined;
					let dialect: "regex" | "literal" | "auto" = "auto";
					let caseMode: "sensitive" | "insensitive" | "smart" = "smart";
					if (literalKey) dialect = booleanAt(values, literalKey) === true ? "literal" : "regex";
					if (caseModeKey) {
						const declaredDefault = caseModeSchema?.default;
						const mode = stringAt(values, caseModeKey) ?? (typeof declaredDefault === "string" ? declaredDefault : undefined);
						if (mode === "sensitive" || mode === "insensitive" || mode === "smart") caseMode = mode;
						else return undefined;
					}
					if (ignoreKey) caseMode = booleanAt(values, ignoreKey) === true ? "insensitive" : "sensitive";
					if (smartCaseKey) caseMode = booleanAt(values, smartCaseKey) === true ? "sensitive" : "smart";
					const scope: SearchScope = {};
					if (pathRole === "root" && rootPath && stringAt(values, rootPath) !== undefined) Object.assign(scope, { root: stringAt(values, rootPath) });
					if (pathRole === "pathExpression" && pathExpression && stringAt(values, pathExpression) !== undefined) Object.assign(scope, { pathExpression: stringAt(values, pathExpression) });
					if (includeGlob && stringAt(values, includeGlob) !== undefined) Object.assign(scope, { includeGlob: stringAt(values, includeGlob) });
					if (!addExclusions(scope, values)) return undefined;
					return {
						kind: "search.text", query, dialect, caseMode, scope,
						...(context && numberAt(values, context) !== undefined ? { contextLines: numberAt(values, context)! } : {}),
						...(limit && numberAt(values, limit) !== undefined ? { limit: numberAt(values, limit)! } : {}),
						...(cursor && stringAt(values, cursor) !== undefined ? { cursor: stringAt(values, cursor)! } : {}),
					};
				},
			};
		}
	}

	const patternsKey = selectRole(schema, "patterns", (_key, property) => hasType(arrayItem(property), "string")
		&& hasPhrase(description(property), "literal patterns", "patterns (or)"), ["patterns"]);
	if (patternsKey) {
		const patternsSchema = schemaProperty(schema, patternsKey)!;
		const constraints = schemaProperty(schema, "constraints");
		if (!constraints || !hasType(constraints, "string")) return undefined;
		const context = byKeyAndType(schema, ["context"], "number");
		const limit = byKeyAndType(schema, ["limit"], "number");
		const cursor = byKeyAndType(schema, ["cursor"], "string");
		return {
			family: "search", recordedAction: "search",
			construct: (args) => {
				const values = argsObject(args);
				if (!values) return undefined;
				const patterns = declaredArray(values, patternsKey, patternsSchema, (value) => typeof value === "string");
				if (!patterns || !required(schema, patternsKey)) return undefined;
				const scope: SearchScope = {};
				if (stringAt(values, "constraints") !== undefined) Object.assign(scope, { pathExpression: stringAt(values, "constraints") });
				return {
					kind: "search.literal-any", patterns, scope,
						...(context && numberAt(values, context) !== undefined ? { contextLines: numberAt(values, context)! } : {}),
						...(limit && numberAt(values, limit) !== undefined ? { limit: numberAt(values, limit)! } : {}),
						...(cursor && stringAt(values, cursor) !== undefined ? { cursor: stringAt(values, cursor)! } : {}),
				};
			},
		};
	}

	const listPath = selectRole(schema, "root", (_key, property) => hasType(property, "string")
		&& hasPhrase(description(property), "directory to search", "directory to list"), ["path"]);
	if (listPath && !pattern && !propertyByKey(schema, "glob", "string")) {
		const limit = byKeyAndType(schema, ["limit"], "number");
		return {
			family: "search", recordedAction: "list",
			construct: (args) => {
				const values = argsObject(args);
				if (!values) return undefined;
				const max = limit ? numberAt(values, limit) : undefined;
				return {
					kind: "search.list",
					...(stringAt(values, listPath) === undefined ? {} : { root: stringAt(values, listPath)! }),
					...(max === undefined ? {} : { limit: max }),
				};
			},
		};
	}

	const symbolQuery = selectRole(schema, "query", (key, property) => key === "query" && hasType(property, "string")
		&& hasPhrase(description(property), "identifier-ish query", "symbol search query"), ["query"]);
	const lang = selectRole(schema, "language", (key, property) => hasType(property, "string")
		&& (key === "lang" || hasPhrase(description(property), "restrict hits to one language")), ["lang"]);
	const paths = schemaProperty(schema, "paths");
	if (symbolQuery && lang && paths && hasType(paths, "array") && hasType(arrayItem(paths), "string")) {
		const limit = byKeyAndType(schema, ["limit"], "number");
		return {
			family: "search", recordedAction: "search",
			construct: (args) => {
				const values = argsObject(args);
				const query = values && stringAt(values, symbolQuery);
				if (!values || query === undefined) return undefined;
				let pathValues: readonly string[] | undefined;
				if (hasInput(values, "paths", paths)) {
					pathValues = declaredArray(values, "paths", paths, (value) => typeof value === "string");
					if (!pathValues) return undefined;
				}
				const languageValue = stringAt(values, lang);
				const maximum = limit ? numberAt(values, limit) : undefined;
				return {
					kind: "search.symbols", query,
					...(pathValues === undefined ? {} : { paths: pathValues }),
					...(languageValue === undefined ? {} : { language: languageValue }),
					...(maximum === undefined ? {} : { limit: maximum }),
				};
			},
		};
	}
	return undefined;
}

function modeFlag(schema: Schema, values: Args, key: string): boolean | null {
	const field = schemaProperty(schema, key);
	const raw = values[key];
	if (!field) return raw === undefined ? false : null;
	if (!scalar(field, "boolean")) return null;
	if (raw === undefined || raw === null) {
		const inactiveNull = key !== "apply" && hasType(field, "null") && accepts(field, null);
		if (required(schema, key) || (raw === null && !inactiveNull)) return null;
		return defaultsMatch(schema, field, value => value === false || (inactiveNull && value === null)) ? false : null;
	}

	const value = raw === "true" || raw === 1 ? true : raw === "false" || raw === 0 ? false : raw;
	return typeof value === "boolean" && accepts(field, value) ? value : null;
}

function applyIntent(schema: Schema, values: Args): ApplyIntent {
	if (!schemaProperty(schema, "apply")) return null;
	const apply = modeFlag(schema, values, "apply");
	return apply === null ? null : apply ? "apply" : "preview";
}

function matchAst(schema: Schema): RequestMatch | undefined {
	const language = selectRole(schema, "language", (key, property) => key === "lang" && hasType(property, "string")
		&& enumValues(property) !== undefined, ["lang"]);
	if (!language) return undefined;
	const pattern = propertyByKey(schema, "pattern", "string") ? "pattern" : undefined;
	const dump = byKeyAndType(schema, ["dump"], "boolean");
	const validate = byKeyAndType(schema, ["validateOnly"], "boolean");
	const pathsSchema = schemaProperty(schema, "paths");
	const pathsCan = hasType(arrayItem(pathsSchema), "string");
	if (pathsCan && hasPhrase(description(pathsSchema), "to outline")) {
		return {
			family: "code", recordedAction: "outline",
			construct: (args) => {
				const values = argsObject(args);
				if (!values) return undefined;
				const valuesArray = declaredArray(values, "paths", pathsSchema, (value) => typeof value === "string");
				if (!valuesArray) return undefined;
				return {
					kind: "code.outline",
					paths: valuesArray,
					...(stringAt(values, language) === undefined ? {} : { language: stringAt(values, language)! }),
				};
			},
		};
	}
	const rewrite = schemaProperty(schema, "rewrite");
	if (pattern && rewrite && hasType(rewrite, "string") && hasPhrase(description(schemaProperty(schema, pattern)), "ast pattern")) {
		const constraints = astConstraintsFromInput(schema);
		return {
			family: "code", recordedAction: "rewrite",
			construct: (args) => {
				const values = argsObject(args);
				const lang = values && stringAt(values, language);
				const codePattern = values && stringAt(values, pattern);
				const replacement = values && stringAt(values, "rewrite");
				if (!values || lang === undefined || codePattern === undefined || replacement === undefined) return undefined;
				const projectedConstraints = constraints(values);
				if (!projectedConstraints) return undefined;
				let projectedPaths: readonly string[] | undefined;
				if (pathsSchema && hasInput(values, "paths", pathsSchema)) {
					if (!pathsCan) return undefined;
					projectedPaths = declaredArray(values, "paths", pathsSchema, (value) => typeof value === "string");
					if (!projectedPaths) return undefined;
				}
				return {
					kind: "change.structural",
					language: lang, pattern: codePattern, rewrite: replacement,
					...(projectedPaths === undefined ? {} : { paths: projectedPaths }),
					constraints: projectedConstraints,
					intent: applyIntent(schema, values),
				};
			},
		};
	}
	if (pattern && (dump || validate)) {
		const selectorKey = byKeyAndType(schema, ["selector"], "string");
		const ruleKey = byKeyAndType(schema, ["rule"], "string");
		const nodeKind = byKeyAndType(schema, ["nodeKind"], "string");
		const insideKind = byKeyAndType(schema, ["insideKind"], "string");
		const hasKind = byKeyAndType(schema, ["hasKind"], "string");
		const hasDescendantKind = byKeyAndType(schema, ["hasDescendantKind"], "string");
		const follows = byKeyAndType(schema, ["follows"], "string");
		const precedes = byKeyAndType(schema, ["precedes"], "string");
		const skip = byKeyAndType(schema, ["skip"], "number");
		const maxMatches = byKeyAndType(schema, ["maxMatches"], "number");
		return {
			family: "code", recordedAction: null,
			construct: (args) => {
				const values = argsObject(args);
				if (!values) return undefined;
				const codePattern = stringAt(values, pattern);
				const isDump = modeFlag(schema, values, "dump");
				const isValidation = modeFlag(schema, values, "validateOnly");
				if (isDump === null || isValidation === null || (isDump && isValidation)) return undefined;
				if (isDump) {
					const languageValue = stringAt(values, language);
					return codePattern === undefined || languageValue === undefined ? undefined : {
						kind: "code.ast-dump", language: languageValue, source: codePattern,
					};
				}
				const selector = makeAstSelector(values, { pattern, selectorKey, ruleKey, nodeKind, insideKind, hasKind, hasDescendantKind, follows, precedes });
				if (!selector || !stringAt(values, language)) return undefined;
				if (isValidation) return { kind: "code.ast-validate", language: stringAt(values, language)!, selector };
				let projectedPaths: readonly string[] | undefined;
				if (pathsSchema && hasInput(values, "paths", pathsSchema)) {
					if (!pathsCan) return undefined;
					projectedPaths = declaredArray(values, "paths", pathsSchema, (value) => typeof value === "string");
					if (!projectedPaths) return undefined;
				}
				return {
					kind: "search.ast", language: stringAt(values, language)!, selector,
					...(projectedPaths === undefined ? {} : { paths: projectedPaths }),
					...(skip && numberAt(values, skip) !== undefined ? { skip: numberAt(values, skip)! } : {}),
					...(maxMatches && numberAt(values, maxMatches) !== undefined ? { maxMatches: numberAt(values, maxMatches)! } : {}),
				};
			},
		};
	}
	return undefined;
}

function astConstraintsFromInput(schema: Schema): (args: Args) => AstConstraints | undefined {
	const fields = {
		nodeKind: byKeyAndType(schema, ["nodeKind"], "string"),
		insideKind: byKeyAndType(schema, ["insideKind"], "string"),
		hasKind: byKeyAndType(schema, ["hasKind"], "string"),
		hasDescendantKind: byKeyAndType(schema, ["hasDescendantKind"], "string"),
		follows: byKeyAndType(schema, ["follows"], "string"),
		precedes: byKeyAndType(schema, ["precedes"], "string"),
	};
	return args => {
		const constraints: Record<string, unknown> = {};
		copyString(constraints, args, fields, "nodeKind");
		copyString(constraints, args, fields, "insideKind");
		const child = stringAt(args, fields.hasKind ?? "");
		const descendant = stringAt(args, fields.hasDescendantKind ?? "");
		if (child !== undefined && descendant !== undefined) return undefined;
		if (child !== undefined) constraints.contains = { relation: "child", kind: child };
		else if (descendant !== undefined) constraints.contains = { relation: "descendant", kind: descendant };
		copyString(constraints, args, fields, "follows");
		copyString(constraints, args, fields, "precedes");
		return constraints as AstConstraints;
	};
}

function makeAstSelector(
	args: Args,
	fields: Readonly<Record<string, string | undefined>>,
): AstSelector | undefined {
	const pattern = stringAt(args, fields.pattern ?? "");
	const rule = stringAt(args, fields.ruleKey ?? "");
	const selector = stringAt(args, fields.selectorKey ?? "");
	const nodeKind = stringAt(args, fields.nodeKind ?? "");
	const insideKind = stringAt(args, fields.insideKind ?? "");
	const hasKind = stringAt(args, fields.hasKind ?? "");
	const hasDescendantKind = stringAt(args, fields.hasDescendantKind ?? "");
	const follows = stringAt(args, fields.follows ?? "");
	const precedes = stringAt(args, fields.precedes ?? "");
	const hasStructural = [nodeKind, insideKind, hasKind, hasDescendantKind, follows, precedes].some((value) => value !== undefined);
	const hasPattern = pattern !== undefined || selector !== undefined;
	if (rule !== undefined && (hasStructural || hasPattern)) return undefined;
	if (rule !== undefined) return { kind: "rule", rule };
	if (hasKind !== undefined && hasDescendantKind !== undefined) return undefined;
	if (hasStructural) {
		const constraints: Record<string, unknown> = {};
		if (nodeKind !== undefined) constraints.nodeKind = nodeKind;
		if (insideKind !== undefined) constraints.insideKind = insideKind;
		if (hasKind !== undefined) constraints.contains = { relation: "child", kind: hasKind };
		if (hasDescendantKind !== undefined) constraints.contains = { relation: "descendant", kind: hasDescendantKind };
		if (follows !== undefined) constraints.follows = follows;
		if (precedes !== undefined) constraints.precedes = precedes;
		if (pattern !== undefined && selector !== undefined) return undefined;
		return { kind: "structural", constraints: constraints as AstConstraints, ...(pattern === undefined ? {} : { pattern }) };
	}
	if (pattern === undefined) return undefined;
	return { kind: "pattern", pattern, ...(selector === undefined ? {} : { selector }) };
}

function matchDiagnostics(schema: Schema): RequestMatch | undefined {
	const source = schemaProperty(schema, "source");
	const scope = schemaProperty(schema, "scope");
	const mode = schemaProperty(schema, "mode");
	if (!source || !scope || !mode) return undefined;
	const sourceValues = enumValues(source);
	const scopeValues = enumValues(scope);
	const modeValues = enumValues(mode);
	if (!sourceValues?.includes("session") || !sourceValues.includes("lsp")
		|| !scopeValues?.includes("paths") || !scopeValues.includes("workspace")
		|| !modeValues?.includes("delta") || !modeValues.includes("all") || !modeValues.includes("full")) return undefined;
	const path = byKeyAndType(schema, ["path"], "string");
	const pathsSchema = schemaProperty(schema, "paths");
	return {
		family: "code", recordedAction: "diagnostics",
		construct: (args) => {
			const values = argsObject(args);
			if (!values) return undefined;
			let paths: readonly string[] | undefined;
			if (pathsSchema && hasInput(values, "paths", pathsSchema)) {
				paths = declaredArray(values, "paths", pathsSchema, (value) => typeof value === "string");
				if (!paths) return undefined;
			}
			const sourceValue = stringAt(values, "source");
			const scopeValue = stringAt(values, "scope");
			const modeValue = stringAt(values, "mode");
			if (sourceValue && !["session", "lsp"].includes(sourceValue)) return undefined;
			if (scopeValue && !["paths", "workspace"].includes(scopeValue)) return undefined;
			if (modeValue && !["delta", "all", "full"].includes(modeValue)) return undefined;
			return {
				kind: "code.diagnostics",
				...(sourceValue === undefined ? {} : { source: sourceValue as "session" | "lsp" }),
				...(scopeValue === undefined ? {} : { scope: scopeValue as "paths" | "workspace" }),
				...(modeValue === undefined ? {} : { mode: modeValue as "delta" | "all" | "full" }),
					...(path && stringAt(values, path) !== undefined ? { path: stringAt(values, path)! } : {}),
				...(paths === undefined ? {} : { paths }),
			};
		},
	};
}

function matchCodeReports(schema: Schema): RequestMatch | undefined {
	const path = selectRole(schema, "path", (_key, property) => hasType(property, "string")
		&& hasPhrase(description(property), "source file", "source file, e.g."), ["path"]);
	const maxRefs = selectRole(schema, "maxRefs", (_key, property) => hasType(property, "number")
		&& hasPhrase(description(property), "who-uses-this entries"), ["maxRefsPerSymbol"]);
	if (path && maxRefs && required(schema, path)) {
		return {
			family: "code", recordedAction: "inspect",
			construct: (args) => {
				const values = argsObject(args);
				const target = values && stringAt(values, path);
				return target === undefined ? undefined : { kind: "code.module-report", path: target };
			},
		};
	}

	const limit = schemaProperty(schema, "limit");
	const focus = schemaProperty(schema, "focus");
	if (limit && focus && hasType(limit, "number")
		&& hasPhrase(description(limit), "scales every ranked section")
		&& hasPhrase(description(focus), "task hint used only to rank", "task hint used only to re-rank")) {
		return { family: "code", recordedAction: "project", construct: (args) => argsObject(args) ? { kind: "code.project-report" } : undefined };
	}
	return undefined;
}

function matchLsp(schema: Schema): RequestMatch | undefined {
	const operationSchema = schemaProperty(schema, "operation");
	if (!operationSchema || !hasType(operationSchema, "string") || !hasPhrase(description(operationSchema), "lsp operation")) return undefined;
	const pathKey = byKeyAndType(schema, ["path"], "string");
	const lineKey = byKeyAndType(schema, ["line"], "number");
	const characterKey = byKeyAndType(schema, ["character"], "number");
	const symbolKey = byKeyAndType(schema, ["symbol"], "string");
	const endLine = byKeyAndType(schema, ["endLine"], "number");
	const endCharacter = byKeyAndType(schema, ["endCharacter"], "number");
	const newName = byKeyAndType(schema, ["newName"], "string");
	const newPath = byKeyAndType(schema, ["newFilePath"], "string");
	const query = byKeyAndType(schema, ["query"], "string");
	const command = byKeyAndType(schema, ["command"], "string");
	const commandArgs = schemaProperty(schema, "commandArguments");
	const callItem = schemaProperty(schema, "callHierarchyItem");
	const fieldKeys = { pathKey, lineKey, characterKey, symbolKey, endLine, endCharacter, newName, newPath, query, command };

	return {
		family: "code", recordedAction: null,
		construct: (args) => {
			const values = argsObject(args);
			const operation = values && stringAt(values, "operation");
			if (!values || operation === undefined) return undefined;
			const intent = applyIntent(schema, values);
			if (operation === "documentSymbol") {
				const path = pathKey ? stringAt(values, pathKey) : undefined;
				return path === undefined ? undefined : { kind: "code.document-symbols", path };
			}
			if (operation === "findSymbol" || operation === "workspaceSymbol") {
				const text = query ? stringAt(values, query) : undefined;
				const path = pathKey ? stringAt(values, pathKey) : undefined;
				return text === undefined ? undefined : { kind: "code.symbol-query", operation, query: text, ...(path === undefined ? {} : { path }) };
			}
			if (operation === "codeAction") {
				const target = positionFrom(values, fieldKeys);
				return target ? { kind: "code.actions", target } : undefined;
			}
			if (operation === "prepareCallHierarchy") {
				const target = positionFrom(values, fieldKeys);
				return target ? { kind: "code.hierarchy", operation, target } : undefined;
			}
			if (operation === "incomingCalls" || operation === "outgoingCalls") {
				const item = callItem ? object(values.callHierarchyItem) : undefined;
				return item && isJson(item) ? { kind: "code.hierarchy", operation, target: { kind: "provided-item", item } } : undefined;
			}
			if (operation === "workspaceDiagnostics") {
				const path = pathKey ? stringAt(values, pathKey) : undefined;
				return { kind: "code.workspace-diagnostics", ...(path === undefined ? {} : { path }) };
			}
			if (operation === "capabilities") {
				const path = pathKey ? stringAt(values, pathKey) : undefined;
				return { kind: "code.capabilities", ...(path === undefined ? {} : { path }) };
			}
			if (operation === "executeCommand") {
				const commandValue = command ? stringAt(values, command) : undefined;
				if (commandValue === undefined) return undefined;
				let argumentsValue: readonly Json[] | undefined;
				if (commandArgs && hasInput(values, "commandArguments", commandArgs)) {
					argumentsValue = declaredArray(values, "commandArguments", commandArgs, (value): value is Json => isJson(value));
					if (!argumentsValue) return undefined;
				}
				return { kind: "code.command", command: commandValue, ...(argumentsValue === undefined ? {} : { arguments: argumentsValue }), intent };
			}
			if (operation === "rename") {
				const target = positionFrom(values, fieldKeys);
				const name = newName ? stringAt(values, newName) : undefined;
				return target && name !== undefined ? { kind: "change.rename-symbol", target, newName: name, intent } : undefined;
			}
			if (operation === "rename_file") {
				const path = pathKey ? stringAt(values, pathKey) : undefined;
				const destination = newPath ? stringAt(values, newPath) : undefined;
				return path !== undefined && destination !== undefined ? { kind: "change.rename-file", path, newPath: destination, intent } : undefined;
			}
			if (["definition", "typeDefinition", "declaration", "references", "hover", "signatureHelp", "implementation"].includes(operation)) {
				const target = positionFrom(values, fieldKeys);
				return target ? { kind: "code.navigation", operation: operation as Extract<CodeRequest, { kind: "code.navigation" }>['operation'], target } : undefined;
			}
			return undefined;
		},
	};
}

function positionFrom(
	args: Args,
	fields: Readonly<Record<string, string | undefined>>,
): PositionRequest | undefined {
	const path = stringAt(args, fields.pathKey ?? "");
	if (path === undefined) return undefined;
	const rawLine = fields.lineKey ? numberAt(args, fields.lineKey) : undefined;
	if (rawLine === undefined) return undefined;
	const line1 = rawLine;
	const character = fields.characterKey ? numberAt(args, fields.characterKey) : undefined;
	const symbol = fields.symbolKey ? stringAt(args, fields.symbolKey) : undefined;
	const anchor = character !== undefined && character > 0
		? { kind: "character" as const, character1: character }
		: symbol !== undefined
			? { kind: "symbol-on-line" as const, symbol }
			: { kind: "line-start" as const };
	const endLine = fields.endLine ? numberAt(args, fields.endLine) : undefined;
	const endCharacter = fields.endCharacter ? numberAt(args, fields.endCharacter) : undefined;
	const end = endLine === undefined && endCharacter === undefined ? undefined : {
		...(endLine === undefined ? {} : { line1: endLine }),
		...(endCharacter === undefined ? {} : { character1: endCharacter }),
	};
	return { path, line1, anchor, ...(end === undefined ? {} : { end }) };
}

function matchWeb(schema: Schema): RequestMatch | undefined {
	const compound = matchCompoundWeb(schema);
	if (compound) return compound;

	const responseId = schemaProperty(schema, "responseId");
	if (responseId && hasType(responseId, "string") && required(schema, "responseId")) {
		const findText = schemaProperty(schema, "findText");
		const findMode = schemaProperty(schema, "findMode");
		const offset = byKeyAndType(schema, ["offset"], "number");
		const limit = byKeyAndType(schema, ["limit"], "number");
		if (findText || findMode || offset || limit) {
			const querySelector = schemaProperty(schema, "query");
			const urlSelector = schemaProperty(schema, "url");
			const queryIndex = byKeyAndType(schema, ["queryIndex"], "number");
			const urlIndex = byKeyAndType(schema, ["urlIndex"], "number");
			return {
				family: "web", recordedAction: "stored",
				construct: (args) => {
					const values = argsObject(args);
					const id = values && stringAt(values, "responseId");
					if (!values || id === undefined) return undefined;
					const selectors: { query?: import("../presentation.ts").StoredSelection; url?: import("../presentation.ts").StoredSelection } = {};
					const queryValue = querySelector ? stringAt(values, "query") : undefined;
					const qIndex = queryIndex ? numberAt(values, queryIndex) : undefined;
					const urlValue = urlSelector ? stringAt(values, "url") : undefined;
					const uIndex = urlIndex ? numberAt(values, urlIndex) : undefined;
					if (queryValue !== undefined && qIndex !== undefined) selectors.query = { kind: "both", value: queryValue, index0: qIndex };
					else if (queryValue !== undefined) selectors.query = { kind: "text", value: queryValue };
					else if (qIndex !== undefined) selectors.query = { kind: "index", index0: qIndex };
					if (urlValue !== undefined && uIndex !== undefined) selectors.url = { kind: "both", value: urlValue, index0: uIndex };
					else if (urlValue !== undefined) selectors.url = { kind: "text", value: urlValue };
					else if (uIndex !== undefined) selectors.url = { kind: "index", index0: uIndex };
					if (findText && hasInput(values, "findText", findText)) {
						const findKey = "findText";
						const findValues = scalarOrArray(values, findKey, findText, (value) => typeof value === "string");
						if (findValues.kind !== "value") return undefined;
						const mode = stringAt(values, "findMode") ?? "case-insensitive";
						if (!["exact", "case-insensitive", "fuzzy"].includes(mode)) return undefined;
						return { kind: "web.stored-find", responseId: id, selectors, needles: findValues.values, mode: mode as "exact" | "case-insensitive" | "fuzzy" };
					}
					if (findMode && hasInput(values, "findMode", findMode)) return undefined;
					return {
						kind: "web.stored-slice", responseId: id, selectors,
						...(offset && numberAt(values, offset) !== undefined ? { offsetUtf16: numberAt(values, offset)! } : {}),
						...(limit && numberAt(values, limit) !== undefined ? { limitUtf16: numberAt(values, limit)! } : {}),
					};
				},
			};
		}
	}

	const claim = selectRole(schema, "claim", (key, property) => key === "claim" && hasType(property, "string")
		&& hasPhrase(description(property), "assertion to gather web sources"), ["claim"]);
	if (claim) {
		const queries = schemaProperty(schema, "queries");
		return {
			family: "web", recordedAction: "check-sources",
			construct: (args) => {
				const values = argsObject(args);
				const statement = values && stringAt(values, claim);
				if (!values || statement === undefined) return undefined;
				let queryValues: readonly string[] | undefined;
				if (queries && hasInput(values, "queries", queries)) {
					queryValues = declaredArray(values, "queries", queries, (value) => typeof value === "string");
					if (!queryValues) return undefined;
				}
				return { kind: "web.source-check", claim: statement, ...(queryValues === undefined ? {} : { queries: queryValues }) };
			},
		};
	}

	const queryProp = schemaProperty(schema, "query");
	const queriesProp = schemaProperty(schema, "queries");
	const urlsProp = schemaProperty(schema, "urls");
	if (queryProp && hasType(queryProp, "string") && urlsProp && hasType(urlsProp, "array")
		&& hasType(arrayItem(urlsProp), "string") && hasPhrase(description(queryProp), "question or task to perform on the urls")) {
		return {
			family: "web", recordedAction: "web-context",
			construct: (args) => {
				const values = argsObject(args);
				const query = values && stringAt(values, "query");
				if (!values || query === undefined) return undefined;
				const urls = declaredArray(values, "urls", urlsProp, (value) => typeof value === "string");
				return urls ? { kind: "web.url-context", query, urls } : undefined;
			},
		};
	}

	const fetchDescription = [schemaProperty(schema, "url"), urlsProp].filter(Boolean).map((field) => description(field)).join(" ");
	if ((schemaProperty(schema, "url") || urlsProp) && hasPhrase(fetchDescription, "url to fetch", "urls (parallel)")) {
		const urlField = schemaProperty(schema, "url");
		const mode = byKeyAndType(schema, ["mode"], "string");
		const prompt = byKeyAndType(schema, ["prompt"], "string");
		return {
			family: "web-fetch", recordedAction: "fetch",
			construct: (args) => {
				const values = argsObject(args);
				if (!values) return undefined;
				let single: string | undefined;
				let multiple: readonly string[] | undefined;
				if (urlField && hasInput(values, "url", urlField)) {
					if (typeof values.url !== "string") return undefined;
					single = values.url;
				}
				if (urlsProp && hasInput(values, "urls", urlsProp)) {
					multiple = declaredArray(values, "urls", urlsProp, (value) => typeof value === "string");
					if (!multiple) return undefined;
				}
				if (single === undefined && multiple === undefined) return undefined;
				const targets = single !== undefined && multiple !== undefined ? { kind: "both" as const, url: single, urls: multiple }
					: single !== undefined ? { kind: "single" as const, url: single }
						: { kind: "multiple" as const, urls: multiple! };
				const modeValue = mode ? stringAt(values, mode) : undefined;
				if (modeValue !== undefined && !["readable", "raw", "answer"].includes(modeValue)) return undefined;
				const promptValue = prompt ? stringAt(values, prompt) : undefined;
				return {
					kind: "web.fetch", targets,
					...(modeValue === undefined ? {} : { mode: modeValue as "readable" | "raw" | "answer" }),
					...(promptValue === undefined ? {} : { prompt: promptValue }),
				};
			},
		};
	}

	const searchQuery = queryProp && hasType(queryProp, "string")
		&& hasPhrase(description(queryProp), "single search query", "search query or question to answer")
		? "query"
		: undefined;
	const searchQueries = queriesProp && hasType(queriesProp, "array") && hasType(arrayItem(queriesProp), "string")
		&& hasPhrase(description(queriesProp), "multiple queries", "queries searched concurrently") ? "queries" : undefined;
	if (searchQuery || searchQueries) {
		const contextUrls = urlsProp && hasType(urlsProp, "array") && hasType(arrayItem(urlsProp), "string")
			&& hasPhrase(description(urlsProp), "additional urls") ? urlsProp : undefined;
		return {
			family: "web", recordedAction: "web-search",
			construct: (args) => {
				const values = argsObject(args);
				if (!values) return undefined;
				let queryValue: string | undefined;
				let queriesValue: readonly string[] | undefined;
				if (searchQuery && hasInput(values, searchQuery, queryProp)) {
					if (typeof values[searchQuery] !== "string") return undefined;
					queryValue = values[searchQuery] as string;
				}
				if (searchQueries && hasInput(values, searchQueries, queriesProp)) {
					queriesValue = declaredArray(values, searchQueries, queriesProp, (value) => typeof value === "string");
					if (!queriesValue) return undefined;
				}
				if (queryValue === undefined && queriesValue === undefined) return undefined;
				const input = queryValue !== undefined && queriesValue !== undefined ? { kind: "both" as const, query: queryValue, queries: queriesValue }
					: queryValue !== undefined ? { kind: "single" as const, query: queryValue }
						: { kind: "multiple" as const, queries: queriesValue! };
				let context: readonly string[] | undefined;
				if (contextUrls && hasInput(values, "urls", contextUrls)) {
					context = declaredArray(values, "urls", contextUrls, (value) => typeof value === "string");
					if (!context) return undefined;
				}
				return { kind: "web.search", input, ...(context === undefined ? {} : { contextUrls: context }) };
			},
		};
	}
	return undefined;
}

function matchImage(declaration: EffectiveDeclaration, schema: Schema): RequestMatch | undefined {
	const imageDescription = declaration.description.toLowerCase();
	const path = selectRole(schema, "path", (key, property) => hasType(property, "string")
		&& (hasPhrase(description(property), "path to the local image", "image file to view")
			|| (key === "path" && hasPhrase(imageDescription, "image") && hasPhrase(imageDescription, "view"))), ["path"]);
	const prompt = schemaProperty(schema, "prompt");
	const explicitPaths = schemaProperty(schema, "referenced_image_paths");
	const count = schemaProperty(schema, "num_last_images_to_include");
	const promptDescribesImage = prompt && hasPhrase(description(prompt), "image prompt", "prompt for image");
	if (path && (explicitPaths || count || promptDescribesImage)) return undefined;
	if (path) {
		return {
			family: "image", recordedAction: "view-image",
			construct: (args) => {
				const values = argsObject(args);
				const target = values && stringAt(values, path);
				return target === undefined ? undefined : { kind: "image.view", path: target };
			},
		};
	}
	if (!prompt && !explicitPaths && !count) return undefined;
	if (prompt && !promptDescribesImage
		&& !explicitPaths && !count) return undefined;
	const refItem = arrayItem(explicitPaths);
	if (explicitPaths && !refItem) return undefined;
	return {
		family: "image", recordedAction: "create-image",
		construct: (args) => {
			const values = argsObject(args);
			if (!values) return undefined;
			const referenceRequests: ({ readonly kind: "path"; readonly path: string } | { readonly kind: "recent"; readonly count: number })[] = [];
			if (explicitPaths && refItem && hasInput(values, "referenced_image_paths", explicitPaths)) {
				if (hasType(refItem, "string")) {
					const paths = reconstructArray(values.referenced_image_paths, refItem, value => typeof value === "string");
					if (!paths) return undefined;
					for (const imagePath of paths) referenceRequests.push({ kind: "path", path: imagePath });
				} else {
					const refs = reconstructArray(values.referenced_image_paths, refItem, isObjectElement);
					if (!refs) return undefined;
					for (const reference of refs) {
						if (reference.kind === "path" && typeof reference.path === "string") referenceRequests.push({ kind: "path", path: reference.path });
						else if (reference.kind === "recent" && typeof reference.count === "number") referenceRequests.push({ kind: "recent", count: reference.count });
						else return undefined;
					}
				}
			}
			const recent = count ? numberAt(values, "num_last_images_to_include") : undefined;
			if (recent !== undefined) referenceRequests.push({ kind: "recent", count: recent });
			const promptValue = prompt ? stringAt(values, "prompt") : undefined;
			return {
				kind: "image.synthesize",
				...(promptValue === undefined ? {} : { prompt: promptValue }),
				referenceRequests,
			};
		},
	};
}

export function compileRequest(declaration: EffectiveDeclaration, name?: string): RequestMatch | undefined {
	const freeform = matchFreeform(declaration, name);
	if (freeform) return freeform;
	if (declaration.input.kind !== "json") return undefined;
	const schema = object(declaration.input.schema);
	if (!schema) return undefined;

	// Structured execution roles take precedence over free-text hints. Competing
	// execution payloads are not resolved by matcher order or a familiar name.
	const executions = [matchShellLaunch(schema, object(declaration.outputSchema), name),
		matchStdin(schema), matchProgram(schema, name)].filter(match => match !== undefined);
	if (executions.length) return executions.length === 1 ? executions[0] : undefined;
	if (required(schema, "cell_id") && declaresContinuation(schema, name)) return undefined;

	const matches = [
		matchRead(declaration, schema),
		matchWrite(schema, name),
		matchReplacements(schema),
		matchLocatedEdit(schema, declaration.description),
		matchMitsupiEdit(schema),
		matchPatch(schema),
		matchSourceByDescription(schema),
		matchSearch(schema),
		matchAst(schema),
		matchDiagnostics(schema),
		matchCodeReports(schema),
		matchLsp(schema),
		matchWeb(schema),
		matchImage(declaration, schema),
	].filter((candidate): candidate is RequestMatch => candidate !== undefined);
	return matches.length === 1 ? matches[0] : undefined;
}
