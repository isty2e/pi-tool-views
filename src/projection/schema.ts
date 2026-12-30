import type { Json, JsonObject } from "../presentation.ts";

export type Schema = JsonObject;

export function parseJson(raw: string): Json | undefined {
	try {
		const parsed: unknown = JSON.parse(raw);
		return isJson(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

export function leadingObject(text: string): { readonly value: JsonObject; readonly start: number; readonly end: number } | undefined {
	const start = text.search(/\S/);
	if (start < 0 || text[start] !== "{") return undefined;
	const stack: string[] = [];
	let quoted = false;
	let escaped = false;
	for (let index = start; index < text.length; index++) {
		const char = text[index]!;
		if (quoted) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') quoted = false;
			continue;
		}
		if (char === '"') quoted = true;
		else if (char === "{" || char === "[") stack.push(char);
		else if (char === "}" || char === "]") {
			if (stack.pop() !== (char === "}" ? "{" : "[")) return undefined;
			if (!stack.length) {
				try {
					const value = object(JSON.parse(text.slice(start, index + 1)));
					return value ? { value, start, end: index + 1 } : undefined;
				} catch { return undefined; }
			}
		}
	}
	return undefined;
}

export function reconstructArray<T extends Json>(
	raw: Json | undefined,
	itemSchema: Schema,
	accepts: (value: Json, schema: Schema) => value is T,
): readonly T[] | undefined {
	if (raw === undefined) return undefined;
	const candidates: (readonly T[])[] = [];
	const fromCandidate = (candidate: Json): readonly T[] | undefined => {
		if (Array.isArray(candidate)) {
			return candidate.every((item) => accepts(item, itemSchema))
				? candidate as readonly T[]
				: undefined;
		}
		return accepts(candidate, itemSchema) ? [candidate] : undefined;
	};

	const direct = fromCandidate(raw);
	if (direct) candidates.push(direct);
	if (typeof raw !== "string") return direct;

	const parsed = parseJson(raw);
	const decoded = parsed === undefined ? undefined : fromCandidate(parsed);
	if (decoded) candidates.push(decoded);
	if (candidates.length === 0) return undefined;
	const first = JSON.stringify(candidates[0]);
	return candidates.every((candidate) => JSON.stringify(candidate) === first) ? candidates[0] : undefined;
}

// Select a branch for its declared facets only. Values still have to satisfy the original field.
export function schemaBranch(schema: Schema | undefined, type: "array" | "object" | "string", mode: "nullable" | "alternative" = "nullable"): Schema | undefined {
	if (!schema || schema.type === type) return schema;
	if (Array.isArray(schema.type) && schema.type.includes(type)
		&& schema.type.every(value => value === type || value === "null")) return { ...schema, type };

	for (const key of ["anyOf", "oneOf"] as const) {
		const branches = schema[key];
		if (!Array.isArray(branches)) continue;
		const choices = branches.map(object);
		if (mode === "nullable" && choices.some(branch => branch?.type !== type && branch?.type !== "null")) continue;
		const matches = choices.filter(branch => branch?.type === type);
		if (matches.length === 1) return matches[0];
	}
	return undefined;
}

export function object(value: unknown): JsonObject | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as JsonObject
		: undefined;
}

export function nonblank(...values: (Json | undefined)[]): string | undefined {
	return values.find((value): value is string => typeof value === "string" && value.trim().length > 0);
}

export function string(value: Json | undefined): string | undefined {
	return typeof value === "string" ? value : undefined;
}

export function number(value: Json | undefined): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function boolean(value: Json | undefined): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

export function stringAt(record: JsonObject, key: string): string | undefined {
	return string(record[key]);
}

export function numberAt(record: JsonObject, key: string): number | undefined {
	return number(record[key]);
}

export function booleanAt(record: JsonObject, key: string): boolean | undefined {
	return boolean(record[key]);
}

export function schemaProperties(schema: Schema | undefined): JsonObject | undefined {
	return schema ? object(schema.properties) : undefined;
}

export function schemaProperty(schema: Schema | undefined, key: string): Schema | undefined {
	const properties = schemaProperties(schema);
	return properties ? object(properties[key]) : undefined;
}

export function propertyEntries(schema: Schema | undefined): readonly (readonly [string, Schema])[] {
	const properties = schemaProperties(schema);
	if (!properties) return [];

	return Object.entries(properties).flatMap(([key, value]) => {
		const child = object(value);
		return child ? [[key, child] as const] : [];
	});
}

export function required(schema: Schema | undefined, key: string): boolean {
	const requiredFields = schema?.required;
	return Array.isArray(requiredFields) && requiredFields.includes(key);
}

function excludesNull(field: Schema | undefined): boolean {
	if (!field || field.$ref !== undefined) return false;
	if (field.const !== undefined) return field.const !== null;
	if (Array.isArray(field.enum)) return field.enum.length > 0 && !field.enum.includes(null);
	const types = Array.isArray(field.type) ? field.type : [field.type];
	if (types.length && types.every(type => typeof type === "string" && /^(string|number|integer|boolean|object|array)$/.test(type))) return true;
	for (const union of [field.anyOf, field.oneOf]) {
		if (Array.isArray(union) && union.length && union.every(branch => excludesNull(object(branch)))) return true;
	}
	return Array.isArray(field.allOf) && field.allOf.some(branch => excludesNull(object(branch)));
}

// Pi drops optional nulls rejected by their schema. Keep the saved object for inspection and trace identity.
export function effectiveOptions(values: JsonObject, schema: Schema | undefined): JsonObject {
	let copy: Record<string, Json> | undefined;
	for (const key of Object.keys(values)) {
		if (values[key] !== null || required(schema, key) || !excludesNull(schemaProperty(schema, key))) continue;
		copy ??= { ...values };
		delete copy[key];
	}
	return copy ?? values;
}

// Only action selection can use omission semantics. Raw flags may control lossless output decoding.
export function actionArguments(input: Json | undefined, schema: Schema | undefined): JsonObject | undefined {
	const values = object(input);
	return values && schema ? effectiveOptions(values, schema) : values;
}

export function hasType(schema: Schema | undefined, expected: string): boolean {
	if (!schema) return false;
	if (schema.type === expected) return true;
	if (expected === "number" && schema.type === "integer") return true;
	if (Array.isArray(schema.type) && (schema.type.includes(expected) || (expected === "number" && schema.type.includes("integer")))) return true;

	for (const branchKey of ["anyOf", "oneOf", "allOf"] as const) {
		const branches = schema[branchKey];
		if (Array.isArray(branches) && branches.some((branch) => hasType(object(branch), expected))) {
			return true;
		}
	}

	return false;
}

export function arrayItem(field: Schema | undefined): Schema | undefined {
	return object(schemaBranch(field, "array")?.items);
}

export function enumValues(schema: Schema | undefined): readonly Json[] | undefined {
	return schema && Array.isArray(schema.enum) ? schema.enum : undefined;
}

export function description(schema: Schema | undefined): string {
	return typeof schema?.description === "string" ? schema.description : "";
}

export function hasPhrase(text: string, ...phrases: readonly string[]): boolean {
	const lower = text.toLocaleLowerCase("en-US");
	return phrases.some((phrase) => lower.includes(phrase.toLocaleLowerCase("en-US")));
}

export function uniqueProperty(
	schema: Schema | undefined,
	predicate: (key: string, property: Schema) => boolean,
): readonly [string, Schema] | undefined {
	const matches = propertyEntries(schema).filter(([key, property]) => predicate(key, property));
	return matches.length === 1 ? matches[0] : undefined;
}
export function isJson(value: unknown): value is Json {
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (Array.isArray(value)) return value.every(isJson);
	if (typeof value !== "object") return false;
	return Object.values(value).every(isJson);
}
