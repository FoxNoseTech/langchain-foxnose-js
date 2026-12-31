/**
 * FoxNoseStore over a real SDK client and an in-process Flux (`fake-flux.ts`).
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { FoxnoseAPIError } from '@foxnose/sdk';
import {
  type BaseStore,
  InMemoryStore,
  InvalidNamespaceError,
} from '@langchain/langgraph-checkpoint';

import { externalId } from '../src/store-logic.js';
import { FoxNoseStore, FoxNoseStoreError, type FoxNoseStoreInput } from '../src/store.js';
import { FakeFlux, json } from './fake-flux.js';

const TRUST = {
  version: 1,
  source: 'record_write',
  provenance: 'recorded',
  screened: false,
  path_format: 'json_pointer',
  tainted_paths: ['/value', '/text'],
  writers: { '/value': 'flux_key', '/text': 'flux_key' },
  sources: {},
};

function makeStore(flux: FakeFlux, options: Partial<FoxNoseStoreInput> = {}): FoxNoseStore {
  // The schema check has its own tests; elsewhere it would add a GET to every log.
  return new FoxNoseStore({
    client: flux.client(),
    collectionPath: 'memories',
    checkSchema: false,
    ...options,
  });
}

function setup(options: Partial<FoxNoseStoreInput> = { filterFields: ['kind'] }) {
  const flux = new FakeFlux();
  return { flux, store: makeStore(flux, options) };
}

const isSearch = (r: { path: string }) => r.path.endsWith('_search');
const methods = (flux: FakeFlux) => flux.requests.map((r) => r.method);
const lastBody = (flux: FakeFlux) => flux.requests[flux.requests.length - 1].body;
const run = (store: BaseStore, ...ops: unknown[]): Promise<any> => store.batch(ops as never);
const keys = (items: Array<{ key: string }>) => items.map((i) => i.key);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('FoxNoseStore — construction', () => {
  it('requires a client', () => {
    expect(() => new FoxNoseStore({ collectionPath: 'memories' } as never)).toThrow(/'client'/);
  });

  it.each<[string, Record<string, unknown>]>([
    ['an empty collection path', { collectionPath: '/ ' }],
    ['a reserved field name', { namespaceField: '_sys' }],
    ['an empty field name', { valueField: ' ' }],
    ['a repeated field name', { keyField: 'namespace' }],
    ['a text field that is the value field', { textField: 'value' }],
    ['a mirror that is a store field', { filterFields: ['key'] }],
    ['a repeated mirror', { filterFields: ['kind', 'kind'] }],
    ['mirrors that are not a list', { filterFields: 'kind' }],
    ['an unknown search mode', { searchMode: 'fuzzy' }],
    ['index fields that are not a list', { indexFields: '$' }],
    ['search fields that are not a list', { searchFields: 'text' }],
    ['a search field the store does not write', { searchFields: ['content'] }],
    ['a search field without a text field', { textField: null, searchFields: ['text'] }],
    ['provenance that is not an object', { provenance: ['value'] }],
    ['a zero maxScan', { maxScan: 0 }],
    ['a fractional maxScan', { maxScan: 1.5 }],
  ])('rejects %s', (_name, options) => {
    const flux = new FakeFlux();
    expect(() => makeStore(flux, options as never)).toThrow(Error);
  });

  it('needs a client that sends provenance', () => {
    // @foxnose/sdk 0.6-0.8: no write options
    const client = { updateResource: (_path: string, _key: string, _data: unknown) => null };
    expect(
      () =>
        new FoxNoseStore({
          client: client as never,
          collectionPath: 'memories',
          provenance: { untrusted_fields: ['value'] },
        }),
    ).toThrow('provenance needs @foxnose/sdk 0.9 or later');
  });

  it.each(['namespaceField', 'keyField', 'valueField', 'textField', 'filterFields'])(
    'refuses __proto__ and names with a leading underscore in %s',
    (option) => {
      const flux = new FakeFlux();
      for (const name of ['__proto__', '_x']) {
        const value = option === 'filterFields' ? [name] : name;
        expect(() => makeStore(flux, { [option]: value } as never)).toThrow(
          /cannot start with '_'/,
        );
      }
    },
  );

  it('accepts no text field', () => {
    expect(() => setup({ textField: null })).not.toThrow();
  });
});

describe('FoxNoseStore — validation', () => {
  it.each<[string, unknown]>([
    ['empty', []],
    ['reserved', ['langgraph', 'x']],
    ['with a period', ['a.b']],
    ['with a colon', ['a:b']],
    ['with an empty label', ['']],
    ['with a NUL', ['a\x00']],
    ['with a number', ['a', 1]],
    ['not a list', 'a'],
  ])('refuses a put namespace %s', async (_name, namespace) => {
    const { store, flux } = setup();
    await expect(run(store, { namespace, key: 'k', value: { x: 1 } })).rejects.toThrow(
      InvalidNamespaceError,
    );
    expect(flux.requests).toEqual([]);
  });

  it('checks the operations passed to batch', async () => {
    // a "." would let ["a.b"] address ["a", "b"]
    const { store } = setup();
    for (const op of [
      { namespace: ['a.b'], key: 'k' },
      { namespace: ['a.b'], key: 'k', value: null },
      { namespacePrefix: ['a.b'] },
      { matchConditions: [{ matchType: 'prefix', path: ['a.b'] }], limit: 10, offset: 0 },
    ]) {
      await expect(run(store, op)).rejects.toThrow(InvalidNamespaceError);
    }
  });

  it.each<[unknown, RegExp]>([
    [{ namespace: ['a'], key: 1 }, /key must be a string, got number/],
    [{ namespace: ['a'], key: 1, value: null }, /key must be a string/],
    [{ namespacePrefix: ['a'], limit: -1 }, /cannot be negative/],
    [{ matchConditions: undefined, limit: 1, offset: -1 }, /cannot be negative/],
    [{ matchConditions: [{ matchType: 'x', path: ['a'] }] }, /Unsupported match type: x/],
    [{ matchConditions: [{ matchType: 'prefix', path: 'a' }] }, /array of strings/],
    [{ namespace: ['a'], key: 'k', value: { x: 1 }, index: 'x' }, /index must be/],
    [{ namespace: ['a'], key: 'k', value: { x: 1 }, index: [1] }, /index must be/],
    [{ namespace: ['a'], key: 'k', value: undefined }, /value must be a mapping/],
    [{ nothing: true }, /Unknown operation/],
    [null, /Unknown operation/],
  ])('refuses %j', async (op, message) => {
    const { store, flux } = setup();
    await expect(run(store, op)).rejects.toThrow(message);
    expect(flux.requests).toEqual([]);
  });

  it.each(['\ud800', 'a\udc00'])(
    'refuses a lone surrogate (%j) before any request',
    async (bad) => {
      const { store, flux } = setup({ checkSchema: true });
      for (const op of [
        { namespace: [bad], key: 'k' },
        { namespace: [bad], key: 'k', value: { x: 1 } },
        { namespacePrefix: [bad] },
        { matchConditions: [{ matchType: 'suffix', path: [bad] }] },
      ]) {
        await expect(run(store, op)).rejects.toThrow(InvalidNamespaceError);
        await expect(run(store, op)).rejects.toThrow(/valid Unicode text \(no lone surrogates\)/);
      }
      for (const op of [
        { namespace: ['a'], key: bad },
        { namespace: ['a'], key: bad, value: { x: 1 } },
      ]) {
        await expect(run(store, op)).rejects.toThrow(/^key .* must be valid Unicode text/);
      }
      expect(flux.requests).toEqual([]);
    },
  );

  it('refuses an unknown filter operator before any request', async () => {
    const { store, flux } = setup();
    await expect(store.search(['a'], { filter: { x: { $regex: 'a' } } })).rejects.toThrow(
      /\$regex/,
    );
    expect(flux.requests).toEqual([]);
  });

  it('sends nothing when any operation is invalid', async () => {
    const { store, flux } = setup();
    await expect(
      run(
        store,
        { namespace: ['a'], key: 'ok', value: { x: 1 } },
        { namespace: ['a'], key: 'bad', value: { x: NaN } },
      ),
    ).rejects.toThrow(/NaN/);
    expect(flux.requests).toEqual([]);
  });
});

describe('FoxNoseStore — put and get', () => {
  it('lays out the record', async () => {
    const { store, flux } = setup();
    await store.put(['users', 'u1'], 'food', { content: 'ramen', kind: 'taste', n: null });
    expect(flux.requests.filter((r) => r.path === '/api/memories/')).toEqual([
      {
        method: 'POST',
        path: '/api/memories/',
        params: {},
        body: {
          data: {
            namespace: 'users.u1.',
            key: 'food',
            value: { content: 'ramen', kind: 'taste', n: null },
            text: '{"content":"ramen","kind":"taste","n":null}',
            kind: 'taste',
          },
          key: await externalId(['users', 'u1'], 'food'),
        },
      },
    ]);
  });

  it('round-trips the value exactly', async () => {
    const { store } = setup();
    const value = { a: null, b: [1, { c: [null, 2.5] }], d: { e: '' }, t: true };
    await store.put(['users', 'u1'], 'k', value);
    const item = await store.get(['users', 'u1'], 'k');
    expect(item).toEqual({
      value,
      key: 'k',
      namespace: ['users', 'u1'],
      createdAt: new Date('2026-01-01T00:00:01Z'),
      updatedAt: new Date('2026-01-01T00:00:01Z'),
    });
  });

  it('returns null for a missing item', async () => {
    expect(await setup().store.get(['a'], 'nope')).toBeNull();
  });

  it('replaces the record on update', async () => {
    const { store, flux } = setup();
    await store.put(['a'], 'k', { x: 1, kind: 'a' });
    await store.put(['a'], 'k', { y: 2 });
    expect(flux.records.size).toBe(1);
    expect(flux.dataOf('r0001')).toEqual({
      namespace: 'a.',
      key: 'k',
      value: { y: 2 },
      text: '{"y":2}',
    });
    expect(flux.requests.at(-1)!.method).toBe('PUT');
  });

  it('keeps the same key in another namespace apart', async () => {
    const { store } = setup();
    await store.put(['a'], 'k', { x: 1 });
    await store.put(['a', 'b'], 'k', { x: 2 });
    expect((await store.get(['a'], 'k'))!.value).toEqual({ x: 1 });
    expect((await store.get(['a', 'b'], 'k'))!.value).toEqual({ x: 2 });
  });

  it('updates the existing record on a create conflict', async () => {
    const { store, flux } = setup();
    // Another writer created the item between our lookup and our create: the record
    // is not visible to the first lookup, then "appears" for the second one.
    const key = flux.insert(
      { namespace: 'zzz.', key: 'k', value: { x: 0 } },
      await externalId(['a'], 'k'),
    );
    const original = flux.search.bind(flux);
    flux.search = (body, token) => {
      const response = original(body, token);
      flux.dataOf(key).namespace = 'a.';
      return response;
    };
    await store.put(['a'], 'k', { x: 1 });
    expect(flux.dataOf(key).value).toEqual({ x: 1 });
    expect(methods(flux)).toEqual(['POST', 'POST', 'POST', 'PUT']);
  });

  it('reports a conflict with an unreadable record', async () => {
    const { store, flux } = setup();
    flux.externalIds.set(await externalId(['a'], 'k'), 'held');
    await expect(store.put(['a'], 'k', { x: 1 })).rejects.toThrow(/cannot be read/);
    await expect(store.put(['a'], 'k', { x: 1 })).rejects.toThrow(FoxNoseStoreError);
  });

  it('reports duplicates instead of guessing', async () => {
    const { store, flux } = setup();
    flux.insert({ namespace: 'a.', key: 'k', value: { x: 1 } });
    flux.insert({ namespace: 'a.', key: 'k', value: { x: 2 } });
    await expect(store.get(['a'], 'k')).rejects.toThrow(/matches 2 records.*r0001, r0002/);
    await expect(store.put(['a'], 'k', { x: 3 })).rejects.toThrow(/matches 2 records/);
    expect(flux.requests.every(isSearch)).toBe(true);
  });

  it('refuses a lookup answer that is not complete', async () => {
    const { store, flux } = setup();
    for (let i = 0; i < 101; i += 1) flux.insert({ namespace: 'a.', key: 'k', value: {} });
    await expect(store.get(['a'], 'k')).rejects.toThrow(/duplicate/);
  });

  it('asks for get_one when records come without data', async () => {
    const { store, flux } = setup();
    flux.insert({ namespace: 'a.', key: 'k', value: {} });
    flux.getOne = false;
    await expect(store.get(['a'], 'k')).rejects.toThrow(/get_one/);
  });

  it.each<[string, unknown, RegExp]>([
    ['no results', {}, /without results/],
    [
      'a value that is not an object',
      { results: [{ _sys: { key: 'r1' }, data: { namespace: 'a.', key: 'k', value: 1 } }] },
      /record r1 of 'memories' has no object in 'value'/,
    ],
    [
      'no timestamp',
      { results: [{ data: { namespace: 'a.', key: 'k', value: {} } }] },
      /timestamp is missing/,
    ],
    [
      'a bad timestamp',
      {
        results: [{ _sys: { created_at: 'soon' }, data: { namespace: 'a.', key: 'k', value: {} } }],
      },
      /timestamp/,
    ],
  ])('refuses a response with %s', async (_name, body, message) => {
    const { store, flux } = setup();
    flux.failNext = [json(200, body)];
    await expect(store.get(['a'], 'k')).rejects.toThrow(message);
  });

  it('sends provenance with every write', async () => {
    const provenance = { untrusted_fields: ['value', 'text'], source: 'memory' };
    const { store, flux } = setup({ provenance });
    await store.put(['a'], 'k', { x: 1 });
    await store.put(['a'], 'k', { x: 2 });
    await store.delete(['a'], 'k');
    const bodies = flux.requests.filter((r) => !isSearch(r)).map((r) => r.body);
    expect(bodies.map((b) => b.provenance)).toEqual([provenance, provenance, provenance]);
  });

  it('logs a write held for screening', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { store, flux } = setup();
    flux.held = true;
    await store.put(['a'], 'k', { x: 1 });
    expect(info).toHaveBeenCalledWith(expect.stringContaining('held for screening'));
    expect(await store.get(['a'], 'k')).toBeNull();
  });

  it('passes write errors through', async () => {
    const { store, flux } = setup();
    flux.failNext = [
      json(200, { results: [], next: null }),
      json(422, { error_code: 'validation_error', message: 'no' }),
    ];
    const error = await store.put(['a'], 'k', { x: 1 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FoxnoseAPIError);
    expect((error as FoxnoseAPIError).statusCode).toBe(422);
  });

  it('keeps a __proto__ key of the value as data', async () => {
    const { store, flux } = setup({ filterFields: ['constructor'] });
    const value = JSON.parse('{"__proto__": {"a": 1}, "constructor": "c"}');
    await store.put(['a'], 'k', value);
    const written = flux.requests.find((r) => r.path === '/api/memories/')!.body.data;
    expect(written.constructor).toBe('c');
    expect(JSON.stringify(written.value)).toBe('{"__proto__":{"a":1},"constructor":"c"}');
    expect(JSON.stringify((await store.get(['a'], 'k'))!.value)).toBe(JSON.stringify(value));
  });

  it('passes any provenance object through', async () => {
    const provenance = { source: 'memory', extra: { nested: [1] } };
    const { store, flux } = setup({ provenance });
    await store.put(['a'], 'k', { x: 1 });
    expect(lastBody(flux).provenance).toEqual(provenance);
  });

  it('writes to the configured fields', async () => {
    const { store, flux } = setup({
      namespaceField: 'ns',
      keyField: 'k',
      valueField: 'v',
      textField: 'body',
    });
    await store.put(['a'], 'id', { x: 1 });
    expect(flux.dataOf('r0001')).toEqual({ ns: 'a.', k: 'id', v: { x: 1 }, body: '{"x":1}' });
    expect((await store.get(['a'], 'id'))!.value).toEqual({ x: 1 });
  });
});

describe('FoxNoseStore — text', () => {
  it('takes the index fields', async () => {
    const { store, flux } = setup({ indexFields: ['content', 'tags[*]'] });
    await store.put(['a'], 'k', { content: 'ramen', tags: ['food', 'noodles'], x: 1 });
    expect(flux.dataOf('r0001').text).toBe('ramen\nfood\nnoodles');
  });

  it('can be overridden or turned off per put', async () => {
    const { store, flux } = setup();
    await store.put(['a'], 'k1', { content: 'ramen', x: 1 }, ['content']);
    await store.put(['a'], 'k2', { content: 'tea' }, false);
    await store.put(['a'], 'k3', { content: 'tea' }, ['missing']);
    expect(flux.dataOf('r0001').text).toBe('ramen');
    expect(flux.dataOf('r0002')).not.toHaveProperty('text');
    expect(flux.dataOf('r0003')).not.toHaveProperty('text');
  });

  it('is not stored without a text field', async () => {
    const { store, flux } = setup({ textField: null });
    await store.put(['a'], 'k', { content: 'ramen' }, ['content']);
    expect(flux.dataOf('r0001')).not.toHaveProperty('text');
    await expect(store.search(['a'], { query: 'ramen' })).rejects.toThrow(
      /textField or searchFields/,
    );
  });
});

describe('FoxNoseStore — delete', () => {
  it('retires the record, keeping only its identity', async () => {
    const { store, flux } = setup();
    await store.put(['a', 'b'], 'k', { content: 'x', kind: 'y' });
    await store.delete(['a', 'b'], 'k');
    expect(flux.dataOf('r0001')).toEqual({ namespace: '.a.b.', key: 'k' });
    expect(await store.get(['a', 'b'], 'k')).toBeNull();
    expect(await store.search(['a'])).toEqual([]);
    expect(await store.search([])).toEqual([]);
    expect(await store.listNamespaces()).toEqual([]);
  });

  it('writes nothing for a missing item', async () => {
    const { store, flux } = setup();
    await store.delete(['a'], 'nope');
    expect(flux.requests).toHaveLength(1);
    expect(isSearch(flux.requests[0])).toBe(true);
  });

  it('writes once when repeated', async () => {
    const { store, flux } = setup();
    await store.put(['a'], 'k', { x: 1 });
    await store.delete(['a'], 'k');
    await store.delete(['a'], 'k');
    expect(methods(flux).filter((m) => m === 'PUT')).toHaveLength(1);
  });

  it('is undone by a put', async () => {
    const { store, flux } = setup();
    await store.put(['a'], 'k', { x: 1 });
    await store.delete(['a'], 'k');
    await store.put(['a'], 'k', { x: 2 });
    expect(flux.records.size).toBe(1);
    expect((await store.get(['a'], 'k'))!.value).toEqual({ x: 2 });
  });

  it('skips retired records that Flux returns', async () => {
    const { store, flux } = setup();
    const retired = {
      _sys: { key: 'r1', created_at: '2026-01-01T00:00:00Z' },
      data: { namespace: '.a.', key: 'k' },
    };
    flux.failNext = [
      json(200, { results: [retired] }),
      json(200, { results: [retired] }),
      json(200, { results: [retired] }),
    ];
    expect(await store.search(['a'])).toEqual([]);
    expect(await store.search(['a'], { query: 'ramen' })).toEqual([]);
    expect(await store.listNamespaces()).toEqual([]);
  });
});

describe('FoxNoseStore — search', () => {
  it('scopes and filters', async () => {
    const { store, flux } = setup();
    await store.put(['users', 'u1'], 'a', { kind: 'food', n: 1 });
    await store.put(['users', 'u1'], 'b', { kind: 'place', n: 2 });
    await store.put(['users', 'u10'], 'c', { kind: 'food', n: 3 });
    const found = await store.search(['users', 'u1'], { filter: { kind: 'food' } });
    expect(keys(found)).toEqual(['a']);
    expect(found[0]).not.toHaveProperty('score');
    expect(lastBody(flux)).toEqual({
      where: { $: { all_of: [{ namespace__startswith: 'users.u1.' }, { kind__eq: 'food' }] } },
      limit: 10,
    });
  });

  it('excludes retired records from an empty prefix', async () => {
    const { store, flux } = setup();
    await store.search([]);
    expect(lastBody(flux).where).toEqual({
      $: { all_of: [{ namespace__not_startswith: '.' }] },
    });
  });

  it('reads whole pages for a client filter', async () => {
    const { store, flux } = setup();
    for (let i = 0; i < 5; i += 1) {
      await store.put(['a'], `k${i}`, { n: i, tags: i % 2 ? ['x'] : [] });
    }
    const found = await store.search(['a'], { filter: { tags: ['x'] }, limit: 1, offset: 1 });
    expect(keys(found)).toEqual(['k3']);
    expect(lastBody(flux).limit).toBe(100);
  });

  it('matches $ne on absent keys', async () => {
    const { store } = setup();
    await store.put(['a'], 'k1', { kind: 'food' });
    await store.put(['a'], 'k2', { other: 1 });
    expect(keys(await store.search(['a'], { filter: { kind: { $ne: 'food' } } }))).toEqual(['k2']);
  });

  const insertMany = (flux: FakeFlux, count: number) => {
    for (let i = 0; i < count; i += 1) {
      flux.insert({ namespace: 'a.', key: `k${String(i).padStart(3, '0')}`, value: { i } });
    }
  };
  const range = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, i) => `k${String(from + i).padStart(3, '0')}`);

  it('follows the cursor token', async () => {
    const { store, flux } = setup({});
    insertMany(flux, 130);
    const found = await store.search(['a'], { filter: { i: { $gte: 0 } }, limit: 40, offset: 90 });
    expect(keys(found)).toEqual(range(90, 130));
    expect(flux.requests.filter(isSearch).map((r) => r.params)).toEqual([{}, { next: '100' }]);
  });

  it('stops at maxScan', async () => {
    const { store, flux } = setup({ maxScan: 100 });
    insertMany(flux, 250);
    await expect(store.search(['a'], { filter: { i: -1 } })).rejects.toThrow(/maxScan/);
  });

  it.each([undefined, { i: { $gte: 0 } }])('bounds every read by maxScan (%j)', async (filter) => {
    const { store, flux } = setup({ maxScan: 50 });
    insertMany(flux, 120);
    await expect(store.search(['a'], { filter, limit: 80 })).rejects.toThrow(FoxNoseStoreError);
    const limits = () => flux.requests.map((r) => r.body.limit as number);
    expect(limits().every((limit) => limit <= 50)).toBe(true);
    expect(limits().reduce((a, b) => a + b)).toBe(50);
    flux.requests.length = 0;
    const found = await store.search(['a'], { filter, limit: 30, offset: 10 });
    expect(keys(found)).toEqual(range(10, 40));
    expect(limits().reduce((a, b) => a + b)).toBeLessThanOrEqual(50);
  });

  it('neither skips nor repeats when a record is updated between pages', async () => {
    const { store, flux } = setup({});
    insertMany(flux, 150);
    const original = flux.search.bind(flux);
    let calls = 0;
    flux.search = (body, token) => {
      const response = original(body, token);
      calls += 1;
      if (calls === 1) flux.records.get('r0001')!.data.value = { i: 0, touched: true };
      return response;
    };
    const found = await store.search(['a'], { filter: { i: { $gte: 0 } }, limit: 150 });
    expect(keys(found)).toEqual(range(0, 150));
  });

  const find = { query: 'ramen', fields: ['text'] };
  it.each([
    ['hybrid', { search_mode: 'hybrid', find_text: find, vector_search: { ...find, top_k: 5 } }],
    ['vector', { search_mode: 'vector', vector_search: { ...find, top_k: 5 } }],
    ['text', { search_mode: 'text', find_text: find }],
  ] as const)('sends a %s query', async (searchMode, expected) => {
    const { store, flux } = setup({ searchMode });
    await store.search(['a'], { query: 'ramen', limit: 3, offset: 2 });
    expect(lastBody(flux)).toEqual({
      ...expected,
      where: { $: { all_of: [{ namespace__startswith: 'a.' }] } },
      limit: 5,
    });
  });

  it('sends the similarity threshold and search fields', async () => {
    const { store, flux } = setup({
      similarityThreshold: 0.2,
      filterFields: ['content'],
      searchFields: ['content'],
    });
    await store.search(['a'], { query: 'ramen' });
    expect(lastBody(flux).vector_search).toEqual({
      query: 'ramen',
      fields: ['content'],
      top_k: 10,
      similarity_threshold: 0.2,
    });
    expect(lastBody(flux).find_text).toEqual({ query: 'ramen', fields: ['content'] });
  });

  it.each(['hi', '\u{1F600}\u{1F600}'])('uses text mode for the short query %s', async (query) => {
    const { store, flux } = setup();
    await store.search(['a'], { query });
    expect(lastBody(flux).search_mode).toBe('text');
    expect(lastBody(flux)).not.toHaveProperty('vector_search');
  });

  it('bounds the window of a query', async () => {
    const { store, flux } = setup();
    await expect(store.search(['a'], { query: 'ramen', limit: 60, offset: 41 })).rejects.toThrow(
      /cannot exceed 100/,
    );
    expect(flux.requests).toEqual([]);
  });

  it('returns scored results of a query', async () => {
    const { store } = setup();
    await store.put(['a'], 'k1', { content: 'ramen noodles', kind: 'food' });
    await store.put(['a'], 'k2', { content: 'green tea', kind: 'drink' });
    await store.put(['b'], 'k3', { content: 'ramen shop', kind: 'food' });
    const found = await store.search(['a'], { query: 'ramen noodles', filter: { kind: 'food' } });
    expect(found.map((i) => [i.key, i.score])).toEqual([['k1', 1]]);
  });

  it.each([
    { tags: ['x'] },
    { kind: { $ne: 'x' } },
    { kind: null },
    { kind: { $in: ['x'] } },
    { other: { nested: 1 } },
    { other: 1, kind: { $gt: 'a' } },
  ])('refuses the query filter %j that Flux cannot apply', async (filter) => {
    // A ranked window cannot be paged, so a client-side filter could miss matches.
    const { store, flux } = setup();
    const error = await store.search(['a'], { query: 'ramen', filter }).catch((e: unknown) => e);
    expect((error as Error).message).toContain('cannot run with a query');
    expect((error as Error).message).not.toContain('filterFields');
    expect(flux.requests).toEqual([]);
  });

  it('asks for mirrors of keys that could be mirrored', async () => {
    const { store, flux } = setup();
    await expect(
      store.search(['a'], { query: 'ramen', filter: { other: 1, kind: 'food' } }),
    ).rejects.toThrow(/\["other"\] only if .* filterFields/);
    expect(flux.requests).toEqual([]);
  });

  it('pushes a query filter down', async () => {
    const { store, flux } = setup();
    await store.search(['a'], { query: 'ramen', filter: { kind: { $eq: 'food' } }, limit: 2 });
    expect(lastBody(flux).limit).toBe(2);
    expect(lastBody(flux).vector_search.top_k).toBe(2);
    expect(lastBody(flux).where.$.all_of[1]).toEqual({ kind__eq: 'food' });
  });

  it('sends nothing for a zero limit', async () => {
    const { store, flux } = setup();
    expect(await store.search(['a'], { limit: 0 })).toEqual([]);
    expect(flux.requests).toEqual([]);
  });

  it('applies defaults to an operation without limit and offset', async () => {
    const { store, flux } = setup();
    await run(store, { namespacePrefix: ['a'] });
    expect(lastBody(flux).limit).toBe(10);
  });
});

describe('FoxNoseStore — listNamespaces', () => {
  async function filled() {
    const context = setup();
    for (const ns of [
      ['a', 'b', 'c'],
      ['a', 'b', 'd', 'e'],
      ['a', 'b', 'd', 'i'],
      ['a', 'b', 'f'],
      ['a', 'c', 'f'],
      ['x'],
    ]) {
      await context.store.put(ns, 'k', { v: 1 });
    }
    return context;
  }

  it('truncates to maxDepth', async () => {
    const { store } = await filled();
    expect(await store.listNamespaces({ prefix: ['a', 'b'], maxDepth: 3 })).toEqual([
      ['a', 'b', 'c'],
      ['a', 'b', 'd'],
      ['a', 'b', 'f'],
    ]);
  });

  it('sends the literal prefix to Flux', async () => {
    const { store, flux } = await filled();
    await store.listNamespaces({ prefix: ['a', '*', 'f'] });
    expect(lastBody(flux).where).toEqual({ $: { all_of: [{ namespace__startswith: 'a.' }] } });
  });

  it('handles wildcards, suffixes and offsets', async () => {
    const { store } = await filled();
    const ending = [
      ['a', 'b', 'f'],
      ['a', 'c', 'f'],
    ];
    expect(await store.listNamespaces({ prefix: ['a', '*', 'f'] })).toEqual(ending);
    expect(await store.listNamespaces({ suffix: ['f'] })).toEqual(ending);
    expect(await store.listNamespaces({ limit: 2, offset: 1 })).toEqual([
      ['a', 'b', 'd', 'e'],
      ['a', 'b', 'd', 'i'],
    ]);
    expect(await run(store, { maxDepth: 1 })).toEqual([[['a'], ['x']]]);
  });

  it('follows the cursor', async () => {
    const { store, flux } = setup({});
    for (let i = 0; i < 130; i += 1) {
      flux.insert({ namespace: `n${i}.`, key: 'k', value: {} });
    }
    expect(await store.listNamespaces({ limit: 1000 })).toHaveLength(130);
    expect(flux.requests).toHaveLength(2);
  });

  it('stops at maxScan', async () => {
    const { store, flux } = setup({ maxScan: 30 });
    for (let i = 0; i < 150; i += 1) {
      flux.insert({ namespace: `n${i}.`, key: 'k', value: {} });
    }
    await expect(store.listNamespaces()).rejects.toThrow(/maxScan/);
    expect(flux.requests.map((r) => r.body.limit)).toEqual([30]);
  });
});

// A cursor that cannot be followed fails the call instead of truncating it.
describe('FoxNoseStore — cursors', () => {
  const record = (i: number) => ({
    _sys: { key: `r${i}`, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
    data: { namespace: 'a.', key: `k${i}`, value: { i } },
  });
  const page = (ids: number[], next: unknown) => ({ results: ids.map(record), next });
  const cases: Array<[string, Array<ReturnType<typeof page>>]> = [
    ['without a token', [page([1], 'https://h/_search?limit=5')]],
    ['that is not a URL', [page([1], 5)]],
    ['on an empty page', [page([], 'https://h/_search?next=abc')]],
    [
      'seen before',
      [page([1], 'https://h/_search?next=abc'), page([2], 'https://h/_search?next=abc')],
    ],
  ];
  const calls: Array<[string, (store: FoxNoseStore) => Promise<unknown>]> = [
    ['search', (store) => store.search(['a'], { filter: { i: -1 } })],
    ['listNamespaces', (store) => store.listNamespaces()],
  ];

  describe.each(calls)('%s', (_call, call) => {
    it.each(cases)('refuses a cursor %s', async (_name, pages) => {
      const { store, flux } = setup();
      flux.failNext = pages.map((p) => json(200, p));
      const error = await call(store).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(FoxNoseStoreError);
      expect((error as Error).message).toContain('cursor');
      expect(flux.requests).toHaveLength(pages.length);
    });
  });

  it.each(['https://h/_search?limit=5', '', 'https://h/_search?next=abc'])(
    'refuses a lookup answer with next %j',
    async (next) => {
      const { store, flux } = setup();
      flux.failNext = [json(200, page([1], next))];
      await expect(store.get(['a'], 'k1')).rejects.toThrow(/duplicate items/);
    },
  );

  it('sends nothing to list zero namespaces', async () => {
    const { store, flux } = setup();
    expect(await store.listNamespaces({ limit: 0 })).toEqual([]);
    expect(flux.requests).toEqual([]);
  });
});

describe('FoxNoseStore — batch', () => {
  it('reads the state before the writes', async () => {
    const { store } = setup();
    await store.put(['a'], 'k', { x: 1 });
    const results = await run(
      store,
      { namespace: ['a'], key: 'k', value: { x: 2 } },
      { namespace: ['a'], key: 'k' },
      { namespacePrefix: ['a'] },
      { limit: 100, offset: 0 },
      { namespace: ['b'], key: 'k', value: { x: 3 } },
    );
    expect(results[0]).toBeNull();
    expect(results[4]).toBeNull();
    expect(results[1].value).toEqual({ x: 1 });
    expect(results[2].map((i: any) => i.value)).toEqual([{ x: 1 }]);
    expect(results[3]).toEqual([['a']]);
    expect((await store.get(['a'], 'k'))!.value).toEqual({ x: 2 });
  });

  it('applies the last put of an item', async () => {
    const { store, flux } = setup();
    const put = (value: unknown) => ({ namespace: ['a'], key: 'k', value });
    await run(store, put({ x: 1 }), put({ x: 2 }), put(null), put({ x: 4 }));
    expect(flux.requests.filter((r) => !isSearch(r))).toHaveLength(1);
    expect((await store.get(['a'], 'k'))!.value).toEqual({ x: 4 });
  });

  it('shares one lookup between gets', async () => {
    const { store, flux } = setup();
    await store.put(['a'], 'k1', { x: 1 });
    await store.put(['b'], 'k2', { x: 2 });
    const before = flux.requests.length;
    const results = await run(
      store,
      { namespace: ['a'], key: 'k1' },
      { namespace: ['b'], key: 'k2' },
      { namespace: ['c'], key: 'k3' },
      { namespace: ['a'], key: 'k1' },
    );
    expect(flux.requests).toHaveLength(before + 1);
    expect(results.map((r: any) => r?.value ?? null)).toEqual([{ x: 1 }, { x: 2 }, null, { x: 1 }]);
  });

  it('looks many puts up in chunks', async () => {
    const { store, flux } = setup();
    await run(
      store,
      ...Array.from({ length: 60 }, (_, i) => ({ namespace: ['a'], key: `k${i}`, value: { i } })),
    );
    const lookups = flux.requests.filter(isSearch);
    expect(lookups).toHaveLength(3);
    expect(lookups[0].body.where.$.any_of).toHaveLength(50);
    expect(flux.records.size).toBe(60);
  });

  it('does not ask anything for an empty batch', async () => {
    const { store, flux } = setup({ checkSchema: true });
    expect(await store.batch([])).toEqual([]);
    expect(flux.requests).toEqual([]);
  });

  it('lets the last of two stores win', async () => {
    const flux = new FakeFlux();
    const one = makeStore(flux);
    const two = makeStore(flux);
    await one.put(['a'], 'k', { by: 'one' });
    await two.put(['a'], 'k', { by: 'two' });
    expect((await one.get(['a'], 'k'))!.value).toEqual({ by: 'two' });
    await one.delete(['a'], 'k');
    expect(await two.get(['a'], 'k')).toBeNull();
    await two.put(['a'], 'k', { by: 'two again' });
    expect((await one.get(['a'], 'k'))!.value).toEqual({ by: 'two again' });
    expect(flux.records.size).toBe(1);
  });
});

describe('FoxNoseStore — trust', () => {
  it('adds the trust metadata to items', async () => {
    const { store, flux } = setup();
    await store.put(['a'], 'k', { x: 1 });
    flux.trust = TRUST;
    const expected = { trust: TRUST, untrusted: true, untrusted_fields: ['text', 'value'] };
    expect(await store.get(['a'], 'k')).toMatchObject(expected);
    expect((await store.search(['a']))[0]).toMatchObject(expected);
  });

  it('adds nothing without trust metadata', async () => {
    const { store } = setup();
    await store.put(['a'], 'k', { x: 1 });
    expect(Object.keys((await store.get(['a'], 'k'))!).sort()).toEqual([
      'createdAt',
      'key',
      'namespace',
      'updatedAt',
      'value',
    ]);
  });

  it('treats malformed trust metadata as untrusted', async () => {
    const { store, flux } = setup();
    await store.put(['a'], 'k', { x: 1 });
    flux.trust = { version: 'one' };
    expect((await store.get(['a'], 'k'))!.untrusted).toBe(true);
  });
});

// InMemoryStore keeps listing a namespace after its last item is deleted;
// FoxNoseStore does not, so every namespace here keeps at least one item. Values
// that the two compare differently are in the test of the differences below.
async function scenario(store: BaseStore): Promise<unknown[]> {
  const out: unknown[] = [];
  await store.put(['users', 'u1', 'mem'], 'a', { kind: 'food', n: 1, tags: ['x'] });
  await store.put(['users', 'u1', 'mem'], 'b', { kind: 'place', n: 5 });
  await store.put(['users', 'u2', 'mem'], 'a', { kind: 'food', n: 3 });
  await store.put(['users', 'u2', 'mem'], 'b', { kind: 'drink', n: 4 });
  await store.put(['other'], 'q', { n: 9 });
  await store.put(['users', 'u1', 'mem'], 'b', { kind: 'place', n: 6 });
  await store.delete(['users', 'u2', 'mem'], 'a');
  await store.delete(['users', 'u2', 'mem'], 'missing');
  out.push((await store.get(['users', 'u1', 'mem'], 'a'))!.value);
  out.push(await store.get(['users', 'u2', 'mem'], 'a'));
  const ids = (items: Array<{ namespace: string[]; key: string }>) =>
    items.map((i) => `${i.namespace.join('/')}:${i.key}`).sort();
  for (const filter of [
    undefined,
    { kind: 'food' },
    { n: { $gt: 2 } },
    { n: { $gte: 1, $lt: 6 } },
    { kind: { $ne: 'food' } },
    { kind: { $in: ['food', 'drink'] } },
    { kind: { $nin: ['food'] } },
  ]) {
    out.push(ids(await store.search(['users'], { filter })));
  }
  out.push(ids(await store.search([], { filter: { n: { $lte: 9 } } })));
  out.push(await store.listNamespaces());
  out.push(await store.listNamespaces({ prefix: ['users'], maxDepth: 2 }));
  out.push(await store.listNamespaces({ suffix: ['mem'] }));
  return out;
}

describe('FoxNoseStore — against InMemoryStore', () => {
  it('gives the same answers', async () => {
    const expected = await scenario(new InMemoryStore());
    expect(await scenario(setup({ filterFields: ['kind', 'n'] }).store)).toEqual(expected);
    expect(await scenario(setup({ checkSchema: true }).store)).toEqual(expected);
  });

  it('differs where it means to', async () => {
    const memory = new InMemoryStore();
    const { store } = setup({});
    for (const s of [memory, store]) {
      await s.put(['a'], 'list', { v: [1], nested: { c: 1 } });
      await s.put(['a'], 'none', { v: null });
    }
    const both = async (filter: Record<string, unknown>) => [
      keys(await memory.search(['a'], { filter })).sort(),
      keys(await store.search(['a'], { filter })).sort(),
    ];
    // InMemoryStore compares with ===, so equal lists and objects do not match there
    expect(await both({ v: [1] })).toEqual([[], ['list']]);
    expect(await both({ nested: { c: 1 } })).toEqual([[], ['list']]);
    // a missing key reads as null here
    expect(await both({ nested: null })).toEqual([[], ['none']]);
    // a range operator on a non-number does not match here; InMemoryStore converts it
    expect(await both({ v: { $gte: 0 } })).toEqual([['list', 'none'], []]);
  });
});

describe('FoxNoseStore — schema check', () => {
  it('passes on the documented schema, reading it once', async () => {
    const { store, flux } = setup({ checkSchema: true, filterFields: ['kind', 'n'] });
    await store.put(['a'], 'k', { x: 1 });
    await store.get(['a'], 'k');
    expect(flux.requests.filter((r) => r.path.endsWith('_schema'))).toHaveLength(1);
    expect(flux.requests[0].method).toBe('GET');
  });

  it('is on by default', async () => {
    const flux = new FakeFlux();
    const store = new FoxNoseStore({ client: flux.client(), collectionPath: 'memories' });
    await store.get(['a'], 'k');
    expect(flux.requests[0].path).toBe('/api/memories/_schema');
  });

  const properties = (s: any) => s.json_schema.properties;
  const retype = (s: any, field: string, type?: string) => {
    if (type === undefined) delete properties(s)[field]['x-type'];
    else properties(s)[field]['x-type'] = type;
  };
  const localize = (s: any, field: string) => (properties(s)[field]['x-localizable'] = true);
  const without = (list: string[], field: string) => list.splice(list.indexOf(field), 1);
  const require = (s: any, field: string) => s.json_schema.required.push(field);

  it.each<[string, (s: any) => unknown, RegExp]>([
    ['no get_one', (s) => without(s.actions, 'get_one'), /allow get_one/],
    ['no get_many', (s) => without(s.actions, 'get_many'), /allow get_many/],
    ['no create', (s) => without(s.actions, 'create'), /allow create/],
    ['no update', (s) => without(s.actions, 'update'), /allow update/],
    ['namespace', (s) => without(s.filterable_fields, 'namespace'), /'namespace' is not a filt/],
    ['key', (s) => without(s.filterable_fields, 'key'), /'key' is not a filterable/],
    ['no value', (s) => delete properties(s).value, /'value' is not a field/],
    ['no text', (s) => delete properties(s).text, /'text' is not a field/],
    ['text', (s) => without(s.searchable_fields, 'text'), /'text' is not searchable/],
    ['kind', (s) => without(s.filterable_fields, 'kind'), /filter field 'kind'/],
    ['required value', (s) => require(s, 'value'), /'value' is required/],
    ['required text', (s) => require(s, 'text'), /'text' is required/],
    ['required kind', (s) => require(s, 'kind'), /'kind' is required/],
    ['value type', (s) => retype(s, 'value', 'text'), /'value' must be a json field, not text/],
    ['namespace type', (s) => retype(s, 'namespace', 'json'), /'namespace' must be a string/],
    ['key type', (s) => retype(s, 'key', 'integer'), /'key' must be a string field/],
    ['text type', (s) => retype(s, 'text', 'json'), /'text' must be a string or text field/],
    ['mirror list', (s) => retype(s, 'kind', 'string[]'), /'kind' must be a string, text, num/],
    ['untyped mirror', (s) => retype(s, 'kind'), /'kind' must be .* not untyped/],
    ['local namespace', (s) => localize(s, 'namespace'), /'namespace' must not be localizable/],
    ['local text', (s) => localize(s, 'text'), /'text' must not be localizable/],
    ['local mirror', (s) => localize(s, 'kind'), /'kind' must not be localizable/],
    ['no key', (s) => delete properties(s).key, /'key' is not a field/],
    ['no mirror', (s) => delete properties(s).kind, /filter field 'kind' is not a/],
  ])('reports %s', async (_name, change, message) => {
    const { store, flux } = setup({ checkSchema: true, filterFields: ['kind'] });
    const schema = flux.schema();
    change(schema);
    flux.schemaOverride = schema;
    await expect(store.get(['a'], 'k')).rejects.toThrow(message);
    expect(methods(flux)).toEqual(['GET']);
  });

  it('checks the search fields', async () => {
    const numbers = setup({ checkSchema: true, filterFields: ['n'], searchFields: ['n'] });
    await expect(numbers.store.get(['a'], 'k')).rejects.toThrow(
      /search field 'n' must be a string or text field/,
    );
    const { store, flux } = setup({
      checkSchema: true,
      filterFields: ['kind'],
      searchFields: ['kind'],
    });
    const schema = flux.schema();
    without(schema.searchable_fields, 'kind');
    flux.schemaOverride = schema;
    await expect(store.get(['a'], 'k')).rejects.toThrow(/'kind' is not searchable/);
  });

  it('refuses mirror values that do not fit, before any lookup or write', async () => {
    const { store, flux } = setup({ checkSchema: true, filterFields: ['kind', 'n'] });
    for (const bad of [{ n: 'five' }, { n: true }, { kind: 3 }, { kind: ['a'] }, { n: {} }]) {
      await expect(
        run(store, { namespace: ['a'], key: 'k' }, { namespace: ['a'], key: 'k', value: bad }),
      ).rejects.toThrow(/filterFields/);
    }
    expect(methods(flux)).toEqual(['GET']);
    await store.put(['a'], 'k', { n: 2.5, kind: null });
    const data = flux.dataOf('r0001');
    expect(data.n).toBe(2.5);
    expect(data).not.toHaveProperty('kind');
    expect(data.value).toEqual({ n: 2.5, kind: null });
  });

  it('writes an integer to an integer mirror', async () => {
    const { store, flux } = setup({ checkSchema: true, filterFields: ['n'] });
    const schema = flux.schema();
    retype(schema, 'n', 'integer');
    flux.schemaOverride = schema;
    await expect(store.put(['a'], 'k', { n: 2.5 })).rejects.toThrow(/integer/);
    await expect(store.put(['a'], 'k', { n: 2 ** 53 })).rejects.toThrow(/integer/);
    await store.put(['a'], 'k', { n: 2.0 });
    expect(flux.dataOf('r0001').n).toBe(2);
  });

  it('takes any scalar in a mirror without the check', async () => {
    const { store } = setup();
    await store.put(['a'], 'k', { kind: 1 });
    await expect(store.put(['a'], 'k', { kind: ['a'] })).rejects.toThrow(
      /string, number or boolean/,
    );
  });

  it('is one request for concurrent first operations', async () => {
    const { store, flux } = setup({ checkSchema: true });
    await Promise.all([store.get(['a'], 'k'), store.get(['a'], 'j')]);
    expect(flux.requests.filter((r) => r.path.endsWith('_schema'))).toHaveLength(1);
  });

  it('fails every waiting operation and then retries', async () => {
    const { store, flux } = setup({ checkSchema: true });
    flux.schemaOverride = { actions: [] };
    const settled = await Promise.allSettled([store.get(['a'], 'k'), store.get(['a'], 'j')]);
    expect(settled.map((s) => s.status)).toEqual(['rejected', 'rejected']);
    expect(methods(flux)).toEqual(['GET']);
    flux.schemaOverride = null;
    expect(await store.get(['a'], 'k')).toBeNull();
  });

  it('is repeated after a failure', async () => {
    const { store, flux } = setup({ checkSchema: true });
    flux.schemaOverride = { actions: [] };
    await expect(store.get(['a'], 'k')).rejects.toThrow(FoxNoseStoreError);
    flux.schemaOverride = null;
    expect(await store.get(['a'], 'k')).toBeNull();
  });
});
