/**
 * FoxNoseFilesLoader: page text, flags and page images of a files collection.
 */

import { BaseDocumentLoader } from '@langchain/core/document_loaders/base';
import { describe, expect, it, vi } from 'vitest';

import { FoxNoseFilesLoader, PAGE_IMAGE_MAX_BYTES } from '../src/files-loader.js';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const FILE_TRUST = {
  version: 1,
  source: 'end_user_upload',
  upload: '9b1e',
  verdict: 'suspicious',
  reasons: ['hidden_text'],
  processing: 'agent_ready',
  redacted: [{ page: 1, reason: 'low_legibility', boxes: [[0.1, 0.2, 0.3, 0.4]] }],
  unreliable: [{ page: 2, reason: 'low_confidence', scope: 'line', lines: [3], boxes: [] }],
  tainted_paths: ['file.original_filename', 'content'],
};
const RECORD = {
  _sys: { key: 'inv-1', folder: 'attachments' },
  data: {
    file: {
      uuid: '9b1e',
      kind: 'document',
      page_count: 2,
      mime_type: 'application/pdf',
      name: 'March invoice',
      original_filename: 'invoice_march.pdf',
      processing: 'agent_ready',
      trust: { verdict: 'suspicious', reasons: ['hidden_text'] },
      tainted_paths: ['file.original_filename', 'content'],
    },
    content: [
      { page: 2, text: 'Total 40' },
      { page: 1, text: '# Invoice' },
    ],
    content_flags: {},
    trust: FILE_TRUST,
  },
};
const STORAGE_ONLY = {
  _sys: { key: 'zip-1' },
  data: {
    file: { uuid: 'z', processing: 'storage_only', tainted_paths: [] },
    trust: { ...FILE_TRUST, processing: 'storage_only', tainted_paths: [] },
  },
};
const PLAIN = { _sys: { key: 'p' }, data: { title: 'not a file' } };

function flux(pages: unknown[][]) {
  const listResources = vi.fn();
  pages.forEach((results, i) =>
    listResources.mockResolvedValueOnce({
      results,
      next: i < pages.length - 1 ? `https://x/a?next=c${i}` : null,
    }),
  );
  return { listResources } as any;
}

function management(download: Record<string, unknown> = {}) {
  return {
    getFilePage: vi.fn().mockResolvedValue({
      url: 'https://files.example/page.png?sig=secret',
      expires_at: '2026-12-01T10:05:00Z',
      kind: 'page',
      ...download,
    }),
  };
}

describe('FoxNoseFilesLoader', () => {
  it('makes one document per page, in page order', async () => {
    const docs = await new FoxNoseFilesLoader({
      client: flux([[RECORD]]),
      collectionPath: 'attachments',
    }).load();
    expect(docs.map((d) => d.pageContent)).toEqual(['# Invoice', 'Total 40']);
    expect(docs[0].metadata).toMatchObject({
      page: 1,
      key: 'inv-1',
      folder: 'attachments',
      page_count: 2,
      kind: 'document',
      name: 'March invoice',
      original_filename: 'invoice_march.pdf',
      verdict: 'suspicious',
      reasons: ['hidden_text'],
      untrusted: true,
      untrusted_fields: ['content', 'file'],
      redacted: [FILE_TRUST.redacted[0]],
      unreliable: [],
    });
    expect(docs[1].metadata.unreliable).toEqual([FILE_TRUST.unreliable[0]]);
    expect(docs[0].metadata.page_image_url).toBeUndefined();
  });

  it('is a BaseDocumentLoader', () => {
    expect(new FoxNoseFilesLoader({ client: flux([[]]), collectionPath: 'a' })).toBeInstanceOf(
      BaseDocumentLoader,
    );
  });

  it('a timeout mid-download leaves no page image', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new DOMException('The operation was aborted.', 'AbortError');
    });
    await expect(dataLoader(fetchImpl as unknown as typeof fetch).load()).rejects.toThrow(
      /AbortError/,
    );
  });

  it('joins pages in file mode', async () => {
    const [doc] = await new FoxNoseFilesLoader({
      client: flux([[RECORD]]),
      collectionPath: 'a',
      mode: 'file',
      pageSeparator: '\n---\n',
    }).load();
    expect(doc.pageContent).toBe('# Invoice\n---\nTotal 40');
    expect(doc.metadata.pages).toEqual([1, 2]);
    expect(doc.metadata.untrusted).toBe(true);
  });

  it('keeps the valid pages of a content list with invalid entries', async () => {
    const record = {
      ...RECORD,
      data: { ...RECORD.data, content: [null, { page: 1, text: 'valid' }, { page: 2 }, 'x'] },
    };
    const docs = await new FoxNoseFilesLoader({
      client: flux([[record]]),
      collectionPath: 'a',
    }).load();
    expect(docs.map((d) => [d.metadata.page, d.pageContent])).toEqual([[1, 'valid']]);
  });

  it('skips storage-only and non-files records', async () => {
    expect(
      await new FoxNoseFilesLoader({
        client: flux([[STORAGE_ONLY, PLAIN]]),
        collectionPath: 'a',
      }).load(),
    ).toEqual([]);
  });

  it.each([
    ['storage_only', 'storage_only'],
    ['storage_only', 'agent_ready'],
    ['agent_ready', 'storage_only'],
    ['pending', 'storage_only'],
    [undefined, 'agent_ready'],
  ])('yields nothing for block %s / trust %s, even with stray content', async (b, t) => {
    // content is never delivered for a storage-only file, even if a response holds it
    const file: Record<string, unknown> = { ...(RECORD.data.file as object) };
    if (b === undefined) delete file.processing;
    else file.processing = b;
    const record = {
      ...RECORD,
      data: { ...RECORD.data, file, trust: { ...RECORD.data.trust, processing: t } },
    };
    expect(
      await new FoxNoseFilesLoader({ client: flux([[record]]), collectionPath: 'a' }).load(),
    ).toEqual([]);
  });

  it('keeps documents untrusted when trust is malformed', async () => {
    const record = { ...RECORD, data: { ...RECORD.data, trust: 'broken' } };
    const docs = await new FoxNoseFilesLoader({
      client: flux([[record]]),
      collectionPath: 'a',
    }).load();
    expect(docs.every((d) => d.metadata.untrusted === true)).toBe(true);
    expect(docs[0].metadata.untrusted_fields).toEqual(Object.keys(record.data).sort());
  });

  it('pages and stops on a repeated cursor', async () => {
    const listResources = vi
      .fn()
      .mockResolvedValueOnce({ results: [RECORD], next: 'https://x/a?next=c1' })
      .mockResolvedValueOnce({ results: [RECORD], next: 'https://x/a?next=c1' });
    const loader = new FoxNoseFilesLoader({
      client: { listResources } as any,
      collectionPath: 'a',
      batchSize: 7,
      params: { q: 1 },
    });
    expect(await loader.load()).toHaveLength(4);
    expect(listResources.mock.calls[0][1]).toEqual({ q: 1, limit: 7 });
    expect(listResources.mock.calls[1][1]).toEqual({ q: 1, limit: 7, next: 'c1' });
    expect(listResources).toHaveBeenCalledTimes(2);
  });

  it('adds image links', async () => {
    const mgmt = management();
    const docs = await new FoxNoseFilesLoader({
      client: flux([[RECORD]]),
      collectionPath: 'a',
      pageImages: 'link',
      managementClient: mgmt,
      collectionKey: 'mK8nP3tYvBcX',
    }).load();
    expect(docs[0].metadata.page_image_url).toBe('https://files.example/page.png?sig=secret');
    expect(docs[0].metadata.page_image_expires_at).toBe('2026-12-01T10:05:00Z');
    expect(mgmt.getFilePage.mock.calls).toEqual([
      ['mK8nP3tYvBcX', 'inv-1', 1],
      ['mK8nP3tYvBcX', 'inv-1', 2],
    ]);
  });

  it.each([
    ['link', 'text/html'],
    ['link', 'image/jpeg'],
    ['link', 5],
    ['link', ''],
    ['data', 'text/html'],
  ] as const)('refuses a %s page link whose content type is %j', async (mode, type) => {
    const fetchImpl = vi.fn();
    const loader = new FoxNoseFilesLoader({
      client: flux([[RECORD]]),
      collectionPath: 'a',
      pageImages: mode,
      managementClient: management({ content_type: type }),
      collectionKey: 'k',
      fetch: fetchImpl as unknown as typeof fetch,
    });
    const err = await loader.load().catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/not image\/png/);
    expect((err as Error).message).not.toContain('secret');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['link', 'original'],
    ['link', 'safe_copy'],
    ['link', null],
    ['link', undefined],
    ['data', 'original'],
    ['data', undefined],
  ] as const)('refuses a %s link whose kind is %j', async (mode, kind) => {
    const fetchImpl = vi.fn();
    const mgmt = management({ content_type: 'image/png', kind });
    const err = await new FoxNoseFilesLoader({
      client: flux([[RECORD]]),
      collectionPath: 'a',
      pageImages: mode,
      managementClient: mgmt,
      collectionKey: 'k',
      fetch: fetchImpl as unknown as typeof fetch,
    })
      .load()
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/not a page image/);
    expect((err as Error).message).not.toContain('secret');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([{ contentType: 'image/PNG; charset=binary' }, { content_type: null }, {}])(
    'accepts a png or untyped page link %j',
    async (download) => {
      const docs = await new FoxNoseFilesLoader({
        client: flux([[RECORD]]),
        collectionPath: 'a',
        pageImages: 'link',
        managementClient: management(download),
        collectionKey: 'k',
      }).load();
      expect(docs[0].metadata.page_image_url).toBe('https://files.example/page.png?sig=secret');
    },
  );

  function dataLoader(fetchImpl: typeof fetch) {
    return new FoxNoseFilesLoader({
      client: flux([[RECORD]]),
      collectionPath: 'a',
      pageImages: 'data',
      managementClient: management(),
      collectionKey: 'k',
      fetch: fetchImpl,
    });
  }

  it('downloads image data as base64', async () => {
    const seen: Array<[string, RequestInit | undefined]> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push([url, init]);
      return new Response(PNG, { status: 200, headers: { 'Content-Type': 'image/PNG; x=1' } });
    });
    const docs = await dataLoader(fetchImpl as unknown as typeof fetch).load();
    expect(Buffer.from(docs[0].metadata.page_image as string, 'base64')).toEqual(Buffer.from(PNG));
    expect(docs[0].metadata.page_image_mime_type).toBe('image/png');
    expect(docs[0].metadata.page_image_url).toBeUndefined();
    expect(seen[0][1]?.redirect).toBe('error');
  });

  it.each<[string, () => Response, RegExp]>([
    [
      'non-2xx',
      () => new Response('no', { status: 403, headers: { 'Content-Type': 'image/png' } }),
      /HTTP 403/,
    ],
    [
      'wrong type',
      () => new Response('<p>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
      /image\/png/,
    ],
    ['no type', () => new Response(PNG, { status: 200 }), /image\/png/],
    [
      'redirect',
      () =>
        new Response(null, { status: 302, headers: { Location: 'https://evil.example/x.png' } }),
      /HTTP 302/,
    ],
    [
      'oversized',
      () =>
        new Response(new Uint8Array(PAGE_IMAGE_MAX_BYTES + 1), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        }),
      /larger than/,
    ],
  ])('a %s download fails', async (_name, make, message) => {
    const fetchImpl = vi.fn(async () => make());
    await expect(dataLoader(fetchImpl as unknown as typeof fetch).load()).rejects.toThrow(message);
  });

  it.each<[string, (url: string) => ReadableStream<Uint8Array>, RegExp]>([
    [
      'a body stream error',
      (url) =>
        new ReadableStream({
          pull(controller) {
            controller.error(new TypeError(`terminated reading ${url}`));
          },
        }),
      /^page image download failed \(TypeError\)$/,
    ],
    [
      'an abort mid-body',
      (url) =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(PNG);
          },
          pull(controller) {
            controller.error(new DOMException(`aborted ${url}`, 'AbortError'));
          },
        }),
      /^page image download failed \(AbortError\)$/,
    ],
  ])('%s is reported without the signed URL', async (_name, body, message) => {
    const fetchImpl = vi.fn(
      async (url: string) =>
        new Response(body(url), { status: 200, headers: { 'Content-Type': 'image/png' } }),
    );
    const error = await dataLoader(fetchImpl as unknown as typeof fetch)
      .load()
      .catch((err: unknown) => err as Error);
    expect(error.message).toMatch(message);
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain('sig=secret');
    expect(error.cause).toBeUndefined();
  });

  it('an error whose name holds the signed URL is reported without it', async () => {
    const named = (url: string) => Object.assign(new Error('x'), { name: `request ${url}` });
    const viaFetch = vi.fn(async (url: string) => {
      throw named(url);
    });
    const viaStream = vi.fn(
      async (url: string) =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(named(url));
            },
          }),
          { status: 200, headers: { 'Content-Type': 'image/png' } },
        ),
    );
    for (const fetchImpl of [viaFetch, viaStream]) {
      const error = await dataLoader(fetchImpl as unknown as typeof fetch)
        .load()
        .catch((err: unknown) => err as Error);
      expect(error.message).toBe('page image download failed (Error)');
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain('sig=secret');
    }
  });

  it.each([{}, { key: null }, { key: 7 }, { key: '' }])(
    'a record without a key (%j) gets no page image',
    async (sys) => {
      for (const pageImages of ['link', 'data'] as const) {
        const managementClient = { getFilePage: vi.fn() };
        const loader = new FoxNoseFilesLoader({
          client: flux([[{ ...RECORD, _sys: sys }]]),
          collectionPath: 'a',
          pageImages,
          managementClient,
          collectionKey: 'k',
          fetch: vi.fn() as unknown as typeof fetch,
        });
        await expect(loader.load()).rejects.toThrow(/no _sys\.key/);
        expect(managementClient.getFilePage).not.toHaveBeenCalled();
      }
    },
  );

  it('an oversized Content-Length is refused before the body is read', async () => {
    let pulled = false;
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          new ReadableStream(
            {
              pull(controller) {
                pulled = true;
                controller.enqueue(PNG);
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          {
            status: 200,
            headers: {
              'Content-Type': 'image/png',
              'Content-Length': String(PAGE_IMAGE_MAX_BYTES + 1),
            },
          },
        ),
    );
    await expect(dataLoader(fetchImpl as unknown as typeof fetch).load()).rejects.toThrow(
      /larger than/,
    );
    expect(pulled).toBe(false);
  });

  it('a failed fetch is reported without the signed URL', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      throw new TypeError(`request to ${url} failed`);
    });
    const error = await dataLoader(fetchImpl as unknown as typeof fetch)
      .load()
      .catch((err: unknown) => err as Error);
    expect(error.message).toBe('page image download failed (TypeError)');
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain('sig=secret');
    expect(error.cause).toBeUndefined();
  });

  it.each(['decoy', 'file', 'bound', 'bound-reversed'])(
    'withholds text unless every possible block is agent_ready (%s first)',
    async (first) => {
      // a block the upload names and a storage-only `file` beside it: either may be
      // the record's block, so no text, in either order
      const { file, content, ...rest } = RECORD.data;
      const decoy = { uuid: file.uuid, processing: 'agent_ready' };
      const stored = { ...file, uuid: 'z', processing: 'storage_only' };
      const blocks: Array<[string, unknown]> = first.startsWith('bound')
        ? // two objects the upload names, the storage-only one without tainted_paths
          [
            ['decoy', { ...file }],
            ['actual', { uuid: file.uuid, processing: 'storage_only' }],
          ]
        : [
            ['decoy', decoy],
            ['file', stored],
          ];
      if (first === 'file' || first === 'bound-reversed') blocks.reverse();
      const record = { ...RECORD, data: { ...Object.fromEntries(blocks), content, ...rest } };
      const docs = await new FoxNoseFilesLoader({
        client: flux([[record]]),
        collectionPath: 'a',
      }).load();
      expect(docs).toEqual([]);
    },
  );

  it("reads a file block under the collection's own key", async () => {
    const { file, ...rest } = RECORD.data;
    const record = {
      ...RECORD,
      data: {
        ...rest,
        scan: file,
        // another block with a file block's keys is not the upload's block
        avatar: { uuid: 'other', processing: 'agent_ready', tainted_paths: [], name: 'Avatar' },
        trust: { ...FILE_TRUST, tainted_paths: ['scan.original_filename', 'content'] },
      },
    };
    const docs = await new FoxNoseFilesLoader({
      client: flux([[record]]),
      collectionPath: 'a',
    }).load();
    expect(docs.map((d) => d.pageContent)).toEqual(['# Invoice', 'Total 40']);
    expect(docs[0].metadata).toMatchObject({
      name: 'March invoice',
      page_count: 2,
      untrusted_fields: ['content', 'scan'],
    });
  });

  it.each<[Record<string, unknown>, RegExp]>([
    [{ client: undefined }, /client/],
    [{ collectionPath: '' }, /collectionPath/],
    [{ mode: 'doc' }, /mode/],
    [{ pageImages: 'base64' }, /pageImages/],
    [{ pageImages: 'link', mode: 'file', collectionKey: 'k', managementClient: {} }, /mode 'page'/],
    [{ pageImages: 'link', managementClient: {} }, /collectionKey/],
    [{ pageImages: 'data', collectionKey: 'k' }, /managementClient/],
    [
      { pageImages: 'link', collectionKey: 'k', managementClient: { getFile: () => null } },
      /getFilePage \(@foxnose\/sdk 0\.7\.0 or later\)/,
    ],
    [{ batchSize: 0 }, /batchSize/],
    [{ batchSize: 1.5 }, /batchSize/],
    [{ params: { limit: 5 } }, /limit/],
    [{ params: { next: 'c' } }, /next/],
    [{ params: { cursor: 'c' } }, /cursor/],
  ])('refuses %j', (fields, message) => {
    expect(
      () => new FoxNoseFilesLoader({ client: flux([[]]), collectionPath: 'a', ...fields } as any),
    ).toThrow(message);
  });
});
