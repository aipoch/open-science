# @aipoch/research-sources

This package adapts external research databases for direct application use and Connector tools.
Each provider exposes the operations its consumers need. The host supplies the HTTP transport
and resolves stored credentials. The transport enforces destination policy, request deadlines,
cancellation, response limits and retries. The adapters construct requests, validate source
responses and return source records. Connector owns tool schemas and authorization. Literature
owns catalog mapping, deduplication, collection membership and persistence.

## HTTP transport

Use `ResearchHttpClient` from `@aipoch/research-sources/http` to run an operation with
`withTransport(credentials, operation, { signal })`. The managed request methods share retries,
deadlines, response limits and cancellation with Connector tools. The host injects its fetch
implementation for network policy and supplies credentials for the operation.

## PubMed

Import from `@aipoch/research-sources/pubmed`. Pass resolved `PubmedCredentials` to
`searchPubmedArticles` (ESearch) or `getPubmedArticleMetadata` (EFetch). Both support anonymous
requests. The adapter encodes the optional NCBI email and API key on outgoing requests.
The host can resolve fresh credentials for each operation.

`searchPubmedSource(provider, { query, offset, limit }, signal)` searches and hydrates one page,
returns articles in search order and reports omitted PMIDs. Pagination follows the search
response even when EFetch omits a record. Its two provider methods let an agent host check tool
permissions separately before search and metadata retrieval.

## Errors and verification

Use `isResearchSourceError` from `@aipoch/research-sources/errors` to branch on the source,
error code and available HTTP status. Transport diagnostics are sanitized at the adapter boundary.
Caller cancellation propagates to the caller. The adapter leaves retry scheduling to the host.

Run `npm test` and `npm run build` in this package. Unit tests use fixed responses.
