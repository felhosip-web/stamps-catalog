export const CATALOG_SQLITE_SCHEMA_VERSION = 1;

export function createCatalogSqliteWriter(SQL) {
  if (!SQL || typeof SQL.Database !== 'function') {
    throw new TypeError('A SQLite WebAssembly modul nem érhető el.');
  }

  const database = new SQL.Database();
  database.run('PRAGMA foreign_keys = ON;');
  database.run(`
    CREATE TABLE catalog_stamps (
      id TEXT PRIMARY KEY NOT NULL,
      uuid TEXT NOT NULL UNIQUE,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE catalog_metadata (
      key TEXT PRIMARY KEY NOT NULL,
      value_json TEXT NOT NULL
    );
    CREATE INDEX idx_catalog_stamps_uuid ON catalog_stamps(uuid);
    PRAGMA user_version = ${CATALOG_SQLITE_SCHEMA_VERSION};
    BEGIN IMMEDIATE;
  `);

  const stampInsert = database.prepare(
    'INSERT INTO catalog_stamps (id, uuid, payload_json) VALUES (?, ?, ?)'
  );
  const metadataInsert = database.prepare(
    'INSERT OR REPLACE INTO catalog_metadata (key, value_json) VALUES (?, ?)'
  );

  let finalized = false;
  let closed = false;

  function insertStamp(stamp) {
    if (finalized || closed) throw new Error('A SQLite export tranzakció már lezárult.');
    if (!stamp || typeof stamp !== 'object' || Array.isArray(stamp)) {
      throw new TypeError('Érvénytelen bélyegrekord.');
    }
    const id = typeof stamp.id === 'string' ? stamp.id : String(stamp.id ?? '');
    const uuid = typeof stamp.uuid === 'string' ? stamp.uuid : '';
    if (!id || !uuid) throw new TypeError('A bélyeg ID és UUID mezője kötelező.');
    const payload = JSON.stringify(stamp);
    if (typeof payload !== 'string') throw new TypeError(`A(z) ${id} rekord nem szerializálható.`);
    stampInsert.run([id, uuid, payload]);
  }

  function setMetadata(key, value) {
    if (finalized || closed) throw new Error('A SQLite export tranzakció már lezárult.');
    if (typeof key !== 'string' || !key) throw new TypeError('Érvénytelen metaadatkulcs.');
    metadataInsert.run([key, JSON.stringify(value)]);
  }

  function finalize() {
    if (finalized || closed) throw new Error('A SQLite export tranzakció már lezárult.');
    stampInsert.free();
    metadataInsert.free();
    database.run('COMMIT;');
    finalized = true;
    return database.export();
  }

  function abort() {
    if (closed) return;
    try {
      if (!finalized) database.run('ROLLBACK;');
    } catch {
      // The transaction may already have been rolled back by SQLite.
    }
    try { stampInsert.free(); } catch {}
    try { metadataInsert.free(); } catch {}
    database.close();
    closed = true;
  }

  function close() {
    if (closed) return;
    try { stampInsert.free(); } catch {}
    try { metadataInsert.free(); } catch {}
    database.close();
    closed = true;
  }

  return { database, insertStamp, setMetadata, finalize, abort, close };
}
