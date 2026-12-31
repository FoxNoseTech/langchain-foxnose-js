/**
 * LangGraph long-term memory in a FoxNose collection.
 *
 * {@link FoxNoseStore} implements LangGraph's `BaseStore` over the Flux API. It is
 * the `@foxnose/langchain/store` entry point and needs
 * `@langchain/langgraph-checkpoint`, an optional peer dependency.
 *
 * @module
 */

import {
  BaseStore,
  InvalidNamespaceError,
  type Item,
  type Operation,
  type OperationResults,
  type SearchItem,
} from '@langchain/langgraph-checkpoint';
import type { FluxClient } from '@foxnose/sdk';

import {
  MalformedCursorError,
  RETIRED_PREFIX,
  compareNamespaces,
  compareStrings,
  decodeNamespace,
  encodeNamespace,
  externalId,
  extractText,
  hasLoneSurrogate,
  isPlainObject,
  literalPrefix,
  matchesFilter,
  mirrorTypes,
  mirrorValue,
  nextToken,
  own,
  pushdownConditions,
  schemaProblems,
  selectNamespaces,
  toJson,
  validateFilter,
  validateValue,
} from './store-logic.js';
import { type TrustMetadata, trustMetadata } from './trust.js';

/** Flux answers at most this many records per request, and ranked results are never paged. */
const PAGE = 100;
/** Pairs per lookup request; with retired records included each pair is two conditions. */
const LOOKUP_CHUNK = 25;
/** Flux embeds queries of at least this many characters; shorter ones use text mode. */
const MIN_VECTOR_QUERY = 3;

/** The collection or its connection cannot serve a store operation as asked. */
export class FoxNoseStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FoxNoseStoreError';
  }
}

/**
 * The record's trust metadata. The properties are present only when the record
 * carries it, and mean what they mean in the Document metadata of the retriever.
 */
export type ItemTrust = Partial<TrustMetadata>;

/** An `Item` with the record's trust metadata. */
export interface FoxNoseItem extends Item, ItemTrust {}

/** A `SearchItem` with the record's trust metadata. */
export interface FoxNoseSearchItem extends SearchItem, ItemTrust {}

/**
 * What a write declares about its content, sent unchanged as `provenance`, e.g.
 * `{ untrusted_fields: ['value'], source: 'support-inbox' }`.
 */
export type FoxNoseProvenance = Record<string, unknown>;

/** How a `query` is searched. */
export type FoxNoseStoreSearchMode = 'hybrid' | 'vector' | 'text';

/** Configuration for {@link FoxNoseStore}. */
export interface FoxNoseStoreInput {
  /** A FoxNose Flux client with read and write access. */
  client: FluxClient;
  /** The collection that holds the items, e.g. `memories` or `users/<owner_key>/memories`. */
  collectionPath: string;
  /** String field for the namespace. @default 'namespace' */
  namespaceField?: string;
  /** String field for the item key. @default 'key' */
  keyField?: string;
  /** JSON field for the value. @default 'value' */
  valueField?: string;
  /**
   * Text field that receives the text to search, or `null` to store none (then
   * queries search `searchFields`). @default 'text'
   */
  textField?: string | null;
  /**
   * Paths of the value whose text goes into `textField`, in LangGraph's path syntax.
   * `['$']` is the whole value as JSON. The `index` of `put` overrides it per item
   * and `index: false` stores no text. @default ['$']
   */
  indexFields?: string[];
  /**
   * Top-level value keys copied into record fields of the same name, so filters on
   * them run in Flux as well as in the client.
   */
  filterFields?: string[];
  /** Queries shorter than 3 characters use `'text'`. @default 'hybrid' */
  searchMode?: FoxNoseStoreSearchMode;
  /**
   * Fields a query searches, each `textField` or one of `filterFields`.
   * Defaults to `[textField]`.
   */
  searchFields?: string[];
  /** Minimum similarity for vector and hybrid search; Flux's default applies when unset. */
  similarityThreshold?: number;
  /** Sent with every write, e.g. `{ untrusted_fields: ['value', 'text'] }`. */
  provenance?: FoxNoseProvenance;
  /**
   * Most records one search without a query or one `listNamespaces` reads before it
   * throws {@link FoxNoseStoreError}. @default 2000
   */
  maxScan?: number;
  /**
   * Read the collection's schema before the first operation and throw
   * {@link FoxNoseStoreError} if it cannot hold the store. @default true
   */
  checkSchema?: boolean;
}

interface Pair {
  namespace: string[];
  key: string;
}

interface FluxRecord {
  _sys: Record<string, any>;
  data: Record<string, any>;
}

interface GetOp extends Pair {
  type: 'get';
}

interface SearchOp {
  type: 'search';
  namespacePrefix: string[];
  filter?: Record<string, unknown>;
  limit: number;
  offset: number;
  query?: string;
}

interface PutOp extends Pair {
  type: 'put';
  value: Record<string, unknown> | null;
  index?: false | string[];
}

interface ListOp {
  type: 'list';
  matchConditions: ReadonlyArray<readonly [string, string[]]>;
  maxDepth?: number;
  limit: number;
  offset: number;
}

type ParsedOp = GetOp | SearchOp | PutOp | ListOp;

const pairId = (namespace: string[], key: string): string => JSON.stringify([namespace, key]);

function checkLabels(namespace: unknown): asserts namespace is string[] {
  if (!Array.isArray(namespace)) {
    throw new InvalidNamespaceError(`Namespace must be an array of strings. Got ${namespace}`);
  }
  for (const label of namespace as unknown[]) {
    if (typeof label !== 'string') {
      throw new InvalidNamespaceError(
        `Invalid namespace label '${String(label)}' found in ${namespace}. ` +
          `Namespace labels must be strings, but got ${typeof label}.`,
      );
    }
    if (!label) {
      throw new InvalidNamespaceError(
        `Namespace labels cannot be empty strings. Got '${label}' in ${namespace}`,
      );
    }
    const bad = [
      ['.', "periods ('.')"],
      [':', "colons (':')"],
      ['\0', "NUL bytes ('\\x00')"],
    ].find(([char]) => label.includes(char));
    if (bad) {
      throw new InvalidNamespaceError(
        `Invalid namespace label '${label}' found in ${namespace}. ` +
          `Namespace labels cannot contain ${bad[1]}.`,
      );
    }
    if (hasLoneSurrogate(label)) {
      throw new InvalidNamespaceError(
        `Invalid namespace label ${JSON.stringify(label)} found in ${JSON.stringify(namespace)}. ` +
          'Namespace labels must be valid Unicode text (no lone surrogates).',
      );
    }
  }
}

function checkPutNamespace(namespace: unknown): void {
  checkLabels(namespace);
  if (namespace.length === 0) {
    throw new InvalidNamespaceError('Namespace cannot be empty.');
  }
  if (namespace[0] === 'langgraph') {
    throw new InvalidNamespaceError(
      `Root label for namespace cannot be "langgraph". Got: ${namespace}`,
    );
  }
}

function checkKey(key: unknown): void {
  if (typeof key !== 'string') {
    throw new Error(`key must be a string, got ${typeof key}`);
  }
  if (hasLoneSurrogate(key)) {
    throw new Error(`key ${JSON.stringify(key)} must be valid Unicode text (no lone surrogates)`);
  }
}

function checkWindow(limit: number, offset: number): void {
  if (limit < 0 || offset < 0) throw new Error('limit and offset cannot be negative');
}

/** Tell the operations apart as LangGraph's `InMemoryStore` does, and validate one. */
function parseOp(operation: Operation): ParsedOp {
  const op = operation as any;
  if (op !== null && typeof op === 'object') {
    if ('namespacePrefix' in op) {
      const { namespacePrefix, filter, query } = op;
      const limit = op.limit ?? 10;
      const offset = op.offset ?? 0;
      checkLabels(namespacePrefix);
      validateFilter(filter);
      checkWindow(limit, offset);
      return { type: 'search', namespacePrefix, filter, limit, offset, query };
    }
    if ('value' in op && 'namespace' in op) {
      const { namespace, key, value, index } = op;
      checkKey(key);
      if (value === null) {
        checkLabels(namespace);
      } else {
        checkPutNamespace(namespace);
        validateValue(value);
        if (
          index !== undefined &&
          index !== null &&
          index !== false &&
          !(Array.isArray(index) && index.every((p) => typeof p === 'string'))
        ) {
          throw new Error('index must be false, undefined or a list of paths');
        }
      }
      return { type: 'put', namespace, key, value, index: index ?? undefined };
    }
    if ('namespace' in op && 'key' in op) {
      checkLabels(op.namespace);
      checkKey(op.key);
      return { type: 'get', namespace: op.namespace, key: op.key };
    }
    if ('matchConditions' in op || 'maxDepth' in op || ('limit' in op && 'offset' in op)) {
      const limit = op.limit ?? 100;
      const offset = op.offset ?? 0;
      const matchConditions = (op.matchConditions ?? []).map((condition: any) => {
        const { matchType, path } = condition;
        checkLabels(Array.isArray(path) ? path.filter((p) => p !== '*') : path);
        if (matchType !== 'prefix' && matchType !== 'suffix') {
          throw new Error(`Unsupported match type: ${matchType}`);
        }
        return [matchType, path] as const;
      });
      checkWindow(limit, offset);
      return { type: 'list', matchConditions, maxDepth: op.maxDepth, limit, offset };
    }
  }
  throw new Error(`Unknown operation: ${JSON.stringify(op)}`);
}

function checkFieldName(option: string, name: unknown): string {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error(`${option} must be a non-empty string`);
  }
  if (name.startsWith('_')) {
    throw new Error(`${option} cannot start with '_': '${name}'`);
  }
  return name;
}

function checkStringList(option: string, value: unknown, what: string): void {
  if (value !== undefined && !(Array.isArray(value) && value.every((v) => typeof v === 'string'))) {
    throw new Error(`${option} must be a list of ${what}`);
  }
}

function parseTime(value: unknown): Date {
  const date = typeof value === 'string' ? new Date(value) : null;
  if (date === null || Number.isNaN(date.getTime())) {
    throw new FoxNoseStoreError(`record timestamp is missing or not a string: ${String(value)}`);
  }
  return date;
}

function isExternalIdConflict(error: unknown): boolean {
  const { statusCode, errorCode } = (error ?? {}) as { statusCode?: number; errorCode?: string };
  return statusCode === 409 && errorCode === 'external_id_conflict';
}

/**
 * LangGraph long-term memory stored in a FoxNose collection.
 *
 * Every item is one record of `collectionPath`. Its data holds the namespace, the
 * key, the whole value in a `json` field, and optionally the text to search and
 * copies ("mirrors") of value keys to filter on in Flux:
 *
 * | field (option)   | FoxNose type       | content                                        |
 * |------------------|--------------------|------------------------------------------------|
 * | `namespaceField` | string             | namespace labels joined with `.`, plus a `.`   |
 * | `keyField`       | string             | the item key                                   |
 * | `valueField`     | json               | the value, read back exactly as written        |
 * | `textField`      | text, vectorizable | text taken from `indexFields`                  |
 * | `filterFields`   | as the value       | copies of those top-level value keys           |
 *
 * The Flux API must allow `get_one`, `get_many`, `create` and `update` on the
 * collection, and the key needs read, create and update access.
 *
 * `delete` retires the record instead of removing it: the record keeps its key,
 * loses its value, and its namespace gets a leading `.`, which hides it from every
 * store operation. Earlier revisions keep the old value until revision retention
 * removes them; erase a record permanently with the Management API or the dashboard.
 * Putting the same namespace and key again revives the record.
 *
 * FoxNose has no record expiry, so TTL is not supported. With screened guardrails a
 * write can be held for screening: the call succeeds and reads return the previous
 * value until the write is released.
 *
 * @example
 * ```ts
 * import { FluxClient, SimpleKeyAuth } from '@foxnose/sdk';
 * import { FoxNoseStore } from '@foxnose/langchain/store';
 *
 * const store = new FoxNoseStore({
 *   client: new FluxClient({
 *     baseUrl: 'https://<env_key>.fxns.io',
 *     apiPrefix: 'agent',
 *     auth: new SimpleKeyAuth('pk', 'sk'),
 *   }),
 *   collectionPath: 'memories',
 * });
 * await store.put(['users', 'u1', 'memories'], 'food', { content: 'Likes ramen' });
 * await store.search(['users', 'u1'], { query: 'what does the user eat?' });
 * ```
 */
export class FoxNoseStore extends BaseStore {
  private readonly client: FluxClient;
  private readonly collectionPath: string;
  private readonly namespaceField: string;
  private readonly keyField: string;
  private readonly valueField: string;
  private readonly textField: string | null;
  private readonly indexFields: string[];
  private readonly filterFields: string[];
  private readonly searchMode: FoxNoseStoreSearchMode;
  private readonly searchFields: string[] | null;
  private readonly similarityThreshold?: number;
  private readonly provenance?: FoxNoseProvenance;
  private readonly maxScan: number;
  private readonly contentFields: string[];
  /** The schema check in flight or passed; `null` until one is started or after a failure. */
  private schemaCheck: Promise<void> | null;
  private mirrorTypes: Record<string, string | null>;

  constructor(fields: FoxNoseStoreInput) {
    super();
    const {
      client,
      collectionPath,
      namespaceField = 'namespace',
      keyField = 'key',
      valueField = 'value',
      textField = 'text',
      indexFields,
      filterFields = [],
      searchMode = 'hybrid',
      searchFields,
      similarityThreshold,
      provenance,
      maxScan = 2000,
      checkSchema = true,
    } = fields;
    if (!client) {
      throw new Error("'client' (FluxClient) is required.");
    }
    if (typeof collectionPath !== 'string' || !/[^/ ]/.test(collectionPath)) {
      throw new Error('collectionPath must be a non-empty string');
    }
    const ownFields = [
      checkFieldName('namespaceField', namespaceField),
      checkFieldName('keyField', keyField),
      checkFieldName('valueField', valueField),
    ];
    if (textField !== null) ownFields.push(checkFieldName('textField', textField));
    if (new Set(ownFields).size !== ownFields.length) {
      throw new Error(`the store's field names must be distinct: ${ownFields.join(', ')}`);
    }
    checkStringList('filterFields', filterFields, 'field names');
    const mirrors = filterFields.map((f) => checkFieldName('filterFields entry', f));
    const clash = mirrors.filter((f) => ownFields.includes(f)).sort(compareStrings);
    if (clash.length > 0) {
      throw new Error(`filterFields cannot reuse the store's own fields: ${clash.join(', ')}`);
    }
    if (new Set(mirrors).size !== mirrors.length) {
      throw new Error('filterFields has duplicates');
    }
    if (!['hybrid', 'vector', 'text'].includes(searchMode)) {
      throw new Error(`searchMode must be 'hybrid', 'vector' or 'text', got '${searchMode}'`);
    }
    checkStringList('indexFields', indexFields, 'paths');
    checkStringList('searchFields', searchFields, 'field names');
    const unwritten = (searchFields ?? []).filter((f) => f !== textField && !mirrors.includes(f));
    if (unwritten.length > 0) {
      throw new Error(
        `searchFields ${JSON.stringify(unwritten)} are not written by the store: each entry ` +
          'must be textField or a key in filterFields',
      );
    }
    if (provenance !== undefined) {
      if (!isPlainObject(provenance)) {
        throw new Error('provenance must be an object');
      }
      // @foxnose/sdk 0.6-0.8 take no write options and would silently drop it.
      if (!(client.updateResource?.length >= 4)) {
        throw new Error('provenance needs @foxnose/sdk 0.9 or later');
      }
    }
    if (!Number.isInteger(maxScan) || maxScan < 1) {
      throw new Error('maxScan must be a positive integer');
    }

    this.client = client;
    this.collectionPath = collectionPath;
    this.namespaceField = namespaceField;
    this.keyField = keyField;
    this.valueField = valueField;
    this.textField = textField;
    this.indexFields = indexFields ? [...indexFields] : ['$'];
    this.filterFields = mirrors;
    this.searchMode = searchMode;
    this.searchFields = searchFields ? [...searchFields] : null;
    this.similarityThreshold = similarityThreshold;
    this.provenance = provenance ? { ...provenance } : undefined;
    this.maxScan = maxScan;
    this.schemaCheck = checkSchema ? null : Promise.resolve();
    this.mirrorTypes = Object.fromEntries(mirrors.map((f) => [f, null]));
    this.contentFields = [valueField, ...mirrors, ...(textField !== null ? [textField] : [])];
  }

  // --- BaseStore --------------------------------------------------------------------

  override get(namespace: string[], key: string): Promise<FoxNoseItem | null> {
    return super.get(namespace, key);
  }

  override search(
    namespacePrefix: string[],
    options?: Parameters<BaseStore['search']>[1],
  ): Promise<FoxNoseSearchItem[]> {
    return super.search(namespacePrefix, options);
  }

  /**
   * Run operations. Reads see the state before the batch's writes; of several puts
   * of one item the last wins. Writes are sequential and never retried: a failed
   * write throws and earlier writes are kept.
   */
  async batch<Op extends Operation[]>(operations: Op): Promise<OperationResults<Op>> {
    const ops = operations.map(parseOp);
    const results: unknown[] = ops.map(() => null);
    if (ops.length === 0) return results as OperationResults<Op>;
    await this.ensureSchema();

    // Every put's record is built before any read or write, so a value that
    // cannot be stored fails the whole batch without side effects.
    const puts = new Map<string, PutOp>();
    for (const op of ops) {
      // the last op wins, at the first op's position
      if (op.type === 'put') puts.set(pairId(op.namespace, op.key), op);
    }
    const prepared = new Map<string, Record<string, unknown>>();
    for (const [id, op] of puts) {
      if (op.value !== null) prepared.set(id, this.recordData(op, op.value));
    }

    const gets = ops.filter((op): op is GetOp => op.type === 'get');
    if (gets.length > 0) {
      const found = await this.lookup(gets, false);
      ops.forEach((op, i) => {
        if (op.type !== 'get') return;
        const record = found.get(pairId(op.namespace, op.key));
        results[i] = record ? this.toItem(record) : null;
      });
    }

    for (const [i, op] of ops.entries()) {
      if (op.type === 'search') results[i] = await this.runSearch(op);
      else if (op.type === 'list') results[i] = await this.runList(op);
    }

    if (puts.size > 0) {
      const existing = await this.lookup([...puts.values()], true);
      for (const [id, op] of puts) {
        await this.applyPut(op, existing.get(id), prepared.get(id));
      }
    }
    return results as OperationResults<Op>;
  }

  // --- transport --------------------------------------------------------------------

  /** Check the schema once; concurrent first operations share the request. */
  private ensureSchema(): Promise<void> {
    this.schemaCheck ??= this.checkSchema().catch((error: unknown) => {
      this.schemaCheck = null;
      throw error;
    });
    return this.schemaCheck;
  }

  private async checkSchema(): Promise<void> {
    const schema = await this.client.getSchema(this.collectionPath);
    const problems = schemaProblems(schema, {
      namespaceField: this.namespaceField,
      keyField: this.keyField,
      valueField: this.valueField,
      textField: this.textField,
      searchFields: this.searchFields,
      filterFields: this.filterFields,
    });
    if (problems.length > 0) {
      throw new FoxNoseStoreError(
        `collection '${this.collectionPath}' cannot hold a FoxNoseStore: ${problems.join('; ')}`,
      );
    }
    this.mirrorTypes = mirrorTypes(schema, this.filterFields);
  }

  private query(body: Record<string, unknown>, token: string | null = null): Promise<unknown> {
    return this.client.search(
      this.collectionPath,
      body,
      token ? { params: { next: token } } : undefined,
    );
  }

  private update(resourceKey: string, data: Record<string, unknown>): Promise<unknown> {
    return this.client.updateResource(
      this.collectionPath,
      resourceKey,
      data,
      // the SDK types name the known keys; any object is sent as it is
      this.provenance ? { provenance: this.provenance as any } : undefined,
    );
  }

  private create(data: Record<string, unknown>, key: string): Promise<unknown> {
    return this.client.createResource(this.collectionPath, data, {
      key,
      ...(this.provenance ? { provenance: this.provenance as any } : {}),
    });
  }

  // --- records ----------------------------------------------------------------------

  private scope(prefix: string[]): Record<string, unknown> {
    if (prefix.length > 0) {
      return { [`${this.namespaceField}__startswith`]: encodeNamespace(prefix) };
    }
    return { [`${this.namespaceField}__not_startswith`]: RETIRED_PREFIX };
  }

  /** Find the record of each (namespace, key), by pair id; retired ones only when asked. */
  private async lookup(pairs: Pair[], includeRetired: boolean): Promise<Map<string, FluxRecord>> {
    const unique = new Map(pairs.map((p) => [pairId(p.namespace, p.key), p]));
    const ordered = [...unique.values()].sort(
      (a, b) => compareNamespaces(a.namespace, b.namespace) || compareStrings(a.key, b.key),
    );
    const found = new Map<string, FluxRecord>();
    for (let start = 0; start < ordered.length; start += LOOKUP_CHUNK) {
      const chunk = ordered.slice(start, start + LOOKUP_CHUNK);
      const alternatives: Record<string, unknown>[] = [];
      const wanted = new Map<string, Pair>();
      for (const pair of chunk) {
        const encoded = encodeNamespace(pair.namespace);
        const forms = includeRetired ? [encoded, RETIRED_PREFIX + encoded] : [encoded];
        for (const form of forms) {
          wanted.set(JSON.stringify([form, pair.key]), pair);
          alternatives.push({
            all_of: [
              { [`${this.namespaceField}__eq`]: form },
              { [`${this.keyField}__eq`]: pair.key },
            ],
          });
        }
      }
      const response = await this.query({ where: { $: { any_of: alternatives } }, limit: PAGE });
      const records = this.records(response);
      // any cursor at all, usable or not, means the answer is not complete
      if (own(response as object, 'next') !== null) {
        throw new FoxNoseStoreError(
          `more than ${PAGE} records match ${chunk.length} store items in ` +
            `'${this.collectionPath}'; the collection holds duplicate items`,
        );
      }
      const byPair = new Map<string, { pair: Pair; matched: FluxRecord[] }>();
      for (const record of records) {
        const { data } = record;
        const pair = wanted.get(
          JSON.stringify([own(data, this.namespaceField), own(data, this.keyField)]),
        );
        if (!pair) continue;
        const id = pairId(pair.namespace, pair.key);
        const entry = byPair.get(id) ?? { pair, matched: [] };
        entry.matched.push(record);
        byPair.set(id, entry);
      }
      for (const [id, { pair, matched }] of byPair) {
        if (matched.length > 1) {
          const keys = matched.map((r) => String(r._sys?.key)).sort(compareStrings);
          throw new FoxNoseStoreError(
            `namespace ${JSON.stringify(pair.namespace)} key '${pair.key}' matches ` +
              `${matched.length} records in '${this.collectionPath}' (${keys.join(', ')}); ` +
              'keep one and remove the rest',
          );
        }
        found.set(id, matched[0]);
      }
    }
    return found;
  }

  private records(response: unknown): FluxRecord[] {
    const results = isPlainObject(response) ? response.results : null;
    if (!Array.isArray(results)) {
      throw new FoxNoseStoreError('Flux returned a search response without results');
    }
    for (const record of results as unknown[]) {
      if (!isPlainObject(record) || !isPlainObject(record.data)) {
        throw new FoxNoseStoreError(
          `Flux returned records of '${this.collectionPath}' without data. The Flux API ` +
            'must allow get_one as well as get_many on the collection.',
        );
      }
    }
    return results as FluxRecord[];
  }

  /** The cursor of the next page, or `null`; refuse a cursor that cannot end. */
  private nextPage(response: unknown, records: FluxRecord[], seen: Set<string>): string | null {
    let token: string | null;
    try {
      token = nextToken(response);
    } catch (error) {
      if (!(error instanceof MalformedCursorError)) throw error;
      throw new FoxNoseStoreError(`'${this.collectionPath}': ${error.message}`);
    }
    if (token === null) return null;
    if (records.length === 0 || seen.has(token)) {
      throw new FoxNoseStoreError(
        `'${this.collectionPath}' returned a cursor that does not advance; the results ` +
          'would be incomplete',
      );
    }
    seen.add(token);
    return token;
  }

  private isRetired(record: FluxRecord): boolean {
    const encoded = record.data[this.namespaceField];
    return typeof encoded === 'string' && encoded.startsWith(RETIRED_PREFIX);
  }

  private toItem(record: FluxRecord): FoxNoseItem {
    const { data } = record;
    const sys = record._sys ?? {};
    const value = own(data, this.valueField);
    if (!isPlainObject(value)) {
      throw new FoxNoseStoreError(
        `record ${sys.key} of '${this.collectionPath}' has no object in '${this.valueField}'`,
      );
    }
    return {
      namespace: decodeNamespace(data[this.namespaceField]),
      key: data[this.keyField],
      value: { ...value },
      createdAt: parseTime(sys.created_at),
      updatedAt: parseTime(sys.updated_at),
      ...trustMetadata(record, this.contentFields),
    };
  }

  // --- reads ------------------------------------------------------------------------

  private async runSearch(op: SearchOp): Promise<FoxNoseSearchItem[]> {
    if (op.limit === 0) return [];
    const { conditions, unmirrored, unsupported } = pushdownConditions(op.filter, this.mirrorTypes);
    const complete = unmirrored.length === 0 && unsupported.length === 0;
    const where = { $: { all_of: [this.scope(op.namespacePrefix), ...conditions] } };
    const wanted = op.offset + op.limit;

    if (op.query !== undefined && op.query !== null) {
      if (wanted > PAGE) {
        throw new Error(`offset + limit cannot exceed ${PAGE} for a search with a query`);
      }
      const names = (keys: string[]) => JSON.stringify([...keys].sort(compareStrings));
      if (unsupported.length > 0) {
        throw new Error(
          'a search with a query supports only filters that compare a key with ' +
            'a string, number or boolean (a plain value or $eq) or with a number ' +
            "($gt, $gte, $lt, $lte) of the key's field type; the conditions on " +
            `${names(unsupported)} cannot run with a query. Search without a ` +
            'query to use them',
        );
      }
      if (unmirrored.length > 0) {
        throw new Error(
          `a search with a query can filter on ${names(unmirrored)} only if ` +
            'the keys are listed in filterFields (with a field of the same name ' +
            'in the collection)',
        );
      }
      const response = await this.query(this.queryBody(op.query, where, wanted));
      const items: FoxNoseSearchItem[] = [];
      for (const record of this.records(response)) {
        if (this.isRetired(record)) continue;
        const item: FoxNoseSearchItem = this.toItem(record);
        const score: unknown = record._sys?.relevance;
        if (typeof score === 'number') item.score = score;
        if (matchesFilter(item.value, op.filter)) items.push(item);
      }
      return items.slice(op.offset, wanted);
    }

    const matches: FoxNoseSearchItem[] = [];
    let token: string | null = null;
    let scanned = 0;
    const page = complete ? Math.min(PAGE, wanted) : PAGE;
    const tokens = new Set<string>();
    for (;;) {
      // Never ask for more than the scan budget has left.
      const limit = Math.min(page, this.maxScan - scanned);
      const response: unknown = await this.query({ where, limit }, token);
      const records = this.records(response);
      scanned += records.length;
      for (const record of records) {
        if (this.isRetired(record)) continue;
        const item = this.toItem(record);
        if (matchesFilter(item.value, op.filter)) matches.push(item);
      }
      if (matches.length >= wanted) break;
      token = this.nextPage(response, records, tokens);
      if (token === null) break;
      if (scanned >= this.maxScan) {
        throw new FoxNoseStoreError(
          `search read ${scanned} records of '${this.collectionPath}' (maxScan) without ` +
            'finding enough matches; narrow the namespace, list the filtered keys ' +
            'in filterFields, or raise maxScan',
        );
      }
    }
    return matches.slice(op.offset, wanted);
  }

  private queryBody(
    query: string,
    where: Record<string, unknown>,
    size: number,
  ): Record<string, unknown> {
    let fields = this.searchFields;
    if (fields === null) {
      if (this.textField === null) {
        throw new Error('a search with a query needs textField or searchFields on the store');
      }
      fields = [this.textField];
    }
    // counted in code points
    const mode = [...query].length < MIN_VECTOR_QUERY ? 'text' : this.searchMode;
    const body: Record<string, unknown> = { search_mode: mode, where, limit: size };
    if (mode !== 'vector') body.find_text = { query, fields: [...fields] };
    if (mode !== 'text') {
      body.vector_search = {
        query,
        fields: [...fields],
        top_k: size,
        ...(this.similarityThreshold !== undefined
          ? { similarity_threshold: this.similarityThreshold }
          : {}),
      };
    }
    return body;
  }

  private async runList(op: ListOp): Promise<string[][]> {
    if (op.limit === 0) return [];
    let prefix: string[] = [];
    for (const [matchType, path] of op.matchConditions) {
      if (matchType !== 'prefix') continue;
      const candidate = literalPrefix(path);
      if (candidate.length > prefix.length) prefix = candidate;
    }
    const where = { $: { all_of: [this.scope(prefix)] } };
    const seen = new Map<string, string[]>();
    const tokens = new Set<string>();
    let token: string | null = null;
    let scanned = 0;
    for (;;) {
      const limit = Math.min(PAGE, this.maxScan - scanned);
      const response: unknown = await this.query({ where, limit }, token);
      const records = this.records(response);
      scanned += records.length;
      for (const record of records) {
        const encoded: unknown = record.data[this.namespaceField];
        if (typeof encoded === 'string' && encoded && !encoded.startsWith(RETIRED_PREFIX)) {
          seen.set(encoded, decodeNamespace(encoded));
        }
      }
      token = this.nextPage(response, records, tokens);
      if (token === null) break;
      if (scanned >= this.maxScan) {
        throw new FoxNoseStoreError(
          `listNamespaces read ${scanned} records of '${this.collectionPath}' (maxScan); ` +
            'pass a longer prefix or raise maxScan',
        );
      }
    }
    return selectNamespaces(seen.values(), op.matchConditions, op.maxDepth, op.limit, op.offset);
  }

  // --- writes -----------------------------------------------------------------------

  private recordData(op: PutOp, raw: Record<string, unknown>): Record<string, unknown> {
    const value = toJson(raw);
    // Built from entries: `Object.fromEntries` defines own properties, so no field
    // name can reach the prototype.
    const data: Array<[string, unknown]> = [
      [this.namespaceField, encodeNamespace(op.namespace)],
      [this.keyField, op.key],
      [this.valueField, value],
    ];
    if (this.textField !== null && op.index !== false) {
      const text = extractText(value, op.index ?? this.indexFields);
      if (text) data.push([this.textField, text]);
    }
    for (const field of this.filterFields) {
      // A missing or null key leaves the mirror empty.
      const mirrored = own(value, field);
      if (mirrored !== null) {
        data.push([field, mirrorValue(field, mirrored, this.mirrorTypes[field])]);
      }
    }
    return Object.fromEntries(data);
  }

  private async applyPut(
    op: PutOp,
    record: FluxRecord | undefined,
    data: Record<string, unknown> | undefined,
  ): Promise<void> {
    if (data === undefined) {
      if (record === undefined || this.isRetired(record)) return;
      await this.update(record._sys.key, {
        [this.namespaceField]: RETIRED_PREFIX + encodeNamespace(op.namespace),
        [this.keyField]: op.key,
      });
      return;
    }

    let response: unknown;
    if (record !== undefined) {
      response = await this.update(record._sys.key, data);
    } else {
      const id = await externalId(op.namespace, op.key);
      try {
        response = await this.create(data, id);
      } catch (error) {
        if (!isExternalIdConflict(error)) throw error;
        const again = await this.lookup([op], true);
        const existing = again.get(pairId(op.namespace, op.key));
        if (existing === undefined) {
          throw new FoxNoseStoreError(
            `namespace ${JSON.stringify(op.namespace)} key '${op.key}' already exists in ` +
              `'${this.collectionPath}' but cannot be read: a write to it may be held ` +
              'for screening or not yet published',
          );
        }
        response = await this.update(existing._sys.key, data);
      }
    }
    if (isPlainObject(response) && response.published === false) {
      console.info(
        `FoxNoseStore: write to namespace ${JSON.stringify(op.namespace)} key '${op.key}' ` +
          'is held for screening; reads return the previous value until it is released',
      );
    }
  }
}
