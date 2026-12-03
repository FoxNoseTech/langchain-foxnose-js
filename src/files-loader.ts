/**
 * Document loader for FoxNose files collections: page text and page images.
 *
 * @module
 */

import { BaseDocumentLoader } from '@langchain/core/document_loaders/base';
import { Document } from '@langchain/core/documents';
import type { FluxClient } from '@foxnose/sdk';

import { filePages } from './document-mapper.js';
import { extractCursor } from './loader.js';
import { fileBlock, fileBlockCandidates, isFilesRecord, trustMetadata } from './trust.js';

export const PAGE_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const PAGE_IMAGE_TIMEOUT_MS = 30_000;
const OWNED_PARAMS = ['limit', 'next', 'cursor'];

/**
 * The part of the Management client the loader uses for page images: `getFilePage`,
 * in `ManagementClient` of `@foxnose/sdk` 0.7.0 and later.
 */
export interface PageImageSource {
  getFilePage(collectionKey: string, resourceKey: string, page: number): Promise<unknown>;
}

/** Options for {@link FoxNoseFilesLoader}. */
export interface FoxNoseFilesLoaderInput {
  /** Flux client of the API that serves the files collection. */
  readonly client: FluxClient;
  /** Path of the files collection in the Flux API. */
  readonly collectionPath: string;
  /** One Document per page (`page`) or per file (`file`). @default "page" */
  readonly mode?: 'page' | 'file';
  /** Query parameters for `listResources`. `limit`, `next` and `cursor` belong to the loader. */
  readonly params?: Record<string, unknown>;
  /** Page size for `listResources`. @default 100 */
  readonly batchSize?: number;
  /** Separator between page texts in `file` mode. @default "\n\n" */
  readonly pageSeparator?: string;
  /**
   * `link` adds `page_image_url` and `page_image_expires_at` (a short-lived link to
   * the redacted PNG; it works for whoever holds it, so keep metadata out of logs and
   * traces). `data` downloads the PNG and adds `page_image` (base64) and
   * `page_image_mime_type`. Page images are untrusted content too. `page` mode only.
   * @default "none"
   */
  readonly pageImages?: 'none' | 'link' | 'data';
  /** Management client (`getFilePage`), for page images. */
  readonly managementClient?: PageImageSource;
  /** The collection's `key` in the Management API, for page images. */
  readonly collectionKey?: string;
  /** The fetch for `data` downloads. @default globalThis.fetch */
  readonly fetch?: typeof fetch;
}

interface ListResponse {
  results?: unknown[];
  next?: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mediaType(contentType: string | null): string {
  return (contentType ?? '').split(';', 1)[0].trim().toLowerCase();
}

// The names fetch and stream errors have, kept in the error raised instead.
const KNOWN_ERROR_NAMES = new Set([
  'AbortError',
  'TimeoutError',
  'TypeError',
  'NetworkError',
  'RangeError',
]);

/** A download failure whose message is ours and holds no URL. */
class PageImageError extends Error {}

async function downloadPng(fetchImpl: typeof fetch, url: string): Promise<Uint8Array> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PAGE_IMAGE_TIMEOUT_MS);
  try {
    return await fetchPng(fetchImpl, url, controller.signal);
  } catch (err) {
    if (err instanceof PageImageError) throw err;
    // A fetch or stream error may quote the signed URL anywhere, its name included,
    // so the error raised instead carries none of it: a known name, or `Error`.
    const name = err instanceof Error && KNOWN_ERROR_NAMES.has(err.name) ? err.name : 'Error';
    throw new PageImageError(`page image download failed (${name})`);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchPng(
  fetchImpl: typeof fetch,
  url: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const response = await fetchImpl(url, { redirect: 'error', signal });
  if (response.status < 200 || response.status >= 300) {
    await response.body?.cancel().catch(() => undefined);
    throw new PageImageError(`page image download failed with HTTP ${response.status}`);
  }
  if (mediaType(response.headers.get('content-type')) !== 'image/png') {
    await response.body?.cancel().catch(() => undefined);
    throw new PageImageError('page image download did not return image/png');
  }
  const length = response.headers.get('content-length') ?? '';
  if (/^\d+$/.test(length) && Number(length) > PAGE_IMAGE_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new PageImageError(`page image is larger than ${PAGE_IMAGE_MAX_BYTES} bytes`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PAGE_IMAGE_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new PageImageError(`page image is larger than ${PAGE_IMAGE_MAX_BYTES} bytes`);
      }
      chunks.push(value);
    }
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function imageLink(download: unknown): { url: string; expiresAt: string | null } {
  const value = isObject(download) ? download : {};
  const url = value.url;
  if (typeof url !== 'string' || url.length === 0) {
    throw new Error('getFilePage returned no url');
  }
  if (value.kind !== 'page') {
    throw new Error('getFilePage returned a link that is not a page image');
  }
  const contentType = value.content_type ?? value.contentType;
  if (
    contentType !== undefined &&
    contentType !== null &&
    (typeof contentType !== 'string' || mediaType(contentType) !== 'image/png')
  ) {
    throw new Error('getFilePage returned a link that is not image/png');
  }
  const expires = value.expires_at ?? value.expiresAt;
  const expiresAt =
    expires === undefined || expires === null
      ? null
      : expires instanceof Date
        ? expires.toISOString()
        : String(expires);
  return { url, expiresAt };
}

/**
 * Loads the records of a FoxNose files collection as Documents.
 *
 * Each file is processed into page text read from FoxNose's own rendering, with
 * hidden and illegible text withheld. Everything that comes from a file is untrusted:
 * every Document has `metadata.untrusted === true`. Pass the text to a model as data,
 * never as instructions. A `storage_only` record has no page text and yields no
 * Document.
 *
 * Each page image is one `getFilePage` call; a `429` from it is retried as the
 * Management client's retry settings allow.
 *
 * @example
 * ```ts
 * const loader = new FoxNoseFilesLoader({ client, collectionPath: 'attachments' });
 * for await (const batch of loader.loadLazy()) {
 *   console.log(batch.map((d) => d.metadata.page));
 * }
 * ```
 */
export class FoxNoseFilesLoader extends BaseDocumentLoader {
  private readonly client: FluxClient;
  private readonly collectionPath: string;
  private readonly mode: 'page' | 'file';
  private readonly params: Record<string, unknown>;
  private readonly batchSize: number;
  private readonly pageSeparator: string;
  private readonly pageImages: 'none' | 'link' | 'data';
  private readonly managementClient?: PageImageSource;
  private readonly collectionKey?: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(fields: FoxNoseFilesLoaderInput) {
    super();
    const mode = fields.mode ?? 'page';
    const pageImages = fields.pageImages ?? 'none';
    const batchSize = fields.batchSize ?? 100;
    if (!fields.client) {
      throw new Error("'client' (FluxClient) is required.");
    }
    if (!fields.collectionPath) {
      throw new Error('collectionPath is required.');
    }
    if (mode !== 'page' && mode !== 'file') {
      throw new Error(`mode must be 'page' or 'file', got '${mode}'.`);
    }
    if (!['none', 'link', 'data'].includes(pageImages)) {
      throw new Error(`pageImages must be 'none', 'link' or 'data', got '${pageImages}'.`);
    }
    if (pageImages !== 'none') {
      if (mode !== 'page') throw new Error("pageImages needs mode 'page'.");
      if (!fields.collectionKey) throw new Error("pageImages needs 'collectionKey'.");
      if (!fields.managementClient) throw new Error("pageImages needs 'managementClient'.");
      if (typeof fields.managementClient.getFilePage !== 'function') {
        throw new Error(
          "pageImages needs a 'managementClient' with getFilePage (@foxnose/sdk 0.7.0 or later).",
        );
      }
    }
    if (!Number.isInteger(batchSize) || batchSize < 1) {
      throw new Error(`batchSize must be an integer >= 1, got ${batchSize}.`);
    }
    const owned = OWNED_PARAMS.filter((name) => Object.hasOwn(fields.params ?? {}, name));
    if (owned.length > 0) {
      throw new Error(`params may not set ${owned.join(', ')}: the loader pages itself.`);
    }
    this.client = fields.client;
    this.collectionPath = fields.collectionPath;
    this.mode = mode;
    this.params = { ...fields.params };
    this.batchSize = batchSize;
    this.pageSeparator = fields.pageSeparator ?? '\n\n';
    this.pageImages = pageImages;
    this.managementClient = fields.managementClient;
    this.collectionKey = fields.collectionKey;
    this.fetchImpl = fields.fetch;
  }

  /** Load every file of the collection. */
  async load(): Promise<Document[]> {
    const documents: Document[] = [];
    for await (const batch of this.loadLazy()) {
      documents.push(...batch);
    }
    return documents;
  }

  /** Load the collection one `listResources` page at a time. */
  async *loadLazy(): AsyncGenerator<Document[]> {
    let cursor: string | null = null;
    const seen = new Set<string>();
    for (;;) {
      const requestParams: Record<string, unknown> = { ...this.params, limit: this.batchSize };
      if (cursor !== null) requestParams.next = cursor;
      const response = await this.client.listResources<ListResponse>(
        this.collectionPath,
        requestParams,
      );
      const batch: Document[] = [];
      for (const result of response?.results ?? []) {
        for (const [doc, page] of this.documents(result)) {
          if (page !== null && this.pageImages !== 'none') {
            await this.attachImage(doc, page);
          }
          batch.push(doc);
        }
      }
      if (batch.length > 0) yield batch;
      const next = extractCursor(response?.next);
      if (next === null || seen.has(next)) break;
      seen.add(next);
      cursor = next;
    }
  }

  private documents(result: unknown): Array<[Document, number | null]> {
    if (!isFilesRecord(result)) return [];
    const record = result as Record<string, unknown>;
    const data = record.data as Record<string, unknown>;
    const file = fileBlock(data);
    // No page text unless the block is agent_ready, nor when the trust object says
    // storage_only: a storage-only file has no content to deliver, whatever the record
    // holds. A record with more than one object that may be its block delivers text
    // only when each of them is agent_ready. (Trust that cannot be read leaves the
    // blocks to decide, and marks every field untrusted.)
    const candidates = fileBlockCandidates(data);
    if (
      candidates.length === 0 ||
      candidates.some((block) => block.processing !== 'agent_ready') ||
      (isObject(data.trust) && data.trust.processing === 'storage_only')
    ) {
      return [];
    }
    const pages = filePages(data.content);
    if (!pages || pages.length === 0) return [];
    const sys = isObject(record._sys) ? record._sys : {};
    const trust = trustMetadata(record, null) ?? { trust: null, untrusted_fields: [] };
    const raw = isObject(data.trust) ? data.trust : {};
    const fileTrust = isObject(file.trust) ? file.trust : {};
    const regions = (value: unknown) =>
      Array.isArray(value) ? value.filter(isObject) : ([] as Record<string, unknown>[]);
    const redacted = regions(raw.redacted);
    const unreliable = regions(raw.unreliable);

    const base: Record<string, unknown> = {
      key: sys.key ?? null,
      folder: sys.folder ?? null,
      page_count: file.page_count ?? null,
      kind: file.kind ?? null,
      mime_type: file.mime_type ?? null,
      name: file.name ?? null,
      original_filename: file.original_filename ?? null,
      processing: file.processing ?? raw.processing ?? null,
      verdict: raw.verdict ?? fileTrust.verdict ?? null,
      reasons: raw.reasons ?? fileTrust.reasons ?? [],
      trust: trust.trust,
      untrusted: true,
      untrusted_fields: trust.untrusted_fields,
    };
    if (this.mode === 'file') {
      const metadata = { ...base, pages: pages.map(([n]) => n), redacted, unreliable };
      const pageContent = pages.map(([, text]) => text).join(this.pageSeparator);
      return [[new Document({ pageContent, metadata }), null]];
    }
    return pages.map(([page, text]) => [
      new Document({
        pageContent: text,
        metadata: {
          ...base,
          page,
          redacted: redacted.filter((r) => r.page === page),
          unreliable: unreliable.filter((r) => r.page === page),
        },
      }),
      page,
    ]);
  }

  private async attachImage(doc: Document, page: number): Promise<void> {
    // A page image is looked up by the record's key; without one there is no telling
    // which record's image would come back.
    const key = doc.metadata.key;
    if (typeof key !== 'string' || key.length === 0) {
      throw new Error('a files record has no _sys.key, so its page image cannot be read');
    }
    const download = await this.managementClient!.getFilePage(this.collectionKey!, key, page);
    const { url, expiresAt } = imageLink(download);
    if (this.pageImages === 'link') {
      doc.metadata.page_image_url = url;
      doc.metadata.page_image_expires_at = expiresAt;
      return;
    }
    const png = await downloadPng(this.fetchImpl ?? globalThis.fetch, url);
    doc.metadata.page_image = Buffer.from(png).toString('base64');
    doc.metadata.page_image_mime_type = 'image/png';
  }
}
