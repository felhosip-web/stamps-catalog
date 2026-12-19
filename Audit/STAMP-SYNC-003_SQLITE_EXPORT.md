# STAMP-SYNC-003 – SQLite snapshot export

## Scope of this increment

This increment implements the local, consistent SQLite snapshot exporter used by the later remote publish pipeline. It does not yet upload data to R2, activate a remote manifest, or restore a remote catalog.

## Implementation

- `catalog-sqlite-export.js` starts a dedicated module Web Worker and exposes progress callbacks and AbortSignal cancellation.
- `catalog-sqlite-export.worker.js` opens the existing IndexedDB database directly inside the worker. It uses one `readonly` transaction spanning `stamps`, `images`, and `meta`; it does not call `getAll()`.
- Stamp records are inserted into a real SQLite database built with `sql.js` WebAssembly. The full stamp object is retained as JSON in `catalog_stamps.payload_json`, while ID and UUID are first-class unique columns.
- The persistent `sequence.maxSeq` watermark is stored in SQLite metadata. Export aborts if the watermark is missing, invalid, or lower than the largest B-prefixed ID found in the snapshot.
- Image Blobs remain outside SQLite. The worker produces an `image-index.json` Blob and an array of image records retaining their original Blob references for the later bounded R2 upload stage.
- Each image's SHA-256 is recomputed from its binary Blob, sequentially after the IndexedDB snapshot transaction has completed. Existing perceptual fingerprints are preserved as descriptive metadata, not trusted as the binary checksum.
- The SQLite schema has an explicit `PRAGMA user_version` and metadata rows for format, sequence, snapshot, and external image-index location.
- The SQL.js package and WebAssembly asset are local dependencies; no CDN or network dependency is used at runtime. Vite emits the worker and WASM assets, and the service worker's production shell is generated from all emitted assets.

## Memory and consistency characteristics

- IndexedDB records are read with cursors in one readonly transaction, so stamps, image metadata, and the sequence watermark represent one consistent database snapshot.
- SQLite creation runs in a worker and does not block the UI thread.
- Image binary data is not copied into SQLite. The worker retains Blob references and reads one image into an ArrayBuffer at a time for SHA-256 calculation.
- The output retains image Blob references for the next upload phase. This is metadata/reference retention, not eager loading of every image's bytes.
- SQLite itself is an in-memory sql.js database; its memory use is proportional to the serialized stamp dataset. The next performance gate must measure realistic 10k/20k collections on Android-class hardware before enabling automatic publish.

## Failure behavior

- Missing or unsupported IndexedDB stores, duplicate IDs/UUIDs, invalid image records, orphaned image links, invalid Blob values, crypto/hash failures, and inconsistent sequence metadata fail the export.
- The exporter is read-only. It does not update local records, settings, export timestamps, or sequence state.
- Aborting terminates the worker and therefore abandons the in-progress readonly snapshot. No local data is modified.
- The main thread receives no success result until SQLite serialization and image-index hashing have completed.

## Tests

- `SYNC-SQL-01`: real SQLite header/schema, JSON round-trip, Unicode, and sequence metadata.
- `SYNC-SQL-02`: 20,000 synthetic stamp records and identifier/UUID preservation.
- `SYNC-SQL-03`: missing identifiers and duplicate UUID rejection.

## Not yet covered

- Full browser IndexedDB worker integration and physical Android memory/performance profiling.
- R2 upload batching, immutable image object keys, manifest activation, download, and atomic local restore.
- End-to-end recovery tests for interrupted uploads and ambiguous manifest activation.

Do not treat this increment as production-ready remote synchronization. PR #4 remains draft until the full upload/restore pipeline and its integration tests are complete.
