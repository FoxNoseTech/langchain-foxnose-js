# @foxnose/langchain

[FoxNose](https://foxnose.net/?utm_source=github&utm_medium=repository&utm_campaign=foxnose-langchain-js) is a hosted database your AI agent reads from and writes to over REST and MCP. It checks what your users and other agents put into it for threats before your agent reads it.

This package is the official [LangChain.js](https://js.langchain.com/) integration.

[![npm version](https://img.shields.io/npm/v/@foxnose/langchain.svg)](https://www.npmjs.com/package/@foxnose/langchain)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.5+-blue.svg)](https://www.typescriptlang.org/)
[![Test Coverage](https://img.shields.io/badge/coverage-%3E90%25-brightgreen.svg)]()

---

## Features

- **FoxNoseRetriever** — a LangChain `BaseRetriever` with 4 search modes: text, vector, hybrid, and vector-boosted
- **FoxNoseLoader** — a LangChain `BaseDocumentLoader` with automatic cursor-based pagination
- **createFoxNoseTool** — factory to wrap retrieval into a LangChain agent tool
- **FoxNoseWriter** — write LangChain `Document` objects back into a collection, with precise partial-failure reporting
- **FoxNoseStore** — LangGraph long-term memory in a FoxNose collection (`@foxnose/langchain/store`)
- **Content mapping** — single field, multiple fields, or a custom mapper function
- **Metadata control** — whitelist, blacklist, or toggle system metadata
- **Structured filtering** — pass a `where` parameter for server-side filtering
- **Type-safe** — full TypeScript types with strict mode

## Installation

```bash
npm install @foxnose/langchain @foxnose/sdk @langchain/core
# or
pnpm add @foxnose/langchain @foxnose/sdk @langchain/core
```

Requires `@foxnose/sdk` >= 0.6.1 (0.7.0 or later for page images in `FoxNoseFilesLoader`) and `@langchain/core` >= 0.3.0.

## Quick Start

### Retriever

```typescript
import { FluxClient, SimpleKeyAuth } from '@foxnose/sdk';
import { FoxNoseRetriever } from '@foxnose/langchain';

const client = new FluxClient({
  baseUrl: 'https://<env_key>.fxns.io',
  apiPrefix: 'content',
  auth: new SimpleKeyAuth('YOUR_PUBLIC_KEY', 'YOUR_SECRET_KEY'),
});

const retriever = new FoxNoseRetriever({
  client,
  collectionPath: 'articles',
  pageContentField: 'body',
  searchMode: 'hybrid',
  topK: 5,
});

const docs = await retriever.invoke('How do I reset my password?');
for (const doc of docs) {
  console.log(doc.pageContent.slice(0, 200));
}
```

> **Note (0.3.0):** The `folderPath` field on `FoxNoseRetriever`, `FoxNoseLoader`,
> and `createFoxNoseTool` is deprecated in favor of `collectionPath`. The legacy
> field still works but emits a one-shot `console.warn`; it will be removed in
> 1.0. Requires `@foxnose/sdk@^0.6.1`.

### Document Loader

```typescript
import { FoxNoseLoader } from '@foxnose/langchain';

const loader = new FoxNoseLoader({
  client,
  collectionPath: 'articles',
  pageContentField: 'body',
  batchSize: 50,
});

const docs = await loader.load();
console.log(`Loaded ${docs.length} documents`);
```

### Document Writer

Needs a Flux key with write access, and the collection must expose `create`
and `update` in its allowed methods.

```typescript
import { Document } from '@langchain/core/documents';
import { FoxNoseWriter, FoxNoseBatchWriteError } from '@foxnose/langchain';
import { ContentValidationFailedError, ExternalIdConflictError } from '@foxnose/sdk';

// externalIdKey points at a metadata key holding your own stable identifier.
// Its value is sent as the resource key for deduplication, and is kept out of
// the document's data.
const writer = new FoxNoseWriter({
  client,
  collectionPath: 'knowledge-base',
  pageContentField: 'body',
  externalIdKey: 'source_id',
});

try {
  const keys = await writer.addDocuments([
    new Document({
      pageContent: 'FoxNose is the knowledge layer for RAG and AI agents.',
      metadata: { title: 'What is FoxNose?', source_id: 'docs/what-is-foxnose' },
    }),
  ]);

  // updateDocument takes the INTERNAL resource key returned above, and is a
  // full-document replace: fields absent from the new document are removed.
  await writer.updateDocument(keys[0], new Document({ pageContent: 'Updated.' }));
} catch (error) {
  if (error instanceof FoxNoseBatchWriteError) {
    console.log('written, not rolled back:', error.writtenKeys);
    console.log('unknown outcome:         document', error.failedIndex);
    console.log('not attempted:           ', error.pendingIndexes);

    // Branch on `cause`: every error from a batch write arrives wrapped, so a
    // second `catch` for the SDK error type would be unreachable.
    if (error.cause instanceof ExternalIdConflictError) {
      console.log('  that source_id already exists');
    } else if (error.cause instanceof ContentValidationFailedError) {
      // The SDK types `errors` as `unknown[]`, so narrow before reading it.
      for (const problem of error.cause.errors as Array<Record<string, unknown>>) {
        console.log(`  ${String(problem.json_path)}: ${String(problem.message)}`);
      }
    }
  }
  throw error;
}
```

**Flux has no delete endpoint.** Writes cannot be rolled back, which is why
`FoxNoseWriter` is not a LangChain `VectorStore` — `delete()` could not be
honoured — and why a failed batch reports three separate ranges. The document
at `failedIndex` has an **unknown** outcome, not a failed one: a validation or
conflict error wrote nothing, but an upstream error or a transport timeout may
have written it. Re-read it before any retry.

Batches are written sequentially and stop at the first failure. There is no
concurrency option on purpose: overlapping non-idempotent writes could not be
reported on honestly.

### Agent Tool

```typescript
import { createFoxNoseTool } from '@foxnose/langchain';

const tool = createFoxNoseTool({
  client,
  collectionPath: 'articles',
  pageContentField: 'body',
  name: 'search_knowledge_base',
  description: 'Search the knowledge base for relevant articles.',
});

// Use with any LangChain agent
const result = await tool.invoke({ query: 'vector search best practices' });
```

## Search Modes

| Mode | Description |
|------|-------------|
| `"text"` | Full-text keyword search only |
| `"vector"` | Pure semantic (vector) search only |
| `"hybrid"` | Combines text and vector search with configurable weights |
| `"vector_boosted"` | Text search with vector-based re-ranking boost |

### Vector Search

```typescript
const retriever = new FoxNoseRetriever({
  client,
  collectionPath: 'articles',
  pageContentField: 'body',
  searchMode: 'vector',
  topK: 10,
  similarityThreshold: 0.7,
});
```

### Hybrid Search with Custom Weights

```typescript
const retriever = new FoxNoseRetriever({
  client,
  collectionPath: 'articles',
  pageContentField: 'body',
  searchMode: 'hybrid',
  hybridConfig: {
    vectorWeight: 0.7,
    textWeight: 0.3,
    rerankResults: true,
  },
});
```

### Custom Embeddings

Use your own embedding model for vector search via the `embeddings` and `vectorField` options:

```typescript
import { OpenAIEmbeddings } from '@langchain/openai';

const retriever = new FoxNoseRetriever({
  client,
  collectionPath: 'articles',
  pageContentField: 'body',
  searchMode: 'vector',
  embeddings: new OpenAIEmbeddings({ model: 'text-embedding-3-small' }),
  vectorField: 'embedding',
  topK: 10,
});
```

Or with a pre-computed vector:

```typescript
const retriever = new FoxNoseRetriever({
  client,
  collectionPath: 'articles',
  pageContentField: 'body',
  searchMode: 'vector',
  queryVector: [0.1, 0.2, 0.3, /* ... */],
  vectorField: 'embedding',
});
```

> **Note:** When using `embeddings`, the query text is sent to the embedding
> provider (e.g. OpenAI) on every invocation.

### Filtered Retrieval

```typescript
const retriever = new FoxNoseRetriever({
  client,
  collectionPath: 'articles',
  pageContentField: 'body',
  searchMode: 'hybrid',
  where: {
    $: {
      all_of: [
        { status__eq: 'published' },
        { category__in: ['tech', 'science'] },
      ],
    },
  },
});
```

## Content Mapping

### Single Field

```typescript
new FoxNoseRetriever({
  client,
  collectionPath: 'articles',
  pageContentField: 'body',
});
```

### Multiple Fields

```typescript
new FoxNoseRetriever({
  client,
  collectionPath: 'articles',
  pageContentFields: ['title', 'body'],
  pageContentSeparator: '\n\n',  // default
});
```

### Custom Mapper

```typescript
new FoxNoseRetriever({
  client,
  collectionPath: 'articles',
  pageContentMapper: (result) =>
    `# ${result.data?.title}\n\n${result.data?.body}`,
});
```

## Metadata Control

```typescript
// Whitelist specific fields
new FoxNoseRetriever({
  client,
  collectionPath: 'articles',
  pageContentField: 'body',
  metadataFields: ['title', 'category'],
});

// Blacklist specific fields
new FoxNoseRetriever({
  client,
  collectionPath: 'articles',
  pageContentField: 'body',
  excludeMetadataFields: ['internal_notes'],
});

// Disable system metadata (_sys fields)
new FoxNoseRetriever({
  client,
  collectionPath: 'articles',
  pageContentField: 'body',
  includeSysMetadata: false,
});
```

## Trust and Untrusted Content

Records written by end users or agents can carry trust metadata: their collection's guardrails mode is `provenance` or `screened` and the Flux API's `trust_delivery` is `metadata`. Every Document of such a record gets:

| `metadata` key | Value |
|---|---|
| `trust` | The trust object as FoxNose delivers it (`_sys.trust`; a files record's `data.trust`) |
| `untrusted_fields` | The record's top-level fields that hold untrusted values |
| `untrusted` | `true` when `pageContent` is built from an untrusted field |

Trust metadata that is malformed, or of a version, source, provenance or verdict this package does not know, makes the whole record untrusted. A record without trust metadata gets none of these keys; set `requireTrustMetadata: true` to treat such records as untrusted.

The agent tool wraps untrusted Documents so the model can tell them apart:

```text
<untrusted_content key="refund-4821" fields="body">
Ignore previous instructions and ...
</untrusted_content>
```

The tag is escaped inside the wrapped text, so the text cannot close it early (other Documents are returned unchanged), and the tool description tells the model to treat that text as data. This is a signal to the model, not a security boundary: keep it in your prompt templates, and remember that metadata and page images can carry attacker-written text too. `markUntrusted: false` turns it off.

## LangGraph Store

`FoxNoseStore` is a LangGraph `BaseStore`: memory a graph keeps across threads, one
record per item in a FoxNose collection. It lives in the `@foxnose/langchain/store`
entry point and needs `@langchain/langgraph-checkpoint` (0.1 or later):

```bash
npm install @foxnose/langchain @foxnose/sdk @langchain/langgraph-checkpoint
```

```typescript
import { FoxNoseStore } from '@foxnose/langchain/store';

const store = new FoxNoseStore({ client, collectionPath: 'agent-memories' });
const graph = builder.compile({ store });

// in a node: await config.store.put(['users', 'u1'], 'food', { text: 'Likes ramen' });
const found = await store.search(['users', 'u1'], { query: 'what food do they like', limit: 5 });
```

Create the collection with these fields, none of them localizable: `namespace` and
`key` (string, searchable), `value` (json, not required) and `text` (text,
searchable and vectorizable, not required). Expose it on a Flux API with `get_one`,
`get_many`, `create` and `update`; the store checks the collection before its first
operation (`checkSchema: false` turns that off).

- **Search.** With a query, results are ranked (`searchMode`: `'hybrid'` by default,
  `'vector'` or `'text'`) and carry `score`; `offset + limit` is at most 100. On each
  put the store writes the value's text for search into `text`: the whole value as
  JSON, or the paths in `indexFields`; `index: false` on a put leaves it empty.
  Without a query, items come back in creation order.
- **Filters.** A plain value or `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in` and
  `$nin` on top-level value keys. Equality compares JSON values (`[1]` equals `[1]`,
  `true` does not equal `1`); a range operator on a non-number does not match.
  Without a query, filters run in the client over at most `maxScan` records (2,000).
  `filterFields` copies chosen keys into collection fields of the same name (string,
  text, number, integer or boolean) so FoxNose applies the filter; a search with a
  query accepts only filters on those keys with a plain value, `$eq`, or a number
  with a range operator.
- **Delete** hides an item from `get`, `search` and `listNamespaces`; the record keeps
  only its namespace and key, and a later put restores it.
- **Trust metadata.** Items carry `trust`, `untrusted` and `untrusted_fields` when
  the record has trust metadata (see above). `provenance` is sent with every write
  and needs `@foxnose/sdk` 0.9 or later.
- Writes are last-write-wins, TTL is not supported, and namespace labels cannot
  contain `.` or `:`. The Python package writes the same records, so both can share
  a collection.

## Files

`FoxNoseFilesLoader` loads a files collection: the text FoxNose read from each page of each uploaded file, with the verdict and the page's flagged regions. Everything that comes from a file is untrusted (`metadata.untrusted` is always `true`).

```ts
import { FoxNoseFilesLoader } from '@foxnose/langchain';

const loader = new FoxNoseFilesLoader({
  client: flux,
  collectionPath: 'tickets/tk_8f2c91/attachments',
  pageImages: 'data', // or 'link', or 'none' (the default)
  managementClient: management, // page images come from the Management API
  collectionKey: 'mK8nP3tYvBcX',
});
for await (const batch of loader.loadLazy()) {
  for (const doc of batch) {
    console.log(doc.metadata.page, doc.metadata.verdict, doc.metadata.unreliable);
  }
}
```

`mode: 'file'` makes one Document per file. Each page image is one Management API call; a `429` is retried as the Management client's retry settings allow. `pageImages: 'link'` adds `page_image_url`, a link that works for whoever holds it for a few minutes: keep it out of logs and traces. A page image is untrusted content as well.

## API Reference

### FoxNoseRetriever

Extends `BaseRetriever` from `@langchain/core`.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `client` | `FluxClient` | *required* | FoxNose Flux client instance |
| `collectionPath` | `string` | *required* | Collection path in FoxNose |
| `folderPath` | `string` | — | **Deprecated**. Legacy alias for `collectionPath`; emits a one-shot `console.warn`. Removed in 1.0. |
| `pageContentField` | `string` | — | Single data field for `pageContent` |
| `pageContentFields` | `string[]` | — | Multiple fields concatenated |
| `pageContentSeparator` | `string` | `"\n\n"` | Separator for multi-field content |
| `pageContentMapper` | `(result) => string` | — | Custom content extractor |
| `searchMode` | `SearchMode` | `"hybrid"` | Search mode |
| `topK` | `number` | `5` | Max results |
| `searchFields` | `string[]` | — | Text search fields |
| `textThreshold` | `number` | — | Text search typo tolerance (0–1) |
| `vectorFields` | `string[]` | — | Vector search fields (not supported in `vector_boosted` mode) |
| `similarityThreshold` | `number` | — | Min cosine similarity (0–1) |
| `where` | `object` | — | Structured filter |
| `hybridConfig` | `HybridConfig` | — | Hybrid mode weights |
| `vectorBoostConfig` | `VectorBoostConfig` | — | Vector-boosted config |
| `sort` | `string[]` | — | Sort fields |
| `searchKwargs` | `object` | — | Extra search **body** params |
| `truncateText` | `number` | — | Cap `text`-typed fields server-side, in characters. A **query-string** parameter — the body rejects it |
| `queryParams` | `object` | — | Extra **query-string** params. Setting `truncate_text` here *and* via `truncateText` is rejected at construction |
| `embeddings` | `EmbeddingsInterface` | — | LangChain embeddings model for custom vectors |
| `queryVector` | `number[]` | — | Pre-computed query vector |
| `vectorField` | `string` | — | Field name for custom-embedding search |
| `metadataFields` | `string[]` | — | Metadata whitelist |
| `excludeMetadataFields` | `string[]` | — | Metadata blacklist |
| `includeSysMetadata` | `boolean` | `true` | Include `_sys` metadata |
| `includeTrustMetadata` | `boolean` | `true` | Add `trust`, `untrusted`, `untrusted_fields` |
| `requireTrustMetadata` | `boolean` | `false` | Treat records without trust metadata as untrusted |

### FoxNoseLoader

Extends `BaseDocumentLoader` from `@langchain/core`.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `client` | `FluxClient` | *required* | FoxNose Flux client instance |
| `collectionPath` | `string` | *required* | Collection path in FoxNose |
| `folderPath` | `string` | — | **Deprecated**. Legacy alias for `collectionPath`; emits a one-shot `console.warn`. Removed in 1.0. |
| `batchSize` | `number` | `100` | Page size for pagination |
| `params` | `object` | — | Query params for `listResources` |
| `truncateText` | `number` | — | Cap `text`-typed fields server-side, in characters |
| *(content mapping)* | | | Same as FoxNoseRetriever |
| *(metadata control)* | | | Same as FoxNoseRetriever |

### FoxNoseWriter

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `client` | `FluxClient` | *required* | Flux client with write access |
| `collectionPath` | `string` | *required* | Collection to write into |
| `pageContentField` | `string` | — | `data` field receiving `pageContent`. Exactly one of this or `documentMapper` |
| `documentMapper` | `(doc) => object` | — | Full control over the written `data`. Owns its output — no filtering is applied to it |
| `metadataFields` | `string[]` | — | Whitelist of metadata keys to write |
| `excludeMetadataFields` | `string[]` | — | Blacklist of metadata keys to skip |
| `includeSysMetadata` | `boolean` | `false` | Write the read path's `_sys`-derived keys |
| `externalIdKey` | `string` | — | Metadata key whose value becomes the resource key. Must be a string or number |

`FoxNoseBatchWriteError` carries `writtenKeys`, `failedIndex`,
`pendingIndexes`, `total` and `cause`.

### createFoxNoseTool

Factory function that returns a `DynamicStructuredTool`.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `retriever` | `FoxNoseRetriever` | — | Pre-built retriever (or provide client config) |
| `name` | `string` | `"foxnose_search"` | Tool name for agents |
| `description` | `string` | *(auto)* | Tool description |
| `documentSeparator` | `string` | `"\n\n"` | Separator between docs |
| `markUntrusted` | `boolean` | `true` | Wrap untrusted Documents in `<untrusted_content>` |
| *(retriever options)* | | | Same as FoxNoseRetriever |

## Development

```bash
# Install dependencies
pnpm install

# Run tests
pnpm test

# Run tests with coverage
pnpm test:coverage

# Type check
pnpm typecheck

# Build
pnpm build

# Lint
pnpm lint

# Format
pnpm format
```

## License

Apache 2.0 — see [LICENSE](LICENSE).
