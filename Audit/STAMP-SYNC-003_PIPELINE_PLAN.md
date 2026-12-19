# STAMP-SYNC-003 – End-to-end catalog synchronization pipeline

Status: IN PROGRESS – DESIGN AND IMPLEMENTATION GATES
Branch: `feature/catalog-sync-pipeline`
Parent PR: #3 (`feature/catalog-sync-backend`)
Target PR base: `feature/catalog-sync-backend`
Canonical catalog format: SQLite
Manifest and metadata format: JSON
Object storage: Cloudflare R2, accessed only through Railway

## Scope

This PR completes the transport and persistence path on top of the backend foundation in PR #3. It must not change the canonical data decision: SQLite remains the single authoritative remote catalog snapshot; JSON is used for manifests and image indexes only.

The local application remains IndexedDB-first and usable offline. No local record or image may be deleted as a side effect of upload or download. A successful upload means the immutable database and all referenced image objects have been uploaded, read-back verified, and activated by a conditional manifest update. A successful restore means the downloaded snapshot and every referenced image have passed validation and have been committed locally as one recoverable import operation.

## Work packages

### 1. IndexedDB snapshot export
- Inspect and document the existing stamps, images and meta stores, indexes, key paths, UUID relationships and Blob representation.
- Export a consistent read-only snapshot without mutating the live IndexedDB database.
- Serialize every supported record field without silently dropping unknown/legacy fields.
- Generate a real SQLite database with a versioned schema and integrity checks; do not disguise JSON or a ZIP as SQLite.
- Preserve UUIDs, display IDs, image links, sequence watermark and collection metadata.
- Enforce bounded memory and deterministic ordering; do not load duplicate full-size copies of the entire collection.
- Report record/image counts and byte sizes from the actual exported snapshot.

### 2. Image extraction, indexing and R2 layout
- Extract image Blobs and validate MIME/magic bytes before upload.
- Derive stable object keys from immutable content hashes, not user-provided filenames.
- Write a versioned JSON image index linking stamp UUID + image side/slot to object key, SHA-256, byte length and MIME type.
- Partition image objects into bounded folders/batches; the configured limits must be server-enforced.
- Upload database, image index and images as immutable versioned objects.
- Read back and verify every object before manifest activation.
- The active manifest must never reference a missing or unverified object.

### 3. Backend manifest and lifecycle
- Extend the existing manifest with schema version, syncId, parent version, database descriptor, image-index descriptor, image count, record count, timestamps and checksums.
- Keep conditional activation (If-Match / If-None-Match) and explicit conflict responses.
- Preserve unknown activation outcomes and make reconciliation by syncId deterministic.
- Add bounded cleanup for abandoned, unreferenced immutable objects only after proving they are not referenced by the active manifest or a retained version.
- Never delete the previous active version as part of the publish path.

### 4. Download and restore
- Add authenticated status/download endpoints with strict object-key allowlisting derived from a validated manifest; never accept arbitrary R2 keys from the browser.
- Verify manifest structure, object sizes, SHA-256, SQLite integrity/schema and image-index references before local mutation.
- Restore into temporary/staging IndexedDB stores or an equivalent recoverable import transaction.
- Atomically switch/commit only after all records and images validate; preserve the current collection on any failure.
- Preserve monotonic ID sequence semantics (DB_VERSION=3 maxSeq watermark must never decrease).
- Support empty local collection, existing local collection and explicit conflict/replace confirmation. No silent last-write-wins.

### 5. Frontend workflow
- Replace the current empty POST with an actual snapshot upload.
- Add explicit direction/operation semantics: publish local snapshot, inspect remote status, restore remote snapshot. Do not silently overwrite either side.
- Keep the access token in memory only; never persist it in localStorage, IndexedDB, URLs, logs or exported files.
- Keep static-host capability probing unauthenticated so a GitHub Pages host never receives the token.
- Show progress by phase, counts, bytes, checksum/verification and final version; distinguish failed, conflicted and unknown outcomes.
- Retain offline operation when the backend is absent or unavailable.

## Security and reliability constraints
- R2 credentials remain Railway-only; frontend sees neither access key nor secret.
- The sync token remains distinct from Gemini credentials.
- Validate all server-provided metadata and every downloaded object; enforce compressed/uncompressed and per-object limits before allocation where possible.
- Prevent path traversal, key substitution, SSRF, ZIP bombs, image MIME spoofing and resource-exhaustion attacks.
- Use bounded concurrency and streaming/backpressure for large collections; no unbounded Promise.all over images.
- Use request, per-object and whole-operation deadlines; release locks on disconnect/error.
- Conditional manifest activation is the only publish commit point.
- A lost activation acknowledgement must remain an explicit unknown state, never be reported as a definite failure or success without reconciliation.
- No live R2 credentials or real user data in tests, fixtures, logs or audit output.

## Required test matrix
- Unit tests for SQLite schema/serialization, deterministic ordering, round-trip fidelity and malformed database rejection.
- Large synthetic collections (at least 10k and 20k stamps) with image payloads; measure peak memory and ensure bounded concurrency.
- Missing/corrupt/truncated/oversized image and database object tests.
- R2 mock tests for partial upload, read-back mismatch, conditional conflicts, lost manifest acknowledgement, timeout, retry and orphan cleanup.
- Restore tests proving zero local mutation on any validation failure and preserving existing data/sequence watermark.
- Browser tests for static-host token isolation, token memory-only behavior, upload/restore progress, cancellation and mobile viewport.
- Full regression suite: P0, SEC2-001..010, PWA, UI, duplicate detection and current sync tests.
- CI must run lint, production build and all non-browser tests; browser E2E must run in a configured Chromium job rather than being silently counted as passed when skipped.

## Explicit non-goals
- No Colnect API dependency.
- No Gemini API usage in the sync path.
- No client-side R2 credentials or direct browser-to-R2 access.
- No multi-writer merge algorithm in this phase; stale snapshots must conflict rather than silently overwrite.
- No automatic destructive cleanup of previous active versions.

## Merge gates
1. PR #3 remains unmerged and is the base of this PR.
2. This PR stays draft until the complete upload/download/restore path and tests are implemented.
3. No production sync is enabled until Railway environment configuration and a controlled staging test are verified.
4. Merge PR #3 first, then retarget/merge this PR into main after its own CI and review pass.

## Repository schema findings (initial inspection)

The existing local IndexedDB database is `BelyegtarDB`, currently schema version 3:
- `stamps`: keyPath `id`; indexes include `uuid` (unique), `sorozatNeve`, `tipus`, `allapot`, `ev`, `modositva`.
- `images`: keyPath `id`; indexes include `stampId` and `stampUuid`; records carry `stampUuid`, `stampId`, `side`, `blob`, MIME and optional image-fingerprint fields.
- `meta`: keyPath `key`; includes the persistent `sequence` record with `maxSeq` and `updatedAt`, plus image-hash metadata.

The collection's application settings and backup/change reminder metadata are also maintained through guarded localStorage helpers. They are not part of the same IndexedDB transaction and must not be mistaken for an atomic collection snapshot. Only collection-critical metadata belongs in the remote SQLite snapshot; device-local preferences (for example display and Colnect settings) should remain local unless a separate explicit product decision says otherwise.

The current `getAllStamps()` and `getAllImages()` helpers open separate readonly transactions. They are unsuitable as-is for a consistent cross-store snapshot because a write could occur between those reads. The export implementation must add a dedicated snapshot reader using one readonly transaction spanning `stamps`, `images` and `meta`. Existing `importBatchInTransaction()` is a useful reference for image ownership normalization and monotonic sequence handling, but its merge-oriented semantics must not be reused blindly for a full restore.

## Initial implementation decisions

- Do not serialize device-local settings or access tokens into SQLite.
- Preserve the local `maxSeq` watermark and merge it monotonically on restore; never lower it to the remote value.
- Preserve image-fingerprint metadata where present, but recompute/verify the actual binary SHA-256 from the Blob bytes rather than trusting stored hash fields.
- Use one consistent IndexedDB readonly transaction for all three stores; do not combine the current independent `getAllStamps()` / `getAllImages()` calls.
- A full restore must be staged separately from the active stores. The current merge-oriented import helper is not yet evidence of all-or-nothing replacement safety for a remote snapshot.
