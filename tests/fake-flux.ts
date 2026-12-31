/**
 * An in-process Flux for FoxNoseStore tests, served to a real `FluxClient` through
 * a replaced global `fetch`.
 *
 * It keeps records in memory and answers the routes the store uses with the shapes
 * Flux sends: `GET {collection}/_schema`, `POST {collection}/_search` (the `where`
 * subset the store sends, `find_text`/`vector_search` as a substring match, `limit`
 * and `next` cursor tokens), `POST {collection}/` (create, `key` = external id, 409
 * `external_id_conflict` on reuse) and `PUT {collection}/{key}/` (full replace).
 */

import assert from 'node:assert/strict';
import { FluxClient, SimpleKeyAuth } from '@foxnose/sdk';
import { vi } from 'vitest';

export interface LoggedRequest {
  method: string;
  path: string;
  params: Record<string, string>;
  body: any;
}

interface StoredRecord {
  key: string;
  created_at: string;
  updated_at: string;
  data: Record<string, any>;
  held?: boolean;
}

const hosts = new Map<string, FakeFlux>();
let hostCount = 0;

async function dispatch(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  const flux = hosts.get(url.host);
  assert(flux, `no fake Flux at ${url.host}`);
  return flux.handle(url, init?.method ?? 'GET', init?.body as string | undefined);
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function compare(op: string, left: any, right: any): boolean {
  if (op === 'eq') return left !== undefined && left !== null && left === right;
  if (op === 'startswith') return typeof left === 'string' && left.startsWith(right);
  if (['gt', 'gte', 'lt', 'lte'].includes(op)) {
    if (typeof left !== 'number') return false;
    if (op === 'gt') return left > right;
    if (op === 'gte') return left >= right;
    if (op === 'lt') return left < right;
    return left <= right;
  }
  throw new Error(`fake Flux does not implement operator ${op}`);
}

function condition(data: Record<string, any>, cond: Record<string, any>): boolean {
  if ('all_of' in cond) return cond.all_of.every((c: any) => condition(data, c));
  if ('any_of' in cond) return cond.any_of.some((c: any) => condition(data, c));
  const entries = Object.entries(cond);
  assert.equal(entries.length, 1);
  const [name, expected] = entries[0];
  const split = name.lastIndexOf('__');
  const field = name.slice(0, split);
  let op = name.slice(split + 2);
  const negate = op.startsWith('not_');
  if (negate) op = op.slice(4);
  const value = data[field];
  const result = compare(op, value, expected);
  // SQL: a negated comparison does not match a NULL field
  return negate ? value !== undefined && value !== null && !result : result;
}

/** A `_schema` property as core writes it for a non-localizable field. */
function prop(type: string, xType: string): Record<string, unknown> {
  return { type, 'x-type': xType, 'x-localizable': false, 'x-searchable': true };
}

export class FakeFlux {
  readonly baseUrl: string;
  readonly prefix = '/api/memories/';
  readonly records = new Map<string, StoredRecord>();
  readonly externalIds = new Map<string, string>();
  readonly requests: LoggedRequest[] = [];
  getOne = true;
  held = false;
  trust: Record<string, unknown> | null = null;
  schemaOverride: unknown = null;
  failNext: Response[] = [];
  private ids = 0;
  private clock = 0;

  constructor() {
    hostCount += 1;
    const host = `flux${hostCount}.test`;
    this.baseUrl = `https://${host}`;
    hosts.set(host, this);
    vi.stubGlobal('fetch', dispatch);
  }

  client(): FluxClient {
    return new FluxClient({
      baseUrl: this.baseUrl,
      apiPrefix: 'api',
      auth: new SimpleKeyAuth('pk', 'sk'),
    });
  }

  // -- helpers for tests ------------------------------------------------------------

  private now(): string {
    this.clock += 1;
    return new Date(Date.UTC(2026, 0, 1, 0, 0, this.clock)).toISOString().replace('.000Z', 'Z');
  }

  insert(data: Record<string, any>, externalId?: string): string {
    this.ids += 1;
    const key = `r${String(this.ids).padStart(4, '0')}`;
    const now = this.now();
    this.records.set(key, { key, created_at: now, updated_at: now, data });
    if (externalId !== undefined) this.externalIds.set(externalId, key);
    return key;
  }

  /** A `_schema` answer for the docs' memory collection plus two mirrors. */
  schema(): any {
    if (this.schemaOverride !== null) return this.schemaOverride;
    return {
      json_schema: {
        type: 'object',
        required: ['namespace', 'key'],
        properties: {
          namespace: prop('string', 'string'),
          key: prop('string', 'string'),
          value: { ...prop('object', 'json'), additionalProperties: true },
          text: prop('string', 'text'),
          content: prop('string', 'text'),
          kind: prop('string', 'string'),
          n: prop('number', 'number'),
        },
      },
      searchable_fields: ['content', 'key', 'kind', 'n', 'namespace', 'text'],
      non_searchable_fields: ['value'],
      filterable_fields: ['key', 'kind', 'n', 'namespace'],
      actions: [...(this.getOne ? ['get_one'] : []), 'get_many', 'create', 'update'],
    };
  }

  dataOf(key: string): Record<string, any> {
    return this.records.get(key)!.data;
  }

  // -- routes -----------------------------------------------------------------------

  handle(url: URL, method: string, raw: string | undefined): Response {
    const body = raw ? JSON.parse(raw) : null;
    this.requests.push({
      method,
      path: url.pathname,
      params: Object.fromEntries(url.searchParams),
      body,
    });
    const failure = this.failNext.shift();
    if (failure) return failure;
    assert(url.pathname.startsWith(this.prefix), url.pathname);
    const rest = url.pathname.slice(this.prefix.length);
    if (method === 'GET' && rest === '_schema') return json(200, this.schema());
    if (method === 'POST' && rest === '_search') {
      return this.search(body, url.searchParams.get('next'));
    }
    if (method === 'POST' && rest === '') return this.create(body);
    if (method === 'PUT' && /^[^/]+\/$/.test(rest)) return this.update(rest.slice(0, -1), body);
    throw new Error(`unexpected request ${method} ${url.pathname}`);
  }

  private create(body: any): Response {
    assert(Object.keys(body).every((k) => ['data', 'key', 'provenance'].includes(k)));
    const external: string | undefined = body.key;
    if (external !== undefined && this.externalIds.has(external)) {
      return json(409, {
        error_code: 'external_id_conflict',
        message: 'A resource with this external_id already exists',
        detail: null,
      });
    }
    const key = this.insert(body.data, external);
    if (this.held) this.records.get(key)!.held = true;
    return json(201, {
      resource_key: key,
      revision_key: `v${key}`,
      write_units: 1,
      published: !this.held,
    });
  }

  private update(key: string, body: any): Response {
    assert(Object.keys(body).every((k) => ['data', 'provenance'].includes(k)));
    const record = this.records.get(key);
    if (!record) return json(404, { error_code: 'resource_not_found' });
    record.data = body.data;
    record.updated_at = this.now();
    return json(200, { resource_key: key, revision_key: 'v', write_units: 1, published: true });
  }

  search(body: any, token: string | null): Response {
    const allowed = ['where', 'limit', 'search_mode', 'find_text', 'vector_search', 'sort'];
    assert(Object.keys(body).every((k) => allowed.includes(k)));
    const mode = body.search_mode ?? 'text';
    if (mode === 'hybrid') assert(body.find_text && body.vector_search);
    if (mode === 'vector') {
      assert(body.vector_search && !body.find_text);
      assert(body.vector_search.query.length >= 3);
    }
    let rows = [...this.records.values()].filter((r) => !r.held);
    if (body.where) rows = rows.filter((r) => condition(r.data, body.where.$));
    const textQuery = body.find_text ?? body.vector_search;
    const scores = new Map<string, number>();
    if (textQuery) {
      const words: string[] = textQuery.query.toLowerCase().split(/\s+/).filter(Boolean);
      rows = rows.filter((r) => {
        const text = textQuery.fields
          .map((f: string) => String(r.data[f] ?? ''))
          .join(' ')
          .toLowerCase();
        const hits = words.filter((word) => text.includes(word)).length;
        if (hits) scores.set(r.key, hits / Math.max(1, words.length));
        return hits > 0;
      });
      rows.sort((a, b) => scores.get(b.key)! - scores.get(a.key)!);
    }
    const limit = Math.min(body.limit ?? 100, 100);
    const start = token ? Number(token) : 0;
    const results = rows.slice(start, start + limit).map((r) => {
      const sys: Record<string, unknown> = {
        key: r.key,
        folder: 'f1',
        created_at: r.created_at,
        updated_at: r.updated_at,
        relevance: scores.get(r.key) ?? null,
      };
      if (this.trust !== null) sys.trust = this.trust;
      return this.getOne ? { _sys: sys, data: structuredClone(r.data) } : { _sys: sys };
    });
    const next =
      !textQuery && start + limit < rows.length
        ? `${this.baseUrl}${this.prefix}_search?limit=${limit}&next=${start + limit}`
        : null;
    return json(200, { limit, next, previous: null, results });
  }
}
