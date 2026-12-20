# STAMP-SYNC-004 – Versioned image assets and image-index upload

Status: IN PROGRESS – IMPLEMENTATION
Branch: `feature/catalog-image-assets`
Parent PR: #4 (`feature/catalog-sync-pipeline`)
Target PR base: `feature/catalog-sync-pipeline`
Storage: Cloudflare R2 through Railway only

## Goal

Add a bounded, authenticated, resumable-by-retry upload path for image Blobs and their versioned JSON index. This PR builds on the consistent SQLite snapshot produced by PR #4. It does not activate the catalog manifest; publication/activation remains a later integration step after both database and image assets are verified.

## Object layout

All object keys are server-generated and immutable:

`catalog/versions/{nextVersion}/{syncId}/images/{sha256}.{extension}`

`catalog/versions/{nextVersion}/{syncId}/image-index.json`

- `nextVersion` is derived by the backend from the currently active manifest.
- `syncId` is a validated UUID supplied by the authenticated client and reused for retries.
- The image filename is derived only from the server-computed SHA-256 and a server-detected extension.
- No client-supplied path, filename, bucket, or arbitrary R2 key is accepted.

## Upload protocol

1. The client obtains authenticated remote status and captures active version + manifest ETag.
2. It uploads images sequentially (bounded concurrency = 1 in this first version) to an authenticated binary endpoint.
3. The server validates body size, image magic bytes, claimed SHA-256, sync UUID, parent version and parent ETag.
4. The server computes SHA-256 itself and writes an immutable object using `If-None-Match: *`.
5. If the object already exists during a retry, the server reads it back and accepts it only if size and SHA-256 match exactly.
6. The server reads back every newly uploaded object and verifies byte length and SHA-256 before returning its canonical object key.
7. The client builds the image index from server-returned canonical keys, then posts it to an authenticated JSON endpoint.
8. The server validates the complete index, rejects duplicate IDs/keys, orphaned stamp UUIDs, unsafe keys, invalid hashes and excessive counts/sizes; it reads back and verifies every referenced image object.
9. The server stores the index under the immutable version/syncId prefix, reads it back and verifies its SHA-256 before reporting success.

## Limits and safety

- Per-image binary limit: 10 MiB (matches the local image policy).
- Image count limit and total bytes are enforced server-side, never trusted from the browser.
- No unbounded Promise.all; upload is sequential and progress is reported per object.
- Each request has a deadline; the overall image stage has a bounded deadline.
- Image types are limited to JPEG, PNG, GIF and WebP and verified by magic bytes, not just Content-Type.
- Access token is memory-only in the client and is never placed in URLs or object metadata.
- R2 credentials remain Railway-only.
- No remote manifest activation in this PR. Unreferenced immutable objects from interrupted attempts are harmless and are not deleted here.
- If the active manifest changes during upload, the next request fails with a version conflict; previously uploaded objects remain unreferenced and cannot become active accidentally.

## Tests

- R2 object key derivation and strict UUID/hash validation.
- Magic-byte detection and MIME spoof rejection.
- Max-size and total-index limits.
- Immutable write and idempotent retry with read-back verification.
- R2 checksum mismatch and missing object failure.
- Parent-version/ETag conflict.
- Index validation: duplicate image ID, duplicate key, invalid stamp UUID, traversal key, hash/size mismatch.
- Frontend sequential upload, progress, cancellation, auth failure and no token persistence.
- Regression tests from PR #3 and PR #4.

## Merge gates

- PR #5 is based on PR #4 and remains draft.
- Do not merge PR #5 before PR #4.
- No production R2 upload until Railway configuration and a controlled staging test are verified.
- Manifest activation is intentionally not part of this increment; no uploaded image/index object is considered published until a later commit atomically activates a manifest referencing the verified database and index.
