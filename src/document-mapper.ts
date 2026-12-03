/**
 * Pure functions to map FoxNose search/list results to LangChain Document objects.
 *
 * Each FoxNose result has the shape:
 * ```json
 * { "_sys": { "key": "...", "folder": "...", ... }, "data": { "title": "...", ... } }
 * ```
 *
 * This module converts those results into `Document` instances with configurable
 * content extraction and metadata control.
 *
 * @module
 */

import { Document } from '@langchain/core/documents';

import { isFilesRecord, trustMetadata } from './trust.js';

/**
 * A raw FoxNose result object as returned by the Flux API.
 *
 * The `_sys` block contains system metadata (key, folder, timestamps),
 * while `data` contains the user-defined fields.
 */
export interface FoxNoseResult {
  _sys?: {
    key?: string;
    folder?: string;
    created_at?: string;
    updated_at?: string;
    [key: string]: unknown;
  };
  data?: Record<string, unknown> | null;
  [key: string]: unknown;
}

/**
 * Custom mapper function signature.
 *
 * Receives the full result object and returns the string to use as
 * `Document.pageContent`.
 */
export type PageContentMapper = (result: FoxNoseResult) => string;

/** Options controlling how results are mapped to documents. */
export interface DocumentMapperOptions {
  /** Single `data` field whose value becomes `pageContent`. */
  readonly pageContentField?: string;
  /** Multiple `data` fields concatenated into `pageContent`. */
  readonly pageContentFields?: string[];
  /** Separator used when concatenating `pageContentFields`. @default "\n\n" */
  readonly pageContentSeparator?: string;
  /** Custom callable for full control over `pageContent` extraction. */
  readonly pageContentMapper?: PageContentMapper;
  /** Whitelist of `data` fields to include in document metadata. */
  readonly metadataFields?: string[];
  /** Blacklist of `data` fields to exclude from document metadata. */
  readonly excludeMetadataFields?: string[];
  /**
   * Whether to include `_sys` fields (key, folder, created_at, updated_at)
   * in document metadata.
   * @default true
   */
  readonly includeSysMetadata?: boolean;
  /**
   * Whether to add `trust`, `untrusted` and `untrusted_fields` to the metadata of a
   * record that carries trust metadata (guardrails in `provenance` or `screened` mode
   * and the Flux API's `trust_delivery` at `metadata`, or a files record).
   * Independent of `includeSysMetadata`.
   * @default true
   */
  readonly includeTrustMetadata?: boolean;
  /**
   * Treat a record without trust metadata as untrusted. Use it when the collection's
   * guardrails or the API's `trust_delivery` may be off.
   * @default false
   */
  readonly requireTrustMetadata?: boolean;
}

/**
 * Convert an array of FoxNose results into LangChain `Document` objects.
 *
 * This is a **pure function** with no side effects.
 *
 * @param results - Raw result objects from the FoxNose API.
 * @param options - Mapping configuration.
 * @returns An array of `Document` instances.
 *
 * @throws {TypeError} If a custom `pageContentMapper` throws.
 * @throws {Error} If `requireTrustMetadata` is on and `includeTrustMetadata` is off.
 *
 * @example
 * ```ts
 * const docs = mapResultsToDocuments(results, { pageContentField: 'body' });
 * ```
 */
export function mapResultsToDocuments(
  results: FoxNoseResult[],
  options: DocumentMapperOptions,
): Document[] {
  if (options.requireTrustMetadata === true && options.includeTrustMetadata === false) {
    throw new Error("'requireTrustMetadata: true' needs 'includeTrustMetadata' left on.");
  }
  return results.map((result) => {
    const pageContent = extractPageContent(result, options);
    const metadata = extractMetadata(result, options);
    if (options.includeTrustMetadata ?? true) {
      const contentFields =
        options.pageContentMapper !== undefined
          ? null
          : [...getContentFields(options.pageContentField, options.pageContentFields, undefined)];
      const trust = trustMetadata(result, contentFields, options.requireTrustMetadata ?? false);
      if (trust !== null) {
        Object.assign(metadata, trust);
      }
    }
    return new Document({ pageContent, metadata });
  });
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Extract `pageContent` from a single result based on the configured strategy.
 */
function extractPageContent(result: FoxNoseResult, options: DocumentMapperOptions): string {
  const {
    pageContentMapper,
    pageContentField,
    pageContentFields,
    pageContentSeparator = '\n\n',
  } = options;

  // Strategy 1: custom mapper
  if (pageContentMapper !== undefined) {
    return pageContentMapper(result);
  }

  const data = result.data ?? {};
  // Only a files record's `content` is a list of pages to join.
  const pagesField = isFilesRecord(result) ? 'content' : undefined;

  // Strategy 2: single field
  if (pageContentField !== undefined) {
    return asText(data[pageContentField], pageContentSeparator, pageContentField === pagesField);
  }

  // Strategy 3: multiple fields concatenated
  if (pageContentFields !== undefined) {
    const parts: string[] = [];
    for (const field of pageContentFields) {
      const value = data[field];
      if (value !== null && value !== undefined) {
        parts.push(asText(value, pageContentSeparator, field === pagesField));
      }
    }
    return parts.join(pageContentSeparator);
  }

  return '';
}

/**
 * Extract metadata from a single result.
 */
function extractMetadata(
  result: FoxNoseResult,
  options: DocumentMapperOptions,
): Record<string, unknown> {
  const {
    pageContentField,
    pageContentFields,
    pageContentMapper,
    metadataFields,
    excludeMetadataFields,
    includeSysMetadata = true,
  } = options;

  const metadata: Record<string, unknown> = {};

  // System metadata
  if (includeSysMetadata) {
    const sys = result._sys ?? {};
    for (const key of ['key', 'folder', 'created_at', 'updated_at'] as const) {
      if (key in sys && sys[key] != null) {
        metadata[key] = sys[key];
      }
    }
  }

  // Data fields for metadata
  const data = result.data ?? {};
  const contentFieldSet = getContentFields(pageContentField, pageContentFields, pageContentMapper);

  if (metadataFields !== undefined) {
    // Whitelist mode: only include specified fields
    for (const field of metadataFields) {
      if (field in data) {
        metadata[field] = data[field];
      }
    }
  } else {
    // Include all data fields except content fields and excluded fields
    const excludeSet = new Set(excludeMetadataFields ?? []);
    for (const [field, value] of Object.entries(data)) {
      if (contentFieldSet.has(field)) continue;
      if (excludeSet.has(field)) continue;
      metadata[field] = value;
    }
  }

  return metadata;
}

/**
 * Determine which data fields are used for `pageContent` so they can be
 * excluded from metadata by default.
 */
function getContentFields(
  pageContentField: string | undefined,
  pageContentFields: string[] | undefined,
  pageContentMapper: PageContentMapper | undefined,
): Set<string> {
  // With a custom mapper, we don't know which fields are used
  if (pageContentMapper !== undefined) return new Set();
  if (pageContentField !== undefined) return new Set([pageContentField]);
  if (pageContentFields !== undefined) return new Set(pageContentFields);
  return new Set();
}

/**
 * The pages of a files record's `content`: `[page, text]` sorted by page. Entries that
 * are not an object with an integer `page` and a string `text` are left out, and the
 * valid ones kept; repeated page numbers keep their order. `null` when `value` is not
 * a list or holds no valid page.
 */
export function filePages(value: unknown): Array<[number, string]> | null {
  if (!Array.isArray(value)) return null;
  const pages: Array<[number, string]> = [];
  for (const item of value as unknown[]) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (Number.isSafeInteger(entry.page) && typeof entry.text === 'string') {
      pages.push([entry.page as number, entry.text]);
    }
  }
  return pages.length > 0 ? pages.sort((a, b) => a[0] - b[0]) : null;
}

/**
 * A field value as text. A files record's `content` joins its page texts; a list
 * without a valid page is no text at all, never the list's `String()`.
 */
function asText(value: unknown, separator: string, pagesField = false): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (pagesField && Array.isArray(value)) {
    return (filePages(value) ?? []).map(([, text]) => text).join(separator);
  }
  return String(value);
}
