# STAMP-SYNC-004 — Atomic catalog publication

## Scope

This change completes the client-to-R2 publication sequence across the SQLite snapshot, image objects, image index, and active manifest. SQLite remains the canonical catalog format. JSON is used for the manifest and image index only.

## Publication protocol

1. The browser creates one consistent IndexedDB snapshot in the SQLite export worker.
2. The client reads the remote active version and ETag before starting the upload.
3. A single UUID `syncId` is used for every image object, the image index, and the SQLite upload.
4. Image objects are uploaded sequentially to immutable versioned R2 keys. The backend validates MIME signatures and SHA-256, then reads each object back.
5. The backend validates the image index, rejects duplicate image IDs and conflicting metadata for shared content-addressed objects, verifies each distinct image object, and writes the index immutably.
6. The SQLite request carries the same `syncId`, the exported record count, and the original parent ETag.
7. Before publication, the backend requires the matching staged image index, checks its version and `syncId`, opens the SQLite database with sql.js, checks the actual stamp count and image-index metadata count, and verifies every image's stamp ID/UUID pair against the SQLite stamp table.
8. The backend writes and reads back the immutable SQLite object, then conditionally replaces the single active manifest using the original parent ETag (or `If-None-Match: *` for the first publication).

The manifest is the only activation pointer. The SQLite object, image index, and image objects are immutable staging artifacts until that conditional manifest write succeeds. A failure before that point leaves the previous active manifest untouched.

## Failure and concurrency handling

- A missing or mismatched image index prevents SQLite activation.
- Image and index uploads share the server's single upload admission slot with the SQLite upload.
- Parent version and ETag are checked during image/index staging and again immediately before SQLite publication.
- Conditional manifest activation prevents a stale writer from replacing a newer catalog.
- An ambiguous activation response is reconciled by reading status and comparing `activeSyncId`.
- Client aborts and failed uploads do not mutate local IndexedDB data.
- Incomplete immutable objects may remain orphaned in R2; they are not active. A retention-based orphan cleanup job is intentionally separate and must never delete objects referenced by the active manifest.

## Limits

- SQLite: 128 MiB.
- Individual image: 10 MiB.
- Image index: 20 MiB.
- Images per catalog: 5,000.
- Aggregate indexed image bytes: 1 GiB.
- Image upload requests are sequential from the browser; this keeps the server's bounded upload slot predictable.

## Validation status

Automated checks are being run against the current PR head. A successful CI run is required before merge. A live Railway + Cloudflare R2 end-to-end run is still required before relying on this pipeline in production; repository CI cannot prove the live R2 credentials, bucket policy, network behavior, or Railway runtime configuration.
