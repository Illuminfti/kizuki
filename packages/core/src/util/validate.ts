export type ValidationResult<T> =
  { ok: true; value: T } | { ok: false; errors: string[] };

export type ExactJson =
  | null
  | boolean
  | number
  | string
  | ExactJson[]
  | { [key: string]: ExactJson };

export interface ExactJsonLimits {
  maxDepth: number;
  maxKeysPerObject: number;
  maxArrayLength: number;
  maxStringBytes: number;
  maxKeyBytes: number;
  maxTotalBytes: number;
}

type JsonBudget = { used: number; overflowed: boolean };

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Plain data object only: rejects arrays, null, and class instances, so a
 * validated `metadata` bag round-trips through JSON unchanged.
 */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Capture own data properties without invoking caller-owned accessors. */
export function snapshotDataRecord(
  value: unknown,
  path: string,
  errors: string[],
  maxKeys: number,
): Record<string, unknown> | undefined {
  const snapshot = copyDataRecord(value, path, errors, maxKeys);
  return snapshot === undefined ? undefined : Object.freeze(snapshot);
}

// Keep the first pass shallow. All descriptors must be observed before any
// child is visited, including when a later child is an invalid value.
function copyDataRecord(
  value: unknown, path: string, errors: string[], maxKeys: number,
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    errors.push(`${path}: must be a plain object`);
    return undefined;
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length > maxKeys) {
    errors.push(`${path}: exceeds max key count ${maxKeys}`);
    return undefined;
  }
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    if (typeof key !== "string") {
      errors.push(`${path}: symbol keys are not JSON`);
      return undefined;
    }
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (property === undefined || !property.enumerable || !Object.hasOwn(property, "value")) {
      errors.push(`${path}: only enumerable data properties are allowed`);
      return undefined;
    }
    out[key] = property.value;
  }
  return out;
}

/** A dense data array; reject named, hidden, symbol and accessor properties. */
export function snapshotDataArray(
  value: unknown,
  path: string,
  maxLength: number,
  errors: string[],
): readonly unknown[] | undefined {
  const snapshot = copyDataArray(value, path, maxLength, errors);
  return snapshot === undefined ? undefined : Object.freeze(snapshot);
}

function copyDataArray(
  value: unknown, path: string, maxLength: number, errors: string[],
): unknown[] | undefined {
  if (!Array.isArray(value)) {
    errors.push(`${path}: must be an array`);
    return undefined;
  }
  const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
  if (!Number.isSafeInteger(length) || length < 0 || length > maxLength) {
    errors.push(`${path}: exceeds max array length ${maxLength}`);
    return undefined;
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== length + 1 || keys.some((key) =>
    key !== "length" && (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= length)
  )) {
    errors.push(`${path}: sparse arrays and extra properties are not JSON`);
    return undefined;
  }
  const items: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const property = Object.getOwnPropertyDescriptor(value, String(index));
    if (property === undefined || !property.enumerable || !Object.hasOwn(property, "value")) {
      errors.push(`${path}[${index}]: only enumerable data properties are allowed`);
      return undefined;
    }
    items.push(property.value);
  }
  return items;
}

export function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/**
 * Snapshot attacker-controlled data into frozen exact JSON: no cycles,
 * accessors, non-finite numbers, or prototype-polluting keys. The clone is
 * what later hashing and persistence must observe.
 */
export function cloneExactJson(
  value: unknown,
  path: string,
  limits: ExactJsonLimits,
  errors: string[],
): ExactJson | undefined {
  const before = errors.length;
  const budget = { used: 0, overflowed: false };
  const cloned = walkExactJson(
    value,
    path,
    1,
    limits,
    errors,
    budget,
    new WeakSet<object>(),
  );
  return errors.length > before ? undefined : cloned;
}

function walkExactJson(
  value: unknown,
  path: string,
  depth: number,
  limits: ExactJsonLimits,
  errors: string[],
  budget: JsonBudget,
  stack: WeakSet<object>,
): ExactJson | undefined {
  if (budget.overflowed) return undefined;
  if (value === null) {
    charge(budget, 4, path, limits, errors);
    return null;
  }

  switch (typeof value) {
    case "boolean":
      charge(budget, value ? 4 : 5, path, limits, errors);
      return value;
    case "number":
      if (!Number.isFinite(value)) {
        errors.push(`${path}: must be a finite JSON number`);
        return undefined;
      }
      charge(budget, utf8ByteLength(JSON.stringify(value)), path, limits, errors);
      return value;
    case "string": {
      const bytes = utf8ByteLength(value);
      if (bytes > limits.maxStringBytes) {
        errors.push(`${path}: exceeds ${limits.maxStringBytes} UTF-8 bytes`);
        return undefined;
      }
      charge(budget, utf8ByteLength(JSON.stringify(value)), path, limits, errors);
      return value;
    }
    case "object":
      break;
    default:
      errors.push(`${path}: must be exact JSON`);
      return undefined;
  }

  if (depth > limits.maxDepth) {
    errors.push(`${path}: exceeds max nesting depth ${limits.maxDepth}`);
    return undefined;
  }
  if (stack.has(value)) {
    errors.push(`${path}: cycle`);
    return undefined;
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    errors.push(`${path}: symbol keys are not JSON`);
    return undefined;
  }

  if (Array.isArray(value)) {
    return cloneArray(value, path, depth, limits, errors, budget, stack);
  }
  if (!isPlainObject(value)) {
    errors.push(`${path}: must be a plain object`);
    return undefined;
  }
  return cloneObject(value, path, depth, limits, errors, budget, stack);
}

function cloneArray(
  value: unknown[],
  path: string,
  depth: number,
  limits: ExactJsonLimits,
  errors: string[],
  budget: JsonBudget,
  stack: WeakSet<object>,
): ExactJson[] | undefined {
  const snapshot = copyDataArray(value, path, limits.maxArrayLength, errors);
  if (snapshot === undefined) return undefined;

  stack.add(value);
  charge(budget, 2, path, limits, errors);
  for (let index = 0; index < snapshot.length; index += 1) {
    if (index > 0) charge(budget, 1, path, limits, errors);
    const item = walkExactJson(
      snapshot[index],
      `${path}[${index}]`,
      depth + 1,
      limits,
      errors,
      budget,
      stack,
    );
    if (item === undefined) {
      stack.delete(value);
      return undefined;
    }
    snapshot[index] = item;
  }
  stack.delete(value);
  return Object.freeze(snapshot) as ExactJson[];
}

function cloneObject(
  value: Record<string, unknown>,
  path: string,
  depth: number,
  limits: ExactJsonLimits,
  errors: string[],
  budget: JsonBudget,
  stack: WeakSet<object>,
): { [key: string]: ExactJson } | undefined {
  const snapshot = copyDataRecord(value, path, errors, limits.maxKeysPerObject);
  if (snapshot === undefined) return undefined;
  const keys = Object.keys(snapshot);

  stack.add(value);
  charge(budget, 2, path, limits, errors);
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]!;
    if (FORBIDDEN_KEYS.has(key)) {
      errors.push(`${path}: reserved key is not allowed`);
      stack.delete(value);
      return undefined;
    }
    if (utf8ByteLength(key) > limits.maxKeyBytes) {
      errors.push(`${path}: key exceeds ${limits.maxKeyBytes} UTF-8 bytes`);
      stack.delete(value);
      return undefined;
    }
    if (index > 0) charge(budget, 1, path, limits, errors);
    charge(budget, utf8ByteLength(JSON.stringify(key)) + 1, path, limits, errors);
    const cloned = walkExactJson(
      snapshot[key],
      `${path}.field[${index}]`,
      depth + 1,
      limits,
      errors,
      budget,
      stack,
    );
    if (cloned === undefined) {
      stack.delete(value);
      return undefined;
    }
    // The local snapshot has no prototype and contains only own data
    // properties. Replace each value in place before freezing it once.
    snapshot[key] = cloned;
  }
  stack.delete(value);
  return Object.freeze(snapshot) as { [key: string]: ExactJson };
}

function charge(
  budget: JsonBudget,
  bytes: number,
  path: string,
  limits: ExactJsonLimits,
  errors: string[],
): void {
  budget.used += bytes;
  if (!budget.overflowed && budget.used > limits.maxTotalBytes) {
    budget.overflowed = true;
    errors.push(`${path}: exceeds ${limits.maxTotalBytes} UTF-8 bytes`);
  }
}

/** One optional Markdown code fence around a JSON reply is formatting, not schema. */
const JSON_CODE_FENCE = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/;

export function unwrapJsonCodeFence(text: string): string {
  const source = text.trim();
  const fenced = JSON_CODE_FENCE.exec(source);
  return fenced?.[1] === undefined ? source : fenced[1].trim();
}
