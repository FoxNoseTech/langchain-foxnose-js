/**
 * Pure helpers of `@foxnose/langchain/store`: no I/O, no LangGraph imports.
 *
 * The Python package (`langchain_foxnose.store`) implements the same functions; the
 * namespace encoding and the external id must stay byte-for-byte identical so both
 * packages can share one collection.
 *
 * @module
 */

/**
 * First character of a retired record's namespace. A live namespace string never
 * starts with it: its first label is non-empty and contains no ".".
 */
export const RETIRED_PREFIX = '.';

const FILTER_OPERATORS = ['$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin'];
const PUSHDOWN_RANGE: ReadonlyMap<string, string> = new Map([
  ['$gt', 'gt'],
  ['$gte', 'gte'],
  ['$lt', 'lt'],
  ['$lte', 'lte'],
]);

/**
 * Declared Flux field types (`x-type`) a mirror may have, and the JSON values each
 * accepts.
 */
export const MIRROR_TYPES: readonly string[] = ['string', 'text', 'number', 'integer', 'boolean'];

/** A value the store cannot write as given. */
export class InvalidValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidValueError';
  }
}

/** An object that JSON writes as `{...}`: not an array, a `Date`, a `Map` or a class instance. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

/** `object[key]` for an own property only; a missing key reads as `null`. */
export function own(object: object, key: string): unknown {
  if (!Object.prototype.hasOwnProperty.call(object, key)) return null;
  return (object as Record<string, unknown>)[key] ?? null;
}

function has(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

// --- ordering -----------------------------------------------------------------------

/** Order of two strings by code points (`<` compares UTF-16 units). */
export function compareStrings(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length) {
    const left = a.codePointAt(i) as number;
    const right = b.codePointAt(i) as number;
    if (left !== right) return left - right;
    i += left > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

/** Element-wise order of two label lists; a prefix sorts first. */
export function compareNamespaces(a: readonly string[], b: readonly string[]): number {
  for (let i = 0; i < a.length && i < b.length; i += 1) {
    const order = compareStrings(a[i], b[i]);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

// --- identity -----------------------------------------------------------------------

/** `["users", "u1"]` -> `"users.u1."`; `[]` -> `""`. */
export function encodeNamespace(namespace: readonly string[]): string {
  return namespace.map((label) => `${label}.`).join('');
}

/** Inverse of {@link encodeNamespace} for a live namespace string. */
export function decodeNamespace(encoded: string): string[] {
  if (!encoded.endsWith('.')) {
    throw new Error(`not a store namespace: ${JSON.stringify(encoded)}`);
  }
  return encoded.slice(0, -1).split('.');
}

/**
 * Whether `text` holds a surrogate that is not part of a pair, which UTF-8 cannot
 * hold. (`String.prototype.isWellFormed` is not in Node 18.)
 */
export function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit < 0xd800 || unit > 0xdfff) continue;
    const next = text.charCodeAt(i + 1);
    if (unit > 0xdbff || !(next >= 0xdc00 && next <= 0xdfff)) return true;
    i += 1;
  }
  return false;
}

/** The deduplication id sent as the record `key` on create. */
export async function externalId(namespace: readonly string[], key: string): Promise<string> {
  const raw = `${encodeNamespace(namespace)}\u0000${key}`;
  // TextEncoder would replace a lone surrogate, giving different keys one id.
  if (hasLoneSurrogate(raw)) {
    throw new InvalidValueError('namespace and key must be valid Unicode (lone surrogate found)');
  }
  // Node 18 may lack the global.
  const subtle = globalThis.crypto?.subtle ?? (await import('node:crypto')).webcrypto.subtle;
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(raw));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0'));
  return `lg:${hex.join('')}`;
}

// --- values -------------------------------------------------------------------------

function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value !== 'object') return typeof value;
  return (value as object).constructor?.name ?? 'object';
}

/** Check that `value` is a JSON object the store can write; return it. */
export function validateValue(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new InvalidValueError(`value must be a mapping, got ${typeName(value)}`);
  }
  checkJson(value, 'value');
  return value;
}

// Python also refuses integers beyond +/-(2**53-1), which this package could not read
// exactly. There is no such check here: every JS number is a double and round-trips.
function checkJson(obj: unknown, where: string): void {
  if (obj === null || typeof obj === 'string' || typeof obj === 'boolean') return;
  if (typeof obj === 'number') {
    if (!Number.isFinite(obj)) {
      throw new InvalidValueError(`${where} is ${obj}; JSON has no NaN or Infinity`);
    }
    return;
  }
  if (Array.isArray(obj)) {
    // by index: a hole is `undefined`, which is refused
    for (let i = 0; i < obj.length; i += 1) checkJson(obj[i], `${where}[${i}]`);
    return;
  }
  if (isPlainObject(obj)) {
    const symbols = Object.getOwnPropertySymbols(obj);
    if (symbols.length > 0) {
      throw new InvalidValueError(`${where} has a non-string key ${String(symbols[0])}`);
    }
    for (const [k, v] of Object.entries(obj)) checkJson(v, `${where}.${k}`);
    return;
  }
  throw new InvalidValueError(`${where} is a ${typeName(obj)}, which is not JSON`);
}

/** A detached JSON copy, as the value will be stored. */
export function toJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// --- filter -------------------------------------------------------------------------

function isOperatorObject(value: Record<string, unknown>): boolean {
  return Object.keys(value).some((k) => k.startsWith('$'));
}

/** Throw for an operator LangGraph does not define, or an operand that is not JSON. */
export function validateFilter(filter: Record<string, unknown> | null | undefined): void {
  if (!filter) return;
  Object.values(filter).forEach(validateFilterValue);
  checkJson(filter, 'filter');
}

function validateFilterValue(value: unknown): void {
  if (Array.isArray(value)) {
    value.forEach(validateFilterValue);
  } else if (isPlainObject(value)) {
    if (!isOperatorObject(value)) {
      Object.values(value).forEach(validateFilterValue);
      return;
    }
    for (const [op, operand] of Object.entries(value)) {
      if (!FILTER_OPERATORS.includes(op)) {
        throw new Error(`Unsupported filter operator: ${op}`);
      }
      if ((op === '$in' || op === '$nin') && !Array.isArray(operand)) {
        throw new Error(`${op} needs a list, got ${typeName(operand)}`);
      }
    }
  }
}

/** LangGraph's filter semantics (`InMemoryStore`), applied to one value. */
export function matchesFilter(
  value: Record<string, unknown>,
  filter: Record<string, unknown> | null | undefined,
): boolean {
  if (!filter) return true;
  return Object.entries(filter).every(([k, v]) => compareValues(own(value, k), v));
}

/** `InMemoryStore`'s comparison, with {@link jsonEqual} for equality. */
export function compareValues(itemValue: unknown, filterValue: unknown): boolean {
  if (isPlainObject(filterValue)) {
    if (isOperatorObject(filterValue)) {
      return Object.entries(filterValue).every(([op, operand]) =>
        applyOperator(itemValue, op, operand),
      );
    }
    if (!isPlainObject(itemValue)) return false;
    return Object.entries(filterValue).every(([k, v]) => compareValues(own(itemValue, k), v));
  }
  if (Array.isArray(filterValue)) {
    return (
      Array.isArray(itemValue) &&
      itemValue.length === filterValue.length &&
      filterValue.every((v, i) => compareValues(itemValue[i], v))
    );
  }
  return jsonEqual(itemValue, filterValue);
}

/**
 * Equality of two JSON values, the same in Python and JS.
 *
 * A boolean equals only a boolean (`true` is not `1`); numbers compare by value;
 * strings, `null`, lists (in order) and objects (same keys) compare structurally.
 * `undefined` reads as `null`.
 */
export function jsonEqual(a: unknown, b: unknown): boolean {
  const left = a ?? null;
  const right = b ?? null;
  if (Array.isArray(left)) {
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((v, i) => jsonEqual(v, right[i]))
    );
  }
  if (isPlainObject(left)) {
    if (!isPlainObject(right)) return false;
    const keys = Object.keys(left);
    return (
      keys.length === Object.keys(right).length &&
      keys.every((k) => has(right, k) && jsonEqual(left[k], right[k]))
    );
  }
  // booleans, numbers, strings and null: `===` never equates two types
  return left === right;
}

function applyOperator(value: unknown, operator: string, operand: unknown): boolean {
  switch (operator) {
    case '$eq':
      return jsonEqual(value, operand);
    case '$ne':
      return !jsonEqual(value, operand);
    case '$in':
      return (operand as unknown[]).some((v) => jsonEqual(value, v));
    case '$nin':
      return !(operand as unknown[]).some((v) => jsonEqual(value, v));
  }
  if (!PUSHDOWN_RANGE.has(operator)) throw new Error(`Unsupported operator: ${operator}`);
  // InMemoryStore converts with Number(); here a value that is not a number simply
  // does not match, in Python and JS alike.
  if (typeof value !== 'number' || typeof operand !== 'number') return false;
  if (operator === '$gt') return value > operand;
  if (operator === '$gte') return value >= operand;
  if (operator === '$lt') return value < operand;
  return value <= operand;
}

/**
 * Whether a scalar `value` can be written to, or compared with, a field of the
 * declared type (`null`: type not known, any string, number or boolean).
 */
export function fitsType(value: unknown, declared: string | null): boolean {
  if (typeof value === 'number' && !Number.isFinite(value)) return false;
  if (declared === null) return isScalar(value);
  if (declared === 'string' || declared === 'text') return typeof value === 'string';
  if (declared === 'boolean') return typeof value === 'boolean';
  if (declared === 'number') return typeof value === 'number';
  // an integer field holds only what both packages read exactly
  if (declared === 'integer') return Number.isSafeInteger(value);
  return false;
}

/** The value to write to mirror `field`; throw for one that does not fit. */
export function mirrorValue(field: string, value: unknown, declared: string | null): unknown {
  if (!fitsType(value, declared)) {
    const kind = declared ?? 'string, number or boolean';
    throw new InvalidValueError(
      `value['${field}'] is ${JSON.stringify(value)}, but '${field}' is in ` +
        `filterFields and its field is ${kind}; store a ${kind} there or remove ` +
        'the key from filterFields',
    );
  }
  return declared === 'integer' ? Math.trunc(value as number) : value;
}

export interface Pushdown {
  conditions: Record<string, unknown>[];
  /** Keys whose conditions could be sent if the key were in `filterFields`. */
  unmirrored: string[];
  /** Keys whose conditions Flux cannot evaluate at all. */
  unsupported: string[];
}

/**
 * Flux `where` conditions that narrow the candidates of `filter`.
 *
 * Only conditions whose Flux meaning equals the client check are sent: equality to
 * a string, bool or number, and numeric range operators, on a mirrored key whose
 * declared type fits the operand. The client check stays the authority.
 *
 * With `unmirrored` and `unsupported` both empty, Flux alone selects exactly the
 * matching records.
 */
export function pushdownConditions(
  filter: Record<string, unknown> | null | undefined,
  mirrorTypes: Record<string, string | null>,
): Pushdown {
  const out: Pushdown = { conditions: [], unmirrored: [], unsupported: [] };
  for (const [field, cond] of Object.entries(filter ?? {})) {
    const mirrored = has(mirrorTypes, field);
    const conds = fieldConditions(field, cond, mirrored ? mirrorTypes[field] : null);
    if (conds === null) out.unsupported.push(field);
    else if (!mirrored) out.unmirrored.push(field);
    else out.conditions.push(...conds);
  }
  return out;
}

function fieldConditions(
  field: string,
  cond: unknown,
  declared: string | null,
): Record<string, unknown>[] | null {
  if (isPlainObject(cond)) {
    if (!isOperatorObject(cond)) return null;
    const conds: Record<string, unknown>[] = [];
    for (const [op, operand] of Object.entries(cond)) {
      const range = PUSHDOWN_RANGE.get(op);
      if (op === '$eq' && isScalar(operand) && fitsType(operand, declared)) {
        conds.push({ [`${field}__eq`]: operand });
      } else if (
        range !== undefined &&
        Number.isFinite(operand) &&
        (declared === null || declared === 'number' || declared === 'integer')
      ) {
        conds.push({ [`${field}__${range}`]: operand });
      } else {
        return null;
      }
    }
    return conds;
  }
  if (isScalar(cond) && fitsType(cond, declared)) return [{ [`${field}__eq`]: cond }];
  return null;
}

function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number';
}

// --- text ---------------------------------------------------------------------------

/** Split a LangGraph path into its parts, as the Python `tokenize_path` does. */
export function tokenizePath(path: string): string[] {
  const tokens: string[] = [];
  let current = '';
  const flush = () => {
    if (current) tokens.push(current);
    current = '';
  };
  let i = 0;
  while (i < path.length) {
    const char = path[i];
    if (char === '[' || char === '{') {
      flush();
      const close = char === '[' ? ']' : '}';
      let depth = 1;
      let token = char;
      i += 1;
      while (i < path.length && depth > 0) {
        if (path[i] === char) depth += 1;
        else if (path[i] === close) depth -= 1;
        token += path[i];
        i += 1;
      }
      tokens.push(token);
      continue;
    }
    if (char === '.') flush();
    else current += char;
    i += 1;
  }
  flush();
  return tokens;
}

function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    isPlainObject(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => compareStrings(a, b)))
      : v,
  );
}

/** The text of a value found at a path (booleans read as in Python: `True`, `False`). */
function leafText(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (typeof value === 'boolean') return [value ? 'True' : 'False'];
  if (typeof value === 'string' || typeof value === 'number') return [String(value)];
  return [sortedJson(value)];
}

/** Port of the Python `get_text_at_path`; the JS LangGraph function differs from it. */
export function getTextAtPath(obj: unknown, path: string): string[] {
  if (!path || path === '$') return [sortedJson(obj)];
  return extractFrom(obj, tokenizePath(path), 0);
}

function extractFrom(obj: unknown, tokens: string[], pos: number): string[] {
  if (pos >= tokens.length) return leafText(obj);
  const token = tokens[pos];
  const descend = (value: unknown) => extractFrom(value, tokens, pos + 1);

  if (token.startsWith('[') && token.endsWith(']')) {
    if (!Array.isArray(obj)) return [];
    const index = token.slice(1, -1);
    if (index === '*') return obj.flatMap(descend);
    if (!/^\s*[+-]?\d+(_\d+)*\s*$/.test(index)) return [];
    let i = Number(index.replace(/_/g, ''));
    if (i < 0) i += obj.length;
    return i >= 0 && i < obj.length ? descend(obj[i]) : [];
  }
  if (token.startsWith('{') && token.endsWith('}')) {
    if (!isPlainObject(obj)) return [];
    const results: string[] = [];
    for (const field of token.slice(1, -1).split(',')) {
      const nested = tokenizePath(field.trim());
      if (nested.length === 0) continue;
      let current: unknown = obj;
      for (const part of nested) {
        current = isPlainObject(current) ? own(current, part) : null;
        if (current === null) break;
      }
      results.push(...leafText(current));
    }
    return results;
  }
  if (token === '*') {
    if (Array.isArray(obj)) return obj.flatMap(descend);
    return isPlainObject(obj) ? Object.values(obj).flatMap(descend) : [];
  }
  return isPlainObject(obj) && has(obj, token) ? descend(obj[token]) : [];
}

/** The text to store for search: each path's text, joined with newlines. */
export function extractText(value: Record<string, unknown>, paths: readonly string[]): string {
  const texts: string[] = [];
  for (const path of paths) {
    // The Python package writes this JSON with a space after "," and ":"; the
    // difference is only whitespace in the searched text.
    if (path === '$') texts.push(JSON.stringify(value));
    else texts.push(...getTextAtPath(value, path).filter(Boolean));
  }
  return texts.join('\n');
}

// --- namespaces ---------------------------------------------------------------------

/** The labels of a match path before its first wildcard. */
export function literalPrefix(path: readonly string[]): string[] {
  const wildcard = path.indexOf('*');
  return path.slice(0, wildcard === -1 ? path.length : wildcard);
}

/** `InMemoryStore`'s check of one match condition. */
export function namespaceMatches(
  namespace: readonly string[],
  matchType: string,
  path: readonly string[],
): boolean {
  if (namespace.length < path.length) return false;
  if (matchType !== 'prefix' && matchType !== 'suffix') {
    throw new Error(`Unsupported match type: ${matchType}`);
  }
  const start = matchType === 'prefix' ? 0 : namespace.length - path.length;
  return path.every((label, i) => label === '*' || namespace[start + i] === label);
}

/** Filter, truncate, deduplicate, sort and slice, as `InMemoryStore` does. */
export function selectNamespaces(
  namespaces: Iterable<readonly string[]>,
  conditions: ReadonlyArray<readonly [string, readonly string[]]>,
  maxDepth: number | null | undefined,
  limit: number,
  offset: number,
): string[][] {
  const unique = new Map<string, string[]>();
  for (const namespace of namespaces) {
    if (!conditions.every(([type, path]) => namespaceMatches(namespace, type, path))) continue;
    const truncated = namespace.slice(0, maxDepth ?? namespace.length);
    unique.set(JSON.stringify(truncated), truncated);
  }
  return [...unique.values()].sort(compareNamespaces).slice(offset, offset + limit);
}

// --- cursors ------------------------------------------------------------------------

/** A list response whose `next` is present but carries no usable cursor. */
export class MalformedCursorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MalformedCursorError';
  }
}

/**
 * The `next` cursor token of a list response, or `null` on the last page.
 *
 * Only the token is used; the request is rebuilt by the store, so a `next` URL can
 * never send the store's credentials elsewhere. A `next` that is present but holds
 * no token throws {@link MalformedCursorError}: treating it as the last page would
 * return partial results without saying so.
 */
export function nextToken(response: unknown): string | null {
  const url = isPlainObject(response) ? response.next : null;
  if (url === null || url === undefined) return null;
  const notUrl = `the response's next cursor is not a URL: ${JSON.stringify(url)}`;
  if (typeof url !== 'string' || !url) throw new MalformedCursorError(notUrl);
  let values: string[];
  try {
    values = new URL(url, 'http://relative.invalid').searchParams.getAll('next');
  } catch {
    throw new MalformedCursorError(notUrl);
  }
  const token = values.find(Boolean);
  if (token === undefined) {
    throw new MalformedCursorError(
      `the response's next URL holds no cursor: ${JSON.stringify(url)}`,
    );
  }
  return token;
}

// --- schema -------------------------------------------------------------------------

/**
 * A `_schema` property's field type: its `x-type` (`"string"`, `"json"`,
 * `"integer"`, `"text[]"` ...), or `null` when absent.
 */
export function declaredType(prop: unknown): string | null {
  if (!isPlainObject(prop)) return null;
  const xType = prop['x-type'];
  return typeof xType === 'string' ? xType : null;
}

function schemaBlocks(schema: unknown) {
  const jsonSchema =
    isPlainObject(schema) && isPlainObject(schema.json_schema) ? schema.json_schema : {};
  const properties = isPlainObject(jsonSchema.properties) ? jsonSchema.properties : {};
  return { jsonSchema, properties };
}

/** The declared type of each mirror field, from a `_schema` answer. */
export function mirrorTypes(
  schema: unknown,
  filterFields: readonly string[],
): Record<string, string | null> {
  const { properties } = schemaBlocks(schema);
  return Object.fromEntries(
    filterFields.map((field) => {
      const declared = declaredType(own(properties, field));
      return [field, declared !== null && MIRROR_TYPES.includes(declared) ? declared : null];
    }),
  );
}

export interface SchemaExpectation {
  namespaceField: string;
  keyField: string;
  valueField: string;
  textField: string | null;
  searchFields: readonly string[] | null;
  filterFields: readonly string[];
}

function stringSet(value: unknown): Set<unknown> {
  return new Set(Array.isArray(value) ? value : []);
}

const STRING_TYPES: readonly string[] = ['string', 'text'];

/** What keeps a collection's `_schema` answer from serving the store. */
export function schemaProblems(schema: unknown, expected: SchemaExpectation): string[] {
  if (!isPlainObject(schema)) return ['the _schema response is not an object'];
  const { namespaceField, keyField, valueField, textField, searchFields, filterFields } = expected;
  const { jsonSchema, properties } = schemaBlocks(schema);
  const required = stringSet(jsonSchema.required);
  const filterable = stringSet(schema.filterable_fields);
  const searchable = stringSet(schema.searchable_fields);
  const actions = stringSet(schema.actions);

  const problems: string[] = [];
  for (const action of ['get_one', 'get_many', 'create', 'update']) {
    if (!actions.has(action)) {
      problems.push(`the Flux API does not allow ${action} on the collection`);
    }
  }
  for (const field of [namespaceField, keyField]) {
    if (!has(properties, field)) {
      problems.push(`'${field}' is not a field of the collection (a string field)`);
    } else if (!filterable.has(field)) {
      problems.push(`'${field}' is not a filterable (searchable string) field`);
    }
  }
  if (!has(properties, valueField)) {
    problems.push(`'${valueField}' is not a field of the collection (a json field)`);
  }
  let queryFields = searchFields ?? [];
  if (textField !== null) {
    if (!has(properties, textField)) {
      problems.push(`'${textField}' is not a field of the collection (a text field)`);
    }
    queryFields = searchFields ?? [textField];
  }
  for (const field of queryFields) {
    if (field === textField && !has(properties, field)) continue; // reported above
    if (has(properties, field)) {
      if (!STRING_TYPES.includes(declaredType(properties[field]) ?? '')) {
        problems.push(`search field '${field}' must be a string or text field`);
      }
      if (!searchable.has(field)) problems.push(`'${field}' is not searchable`);
    } else {
      problems.push(`search field '${field}' is not a field of the collection`);
    }
  }
  for (const field of filterFields) {
    if (!has(properties, field)) {
      problems.push(`filter field '${field}' is not a field of the collection`);
    } else if (!filterable.has(field)) {
      problems.push(`filter field '${field}' is not filterable`);
    }
  }
  const typed: Array<[string, readonly string[], string]> = [
    [namespaceField, STRING_TYPES, 'a string field'],
    [keyField, STRING_TYPES, 'a string field'],
    [valueField, ['json'], 'a json field'],
  ];
  if (textField !== null) typed.push([textField, STRING_TYPES, 'a string or text field']);
  for (const field of filterFields) {
    typed.push([field, MIRROR_TYPES, 'a string, text, number, integer or boolean field']);
  }
  for (const [field, allowed, wanted] of typed) {
    const prop = own(properties, field);
    if (prop === null) continue; // a missing field is reported above
    const declared = declaredType(prop);
    if (declared === null || !allowed.includes(declared)) {
      problems.push(`'${field}' must be ${wanted}, not ${declared || 'untyped'}`);
    }
    if (isPlainObject(prop) && prop['x-localizable']) {
      problems.push(`'${field}' must not be localizable`);
    }
  }
  const optional = [valueField, ...(textField ? [textField] : []), ...filterFields];
  for (const field of optional) {
    if (required.has(field)) {
      problems.push(
        `'${field}' is required; it must be optional because delete writes only ` +
          `'${namespaceField}' and '${keyField}'`,
      );
    }
  }
  return problems;
}
