import initSqlJs from 'sql.js';
import wasmUrl from 'sql.js/dist/sql-wasm-browser.wasm?url';
import {
  CATALOG_DB_NAME,
  CATALOG_IMAGES_STORE,
  CATALOG_META_SEQUENCE_KEY,
  CATALOG_META_STORE,
  CATALOG_STAMPS_STORE
} from './catalog-db-constants.js';
import { createCatalogSqliteWriter, CATALOG_SQLITE_SCHEMA_VERSION } from './catalog-sqlite-schema.js';
import { hasMatchingStampIdentity } from './catalog-image-relations.js';

const PROGRESS_INTERVAL = 250;

function postProgress(stage, completed, total) {
  self.postMessage({ type: 'progress', stage, completed, total });
}

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Blob(blob) {
  if (!(blob instanceof Blob)) throw new TypeError('A képrekord nem tartalmaz érvényes Blob adatot.');
  const bytes = await blob.arrayBuffer();
  return toHex(await crypto.subtle.digest('SHA-256', bytes));
}

function openExistingCatalog() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(CATALOG_DB_NAME);
    request.onupgradeneeded = () => {
      try { request.transaction?.abort(); } catch {}
      reject(new Error('A helyi bélyeg-adatbázis még nem létezik.'));
    };
    request.onsuccess = () => {
      const database = request.result;
      const required = [CATALOG_STAMPS_STORE, CATALOG_IMAGES_STORE, CATALOG_META_STORE];
      if (required.some((name) => !database.objectStoreNames.contains(name))) {
        database.close();
        reject(new Error('A helyi bélyeg-adatbázis sémája nem támogatott.'));
        return;
      }
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => reject(request.error || new Error('Nem sikerült megnyitni a helyi adatbázist.'));
    request.onblocked = () => reject(new Error('Az adatbázis megnyitását egy másik lap blokkolja.'));
  });
}

async function buildSnapshot() {
  const SQL = await initSqlJs({ locateFile: () => wasmUrl });
  const writer = createCatalogSqliteWriter(SQL);
  let sourceDb;
  let transaction;
  let recordCount = 0;
  let maxSeq = 0;
  let observedMaxSeq = 0;
  let sequenceFound = false;
  const imageRows = [];
  const stampIds = new Set();
  const stampUuids = new Set();
  const stampUuidById = new Map();

  try {
    sourceDb = await openExistingCatalog();
    transaction = sourceDb.transaction(
      [CATALOG_STAMPS_STORE, CATALOG_IMAGES_STORE, CATALOG_META_STORE],
      'readonly'
    );
    const stampsStore = transaction.objectStore(CATALOG_STAMPS_STORE);
    const imagesStore = transaction.objectStore(CATALOG_IMAGES_STORE);
    const metaStore = transaction.objectStore(CATALOG_META_STORE);

    const transactionDone = new Promise((resolve, reject) => {
      transaction.oncomplete = resolve;
      transaction.onabort = () => reject(transaction.error || new Error('Az IndexedDB-pillanatkép nem zárult le.'));
      transaction.onerror = () => {
        // The abort event owns the final rejection.
      };
    });

    const cursorDone = new Promise((resolve, reject) => {
      let stampsDone = false;
      let imagesDone = false;
      let metaDone = false;
      let settled = false;

      const fail = (error) => {
        if (settled) return;
        settled = true;
        try { transaction.abort(); } catch {}
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      const finishIfReady = () => {
        if (!settled && stampsDone && imagesDone && metaDone) {
          settled = true;
          resolve();
        }
      };

      const stampRequest = stampsStore.openCursor();
      stampRequest.onsuccess = () => {
        const cursor = stampRequest.result;
        if (!cursor) {
          stampsDone = true;
          finishIfReady();
          return;
        }
        try {
          const stamp = cursor.value;
          writer.insertStamp(stamp);
          const id = String(stamp.id);
          const uuid = String(stamp.uuid);
          if (stampIds.has(id) || stampUuids.has(uuid)) {
            throw new Error('Duplikált bélyegazonosító vagy UUID található az adatbázisban.');
          }
          stampIds.add(id);
          stampUuids.add(uuid);
          stampUuidById.set(id, uuid);
          const sequenceMatch = /^B(\d+)$/i.exec(id.trim());
          if (sequenceMatch) {
            const parsedSequence = Number(sequenceMatch[1]);
            if (Number.isSafeInteger(parsedSequence)) observedMaxSeq = Math.max(observedMaxSeq, parsedSequence);
          }
          recordCount += 1;
          if (recordCount % PROGRESS_INTERVAL === 0) {
            postProgress('stamps', recordCount, null);
          }
          cursor.continue();
        } catch (error) {
          fail(error);
        }
      };
      stampRequest.onerror = () => fail(stampRequest.error || new Error('A bélyegrekordok olvasása sikertelen.'));

      const imageRequest = imagesStore.openCursor();
      imageRequest.onsuccess = () => {
        const cursor = imageRequest.result;
        if (!cursor) {
          imagesDone = true;
          finishIfReady();
          return;
        }
        try {
          const image = cursor.value;
          if (!image || typeof image !== 'object' || !image.blob) {
            throw new Error('Érvénytelen képrekord található a helyi adatbázisban.');
          }
          imageRows.push(image);
          if (imageRows.length % PROGRESS_INTERVAL === 0) {
            postProgress('images-scan', imageRows.length, null);
          }
          cursor.continue();
        } catch (error) {
          fail(error);
        }
      };
      imageRequest.onerror = () => fail(imageRequest.error || new Error('A képrekordok olvasása sikertelen.'));

      const sequenceRequest = metaStore.get(CATALOG_META_SEQUENCE_KEY);
      sequenceRequest.onsuccess = () => {
        const sequence = sequenceRequest.result;
        if (sequence) {
          const rawValue = sequence.maxSeq;
          if (rawValue === null || rawValue === undefined || typeof rawValue === 'boolean' || (typeof rawValue === 'string' && rawValue.trim() === '')) {
            fail(new Error('A tartós sorszám-vízjel érvénytelen.'));
            return;
          }
          const value = Number(rawValue);
          if (!Number.isSafeInteger(value) || value < 0) {
            fail(new Error('A tartós sorszám-vízjel érvénytelen.'));
            return;
          }
          maxSeq = value;
          sequenceFound = true;
        }
        metaDone = true;
        finishIfReady();
      };
      sequenceRequest.onerror = () => fail(sequenceRequest.error || new Error('A sorszám-vízjel olvasása sikertelen.'));

      transaction.addEventListener('abort', () => {
        if (!settled) {
          settled = true;
          reject(transaction.error || new Error('A konzisztens IndexedDB-pillanatkép megszakadt.'));
        }
      }, { once: true });
    });

    await Promise.all([cursorDone, transactionDone]);

    if (!sequenceFound) {
      // Older or partially migrated databases must not silently reset the monotonic ID watermark.
      throw new Error('Hiányzik a tartós sorszám-vízjel; előbb adatbázis-migráció szükséges.');
    }
    if (maxSeq < observedMaxSeq) {
      throw new Error('A tartós sorszám-vízjel kisebb, mint a gyűjteményben található legnagyobb bélyegazonosító. Az export biztonsági okból leállt.');
    }

    writer.setMetadata('format', {
      name: 'belyegtar-catalog',
      schemaVersion: CATALOG_SQLITE_SCHEMA_VERSION,
      sourceDatabase: CATALOG_DB_NAME,
      sourceDatabaseVersion: sourceDb.version
    });
    writer.setMetadata('sequence', { maxSeq });
    writer.setMetadata('snapshot', {
      exportedAt: new Date().toISOString(),
      recordCount,
      imageCount: imageRows.length
    });

    const imageIndex = [];
    const imageRecords = [];
    for (let index = 0; index < imageRows.length; index += 1) {
      const image = imageRows[index];
      const stampUuid = String(image.stampUuid || '');
      const stampId = String(image.stampId || '');
      const side = image.side === 'back' || String(image.id).endsWith('_back') ? 'back' : 'front';
      if (!stampUuids.has(stampUuid) || !hasMatchingStampIdentity(stampId, stampUuid, stampUuidById)) {
        throw new Error(`A(z) ${String(image.id || 'ismeretlen kép')} kép nem kapcsolható létező bélyeghez.`);
      }
      const sha256 = await sha256Blob(image.blob);
      const entry = {
        id: String(image.id),
        stampUuid,
        stampId,
        side,
        mimeType: String(image.mimeType || image.blob.type || 'application/octet-stream'),
        size: image.blob.size,
        updatedAt: image.updatedAt ? String(image.updatedAt) : null,
        sha256,
        fingerprints: {
          sha256: String(image.sha256 || ''),
          rawSha256: String(image.rawSha256 || ''),
          dhash: String(image.dhash || ''),
          ahash: String(image.ahash || ''),
          colorSig: String(image.colorSig || ''),
          isFlat: Boolean(image.isFlat),
          width: Number(image.width) || 0,
          height: Number(image.height) || 0
        }
      };
      imageIndex.push(entry);
      imageRecords.push({ ...entry, blob: image.blob });
      if ((index + 1) % PROGRESS_INTERVAL === 0 || index + 1 === imageRows.length) {
        postProgress('images-hash', index + 1, imageRows.length);
      }
    }

    writer.setMetadata('imageIndex', {
      formatVersion: 1,
      count: imageIndex.length,
      externalFile: 'image-index.json'
    });

    const sqliteBytes = writer.finalize();
    // Free the WASM database before creating the immutable Blob copy.
    writer.close();
    const databaseBlob = new Blob([sqliteBytes], { type: 'application/vnd.sqlite3' });
    const imageIndexBlob = new Blob([JSON.stringify({
      format: 'belyegtar-image-index',
      version: 1,
      images: imageIndex
    })], { type: 'application/json' });

    return {
      database: databaseBlob,
      imageIndex: imageIndexBlob,
      imageRecords,
      recordCount,
      imageCount: imageIndex.length,
      maxSeq,
      exportedAt: new Date().toISOString()
    };
  } catch (error) {
    writer.abort();
    throw error;
  } finally {
    try { transaction?.abort(); } catch {}
    try { sourceDb?.close(); } catch {}
  }
}

self.addEventListener('message', async (event) => {
  if (event.data?.type !== 'export') return;
  try {
    const result = await buildSnapshot();
    self.postMessage({ type: 'result', result });
  } catch (error) {
    self.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : 'A SQLite export sikertelen.'
    });
  }
});
