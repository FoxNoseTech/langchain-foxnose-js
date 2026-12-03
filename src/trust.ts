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
const FILE_VERDICTS = ['clean', 'suspicious'];
const PROVENANCE_STATES = ['recorded', 'unknown'];
const FILE_PROCESSING = ['agent_ready', 'storage_only'];
const FLAG_SCOPES = ['line', 'page', 'region'];
/** The key of a collection's file block unless the collection names it otherwise. */
const DEFAULT_FILE_BLOCK_KEY = 'file';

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
 * `provenance`, `screened`, `path_format`, `writers` and `sources` are always present
 * in the object FoxNose sends; one that is missing makes it malformed.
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
    typeof trust.path_format === 'string' &&
    isStringArray(trust.tainted_paths) &&
    isStringMap(trust.writers) &&
    isStringMap(trust.sources);
  if (!ok) throw new Malformed();
  // A screened revision carries verdict and reasons together (absent, never null), and
  // `screened` only with them; one writer per tainted path, a source only for one.
  const tainted = new Set(trust.tainted_paths as string[]);
  const writers = Object.keys(trust.writers as Record<string, string>);
  if (
    trust.verdict === null ||
    trust.reasons === null ||
    (trust.verdict === undefined) !== (trust.reasons === undefined) ||
    (trust.screened === true && trust.verdict === undefined) ||
    writers.length !== tainted.size ||
    !writers.every((path) => tainted.has(path)) ||
    !Object.keys(trust.sources as Record<string, string>).every((path) => tainted.has(path)) ||
    // writers not recorded: no path is known to be tainted (nor, so, a writer or source)
    (trust.provenance === 'unknown' && tainted.size > 0)
  ) {
    throw new Malformed();
  }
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
    PROVENANCE_STATES.includes(trust.provenance as string) &&
    trust.path_format === 'json_pointer' &&
    (trust.verdict === undefined || FILE_VERDICTS.includes(trust.verdict as string));
  return [fields, recognized];
}

/** A box: `[x0, y0, x1, y1]`, each a fraction of the page, with `x0 <= x1` and `y0 <= y1`. */
function isBox(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1) &&
    value[0] <= value[2] &&
    value[1] <= value[3]
  );
}

function regionOk(value: unknown): boolean {
  return (
    isObject(value) &&
    isInt(value.page) &&
    value.page >= 1 &&
    typeof value.reason === 'string' &&
    Array.isArray(value.boxes) &&
    value.boxes.every(isBox)
  );
}

function flagOk(value: unknown): boolean {
  if (!regionOk(value)) return false;
  const flag = value as Record<string, unknown>;
  return (
    (flag.scope === null || FLAG_SCOPES.includes(flag.scope as string)) &&
    Array.isArray(flag.lines) &&
    flag.lines.every((line) => isInt(line) && line >= 0)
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
  const recognized =
    trust.version === 1 &&
    trust.source === FILE_TRUST_SOURCE &&
    FILE_VERDICTS.includes(trust.verdict as string) &&
    FILE_PROCESSING.includes(trust.processing as string);
  return [fields, recognized];
}

/**
 * A file block on its own: `file` (the default key) with `processing`, which a
 * storage-only block also has (a missing `uuid` then leaves `upload` unbound:
 * malformed, not skipped), or one under any key with the `uuid` and `tainted_paths`
 * an agent-ready block adds. A customer component elsewhere with only `uuid` and
 * `processing` is not a file block.
 */
function isFileBlock(key: string, value: unknown): value is Record<string, unknown> {
  return (
    isObject(value) &&
    'processing' in value &&
    (key === DEFAULT_FILE_BLOCK_KEY || ('uuid' in value && 'tainted_paths' in value))
  );
}

function fileBlocks(data: Record<string, unknown>): Array<[string, Record<string, unknown>]> {
  return Object.entries(data).filter(([key, value]) => isFileBlock(key, value)) as Array<
    [string, Record<string, unknown>]
  >;
}

/**
 * The object of `data` with `processing` whose string `uuid` is `data.trust.upload`:
 * the block the trust object names, under any key (a storage-only block under the
 * collection's own key has no `tainted_paths`).
 */
function boundBlock(data: Record<string, unknown>): Record<string, unknown> | undefined {
  const upload = isObject(data.trust) ? data.trust.upload : undefined;
  if (typeof upload !== 'string' || upload.length === 0) return undefined;
  const found = Object.entries(data).find(
    ([key, value]) =>
      key !== 'trust' && isObject(value) && 'processing' in value && value.uuid === upload,
  );
  return found?.[1] as Record<string, unknown> | undefined;
}

/**
 * Whether a Flux result is a record of a files collection.
 *
 * A files record is known by a `data.trust` with source `end_user_upload`, or by its
 * file block: `file` with `processing`, an object under another key with
 * `uuid`, `processing` and `tainted_paths`, or an object with `processing` whose
 * `uuid` is `data.trust.upload`. A customer field named `trust` alone does not make
 * one.
 */
export function isFilesRecord(result: unknown): boolean {
  if (!isObject(result) || !isObject(result.data)) return false;
  const data = result.data;
  return (
    (isObject(data.trust) && data.trust.source === FILE_TRUST_SOURCE) ||
    fileBlocks(data).length > 0 ||
    boundBlock(data) !== undefined
  );
}

/**
 * The file block of a files record's `data`, or `{}` when it has none. The block
 * whose `uuid` is the trust object's `upload` wins; then `file`; then the first other
 * file block.
 */
export function fileBlock(data: Record<string, unknown>): Record<string, unknown> {
  const bound = boundBlock(data);
  if (bound) return bound;
  const blocks = fileBlocks(data);
  const named = blocks.find(([key]) => key === 'file');
  return (named ?? blocks[0])?.[1] ?? {};
}

/**
 * Every object of a files record's `data` that may be its file block: each one the
 * trust object's `upload` names and each file block. A files record has one.
 */
export function fileBlockCandidates(data: Record<string, unknown>): Record<string, unknown>[] {
  const upload = isObject(data.trust) ? data.trust.upload : undefined;
  const bound = (key: string, value: unknown) =>
    typeof upload === 'string' &&
    upload.length > 0 &&
    key !== 'trust' &&
    isObject(value) &&
    'processing' in value &&
    value.uuid === upload;
  return Object.entries(data)
    .filter(([key, value]) => isFileBlock(key, value) || bound(key, value))
    .map(([, value]) => value as Record<string, unknown>);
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
    // A files record's trust object is `data.trust`: its verdict, processing,
    // redactions and unreliable regions are the file's.
    const fileData = data as Record<string, unknown>;
    const fileTrust = fileData.trust;
    rawTrust = fileTrust ?? null;
    try {
      const [fields, recognized] = fileTrustFields(fileTrust);
      // upload names the file block, which a files record always has
      const block = boundBlock(fileData);
      if (block === undefined) {
        throw new Malformed();
      }
      // Flux reports agent_ready exactly when the block is agent_ready
      const processing = (fileTrust as { processing: unknown }).processing;
      if ((block.processing === 'agent_ready') !== (processing === 'agent_ready')) {
        throw new Malformed();
      }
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
