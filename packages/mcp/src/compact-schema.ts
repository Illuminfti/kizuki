const MAPS = ["properties", "patternProperties", "definitions", "$defs"];
const SINGLE = ["items", "additionalItems", "additionalProperties", "contains", "propertyNames", "not", "if", "then", "else"];
const ARRAYS = ["anyOf", "oneOf", "allOf"];

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function walkSchema(node: unknown, onNode: (value: Record<string, unknown>, root: boolean) => unknown, root = false): unknown {
  if (!isObject(node)) return node;
  const value = { ...node };
  for (const key of MAPS) if (isObject(value[key])) value[key] = Object.fromEntries(Object.entries(value[key]).map(([n, c]) => [n, walkSchema(c, onNode)]));
  for (const key of SINGLE) if (Object.hasOwn(value, key)) value[key] = Array.isArray(value[key]) ? value[key].map((c) => walkSchema(c, onNode)) : walkSchema(value[key], onNode);
  for (const key of ARRAYS) if (Array.isArray(value[key])) value[key] = value[key].map((c) => walkSchema(c, onNode));
  return onNode(value, root);
}

/** Remove redundant generated JSON Schema spelling without changing its constraints. */
export function compactToolSchema(schema: Record<string, unknown>, options: { omitDefaults?: boolean } = {}): Record<string, unknown> {
  const draft = schema["$schema"];
  const compacted = walkSchema(schema, (node, root) => {
    if (Array.isArray(node["anyOf"])) {
      const flat = node["anyOf"].flatMap((e) => (isObject(e) && Object.keys(e).length === 1 && Array.isArray(e["anyOf"]) ? e["anyOf"] : [e]));
      const pureTypes: string[] = [], rest: unknown[] = [];
      for (const entry of flat) {
        const raw = isObject(entry) && Object.keys(entry).length === 1 ? entry["type"] : undefined;
        if (typeof raw === "string") { if (!pureTypes.includes(raw)) pureTypes.push(raw); }
        else if (Array.isArray(raw) && raw.length > 0 && raw.every((t) => typeof t === "string")) {
          for (const t of raw as string[]) if (!pureTypes.includes(t)) pureTypes.push(t);
        } else rest.push(entry);
      }
      if (rest.length === 0 && pureTypes.length > 0 && !Object.hasOwn(node, "type")) {
        delete node["anyOf"];
        node["type"] = pureTypes.length === 1 ? pureTypes[0] : pureTypes;
      } else node["anyOf"] = pureTypes.length >= 2 ? [{ type: pureTypes }, ...rest] : flat;
    }
    if (node["$schema"] === "http://json-schema.org/draft-07/schema#" || (!root && node["$schema"] === draft)) delete node["$schema"];
    delete node["title"];
    delete node["description"];
    if (options.omitDefaults) delete node["default"];
    if (options.omitDefaults && (node.type === undefined || node.type === "string") && node.pattern === undefined && Array.isArray(node.enum) && node.enum.length >= 8 && node.enum.every((v) => typeof v === "string" && /^[A-Za-z0-9_.\/-]+$/.test(v))) {
      const values = node.enum as string[];
      let prefix = values[0]!;
      for (const v of values) while (!v.startsWith(prefix)) prefix = prefix.slice(0, -1);
      if (prefix.length >= 5) {
        const esc = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const candidate = { ...node, type: "string", pattern: `^${esc(prefix)}(?:${values.map((v) => esc(v.slice(prefix.length))).join("|")})(?![\\s\\S])` };
        delete (candidate as Record<string, unknown>).enum;
        if (JSON.stringify(candidate).length < JSON.stringify(node).length) { Object.assign(node, candidate); delete node.enum; }
      }
    }
    const choices = Object.hasOwn(node, "const") ? [node["const"]] : node["enum"];
    const type = node["type"];
    if ((type === "string" || type === "number" || type === "boolean") && Array.isArray(choices) && choices.length > 0 && choices.every((i) => typeof i === type)) delete node["type"];
    for (const key of ["items", "additionalProperties"]) if (node[key] === true || (isObject(node[key]) && Object.keys(node[key]).length === 0)) delete node[key];
    if (isObject(node["propertyNames"]) && Object.keys(node["propertyNames"]).length === 1 && node["propertyNames"]["type"] === "string") delete node["propertyNames"];
    if (node["type"] === "integer") {
      if (node["maximum"] === Number.MAX_SAFE_INTEGER) delete node["maximum"];
      if (node["minimum"] === Number.MIN_SAFE_INTEGER) delete node["minimum"];
    }
    if (Array.isArray(node["required"]) && node["required"].length === 0) delete node["required"];
    return node;
  }, true) as Record<string, unknown>;
  return shareRepeatedSchemas(compacted);
}

/** Factor identical schema subtrees without moving definitions or changing reference scopes. */
function shareRepeatedSchemas(schema: Record<string, unknown>): Record<string, unknown> {
  const counts = new Map<string, { count: number; value: Record<string, unknown> }>();
  const eligible = (v: Record<string, unknown>) => !/"(?:\$[^"\n]*|definitions)":/.test(JSON.stringify(v));
  walkSchema(schema, (value, root) => {
    const key = JSON.stringify(value);
    if (!root && key.length >= 28 && eligible(value)) counts.set(key, { count: (counts.get(key)?.count ?? 0) + 1, value });
    return value;
  }, true);
  const chosen = [...counts].filter(([key, row]) => row.count > 1 && (key.length - 26) * row.count > key.length + 5);
  const definitions: Record<string, unknown> = { ...(isObject(schema.definitions) ? schema.definitions : {}) };
  const names = new Map<string, string>();
  for (const [key] of chosen) {
    let name = names.size.toString(36);
    while (Object.hasOwn(definitions, name)) name += "_";
    names.set(key, name);
    definitions[name] = {};
  }
  function rewrite(node: unknown, root = false, skip?: string): unknown {
    if (!isObject(node)) return node;
    const key = JSON.stringify(node), name = names.get(key);
    if (!root && name !== undefined && key !== skip) return { $ref: `#/definitions/${name}` };
    const value = { ...node };
    for (const k of MAPS) if (isObject(value[k])) value[k] = Object.fromEntries(Object.entries(value[k]).map(([f, c]) => [f, rewrite(c)]));
    for (const k of SINGLE) if (Object.hasOwn(value, k)) value[k] = Array.isArray(value[k]) ? value[k].map((c) => rewrite(c)) : rewrite(value[k]);
    for (const k of ARRAYS) if (Array.isArray(value[k])) value[k] = value[k].map((c) => rewrite(c));
    return value;
  }
  for (const [key, row] of chosen) definitions[names.get(key)!] = rewrite(row.value, false, key);
  const result = rewrite(schema, true) as Record<string, unknown>;
  if (chosen.length > 0) result.definitions = { ...(isObject(result.definitions) ? result.definitions : {}), ...Object.fromEntries([...names.values()].map((n) => [n, definitions[n]])) };
  if (isObject(result.definitions)) {
    for (const name of [...names.values()].reverse()) {
      const pointer = `#/definitions/${name}`;
      let uses = 0;
      walkSchema(result, (v) => { if (v.$ref === pointer) uses++; return v; }, true);
      if (uses > 1) continue;
      const replacement = result.definitions[name];
      delete result.definitions[name];
      if (uses === 1) Object.assign(result, walkSchema(result, (v) => (v.$ref === pointer && Object.keys(v).length === 1 ? replacement : v), true));
    }
    if (Object.keys(result.definitions).length === 0) delete result.definitions;
  }
  return JSON.stringify(result).length < JSON.stringify(schema).length ? result : schema;
}
