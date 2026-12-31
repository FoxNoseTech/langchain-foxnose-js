/**
 * Live tests for FoxNoseStore against a configured FoxNose environment.
 *
 * They run only when every variable below is set; otherwise they skip. The collection
 * behind FOXNOSE_STORE_COLLECTION_PATH is laid out as in the README's "LangGraph Store"
 * section, plus a searchable string field `kind`, and is exposed with get_one,
 * get_many, create and update. Queries run in text mode. Each run writes under a fresh
 * namespace; deleted items stay in the collection, so prune it out of band.
 */
import { randomUUID } from 'node:crypto';

import { FluxClient, SimpleKeyAuth } from '@foxnose/sdk';
import { describe, expect, it } from 'vitest';

import { FoxNoseStore } from '../src/store.js';

const VARS = [
  'FOXNOSE_BASE_URL',
  'FOXNOSE_API_PREFIX',
  'FOXNOSE_WRITE_PUBLIC_KEY',
  'FOXNOSE_WRITE_SECRET_KEY',
  'FOXNOSE_STORE_COLLECTION_PATH',
] as const;
const configured = VARS.every((name) => Boolean(process.env[name]));

function makeStore(): FoxNoseStore {
  const env = process.env as Record<(typeof VARS)[number], string>;
  const client = new FluxClient({
    baseUrl: env.FOXNOSE_BASE_URL,
    apiPrefix: env.FOXNOSE_API_PREFIX,
    auth: new SimpleKeyAuth(env.FOXNOSE_WRITE_PUBLIC_KEY, env.FOXNOSE_WRITE_SECRET_KEY),
  });
  return new FoxNoseStore({
    client,
    collectionPath: env.FOXNOSE_STORE_COLLECTION_PATH,
    searchMode: 'text',
    filterFields: ['kind'],
  });
}

describe.skipIf(!configured)('FoxNoseStore (live)', () => {
  it('round-trips, updates, deletes and revives an item', async () => {
    const store = makeStore();
    const namespace = ['it', randomUUID().replace(/-/g, '')];
    const value = { text: 'likes ramen', kind: 'food', note: null, tags: [1, [2, { a: null }]] };
    await store.put(namespace, 'pref', value);
    const item = await store.get(namespace, 'pref');
    expect(item?.value).toEqual(value);
    expect(item?.namespace).toEqual(namespace);

    await store.put(namespace, 'pref', { text: 'likes udon', kind: 'food' });
    expect((await store.get(namespace, 'pref'))?.value).toEqual({
      text: 'likes udon',
      kind: 'food',
    });

    await store.delete(namespace, 'pref');
    expect(await store.get(namespace, 'pref')).toBeNull();
    expect(await store.search(namespace)).toEqual([]);
    expect(await store.listNamespaces({ prefix: namespace })).toEqual([]);

    await store.put(namespace, 'pref', { text: 'likes soba', kind: 'food' });
    expect((await store.get(namespace, 'pref'))?.value.text).toBe('likes soba');
  });

  it('searches, filters and lists namespaces', async () => {
    const store = makeStore();
    const namespace = ['it', randomUUID().replace(/-/g, '')];
    const marker = randomUUID().replace(/-/g, '').slice(0, 12);
    await store.put([...namespace, 'a'], '1', { text: `ramen ${marker}`, kind: 'food', n: 1 });
    await store.put([...namespace, 'a'], '2', { text: `tea ${marker}`, kind: 'drink', n: 2 });
    await store.put([...namespace, 'b'], '3', { text: `ramen shop ${marker}`, kind: 'place' });

    const everything = await store.search(namespace, { limit: 10 });
    expect(everything.map((i) => i.key).sort()).toEqual(['1', '2', '3']);
    const filtered = await store.search(namespace, { filter: { n: { $gte: 2 } } });
    expect(filtered.map((i) => i.key)).toEqual(['2']);

    const ranked = await store.search(namespace, {
      query: marker,
      filter: { kind: 'food' },
      limit: 5,
    });
    expect(ranked.map((i) => i.key)).toEqual(['1']);
    expect(ranked[0].score).toBeTypeOf('number');

    expect(await store.listNamespaces({ prefix: namespace })).toEqual([
      [...namespace, 'a'],
      [...namespace, 'b'],
    ]);
    expect(await store.listNamespaces({ prefix: namespace, maxDepth: namespace.length })).toEqual([
      namespace,
    ]);
  });
});
