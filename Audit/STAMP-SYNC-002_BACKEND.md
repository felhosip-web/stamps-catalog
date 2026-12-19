# STAMP-SYNC-002 – Backend foundation audit

Status: IMPLEMENTED FOUNDATION – NOT READY FOR PRODUCTION SYNC
Branch: `feature/catalog-sync-backend`
Canonical data source: SQLite
Manifest/export format: JSON
Storage: Cloudflare R2 through Railway only

## Implemented

- Dedicated `CATALOG_SYNC_ACCESS_TOKEN`; it is independent from the Gemini application token and Gemini API key.
- Constant-time token comparison after strict URL-safe token validation.
- R2 endpoint must use HTTPS and a valid bucket name; redirects are rejected.
- Authenticated sync POST requests are limited to five per IP per minute within each server process.
- R2 credentials are read only from server environment variables. No secret is returned by API responses.
- S3-compatible R2 requests are signed server-side with AWS Signature Version 4; redirects are rejected.
- Authenticated `GET /api/catalog-sync/status` and `POST /api/catalog-sync/run`.
- SQLite payload size cap (128 MiB) and SQLite file-header validation.
- SHA-256 checksum, versioned database object key, JSON manifest and parent-version metadata.
- Immutable per-sync database objects are uploaded and read back for SHA-256 verification before the active manifest is changed. Failed writes before activation cannot overwrite the object referenced by another writer. After an activation request, a lost response is reported as an unknown outcome and must be reconciled by `syncId`.
- Manifest activation uses conditional object writes (If-Match / If-None-Match) to reject stale concurrent writers.
- A per-process in-flight guard is reserved before request-body parsing, bounding buffered uploads to one 128 MiB body per process; disconnected uploads release the slot.
- R2 calls have a 15-second per-request timeout and the sync operation has a 45-second overall deadline; incomplete client uploads are closed after 60 seconds.
- Explicit error response when the frontend has not yet supplied an SQLite export. No empty request is reported as a successful sync.

## Important integration boundary

The current frontend PR only probes status and sends an empty POST. It does not yet export IndexedDB as SQLite, and it does not yet send `Content-Type: application/vnd.sqlite3`, `X-Catalog-Record-Count`, or the manifest ETag in `If-Match`. Therefore the new backend intentionally returns `CATALOG_SYNC_EXPORT_REQUIRED` until the follow-up frontend transport work is implemented. No local IndexedDB records are deleted or changed by this backend endpoint.

## Not yet implemented / required before production

1. IndexedDB → SQLite export in the browser, including schema definition and deterministic serialization.
2. Image extraction/upload, image-index JSON, folder partitioning and image checksum verification.
3. SQLite integrity validation beyond the file header (server-side SQLite engine or trusted WASM validator).
4. Restore/download path and transactional local import.
5. Incremental/delta synchronization, resumable multipart uploads and orphaned staging-object cleanup.
6. Cross-instance rate limiting/lock. The current in-flight guard is process-local; manifest conditional writes are the cross-instance protection for activation.
7. Full automated R2 integration tests against a mocked S3 endpoint, including signature verification and conditional-write races.
8. Railway staging deployment verification with real R2 credentials.

## Environment variables

Set only in Railway:
- `CATALOG_SYNC_ACCESS_TOKEN`
- `R2_ACCOUNT_ID`
- `R2_ACCESS_KEY_ID`
- `R2_SECRET_ACCESS_KEY`
- `R2_BUCKET_NAME`
- Optional `R2_ENDPOINT`

Never place real values in GitHub, frontend code, browser storage, logs, or audit files. Keep `BELYEGTAR_ACCESS_TOKEN` and `GEMINI_API_KEY` separate.

## Safety notes

- SQLite is canonical; JSON is only the manifest/export representation.
- No automatic last-write-wins policy is used. A stale manifest ETag causes a conflict.
- A version object uploaded before a failed manifest activation may remain orphaned in R2; it is not active and can be garbage-collected in a later maintenance pass.
- A successful HTTP response is only possible after manifest activation. If the manifest write may have committed but its response was lost, the API returns `CATALOG_SYNC_OUTCOME_UNKNOWN` with a `syncId`; authenticated status exposes `activeSyncId` for reconciliation.
- The backend currently validates the SQLite header and size, not the internal schema or full database integrity. Do not treat this foundation as a complete backup/restore system.
