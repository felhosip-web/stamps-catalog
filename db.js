const DB_NAME = 'BelyegtarDB';
const DB_VERSION = 1;
const STAMPS_STORE = 'stamps';
const IMAGES_STORE = 'images';

const SETTINGS_KEY = 'belyegtar_settings_v1';
const META_KEY = 'belyegtar_meta_v1';

export const DEFAULT_TYPES = [
  'egyedi',
  'sorozat',
  'blokk',
  'kisív',
  'boríték-FDC',
  'egyéb'
];

export const DEFAULT_CONDITIONS = [
  'postatiszta',
  'pecsétes',
  'falcos',
  'hibás'
];

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/** @type {Promise<IDBDatabase> | null} */
let dbPromise = null;

/**
 * Opens (and initializes if needed) the IndexedDB database with two stores:
 * "stamps" and "images".
 * @returns {Promise<IDBDatabase>}
 */
export function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = /** @type {IDBOpenDBRequest} */ (event.target).result;

      if (!db.objectStoreNames.contains(STAMPS_STORE)) {
        const stamps = db.createObjectStore(STAMPS_STORE, { keyPath: 'id' });
        stamps.createIndex('sorozatNeve', 'sorozatNeve', { unique: false });
        stamps.createIndex('tipus', 'tipus', { unique: false });
        stamps.createIndex('allapot', 'allapot', { unique: false });
        stamps.createIndex('ev', 'ev', { unique: false });
        stamps.createIndex('modositva', 'modositva', { unique: false });
      }

      if (!db.objectStoreNames.contains(IMAGES_STORE)) {
        const images = db.createObjectStore(IMAGES_STORE, { keyPath: 'id' });
        images.createIndex('stampId', 'stampId', { unique: false });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };

    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error('Nem sikerült megnyitni az IndexedDB adatbázist.'));
    };
  });

  return dbPromise;
}

/**
 * Requests persistent storage from the browser on startup.
 */
export async function requestPersistentStorage() {
  const result = {
    supported: Boolean(navigator.storage && navigator.storage.persist),
    persisted: false,
    usage: 0,
    quota: 0
  };

  try {
    if (navigator.storage) {
      if (navigator.storage.persisted) {
        result.persisted = await navigator.storage.persisted();
      }
      if (!result.persisted && navigator.storage.persist) {
        result.persisted = await navigator.storage.persist();
      }
      if (navigator.storage.estimate) {
        const est = await navigator.storage.estimate();
        result.usage = est.usage || 0;
        result.quota = est.quota || 0;
      }
    }
  } catch {
    // Some browsers throw in restricted contexts; ignore silently
  }

  return result;
}

export function getSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        types: Array.isArray(parsed.types) && parsed.types.length > 0 ? parsed.types : [...DEFAULT_TYPES],
        conditions: Array.isArray(parsed.conditions) && parsed.conditions.length > 0 ? parsed.conditions : [...DEFAULT_CONDITIONS]
      };
    }
  } catch {
    // fallback to defaults
  }
  return {
    types: [...DEFAULT_TYPES],
    conditions: [...DEFAULT_CONDITIONS]
  };
}

export function saveSettings(settings) {
  const clean = {
    types: Array.isArray(settings.types) && settings.types.length > 0 ? settings.types : [...DEFAULT_TYPES],
    conditions: Array.isArray(settings.conditions) && settings.conditions.length > 0 ? settings.conditions : [...DEFAULT_CONDITIONS]
  };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(clean));
  return clean;
}

export function getMeta() {
  try {
    const raw = localStorage.getItem(META_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        maxSeq: Number(parsed.maxSeq) || 0,
        lastExportAt: parsed.lastExportAt ? Number(parsed.lastExportAt) : null,
        lastModifiedAt: parsed.lastModifiedAt ? Number(parsed.lastModifiedAt) : null,
        firstChangeSinceExportAt: parsed.firstChangeSinceExportAt ? Number(parsed.firstChangeSinceExportAt) : null,
        hasChangesSinceExport: Boolean(parsed.hasChangesSinceExport)
      };
    }
  } catch {
    // ignore
  }
  return {
    maxSeq: 0,
    lastExportAt: null,
    lastModifiedAt: null,
    firstChangeSinceExportAt: null,
    hasChangesSinceExport: false
  };
}

function saveMeta(meta) {
  localStorage.setItem(META_KEY, JSON.stringify(meta));
}

export function recordDataChange(maxSeqSeen = 0) {
  const meta = getMeta();
  const now = Date.now();
  meta.maxSeq = Math.max(meta.maxSeq, maxSeqSeen);
  meta.lastModifiedAt = now;
  if (!meta.hasChangesSinceExport) {
    meta.firstChangeSinceExportAt = now;
  }
  meta.hasChangesSinceExport = true;
  saveMeta(meta);
}

export function recordExportSuccess() {
  const meta = getMeta();
  meta.lastExportAt = Date.now();
  meta.hasChangesSinceExport = false;
  meta.firstChangeSinceExportAt = null;
  saveMeta(meta);
}

export function shouldShowBackupReminder(stampCount) {
  if (!stampCount || stampCount <= 0) return false;
  const meta = getMeta();
  if (!meta.hasChangesSinceExport) return false;

  const now = Date.now();
  if (meta.lastExportAt) {
    return (now - meta.lastExportAt) >= SEVEN_DAYS_MS;
  }
  if (meta.firstChangeSinceExportAt) {
    return (now - meta.firstChangeSinceExportAt) >= SEVEN_DAYS_MS;
  }
  return false;
}

export function parseIdSequence(id) {
  const match = /^B(\d+)$/i.exec(String(id || '').trim());
  return match ? parseInt(match[1], 10) : 0;
}

export function formatIdFromSequence(seq) {
  return `B${String(seq).padStart(4, '0')}`;
}

/**
 * Computes the next sequential ID preview (B0001, B0002, ...).
 */
export async function previewNextId() {
  const db = await openDB();
  const keys = await new Promise((resolve, reject) => {
    const tx = db.transaction([STAMPS_STORE], 'readonly');
    const req = tx.objectStore(STAMPS_STORE).getAllKeys();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });

  let maxNum = getMeta().maxSeq;
  for (const k of keys) {
    const n = parseIdSequence(k);
    if (n > maxNum) maxNum = n;
  }
  return formatIdFromSequence(maxNum + 1);
}

/**
 * Saves a stamp record and its front/back image Blobs inside ONE atomic IndexedDB transaction.
 * @param {Record<string, any>} stampData
 * @param {{ frontAction?: 'keep'|'set'|'delete', frontBlob?: Blob|null, backAction?: 'keep'|'set'|'delete', backBlob?: Blob|null }} imageChanges
 */
export async function saveStampWithImages(stampData, imageChanges = {}) {
  const db = await openDB();
  const isNew = !stampData.id;
  const nowIso = new Date().toISOString();

  return new Promise((resolve, reject) => {
    const tx = db.transaction([STAMPS_STORE, IMAGES_STORE], 'readwrite');
    const stampsStore = tx.objectStore(STAMPS_STORE);
    const imagesStore = tx.objectStore(IMAGES_STORE);

    let savedRecord = null;
    let usedSeq = 0;

    const persistRecordAndImages = (finalId, existingCreated) => {
      savedRecord = {
        id: finalId,
        ev: stampData.ev !== undefined && stampData.ev !== null ? String(stampData.ev).trim() : '',
        megnevezes: String(stampData.megnevezes || '').trim(),
        sorozatNeve: String(stampData.sorozatNeve || '').trim(),
        tipus: String(stampData.tipus || DEFAULT_TYPES[0]).trim(),
        allapot: String(stampData.allapot || DEFAULT_CONDITIONS[0]).trim(),
        db: Math.max(1, parseInt(stampData.db, 10) || 1),
        katalogusszam: String(stampData.katalogusszam || '').trim(),
        blokkSorszam: String(stampData.blokkSorszam || '').trim(),
        hely: String(stampData.hely || '').trim(),
        becsultErtek: stampData.becsultErtek === '' || stampData.becsultErtek === null || stampData.becsultErtek === undefined
          ? null
          : Number(stampData.becsultErtek),
        megjegyzes: String(stampData.megjegyzes || '').trim(),
        letrehozva: existingCreated || stampData.letrehozva || nowIso,
        modositva: nowIso
      };

      stampsStore.put(savedRecord);

      if (imageChanges.frontAction === 'set' && imageChanges.frontBlob) {
        imagesStore.put({
          id: `${finalId}_front`,
          stampId: finalId,
          side: 'front',
          blob: imageChanges.frontBlob,
          mimeType: imageChanges.frontBlob.type || 'image/jpeg',
          updatedAt: nowIso
        });
      } else if (imageChanges.frontAction === 'delete') {
        imagesStore.delete(`${finalId}_front`);
      }

      if (imageChanges.backAction === 'set' && imageChanges.backBlob) {
        imagesStore.put({
          id: `${finalId}_back`,
          stampId: finalId,
          side: 'back',
          blob: imageChanges.backBlob,
          mimeType: imageChanges.backBlob.type || 'image/jpeg',
          updatedAt: nowIso
        });
      } else if (imageChanges.backAction === 'delete') {
        imagesStore.delete(`${finalId}_back`);
      }
    };

    if (isNew) {
      const keysReq = stampsStore.getAllKeys();
      keysReq.onsuccess = () => {
        const keys = keysReq.result || [];
        let maxNum = getMeta().maxSeq;
        for (const k of keys) {
          const n = parseIdSequence(k);
          if (n > maxNum) maxNum = n;
        }
        usedSeq = maxNum + 1;
        const newId = formatIdFromSequence(usedSeq);
        persistRecordAndImages(newId, nowIso);
      };
      keysReq.onerror = () => {
        tx.abort();
      };
    } else {
      const existingReq = stampsStore.get(stampData.id);
      existingReq.onsuccess = () => {
        const existing = existingReq.result;
        usedSeq = Math.max(getMeta().maxSeq, parseIdSequence(stampData.id));
        persistRecordAndImages(stampData.id, existing ? existing.letrehozva : stampData.letrehozva);
      };
      existingReq.onerror = () => {
        tx.abort();
      };
    }

    tx.oncomplete = () => {
      recordDataChange(usedSeq);
      resolve(savedRecord);
    };
    tx.onerror = () => reject(tx.error || new Error('Sikertelen mentés az adatbázisba.'));
    tx.onabort = () => reject(tx.error || new Error('A mentési tranzakció megszakadt.'));
  });
}

/**
 * Deletes a stamp and all associated image Blobs in ONE atomic IndexedDB transaction.
 * @param {string} stampId
 */
export async function deleteStampWithImages(stampId) {
  const db = await openDB();

  return new Promise((resolve, reject) => {
    const tx = db.transaction([STAMPS_STORE, IMAGES_STORE], 'readwrite');
    const stampsStore = tx.objectStore(STAMPS_STORE);
    const imagesStore = tx.objectStore(IMAGES_STORE);

    stampsStore.delete(stampId);

    const imgIndex = imagesStore.index('stampId');
    const keysReq = imgIndex.getAllKeys(stampId);
    keysReq.onsuccess = () => {
      const keys = keysReq.result || [];
      for (const key of keys) {
        imagesStore.delete(key);
      }
    };

    tx.oncomplete = () => {
      recordDataChange(parseIdSequence(stampId));
      resolve();
    };
    tx.onerror = () => reject(tx.error || new Error('Sikertelen törlés.'));
    tx.onabort = () => reject(tx.error || new Error('A törlési tranzakció megszakadt.'));
  });
}

/**
 * Returns all stamp records.
 */
export async function getAllStamps() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STAMPS_STORE], 'readonly');
    const req = tx.objectStore(STAMPS_STORE).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Returns a single stamp by ID.
 */
export async function getStampById(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STAMPS_STORE], 'readonly');
    const req = tx.objectStore(STAMPS_STORE).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Returns front and back image records for a stampId.
 */
export async function getImagesForStamp(stampId) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([IMAGES_STORE], 'readonly');
    const idx = tx.objectStore(IMAGES_STORE).index('stampId');
    const req = idx.getAll(stampId);
    req.onsuccess = () => {
      const rows = req.result || [];
      const front = rows.find((r) => r.side === 'front' || r.id === `${stampId}_front`) || null;
      const back = rows.find((r) => r.side === 'back' || r.id === `${stampId}_back`) || null;
      resolve({ front, back });
    };
    req.onerror = () => reject(req.error);
  });
}

/**
 * Returns the front thumbnail Blob (or back if front doesn't exist) for lazy loading.
 */
export async function getThumbnailBlob(stampId) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([IMAGES_STORE], 'readonly');
    const store = tx.objectStore(IMAGES_STORE);
    const req = store.get(`${stampId}_front`);
    req.onsuccess = () => {
      if (req.result && req.result.blob) {
        resolve(req.result.blob);
        return;
      }
      const backReq = store.get(`${stampId}_back`);
      backReq.onsuccess = () => resolve(backReq.result ? backReq.result.blob : null);
      backReq.onerror = () => resolve(null);
    };
    req.onerror = () => reject(req.error);
  });
}

/**
 * Returns all stored image records (used during ZIP export).
 */
export async function getAllImages() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([IMAGES_STORE], 'readonly');
    const req = tx.objectStore(IMAGES_STORE).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Imports records and images in ONE atomic transaction.
 * @param {Array<{ record: Record<string, any>, frontBlob?: Blob|null, backBlob?: Blob|null }>} items
 * @param {{ replaceAll?: boolean }} options
 */
export async function importBatchInTransaction(items, options = {}) {
  const db = await openDB();
  const replaceAll = Boolean(options.replaceAll);

  return new Promise((resolve, reject) => {
    const tx = db.transaction([STAMPS_STORE, IMAGES_STORE], 'readwrite');
    const stampsStore = tx.objectStore(STAMPS_STORE);
    const imagesStore = tx.objectStore(IMAGES_STORE);

    if (replaceAll) {
      stampsStore.clear();
      imagesStore.clear();
    }

    const keysReq = stampsStore.getAllKeys();
    keysReq.onsuccess = () => {
      const existingKeys = replaceAll ? [] : (keysReq.result || []);
      let maxNum = replaceAll ? 0 : getMeta().maxSeq;
      for (const k of existingKeys) {
        const n = parseIdSequence(k);
        if (n > maxNum) maxNum = n;
      }
      for (const item of items) {
        if (item.record && item.record.id) {
          const n = parseIdSequence(item.record.id);
          if (n > maxNum) maxNum = n;
        }
      }

      const nowIso = new Date().toISOString();
      let importedCount = 0;
      let imageCount = 0;

      for (const item of items) {
        if (item.record) {
          let id = String(item.record.id || '').trim();
          if (!id) {
            maxNum += 1;
            id = formatIdFromSequence(maxNum);
          }

          const record = {
            id,
            ev: item.record.ev !== undefined && item.record.ev !== null ? String(item.record.ev).trim() : '',
            megnevezes: String(item.record.megnevezes || '').trim() || 'Névtelen bélyeg',
            sorozatNeve: String(item.record.sorozatNeve || '').trim(),
            tipus: String(item.record.tipus || DEFAULT_TYPES[0]).trim(),
            allapot: String(item.record.allapot || DEFAULT_CONDITIONS[0]).trim(),
            db: Math.max(1, parseInt(item.record.db, 10) || 1),
            katalogusszam: String(item.record.katalogusszam || '').trim(),
            blokkSorszam: String(item.record.blokkSorszam || '').trim(),
            hely: String(item.record.hely || '').trim(),
            becsultErtek: item.record.becsultErtek === '' || item.record.becsultErtek === null || item.record.becsultErtek === undefined || Number.isNaN(Number(item.record.becsultErtek))
              ? null
              : Number(item.record.becsultErtek),
            megjegyzes: String(item.record.megjegyzes || '').trim(),
            letrehozva: String(item.record.letrehozva || nowIso),
            modositva: String(item.record.modositva || nowIso)
          };

          stampsStore.put(record);
          importedCount += 1;

          if (item.frontBlob) {
            imagesStore.put({
              id: `${id}_front`,
              stampId: id,
              side: 'front',
              blob: item.frontBlob,
              mimeType: item.frontBlob.type || 'image/jpeg',
              updatedAt: nowIso
            });
            imageCount += 1;
          }
          if (item.backBlob) {
            imagesStore.put({
              id: `${id}_back`,
              stampId: id,
              side: 'back',
              blob: item.backBlob,
              mimeType: item.backBlob.type || 'image/jpeg',
              updatedAt: nowIso
            });
            imageCount += 1;
          }
        } else if (item.stampIdForImageOnly) {
          const id = item.stampIdForImageOnly;
          if (item.frontBlob) {
            imagesStore.put({
              id: `${id}_front`,
              stampId: id,
              side: 'front',
              blob: item.frontBlob,
              mimeType: item.frontBlob.type || 'image/jpeg',
              updatedAt: nowIso
            });
            imageCount += 1;
          }
          if (item.backBlob) {
            imagesStore.put({
              id: `${id}_back`,
              stampId: id,
              side: 'back',
              blob: item.backBlob,
              mimeType: item.backBlob.type || 'image/jpeg',
              updatedAt: nowIso
            });
            imageCount += 1;
          }
        }
      }

      tx.oncomplete = () => {
        if (replaceAll) {
          saveMeta({
            maxSeq: maxNum,
            lastExportAt: getMeta().lastExportAt,
            lastModifiedAt: Date.now(),
            firstChangeSinceExportAt: Date.now(),
            hasChangesSinceExport: true
          });
        } else {
          recordDataChange(maxNum);
        }
        resolve({ importedCount, imageCount });
      };
    };

    keysReq.onerror = () => tx.abort();
    tx.onerror = () => reject(tx.error || new Error('Sikertelen importálás.'));
    tx.onabort = () => reject(tx.error || new Error('Az importálási tranzakció megszakadt.'));
  });
}
