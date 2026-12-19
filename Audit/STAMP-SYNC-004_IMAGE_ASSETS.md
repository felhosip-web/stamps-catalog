# STAMP-SYNC-004 – Versioned image assets and index

## Implemented in this increment

- Added authenticated `POST /api/catalog-sync/images/:syncId/:sha256` for one image Blob at a time.
- The backend accepts only JPEG, PNG, GIF and WebP, validates binary signatures, checks the declared MIME, enforces a 10 MiB per-image limit and recomputes SHA-256.
- Object keys are derived server-side from the next catalog version, a strict UUID syncId, the computed SHA-256 and the detected MIME extension:
  `catalog/versions/{version}/{syncId}/images/{sha256}.{ext}`.
- Image objects are written with R2 `If-None-Match: *`. A retry after a conditional-write conflict is accepted only after read-back proves exact byte length and SHA-256 equality.
- Added authenticated `POST /api/catalog-sync/image-index/:syncId`.
- The index endpoint enforces a 20 MiB JSON limit, at most 5,000 image records, a 10 MiB per-image limit and 1 GiB aggregate referenced-image limit.
- It rejects duplicate IDs/keys, unsupported MIME types, malformed UUIDs/hashes, invalid ownership fields and keys not exactly matching the server-derived version/syncId/hash layout.
- The backend reads every referenced image back from R2 and verifies byte length and SHA-256 before accepting the index.
- The image index itself is stored as an immutable object and read back and SHA-256 verified before success is returned.
- The frontend exposes `uploadImageAssets(snapshot, { onProgress, signal })`. It obtains the authenticated remote version/ETag, uploads images sequentially (one in flight), builds the index only from server-returned object keys, then uploads the index.
- The sync token remains in memory and is sent only in Authorization headers. It is not included in URLs or object metadata.
- No active manifest is changed in this PR. The SQLite database and image index remain unreferenced until the later atomic publish step activates a manifest containing both descriptors.

## Failure and retry semantics

- A changed active version/ETag returns a conflict. The client must start a new snapshot session rather than continuing to upload against a stale parent.
- A failed image upload does not cause local mutation. Already uploaded immutable objects remain unreferenced.
- Retrying the same image within the same version and syncId is idempotent only when the stored bytes match exactly.
- Index success means all referenced image objects and the index object have passed read-back checksum verification. It does not mean the catalog version is published.

## Tests

- `SYNC-IMG-01`: image magic-byte validation and MIME spoof rejection.
- `SYNC-IMG-02`: server-derived immutable key validation.
- `SYNC-IMG-03`: image upload, read-back verification, identical retry and index upload.
- `SYNC-IMG-04`: reject spoofed image before any R2 write.
- `SYNC-FE-IMG-01`: sequential client upload, progress, server object-key use and auth header handling.
- `SYNC-FE-IMG-02`: malformed snapshot rejection.

## Not yet covered / next integration

- Explicit per-session aggregate upload accounting and multi-instance coordination.
- Physical Railway/R2 staging test with real credentials.
- Integration of the SQLite database upload, image-index descriptor and image count into one manifest activation.
- Cleanup/retention policy for abandoned immutable objects.
- Download and restore of image objects.

Do not enable production sync or treat these objects as published until a later PR activates the manifest conditionally after database, image index and all image checksums are verified.
