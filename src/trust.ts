/**
 * Trust metadata of FoxNose records, as Document metadata.
 *
 * A record carries trust metadata in `_sys.trust` when its collection's guardrails
 * mode is `provenance` or `screened` and the Flux API's `trust_delivery` is
 * `metadata`; a files record carries it in `data.trust`. Trust metadata that is
 * present but malformed, or of a version or source this package does not know, makes
 * the whole record untrusted. A record without trust metadata says nothing about trust.
 *
 * @module
 */

export const RECORD_TRUST_SOURCE = 'record_write';
export const FILE_TRUST_SOURCE = 'end_user_upload';

/** The trust keys added to a Document's metadata. Identical to the Python package. */
export interface TrustMetadata {
  /** The trust object as delivered, or `null` (see `requireTrustMetadata`). */
  trust: unknown;
  /** Whether `pageContent` holds untrusted text. */
  untrusted: boolean;
  /** Top-level `data` fields that hold untrusted values, sorted. */
  untrusted_fields: string[];
}

class Malformed extends Error {}

const TOP_LEVEL_POINTER = /^\/(?:[^/~]|~[01])*$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/** A field that may be absent or `null`. */
function optional(value: unknown, check: (v: unknown) => boolean): boolean {
  return value === undefined || value === null || check(value);
}

function pointerField(pointer: unknown): string {
  if (typeof pointer !== 'string' || !TOP_LEVEL_POINTER.test(pointer)) {
    throw new Malformed();
  }
  return pointer.slice(1).replace(/~1/g, '/').replace(/~0/g, '~');
}

function dottedField(path: unknown): string {
  if (
    typeof path !== 'string' ||
    path.length === 0 ||
    path.startsWith('/') ||
    path.split('.').some((part) => part.length === 0)
  ) {
    throw new Malformed();
  }
  return path.split('.')[0];
}

function isStringMap(value: unknown): value is Record<string, string> {
  return isObject(value) && Object.values(value).every((v) => typeof v === 'string');
}

/**
 * Tainted fields of a `_sys.trust` object, and whether it is recognized.
 * `provenance`, `screened`, `writers` and `sources` are always present in the object
 * FoxNose sends; one that is missing makes it malformed.
 */
function recordTrustFields(trust: unknown): [string[], boolean] {
  if (!isObject(trust)) throw new Malformed();
  const ok =
    isInt(trust.version) &&
    typeof trust.source === 'string' &&
    typeof trust.provenance === 'string' &&
    typeof trust.screened === 'boolean' &&
    optional(trust.verdict, (v) => typeof v === 'string') &&
    optional(trust.reasons, isStringArray) &&
    optional(trust.path_format, (v) => typeof v === 'string') &&
    isStringArray(trust.tainted_paths) &&
    isStringMap(trust.writers) &&
    isStringMap(trust.sources);
  if (!ok) throw new Malformed();
  for (const path of [
    ...Object.keys(trust.writers as Record<string, string>),
    ...Object.keys(trust.sources as Record<string, string>),
  ]) {
    pointerField(path);
  }
  const fields = (trust.tainted_paths as string[]).map(pointerField);
  const recognized =
    trust.version === 1 &&
    trust.source === RECORD_TRUST_SOURCE &&
    trust.path_format === 'json_pointer';
  return [fields, recognized];
}

function isBox(value: unknown): boolean {
  return Array.isArray(value) && value.every((n) => typeof n === 'number' && Number.isFinite(n));
}

function regionOk(value: unknown): boolean {
  return (
    isObject(value) &&
    isInt(value.page) &&
    typeof value.reason === 'string' &&
    Array.isArray(value.boxes) &&
    value.boxes.every(isBox)
  );
}

function flagOk(value: unknown): boolean {
  if (!regionOk(value)) return false;
  const flag = value as Record<string, unknown>;
  return (
    (flag.scope === null || typeof flag.scope === 'string') &&
    Array.isArray(flag.lines) &&
    flag.lines.every(isInt)
  );
}

/**
 * Tainted fields of a files record's `data.trust`, and whether it is recognized.
 * Every field is always present in the object FoxNose sends (a region's `boxes`; a
 * flag's `scope` and `lines` too); one that is missing makes it malformed.
 */
function fileTrustFields(trust: unknown): [string[], boolean] {
  if (!isObject(trust)) throw new Malformed();
  const ok =
    isInt(trust.version) &&
    typeof trust.source === 'string' &&
    typeof trust.upload === 'string' &&
    typeof trust.verdict === 'string' &&
    typeof trust.processing === 'string' &&
    isStringArray(trust.reasons) &&
    Array.isArray(trust.redacted) &&
    trust.redacted.every(regionOk) &&
    Array.isArray(trust.unreliable) &&
    trust.unreliable.every(flagOk) &&
    isStringArray(trust.tainted_paths);
  if (!ok) throw new Malformed();
  const fields = (trust.tainted_paths as string[]).map(dottedField);
  return [fields, trust.version === 1 && trust.source === FILE_TRUST_SOURCE];
}

const FILE_BLOCK_KEYS = ['uuid', 'processing', 'tainted_paths'];
const FILE_TRUST_KEYS = ['upload', 'verdict', 'tainted_paths'];

/** The keys the upload pipeline writes; a customer component with only some is not one. */
function isFileBlock(value: unknown): value is Record<string, unknown> {
  return isObject(value) && FILE_BLOCK_KEYS.every((key) => key in value);
}

/** By its source, or by the keys only a file trust object has, so an unknown source is read. */
function isFileTrustShaped(value: unknown): boolean {
  return (
    isObject(value) &&
    (value.source === FILE_TRUST_SOURCE || FILE_TRUST_KEYS.every((key) => key in value))
  );
}

/**
 * Whether a Flux result is a record of a files collection.
 *
 * A files record is known by its `data.trust` (source `end_user_upload`, or the
 * `upload`, `verdict` and `tainted_paths` keys), or by its file block: under the
 * collection's own key (`file` by default), an object with `uuid`, `processing` and
 * `tainted_paths`.
 */
export function isFilesRecord(result: unknown): boolean {
  if (!isObject(result) || !isObject(result.data)) return false;
  const data = result.data;
  if (isFileTrustShaped(data.trust)) return true;
  return Object.values(data).some(isFileBlock);
}

/**
 * The file block of a files record's `data`, or `{}` when it has none. The block
 * whose `uuid` is the trust object's `upload` wins; then `file`; then the first file
 * block (`uuid`, `processing` and `tainted_paths`).
 */
export function fileBlock(data: Record<string, unknown>): Record<string, unknown> {
  const blocks = Object.entries(data).filter(([, value]) => isFileBlock(value)) as Array<
    [string, Record<string, unknown>]
  >;
  const upload = isObject(data.trust) ? data.trust.upload : undefined;
  const byUpload = blocks.find(([, value]) => upload !== undefined && value.uuid === upload);
  const named = blocks.find(([key]) => key === 'file');
  return (byUpload ?? named ?? blocks[0])?.[1] ?? {};
}

/**
 * The `trust`, `untrusted` and `untrusted_fields` metadata of one result.
 *
 * @param contentFields - The `data` fields `pageContent` is built from, or `null`
 *   when a custom mapper builds it (then any tainted field taints it).
 * @param require - Treat a record without trust metadata as untrusted.
 * @returns `null` when the record carries no trust metadata and `require` is off.
 */
export function trustMetadata(
  result: unknown,
  contentFields: readonly string[] | null,
  require = false,
): TrustMetadata | null {
  const record = isObject(result) ? result : {};
  const sys = record._sys;
  const data = isObject(record.data) ? record.data : null;
  const allFields = data ? Object.keys(data).sort() : [];
  const recordTrustPresent = isObject(sys) && 'trust' in sys;
  const files = isFilesRecord(record);

  if (!recordTrustPresent && !files) {
    return require ? { trust: null, untrusted: true, untrusted_fields: allFields } : null;
  }

  let rawTrust: unknown = null;
  const tainted = new Set<string>();
  let wholeRecord = false;
  if (recordTrustPresent) {
    rawTrust = (sys as Record<string, unknown>).trust;
    try {
      const [fields, recognized] = recordTrustFields(rawTrust);
      fields.forEach((f) => tainted.add(f));
      wholeRecord ||= !recognized;
    } catch (err) {
      if (!(err instanceof Malformed)) throw err;
      wholeRecord = true;
    }
  }
  if (files) {
    const fileTrust = (data as Record<string, unknown>).trust;
    if (!recordTrustPresent) rawTrust = fileTrust ?? null;
    try {
      const [fields, recognized] = fileTrustFields(fileTrust);
      fields.forEach((f) => tainted.add(f));
      wholeRecord ||= !recognized;
    } catch (err) {
      if (!(err instanceof Malformed)) throw err;
      wholeRecord = true;
    }
  }

  if (wholeRecord) {
    // every field of data, and none of the paths an unread object lists
    return { trust: rawTrust, untrusted: true, untrusted_fields: allFields };
  }
  let untrusted: boolean;
  if (files) {
    untrusted = true;
  } else if (contentFields === null) {
    untrusted = tainted.size > 0;
  } else {
    untrusted = contentFields.some((f) => tainted.has(f));
  }
  return { trust: rawTrust, untrusted, untrusted_fields: [...tainted].sort() };
}
