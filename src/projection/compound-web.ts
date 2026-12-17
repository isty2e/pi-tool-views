import type { Json, JsonObject, WebAction } from "../presentation.ts";
import { accepts, defaultsMatch, directObject, isDisplayIntent, scalar } from "./control-options.ts";
import type { RequestMatch } from "./request.ts";
import {
	arrayItem, effectiveOptions, hasType, object, parseJson, propertyEntries, reconstructArray,
	schemaBranch, schemaProperties, schemaProperty, stringAt, type Schema,
} from "./schema.ts";

type WebDecoder = (value: JsonObject) => { action: WebAction; complete: boolean } | undefined;

export function matchCompoundWeb(schema: Schema): RequestMatch | undefined {
	if (!(schemaProperty(schema, "search_query") || schemaProperty(schema, "image_query"))
		|| !schemaProperty(schema, "open") || !schemaProperty(schema, "click") || !schemaProperty(schema, "find")) return undefined;

	const sections = new Map<string, { field: Schema; decode: WebDecoder }>();
	const defaults: string[] = [];
	const inactive = (key: string, value: Json | undefined, origin: "supplied" | "default") => {
		const section = sections.get(key);
		if (section) return (value === null || (Array.isArray(value) && !value.length)) && accepts(section.field, value);
		const field = schemaProperty(schema, key);
		return isDisplayIntent(key, field, value) || webOption(schema, key, field, value, origin);
	};

	for (const [key, field] of propertyEntries(schema)) {
		const shape = schemaBranch(field, "array");
		const item = arrayItem(shape);
		if (item && directObject(item)) {
			const document = field.$id === undefined && shape?.$id === undefined && item.$id === undefined ? schema : undefined;
			const decode = webSection(document, key, item);
			if (decode) sections.set(key, { field, decode });
		}
		if (!defaultsMatch(schema, field, value => inactive(key, value, "default"))) defaults.push(key);
	}
	if (!sections.size) return undefined;

	return {
		family: "web", recordedAction: "web", inputSelectsAction: true,
		construct(args) {
			const values = object(args);
			if (!values) return undefined;
			const actions: WebAction[] = [];
			const other = new Set(Object.keys(values).filter(key => !inactive(key, values[key], "supplied")));
			for (const key of defaults) if (values[key] == null) other.add(key);
			if (Array.isArray(schema.required)) {
				for (const key of schema.required) if (typeof key === "string" && !Object.hasOwn(values, key)) other.add(key);
			}

			for (const [key, { field, decode }] of sections) {
				if (!other.has(key)) continue;
				const raw = values[key];
				const decoded = typeof raw === "string" ? parseJson(raw) : raw;
				if (decoded === undefined) continue;
				const entries: readonly Json[] = Array.isArray(decoded) ? decoded : [decoded];
				const itemSchema = Array.isArray(raw) ? object(field.items) : undefined;
				other.delete(key);
				if (!accepts(field, entries)) other.add(key);
				for (const entry of entries) {
					const input = object(entry);
					const projected = input && decode(itemSchema ? effectiveOptions(input, itemSchema) : input);
					if (projected) actions.push(projected.action);
					if (!projected?.complete) other.add(key);
				}
			}
			return { kind: "web.compound", actions, ...(other.size ? { additionalInputs: [...other] } : {}) };
		},
	};
}

function webScalar(parent: Schema, key: string, value: Json | undefined, type: "string" | "number"): boolean {
	if (value === undefined || (typeof value === "number" && (!Number.isFinite(value) || value < 0))) return false;
	const field = schemaProperty(parent, key);
	if (!field) return parent.additionalProperties !== false && schemaProperties(parent)?.[key] !== false && typeof value === type;
	return scalar(field, type) && accepts(field, value);
}

function webOption(root: Schema, key: string, field: Schema | undefined, value: Json | undefined, origin: "supplied" | "default"): boolean {
	if (key === "response_length" || key === "max_output_tokens") {
		return webScalar(root, key, value, key === "response_length" ? "string" : "number");
	}
	if (key !== "settings" || !field || value === undefined || !accepts(field, value)) return false;
	const shape = schemaBranch(field, "object");
	if (!shape) return false;
	if (value === null) return true;
	const input = object(value);
	if (!input) return false;

	// Pi omits nulls at literal object boundaries, not inside a selected union branch.
	const settings = origin === "supplied" ? effectiveOptions(input, field) : input;
	const known = (name: string, option: Json) => name === "search_context_size" && webScalar(shape, name, option, "string");

	// Strict conversion adds required nullable keys without rewriting the original default.
	if (Array.isArray(shape.required)) {
		for (const name of shape.required) {
			if (typeof name !== "string") return false;
			if (Object.hasOwn(settings, name)) continue;
			if (origin !== "default" || !known(name, null)) return false;
		}
	}

	const document = field.$id === undefined && shape.$id === undefined ? root : undefined;
	return Object.entries(settings).every(([name, option]) => known(name, option))
		&& propertyEntries(shape).every(([name, option]) => settings[name] != null || defaultsMatch(document, option, v => known(name, v)));
}

function validWebText(field: Schema, value: string): boolean {
	return accepts(field, value, node => matchesFormat(value, node.format));
}

function matchesFormat(value: string, format: Json | undefined): boolean {
	switch (format) {
		case undefined: return true;
		case "uri": return !/\s/.test(value) && URL.canParse(value);
		case "hostname": return value.length <= 253 && value.split(".").every(label =>
			/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
		case "date": {
			if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
			const date = new Date(value);
			return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value);
		}
		default: return false;
	}
}

function webDomains(item: Schema, raw: Json): readonly string[] | null | undefined {
	const field = schemaProperty(item, "domains");
	if (!field && (item.additionalProperties === false || schemaProperties(item)?.domains === false)) return undefined;
	const shape = schemaBranch(field, "array");
	if (field && !shape) return undefined;
	if (raw === null) return field && accepts(field, null) ? null : undefined;

	let domains: readonly string[] | undefined;
	if (shape?.items === undefined) {
		if (!Array.isArray(raw) || !raw.every(value => typeof value === "string")) return undefined;
		domains = raw;
	} else {
		const element = arrayItem(shape);
		if (!scalar(element, "string", "hostname")) return undefined;
		domains = reconstructArray(raw, element, (value, schema): value is string =>
			typeof value === "string" && validWebText(schema, value));
	}
	if (!domains || domains.some(domain => !domain.trim())) return undefined;
	if (field && !accepts(field, domains, node => node.uniqueItems !== true || new Set(domains).size === domains.length)) return undefined;
	return domains;
}

type Lookup = Extract<WebAction, { kind: "lookup" }>;
type LookupRole = "text" | "market" | "integer" | "date" | "uri";
type LookupFields = Readonly<Record<string, LookupRole>>;
const lookups: readonly { section: Lookup["section"]; targets: LookupFields; options: LookupFields }[] = [
	{ section: "weather", targets: { location: "text" }, options: { duration: "integer", start: "date" } },
	{ section: "finance", targets: { ticker: "text", type: "text" }, options: { market: "market" } },
	{ section: "sports", targets: { fn: "text", league: "text" }, options: {
		date_from: "date", date_to: "date", locale: "text", num_games: "integer", opponent: "text", team: "text", tool: "text",
	} },
	{ section: "time", targets: { utc_offset: "text" }, options: {} },
	{ section: "screenshot", targets: { ref_id: "uri", pageno: "integer" }, options: {} },
];

function nonnegativeInteger(value: Json | undefined): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validLine(item: Schema, value: Json | undefined): boolean {
	return (value === null || nonnegativeInteger(value)) && webScalar(item, "lineno", value, "number");
}

function validLookupField(field: Schema | undefined, role: LookupRole, value: Json): boolean {
	if (!field) return false;
	if (value === null) return hasType(field, "null") && accepts(field, null);
	if (role === "integer") return nonnegativeInteger(value) && scalar(field, "number") && accepts(field, value);

	const format = role === "date" || role === "uri" ? role : undefined;
	// Finance uses the empty market for cryptocurrency.
	return typeof value === "string" && (!!value.trim() || (role === "market" && value === ""))
		&& scalar(field, "string", format) && validWebText(field, value);
}

function webSection(root: Schema | undefined, key: string, item: Schema): WebDecoder | undefined {
	const search = key === "search_query" || key === "image_query";
	const lookup = lookups.find(entry => key === entry.section);
	const validLookupOption = (name: string, value: Json) => {
		const role = lookup && Object.hasOwn(lookup.options, name) && lookup.options[name];
		return !!role && validLookupField(schemaProperty(item, name), role, value);
	};
	const validDefault = (name: string, value: Json) => {
		if (lookup) return validLookupOption(name, value);
		if (search && name === "recency") return webScalar(item, name, value, "number");
		if (key === "open" && name === "lineno") return validLine(item, value);
		// A default is a declaration, not a transport encoding of a supplied argument.
		return search && name === "domains" && (value === null || Array.isArray(value)) && webDomains(item, value) !== undefined;
	};
	const unresolved = propertyEntries(item).filter(([name, field]) =>
		!defaultsMatch(root, field, value => validDefault(name, value)));
	const defaultsCovered = (value: JsonObject) => unresolved.every(([name]) => value[name] != null);
	const required = item.required;
	const missingKey = (value: JsonObject) => Array.isArray(required)
		&& required.some(name => typeof name !== "string" || !Object.hasOwn(value, name));

	// Strict declarations require even nullable modifiers. Presence and identity are different checks.
	if (lookup) {
		const targets = Object.entries(lookup.targets);
		return value => {
			if (missingKey(value) || !targets.every(([name, role]) => value[name] != null
				&& validLookupField(schemaProperty(item, name), role, value[name]))) return undefined;
			const complete = defaultsCovered(value) && Object.entries(value).every(([name, option]) =>
				Object.hasOwn(lookup.targets, name) || validLookupOption(name, option));
			return { action: { kind: "lookup", section: lookup.section, suppliedArguments: value }, complete };
		};
	}

	const primary = search ? "q" : "ref_id";
	const target = schemaProperty(item, primary);
	if (!scalar(target, "string", search ? undefined : "uri")) return undefined;
	const project = (value: JsonObject, action: WebAction, ...fields: (string | false)[]) => ({
		action, complete: defaultsCovered(value) && Object.keys(value).every(name => name === primary || fields.includes(name)),
	});

	// A bad modifier loses only its own value, not the identified action.
	const withTarget = (build: (value: JsonObject, text: string) => ReturnType<WebDecoder>): WebDecoder => value => {
		if (missingKey(value)) return undefined;
		const text = stringAt(value, primary);
		return text?.trim() && validWebText(target, text) ? build(value, text) : undefined;
	};

	if (search) return withTarget((value, query) => {
		const recency = webScalar(item, "recency", value.recency, "number") ? value.recency : undefined;
		const domains = value.domains === undefined ? undefined : webDomains(item, value.domains);
		return project(value, {
			kind: key === "search_query" ? "search" : "image-search", query,
			...(typeof recency === "number" ? { recencyDays: recency } : {}),
			...(domains == null ? {} : { domains }),
		}, recency !== undefined && "recency", domains !== undefined && "domains");
	});

	if (key === "open") return withTarget((value, reference) => {
		const line = validLine(item, value.lineno) ? value.lineno : undefined;
		return project(value, { kind: "open", reference, ...(typeof line === "number" ? { line } : {}) }, line !== undefined && "lineno");
	});

	if (key === "click") {
		const id = schemaProperty(item, "id");
		if (!scalar(id, "number")) return undefined;
		return withTarget((value, reference) => {
			const linkId = value.id;
			if (!nonnegativeInteger(linkId) || !accepts(id, linkId)) return undefined;
			return project(value, { kind: "click", reference, linkId }, "id");
		});
	}

	if (key === "find") {
		const needle = schemaProperty(item, "pattern");
		if (!scalar(needle, "string")) return undefined;
		return withTarget((value, reference) => {
			const pattern = stringAt(value, "pattern");
			if (!pattern?.trim() || !accepts(needle, pattern)) return undefined;
			return project(value, { kind: "find", reference, pattern }, "pattern");
		});
	}
	return undefined;
}
