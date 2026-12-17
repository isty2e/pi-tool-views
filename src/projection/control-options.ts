import type { Json, JsonObject } from "../presentation.ts";
import { description, object, schemaProperties, schemaProperty, type Schema } from "./schema.ts";

type Scalar = "string" | "number" | "boolean";
type Kind = Scalar | "object" | "array" | "null";
const kinds: Kind[] = ["string", "number", "boolean", "object", "array", "null"];
const compositions = ["anyOf", "oneOf", "allOf"] as const;

function kindOf(value: Json): Kind {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	const kind = typeof value;
	return kind === "string" || kind === "number" || kind === "boolean" ? kind : "object";
}

function includesType(type: Json | undefined, kind: Kind, value?: Json): boolean {
	if (type === undefined) return true;
	const accepts = (t: Json) => t === kind || (kind === "number" && t === "integer" && (value === undefined || Number.isInteger(value)));
	return Array.isArray(type) ? type.some(accepts) : accepts(type);
}

// An upper bound only: an unknown schema can compete, but cannot prove a role.
export function possible(field: Schema, kind: Kind, allowLiteral?: (value: Json) => boolean): boolean {
	if (!includesType(field.type, kind)) return false;
	const allowed = (value: Json) => kindOf(value) === kind && (!allowLiteral || allowLiteral(value));
	if (field.const !== undefined && !allowed(field.const)) return false;
	if (Array.isArray(field.enum) && !field.enum.some(allowed)) return false;
	for (const key of compositions) {
		const branches = field[key];
		if (!Array.isArray(branches)) continue;
		const admits = (branch: Json) => branch !== false && possible(object(branch) ?? {}, kind, allowLiteral);
		if (key === "allOf" ? !branches.every(admits) : !branches.some(admits)) return false;
	}
	return true;
}

const annotations = ["title", "description", "default", "examples", "deprecated", "readOnly", "writeOnly",
	"$comment", "$schema", "$id", "$defs", "definitions"];
const objectKeys = new Set([...annotations, "type", "properties", "required", "additionalProperties"]);
const constraintKeys = [...annotations, ...compositions, "type", "const", "enum",
	"minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength"];
const scalarKeys = new Set([...constraintKeys, "format", "contentEncoding", "contentMediaType"]);
const checkedKeys = new Set([...constraintKeys, "minItems", "maxItems"]);

function everyNode(field: Schema, test: (node: Schema) => boolean): boolean {
	if (!test(field)) return false;
	for (const key of compositions) {
		const branches = field[key];
		if (branches === undefined) continue;
		if (!Array.isArray(branches) || !branches.length || !branches.every(branch => {
			if (typeof branch === "boolean") return true;
			const child = object(branch);
			return child && everyNode(child, test);
		})) return false;
	}
	return true;
}

export type Control = Scalar | "text" | "bytes" | "deadline";
type ScalarRole = Control | "program";

function scalarKind(role: ScalarRole): Scalar {
	return role === "boolean" || role === "number" ? role : "string";
}

export function scalar(field: Schema | undefined, role: ScalarRole, format?: "uri" | "hostname" | "date"): field is Schema {
	const kind = scalarKind(role);
	return !!field && possible(field, kind) && !kinds.some(other => other !== kind && other !== "null" && possible(field, other))
		&& everyNode(field, node => Object.keys(node).every(key => scalarKeys.has(key))
			&& (node.format === undefined || (role === "deadline" && node.format === "date-time")
				|| (role === "string" && node.format === format))
			&& (node.contentEncoding === undefined || (role === "bytes" && node.contentEncoding === "base64"))
			&& (node.contentMediaType === undefined || node.contentMediaType === "text/plain" || role === "program"));
}

// A nullable wrapper carries its string branch’s annotations. A choice of two
// string encodings, or a marker on only one of them, cannot identify an encoding.
export function stringFacet(field: Schema, key: "contentEncoding" | "contentMediaType" | "intent"): string | null | undefined {
	let value = key === "intent" ? (/^\s*\[(?:[\w.-]+ )?intent\]/i.test(description(field)) ? "intent" : undefined) : field[key];
	if (value !== undefined && typeof value !== "string") return null;
	for (const op of compositions) {
		const branches = field[op];
		if (!Array.isArray(branches)) continue;
		const alternatives = new Set<string | undefined>();
		for (const branch of branches) {
			const part = object(branch);
			if (branch === false || (part && !possible(part, "string"))) continue;
			const child = part && stringFacet(part, key);
			if (child === null || (value !== undefined && child !== undefined && child !== value)) return null;
			if (child !== undefined || op !== "allOf") alternatives.add(child);
		}
		if (value === undefined && alternatives.size > 1) return null;
		value ??= alternatives.values().next().value;
	}
	return value;
}

// This tag is protocol metadata. The accompanying help text is not a role or encoding.
export function isDisplayIntent(key: string, field: Schema | undefined, value?: Json): boolean {
	return key === "displaySummary" && scalar(field, "string") && stringFacet(field, "intent") === "intent"
		&& everyNode(field, node => node.default === undefined || accepts(field, node.default))
		&& (value === undefined || accepts(field, value));
}

function localTarget(root: Schema | undefined, ref: Json): Json | undefined {
	if (!root || typeof ref !== "string" || !ref.startsWith("#/")) return undefined;
	let path: string;
	try {
		path = decodeURIComponent(ref.slice(2));
	} catch {
		return undefined;
	}

	let target: Json | undefined = root;
	for (const part of path.split("/")) {
		if (!target || typeof target !== "object" || /~(?![01])/.test(part)) return undefined;
		const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
		target = Object.getOwnPropertyDescriptor(target, key)?.value;
		if (object(target)?.$id !== undefined) return undefined;
	}
	return target;
}

// Follow only rules about this value. A child default cannot create an absent container.
// A second path to a completed definition is harmless; a back edge leaves the default unknown.
export function defaultsMatch(root: Schema | undefined, field: Schema, test: (value: Json) => boolean): boolean {
	const pending: { node: Schema; document: Schema | undefined; leaving?: boolean }[] = [{ node: field, document: root }];
	const visited = new Map<Schema, "visiting" | "done">();
	let unresolved = false;
	while (pending.length) {
		const frame = pending.pop()!;
		const { node } = frame;
		if (frame.leaving) {
			visited.set(node, "done");
			continue;
		}
		const state = visited.get(node);
		if (state === "visiting") unresolved = true;
		if (state) continue;
		if (node.default !== undefined && !test(node.default)) return false;
		visited.set(node, "visiting");
		pending.push({ ...frame, leaving: true });

		const document = node.$id === undefined ? frame.document : undefined;
		const visit = (raw: Json | undefined) => {
			if (typeof raw === "boolean") return;
			const child = object(raw);
			if (child) pending.push({ node: child, document });
			else unresolved = true;
		};
		if (node.$ref !== undefined) visit(localTarget(document, node.$ref));
		if (node.$dynamicRef !== undefined || node.$recursiveRef !== undefined) unresolved = true;
		for (const key of compositions) {
			const branches = node[key];
			if (branches === undefined) continue;
			if (!Array.isArray(branches) || !branches.length) return false;
			branches.forEach(visit);
		}
		for (const rule of [node.if, node.then, node.else]) if (rule !== undefined) visit(rule);
		for (const key of ["dependentSchemas", "dependencies"]) {
			if (node[key] === undefined) continue;
			const rules = object(node[key]);
			if (!rules) return false;
			for (const rule of Object.values(rules)) if (key !== "dependencies" || !Array.isArray(rule)) visit(rule);
		}
	}
	return !unresolved || !kinds.some(kind => kind !== "null" && possible(field, kind));
}

export function sourceString(field: Schema | undefined, role: "text" | "program"): field is Schema {
	return scalar(field, role) && everyNode(field, node =>
		(node.const === undefined && node.enum === undefined) || !possible(node, "string"));
}

type ConstraintMatch = boolean | "unknown";

function allowsLiteral(field: Schema, matches: (literal: Json) => boolean): boolean {
	return (field.const === undefined || matches(field.const)) && (!Array.isArray(field.enum) || field.enum.some(matches));
}

// Evaluate role-specific constraints inside each branch before counting matches.
export function accepts(field: Schema, value: Json, matchesRole?: (node: Schema) => boolean): boolean {
	const same = (literal: Json) => literal === value;
	return matchConstraints(field, value, node => (!matchesRole || matchesRole(node)) && allowsLiteral(node, same)) === true;
}

// A compatible option can corroborate a call without establishing its value or choosing a oneOf branch.
export function compatibleOption(field: Schema, value: Json): boolean {
	const kind = kindOf(value);
	const container = kind === "array" || kind === "object";
	const compatible = (literal: Json) => container ? kindOf(literal) === kind : literal === value;
	return matchConstraints(field, value, node => {
		if (!allowsLiteral(node, compatible)) return false;
		if (container && (node.const !== undefined || Array.isArray(node.enum))) return "unknown";
		return Object.keys(node).every(key => checkedKeys.has(key)) ? true : "unknown";
	}) !== false;
}

function matchConstraints(field: Schema, value: Json, check: (node: Schema) => ConstraintMatch): ConstraintMatch {
	if (!includesType(field.type, kindOf(value), value)) return false;
	let match = check(field);
	if (match === false) return false;
	if (Array.isArray(value)) {
		if ((typeof field.minItems === "number" && value.length < field.minItems)
			|| (typeof field.maxItems === "number" && value.length > field.maxItems)) return false;
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value) || (typeof field.minimum === "number" && value < field.minimum)
			|| (typeof field.maximum === "number" && value > field.maximum)
			|| (typeof field.exclusiveMinimum === "number" && value <= field.exclusiveMinimum)
			|| (typeof field.exclusiveMaximum === "number" && value >= field.exclusiveMaximum)) return false;
	}
	if (typeof value === "string" && (field.minLength !== undefined || field.maxLength !== undefined)) {
		const length = Array.from(value).length;
		if ((typeof field.minLength === "number" && length < field.minLength)
			|| (typeof field.maxLength === "number" && length > field.maxLength)) return false;
	}
	for (const key of compositions) {
		const branches = field[key];
		if (!Array.isArray(branches)) continue;
		let confirmed = 0, possible = 0;
		for (const branch of branches) {
			const child = object(branch);
			const verdict = child ? matchConstraints(child, value, check) : branch === true;
			if (verdict === true) confirmed++;
			if (verdict !== false) possible++;
		}
		if (key === "allOf" ? possible !== branches.length : possible === 0) return false;
		if (key === "oneOf" && confirmed > 1) return false;
		if (key === "anyOf" ? confirmed === 0 : confirmed !== possible) match = "unknown";
	}
	return match;
}

function neutral(control: Control | undefined, value: Json): boolean {
	if (!control) return false;
	if (value === null) return true;
	if (control === "boolean") return value === false;
	if (control === "text" || control === "bytes") return value === "";
	return control === "number" && typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function directObject(schema: Schema): boolean {
	return (schema.type === undefined || schema.type === "object") && !!object(schema.properties)
		&& Object.keys(schema).every(key => objectKeys.has(key));
}

// Return only explicit, active controls. In particular a default cannot satisfy required,
// and an omitted wait differs from a supplied zero when checking an exclusive stop.
export function activeControls(schema: Schema | undefined, args: JsonObject, controls: ReadonlyMap<string, Control>): JsonObject | undefined {
	if (schema && !directObject(schema)) return undefined;
	if (schema?.required !== undefined && (!Array.isArray(schema.required)
		|| schema.required.some(key => typeof key !== "string" || !Object.hasOwn(args, key)))) return undefined;

	for (const [key, raw] of Object.entries(schemaProperties(schema) ?? {})) {
		const control = controls.get(key);
		if (raw === false) continue;
		const field = object(raw);
		if (control && !scalar(field, control)) return undefined;
		if (!field || isDisplayIntent(key, field, args[key])) continue;
		if (args[key] == null && !defaultsMatch(schema, field, value => neutral(control, value) && accepts(field, value))) return undefined;
	}

	const active: Record<string, Json> = {};
	for (const [key, value] of Object.entries(args)) {
		const field = schemaProperty(schema, key);
		if (schema ? isDisplayIntent(key, field, value) : key === "displaySummary" && (value === null || typeof value === "string")) continue;
		const control = controls.get(key);
		if (!control || (schema && (!field || !accepts(field, value)))) return undefined;
		if (value === null) continue;
		if (typeof value !== scalarKind(control) || (typeof value === "number" && (!Number.isFinite(value) || value < 0))) return undefined;
		active[key] = value;
	}
	return active;
}
