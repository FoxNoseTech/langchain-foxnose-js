# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **`FoxNoseStore`**, a LangGraph `BaseStore` for long-term memory in a FoxNose collection, from the `@foxnose/langchain/store` entry point (optional peer dependency `@langchain/langgraph-checkpoint` >= 0.1.0 < 2.0.0). Each item is one record holding its namespace, key, value (a json field, returned exactly as stored) and the text that queries search. Queries rank by hybrid, vector or text search; `filterFields` copies chosen value keys into fields so FoxNose applies filters. Delete hides an item and a later put restores it. Items carry trust metadata (`trust`, `untrusted`, `untrusted_fields`) when the record has it, and `provenance` is sent with every write. The store checks the collection's schema before its first operation. Records are the same as those of `FoxNoseStore` in `langchain-foxnose`, so both packages can share a collection.

## [0.5.0] - 2026-12-03

### Added

- **Trust metadata on Documents.** When a record carries trust metadata (its collection's guardrails mode is `provenance` or `screened` and the Flux API's `trust_delivery` is `metadata`, or it is a files record), `FoxNoseRetriever`, `FoxNoseLoader` and `mapResultsToDocuments` add `trust` (the object as delivered; a files record's `data.trust`), `untrusted_fields` (tainted top-level fields) and `untrusted` (whether `pageContent` is built from a tainted field) to `metadata`. The keys are the same as in the Python package. Trust metadata that is malformed, lacks a field FoxNose always sends, or is of an unknown version, source, provenance or verdict (or file processing), whose `verdict`, `reasons`, `screened`, `writers` and `sources` disagree, that lists paths with `provenance` `unknown`, or whose `upload` is not the `uuid` of a file block in the record (or whose `processing` is `agent_ready` when that block's is not, or the reverse), makes the whole record untrusted (`untrusted_fields` then lists every field of `data`); a files record is always untrusted. Set independently of `includeSysMetadata`; `includeTrustMetadata: false` turns it off.
- `requireTrustMetadata: true` treats a record without trust metadata as untrusted; with `includeTrustMetadata: false` it throws.
- **Untrusted marking in the agent tool.** `createFoxNoseTool` wraps each untrusted Document in `<untrusted_content key="..." fields="...">`, escapes that tag inside the wrapped text (other Documents are returned unchanged), and adds one sentence to the description telling the model to treat the text as data. `markUntrusted: false` turns this signal off. `formatDocumentForAgent` renders one Document the same way.
- **`FoxNoseFilesLoader`** for files collections, whatever the collection names its file block: one Document per page (or per file with `mode: 'file'`) with the page text, verdict, reasons, and the page's redacted and unreliable regions. `pageImages: 'link'` adds a short-lived link to the redacted page image and `pageImages: 'data'` the PNG itself, through a Management client with `getFilePage` (`@foxnose/sdk` 0.7.0 or later; a client without it is a type error, and throws when the loader is made); a failed download's error does not quote the link, a page image larger than 20 MiB is refused, a redirect fails the download, a page link whose `kind` is not `page` or whose `content_type` is not `image/png` is refused, and a record without a `_sys.key` gets no page image (it throws). A files record is known by its file block (`file` with `processing`, whatever its `uuid`, an object under another key with `uuid`, `processing` and `tainted_paths`, or an object with `processing` whose `uuid` is `data.trust.upload`) or by a `data.trust` with source `end_user_upload`. A storage-only record (its file block is not `agent_ready`, its trust object says `storage_only`, or another object that may be its file block is not `agent_ready`) yields no Document, whatever its `content` holds. Entries of `content` that are not pages are skipped, and the other pages kept; a `content` list with no valid page gives no text.
- `pageContentField: 'content'` on a files record joins its page texts.

### Changed

- `@foxnose/sdk` may be 0.6.1, 0.7.x, 0.8.x or 0.9.x (`^0.6.1 || ^0.7.0 || ^0.8.0 || ^0.9.0`).
- `createFoxNoseTool` appends one sentence about `<untrusted_content>` to the tool description unless `markUntrusted: false`.

## [0.4.0] - 2026-09-10

Brings the package to parity with `langchain-foxnose` 0.4.0 on the Python side.
0.3.0 was never published, so its changes ship here too.

### Breaking

- **Requires `@foxnose/sdk` >= 0.6.1**, up from `^0.4.0`. A caret range does not
  cross a `0.x` minor, so this is breaking for consumers even though the SDK
  changes are additive. 0.6.x supplies the query-string parameters the retriever
  now forwards, and 0.6.1 maps a Flux write's `data_validation_error` onto
  `ContentValidationFailedError`, which the writer's error handling relies on.
- **`buildSearchBody()` removed**, deprecated since 0.2.0. The retriever has used
  the SDK convenience methods since then and nothing inside the package called
  it. `needsTextSearch()` and `needsVectorSearch()` are unaffected.

### Added

- **`FoxNoseWriter`** — writes LangChain `Document` objects into a collection
  through Flux, with `addDocuments()` and `updateDocument()`. Supports
  `externalIdKey` deduplication, a custom `documentMapper`, and metadata
  whitelisting/blacklisting. Deliberately **not** a LangChain `VectorStore`:
  Flux has no delete endpoint, so `delete()` could not be honoured.
- **`FoxNoseBatchWriteError`** — raised when a batch fails part-way through.
  Because the writes cannot be rolled back, it reports three ranges precisely:
  `writtenKeys` (written, not rolled back), `failedIndex` (outcome **unknown** —
  a validation or conflict error wrote nothing, but an upstream error or a
  timeout may have written it), and `pendingIndexes` (guaranteed not attempted),
  plus `total` and `cause`. A local mapping error is raised before any request,
  so it writes nothing at all.
- **`mapDocumentToData()`** — the pure `Document` -> `data` mapper, the inverse
  of `mapResultsToDocuments()`.
- **`truncateText` and `queryParams`** on `FoxNoseRetriever`, and `truncateText`
  on `FoxNoseLoader` — forward query-string parameters to cap the length of
  `text`-typed fields server-side. They could not be reached through
  `searchKwargs`, which goes into the request body, and passing them there is
  now rejected at construction with a message naming the right option. Setting
  `truncate_text` through both a dedicated option and `queryParams`/`params` is
  rejected too, rather than silently resolved.
- `collectionPath` accepted alongside the now-deprecated `folderPath` on the
  retriever, loader and tool, following the SDK's Folder -> Collection rename.
  `folderPath` still works and emits a one-shot warning; it goes away in 1.0.
  (From the unpublished 0.3.0.)

### Fixed

- **`FoxNoseLoader` could paginate forever.** FoxNose returns the `next` field as
  a full URL, not the opaque token the `next` query parameter accepts. Sending
  the URL back meant the backend could not parse it, silently answered with page
  one again and returned the same `next` — `load()` re-fetched the first page
  indefinitely. Cursors are now reduced to their token, and each is followed at
  most once, so a backend that cycles (`A -> B -> A`) terminates instead of
  spinning.

## [0.2.0] - 2026-03-20

- Vector field search with custom embeddings.

## [0.1.1] - 2026-03-18

- Bump the FoxNose SDK version.
