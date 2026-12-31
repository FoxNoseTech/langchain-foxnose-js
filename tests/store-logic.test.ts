/**
 * Tests for the pure helpers of the store.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  InvalidValueError,
  MalformedCursorError,
  compareNamespaces,
  compareValues,
  declaredType,
  decodeNamespace,
  encodeNamespace,
  externalId,
  extractText,
  fitsType,
  getTextAtPath,
  hasLoneSurrogate,
  isPlainObject,
  literalPrefix,
  matchesFilter,
  mirrorTypes,
  mirrorValue,
  namespaceMatches,
  nextToken,
  pushdownConditions,
  schemaProblems,
  selectNamespaces,
  tokenizePath,
  validateFilter,
  validateValue,
} from '../src/store-logic.js';

// Shared with the Python package's tests: both must produce these ids.
const EXTERNAL_ID_VECTORS: Array<[string[], string, string]> = [
  [
    ['users', 'u1', 'memories'],
    'food',
    'lg:d9ac93bf8285c65879de7d709951b4db565fcf50afb3309fffc7df094aa1998d',
  ],
  [['a'], 'b\x00c', 'lg:8779edd06f65e3a83071760f139fcca175126820eb8fadb6db5d36a123cd66c8'],
  [['ünï', '日本'], 'ключ', 'lg:7240b78272c66a1ce891a2223f25684fd185491f69a13586738925a13135efb7'],
  [['a', 'b'], '', 'lg:7f5495bebe27b693f87a5b2f135e7b63aca40f9c35f80c52951b2b6389ea53ec'],
];

describe('identity', () => {
  it.each(EXTERNAL_ID_VECTORS)('externalId of %j %j', async (namespace, key, expected) => {
    expect(await externalId(namespace, key)).toBe(expected);
    expect(expected).toHaveLength(67);
  });

  it('works without the global crypto', async () => {
    vi.stubGlobal('crypto', undefined);
    const [namespace, key, expected] = EXTERNAL_ID_VECTORS[0];
    expect(await externalId(namespace, key)).toBe(expected);
    vi.unstubAllGlobals();
  });

  it('separates the namespace from the key', async () => {
    expect(await externalId(['a', 'b'], 'c')).not.toBe(await externalId(['a'], 'b.c'));
    expect(await externalId(['a'], 'b\x00c')).not.toBe(await externalId(['a', 'b'], 'c'));
  });

  it('refuses a lone surrogate, which UTF-8 cannot hold', async () => {
    await expect(externalId(['a'], '\ud800')).rejects.toThrow(InvalidValueError);
    await expect(externalId(['a'], '\ud83d\ude00')).resolves.toMatch(/^lg:/);
  });

  it('round-trips a namespace', () => {
    expect(encodeNamespace(['users', 'u1'])).toBe('users.u1.');
    expect(decodeNamespace('users.u1.')).toEqual(['users', 'u1']);
    expect(encodeNamespace([])).toBe('');
    expect(() => decodeNamespace('users.u1')).toThrow(/not a store namespace/);
  });

  it('finds lone surrogates', () => {
    for (const text of ['\ud800', '\udc00', 'a\ud800b', '\udc00\ud800', '\ud800\ud800\udc00']) {
      expect(hasLoneSurrogate(text)).toBe(true);
    }
    expect(hasLoneSurrogate('a\ud83d\ude00\uffff')).toBe(false);
  });

  it('takes only the token from a next URL', () => {
    expect(nextToken({ next: 'https://evil.example/x/_search?limit=5&next=abc' })).toBe('abc');
    expect(nextToken({ next: '/_search?next=&next=b%2Bc' })).toBe('b+c');
    expect(nextToken({ next: null })).toBeNull();
    expect(nextToken({})).toBeNull();
    expect(nextToken(null)).toBeNull();
  });

  it.each([5, '', 'https://h/_search?limit=5', 'https://h/_search?next=', 'https://[bad'])(
    'refuses the next value %j',
    (next) => {
      expect(() => nextToken({ next })).toThrow(MalformedCursorError);
    },
  );
});

describe('validateValue', () => {
  it('accepts JSON objects', () => {
    const value = { a: null, b: [1, { c: 2.5 }], d: true, e: Object.create(null), f: 1e300 };
    expect(validateValue(value)).toBe(value);
    // every JS number is a double and round-trips, so there is no integer range check
    expect(() => validateValue({ x: 2 ** 53 })).not.toThrow();
  });

  it.each<[string, unknown, RegExp]>([
    ['NaN', { x: NaN }, /value\.x is NaN; JSON has no NaN or Infinity/],
    ['Infinity', { x: [Infinity] }, /value\.x\[0\] is Infinity/],
    ['a set', { x: new Set([1]) }, /is a Set, which is not JSON/],
    ['a date', { x: new Date() }, /is a Date/],
    ['a map', { x: new Map() }, /is a Map/],
    ['undefined', { x: undefined }, /is a undefined/],
    ['a hole', { x: new Array(1) }, /value\.x\[0\]/],
    ['a bigint', { x: 1n }, /is a bigint/],
    ['a function', { x: () => 1 }, /is a function/],
    ['a symbol key', { x: { [Symbol('s')]: 1 } }, /non-string key/],
    ['an array', ['not', 'a', 'mapping'], /value must be a mapping, got array/],
    ['null', null, /got null/],
    ['a string', 'x', /got string/],
    ['a class instance', new Date(), /got Date/],
  ])('refuses %s', (_name, value, message) => {
    expect(() => validateValue(value)).toThrow(message);
  });
});

describe('pushdownConditions', () => {
  it('sends the safe conditions', () => {
    expect(
      pushdownConditions(
        { kind: 'food', score: { $gte: 3, $lt: 9.5 } },
        { kind: null, score: null },
      ),
    ).toEqual({
      conditions: [{ kind__eq: 'food' }, { score__gte: 3 }, { score__lt: 9.5 }],
      unmirrored: [],
      unsupported: [],
    });
  });

  it.each([
    null,
    { $ne: 'x' },
    ['a'],
    { nested: 1 },
    { $eq: null },
    { $gt: 'a' },
    { $gt: true },
    { $in: ['a'] },
    { $eq: 'a', $ne: 'b' },
  ])('leaves %j to the client', (cond) => {
    for (const mirrors of [{ kind: null }, {}] as Record<string, null>[]) {
      expect(pushdownConditions({ kind: cond }, mirrors)).toEqual({
        conditions: [],
        unmirrored: [],
        unsupported: ['kind'],
      });
    }
  });

  it('does not send keys that are not mirrored', () => {
    expect(pushdownConditions({ kind: 'food' }, {}).unmirrored).toEqual(['kind']);
    expect(pushdownConditions(undefined, {})).toEqual({
      conditions: [],
      unmirrored: [],
      unsupported: [],
    });
  });

  it.each<[string, unknown, boolean]>([
    ['string', 'a', true],
    ['string', 1, false],
    ['text', { $eq: 'a' }, true],
    ['number', 1.5, true],
    ['number', true, false],
    ['number', { $gt: 1 }, true],
    ['integer', 2, true],
    ['integer', 2.5, false],
    ['boolean', false, true],
    ['boolean', 0, false],
    ['string', { $gt: 1 }, false],
    ['boolean', { $lt: 1 }, false],
  ])('%s field, operand %j', (declared, cond, sent) => {
    const { conditions, unsupported } = pushdownConditions({ f: cond }, { f: declared });
    expect(conditions.length > 0).toBe(sent);
    expect(unsupported).toEqual(sent ? [] : ['f']);
  });
});

describe('compareValues', () => {
  it.each<[unknown, unknown, boolean]>([
    ['a', 'a', true],
    [null, null, true],
    [null, { $ne: 'x' }, true],
    [[1, 2], [1, 2], true],
    [[1, 2], [1], false],
    [{ a: { b: 1 } }, { a: { b: 1 } }, true],
    [{ a: 1 }, { a: { b: 1 } }, false],
    [5, { $gt: 4, $lte: 5 }, true],
    // range operators never throw: a non-number does not match
    ['x', { $gt: 4 }, false],
    [null, { $lt: 4 }, false],
    [true, { $gte: 1 }, false],
    // equality is type-sensitive and the same in Python and JS
    [true, 1, false],
    [1, true, false],
    [false, 0, false],
    [1, 1.0, true],
    [1, { $eq: 1.0 }, true],
    [true, { $ne: 1 }, true],
    ['1', 1, false],
    [null, 0, false],
    [[true], [1], false],
    [{ a: [1, { b: null }] }, { a: [1.0, { b: null }] }, true],
    [[1, 2], { $eq: [1, 2] }, true],
    [[1, 2], { $eq: [2, 1] }, false],
    [{ a: 1 }, { $eq: { a: 1 } }, true],
    [{ a: 1, b: 2 }, { $eq: { a: 1 } }, false],
    [{ a: true }, { $eq: { a: 1 } }, false],
    ['b', { $in: ['a', 'b'] }, true],
    [1, { $in: [true] }, false],
    ['c', { $nin: ['a', 'b'] }, true],
    [null, { $nin: [null] }, false],
    // objects without operators allow extra stored keys
    [{ a: 1, b: 2 }, { a: 1 }, true],
    ['a', {}, false],
    [{ a: 1 }, { $eq: 'a' }, false],
    ['a', { $eq: { a: 1 } }, false],
    [{ b: 1 }, { $eq: { a: 1 } }, false],
  ])('%j against %j is %s', (item, filter, expected) => {
    expect(compareValues(item, filter)).toBe(expected);
  });

  it('reads a missing key as null, ignoring inherited ones', () => {
    expect(matchesFilter({}, { constructor: null })).toBe(true);
    expect(matchesFilter({ a: {} }, { a: { toString: null } })).toBe(true);
    expect(matchesFilter({}, undefined)).toBe(true);
  });

  it('refuses an operator it does not know', () => {
    expect(() => compareValues(1, { $regex: 'a' })).toThrow(/Unsupported operator/);
    expect(() => validateFilter({ a: [{ b: { $regex: 'a' } }] })).toThrow(
      /Unsupported filter operator: \$regex/,
    );
    expect(() => validateFilter({ a: { $eq: 1, b: 2 } })).toThrow(/operator: b/);
  });

  it('needs a list for $in and $nin', () => {
    expect(() => validateFilter({ a: { $in: 'abc' } })).toThrow(/\$in needs a list, got string/);
    expect(() => validateFilter({ a: { $nin: 1 } })).toThrow(/\$nin needs a list/);
  });

  it('needs JSON operands', () => {
    expect(() => validateFilter({ a: NaN })).toThrow(/filter\.a is NaN/);
    expect(() => validateFilter({ a: undefined })).toThrow(/filter\.a is a undefined/);
    expect(() => validateFilter({ a: { $eq: new Date() } })).toThrow(/not JSON/);
    expect(() => validateFilter({})).not.toThrow();
  });
});

describe('mirrors', () => {
  it('accepts only what both packages read exactly as an integer', () => {
    expect(fitsType(2 ** 53 - 1, 'integer')).toBe(true);
    expect(fitsType(2 ** 53, 'integer')).toBe(false);
    expect(fitsType(2 ** 60, 'number')).toBe(true);
    expect(fitsType(Infinity, 'number')).toBe(false);
    expect(fitsType('a', 'json')).toBe(false);
    expect(fitsType({}, null)).toBe(false);
  });

  it('writes an integral number for an integer field', () => {
    expect(mirrorValue('n', 2.0, 'integer')).toBe(2);
    expect(mirrorValue('n', 2.5, 'number')).toBe(2.5);
    expect(() => mirrorValue('n', 2.5, 'integer')).toThrow(
      "value['n'] is 2.5, but 'n' is in filterFields and its field is integer",
    );
    expect(() => mirrorValue('k', ['a'], null)).toThrow(/string, number or boolean/);
  });

  it('reads the declared types of a schema', () => {
    const schema = {
      json_schema: { properties: { a: { 'x-type': 'integer' }, b: { 'x-type': 'json' }, c: 1 } },
    };
    expect(mirrorTypes(schema, ['a', 'b', 'c', 'd'])).toEqual({
      a: 'integer',
      b: null,
      c: null,
      d: null,
    });
    expect(mirrorTypes('nope', ['a'])).toEqual({ a: null });
    expect(declaredType({ 'x-type': 1 })).toBeNull();
  });

  it('reports a response that is not a schema', () => {
    const expected = {
      namespaceField: 'namespace',
      keyField: 'key',
      valueField: 'value',
      textField: null,
      searchFields: null,
      filterFields: [],
    };
    expect(schemaProblems([], expected)).toEqual(['the _schema response is not an object']);
    expect(schemaProblems({}, expected)).toEqual([
      'the Flux API does not allow get_one on the collection',
      'the Flux API does not allow get_many on the collection',
      'the Flux API does not allow create on the collection',
      'the Flux API does not allow update on the collection',
      "'namespace' is not a field of the collection (a string field)",
      "'key' is not a field of the collection (a string field)",
      "'value' is not a field of the collection (a json field)",
    ]);
    expect(schemaProblems({}, { ...expected, searchFields: ['x'] })).toContain(
      "search field 'x' is not a field of the collection",
    );
  });
});

describe('text', () => {
  const value = {
    title: 'T',
    flag: true,
    n: 2,
    none: null,
    empty: '',
    tags: ['a', 'b'],
    chapters: [{ text: 'one' }, { text: 'two' }],
    meta: { b: 1, a: 'x' },
  };

  it.each<[string, string[]]>([
    ['title', ['T']],
    ['flag', ['True']],
    ['n', ['2']],
    ['none', []],
    ['missing', []],
    ['title.deeper', []],
    ['tags', ['["a","b"]']],
    ['meta', ['{"a":"x","b":1}']],
    ['tags[*]', ['a', 'b']],
    ['tags[0]', ['a']],
    ['tags[-1]', ['b']],
    ['tags[5]', []],
    ['tags[x]', []],
    ['title[0]', []],
    ['chapters[*].text', ['one', 'two']],
    ['meta.*', ['1', 'x']],
    ['chapters.*.text', ['one', 'two']],
    ['title.*', []],
    ['{title,flag}', ['T', 'True']],
    ['{meta.a, none, missing, title.x, ,meta}', ['x', '{"a":"x","b":1}']],
    ['tags[0].{a}', []],
  ])('getTextAtPath %s', (path, expected) => {
    expect(getTextAtPath(value, path)).toEqual(expected);
  });

  it('reads the whole value for an empty path', () => {
    expect(getTextAtPath({ b: 1, a: false }, '')).toEqual(['{"a":false,"b":1}']);
    expect(getTextAtPath([false], '$')).toEqual(['[false]']);
  });

  it('tokenizes nested brackets and braces', () => {
    expect(tokenizePath('a[[0]].{b,{c}}..d')).toEqual(['a', '[[0]]', '{b,{c}}', 'd']);
    expect(tokenizePath('')).toEqual([]);
  });

  it('joins the text of each path, dropping empty ones', () => {
    expect(extractText(value, ['title', 'empty', 'tags[*]'])).toBe('T\na\nb');
    expect(extractText({ a: 1 }, ['$'])).toBe('{"a":1}');
  });

  it('knows a plain object', () => {
    expect(isPlainObject(Object.create(null))).toBe(true);
    expect(isPlainObject([])).toBe(false);
    expect(isPlainObject(null)).toBe(false);
  });
});

describe('namespaces', () => {
  it('takes the labels before the first wildcard', () => {
    expect(literalPrefix(['a', '*', 'b'])).toEqual(['a']);
    expect(literalPrefix(['a', 'b'])).toEqual(['a', 'b']);
  });

  it('matches prefixes and suffixes', () => {
    expect(namespaceMatches(['a', 'b'], 'prefix', ['a', '*'])).toBe(true);
    expect(namespaceMatches(['a', 'b'], 'suffix', ['b'])).toBe(true);
    expect(namespaceMatches(['a', 'b'], 'suffix', ['a'])).toBe(false);
    expect(namespaceMatches(['a'], 'prefix', ['a', 'b'])).toBe(false);
    expect(() => namespaceMatches(['a'], 'infix', ['a'])).toThrow(/Unsupported match type/);
  });

  it('sorts by code points, as Python does', () => {
    // U+1F600 sorts after U+FFFD; its UTF-16 units would sort before it
    const namespaces = [['\u{1F600}'], ['\uFFFD'], ['a', 'b'], ['a'], ['\u{1F600}', 'a']];
    expect(selectNamespaces(namespaces, [], undefined, 100, 0)).toEqual([
      ['a'],
      ['a', 'b'],
      ['\uFFFD'],
      ['\u{1F600}'],
      ['\u{1F600}', 'a'],
    ]);
    expect(compareNamespaces(['\u{1F600}a'], ['\u{1F600}b'])).toBeLessThan(0);
  });

  it('truncates, deduplicates and slices', () => {
    const namespaces = [['a', 'b'], ['a', 'c'], ['b']];
    expect(selectNamespaces(namespaces, [], 1, 100, 0)).toEqual([['a'], ['b']]);
    expect(selectNamespaces(namespaces, [], 0, 100, 0)).toEqual([[]]);
    expect(selectNamespaces(namespaces, [], null, 1, 1)).toEqual([['a', 'c']]);
  });
});
