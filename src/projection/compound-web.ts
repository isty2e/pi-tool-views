import type { Json, JsonObject, WebAction } from "../presentation.ts";
import { accepts, scalar } from "./control-options.ts";
import type { RequestMatch } from "./request.ts";
import { arrayItem, object, parseJson, propertyEntries, reconstructArray, schemaBranch, schemaProperties,
	schemaProperty, stringAt, type Schema } from "./schema.ts";

type WebDecoder = (value: JsonObject) => WebAction | undefined;

export function matchCompoundWeb(schema: Schema | undefined): RequestMatch | undefined {
	if (schema && (!(schemaProperty(schema, "search_query") || schemaProperty(schema, "image_query"))
		|| !schemaProperty(schema, "open") || !schemaProperty(schema, "click") || !schemaProperty(schema, "find"))) return undefined;

	const sections = new Map<string, WebDecoder>();
	const keys = schema ? propertyEntries(schema).map(([key]) => key)
		: ["search_query", "image_query", "open", "click", "find", ...lookups.map(item => item.section)];
	for (const key of keys) {
		const field = schemaProperty(schema, key);
		const decode = webSection(key, arrayItem(schemaBranch(field, "array")));
		if (decode) sections.set(key, decode);
	}
	if (!sections.size) return undefined;

	return {
		family: "web", recordedAction: "web",
		construct(args) {
			const values = object(args);
			if (!values) return undefined;
			const actions: WebAction[] = [];
			for (const [key, decode] of sections) {
				const raw = values[key];
				const decoded = typeof raw === "string" ? parseJson(raw) : raw;
				if (decoded == null) continue;
				for (const entry of Array.isArray(decoded) ? decoded : [decoded]) {
					const value = object(entry);
					const action = value && decode(value);
					if (action) actions.push(action);
				}
			}
			return { kind: "web.compound", actions };
		},
	};
}

function webScalar(parent: Schema | undefined, key: string, value: Json | undefined, type: "string" | "number"): boolean {
	if (value === undefined || (typeof value === "number" && (!Number.isFinite(value) || value < 0))) return false;
	const field = schemaProperty(parent, key);
	if (!field) return parent?.additionalProperties !== false && schemaProperties(parent)?.[key] !== false && typeof value === type;
	return scalar(field, type) && accepts(field, value);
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
		default: return false;
	}
}

function webDomains(item: Schema | undefined, raw: Json): readonly string[] | null | undefined {
	const field = schemaProperty(item, "domains");
	if (!field && (item?.additionalProperties === false || schemaProperties(item)?.domains === false)) return undefined;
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
type LookupRole = "text" | "integer" | "uri";
const lookups: readonly { section: Lookup["section"]; targets: Readonly<Record<string, LookupRole>> }[] = [
	{ section: "weather", targets: { location: "text" } },
	{ section: "finance", targets: { ticker: "text", type: "text" } },
	{ section: "sports", targets: { fn: "text", league: "text" } },
	{ section: "time", targets: { utc_offset: "text" } },
	{ section: "screenshot", targets: { ref_id: "uri", pageno: "integer" } },
];

function nonnegativeInteger(value: Json | undefined): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validLookupField(field: Schema | undefined, role: LookupRole, value: Json | undefined): boolean {
	if (role === "integer") return nonnegativeInteger(value) && (!field || scalar(field, "number") && accepts(field, value));
	return typeof value === "string" && !!value.trim()
		&& (!field || scalar(field, "string", role === "uri" ? role : undefined) && validWebText(field, value));
}

function webSection(key: string, item: Schema | undefined): WebDecoder | undefined {
	const search = key === "search_query" || key === "image_query";
	const lookup = lookups.find(entry => key === entry.section);
	if (lookup) {
		const targets = Object.entries(lookup.targets);
		return value => targets.every(([name, role]) => validLookupField(schemaProperty(item, name), role, value[name]))
			? { kind: "lookup", section: lookup.section, suppliedArguments: value } : undefined;
	}

	const primary = search ? "q" : "ref_id";
	const target = schemaProperty(item, primary);
	if (item && !scalar(target, "string", search ? undefined : "uri")) return undefined;
	// A bad modifier loses only its own value, not the identified action.
	const withTarget = (build: (value: JsonObject, text: string) => ReturnType<WebDecoder>): WebDecoder => value => {
		const text = stringAt(value, primary);
		return text?.trim() && (!target || validWebText(target, text)) ? build(value, text) : undefined;
	};

	if (search) return withTarget((value, query) => {
		const recency = webScalar(item, "recency", value.recency, "number") ? value.recency : undefined;
		const domains = value.domains === undefined ? undefined : webDomains(item, value.domains);
		return {
			kind: key === "search_query" ? "search" : "image-search", query,
			...(typeof recency === "number" ? { recencyDays: recency } : {}),
			...(domains == null ? {} : { domains }),
		};
	});

	if (key === "open") return withTarget((value, reference) => {
		const line = nonnegativeInteger(value.lineno) && webScalar(item, "lineno", value.lineno, "number") ? value.lineno : undefined;
		return { kind: "open", reference, ...(line !== undefined && { line }) };
	});

	if (key === "click") {
		const id = schemaProperty(item, "id");
		if (item && !scalar(id, "number")) return undefined;
		return withTarget((value, reference) => {
			const linkId = value.id;
			if (!nonnegativeInteger(linkId) || id && !accepts(id, linkId)) return undefined;
			return { kind: "click", reference, linkId };
		});
	}

	if (key === "find") {
		const needle = schemaProperty(item, "pattern");
		if (item && !scalar(needle, "string")) return undefined;
		return withTarget((value, reference) => {
			const pattern = stringAt(value, "pattern");
			if (!pattern?.trim() || needle && !accepts(needle, pattern)) return undefined;
			return { kind: "find", reference, pattern };
		});
	}
	return undefined;
}
