const DB_NAME = 'BelyegtarDB';
const DB_VERSION = 3;
const STAMPS_STORE = 'stamps';
const IMAGES_STORE = 'images';
const META_STORE = 'meta';
const META_SEQUENCE_KEY = 'sequence';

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

export const DEFAULT_REMINDER_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

/** @type {Promise<IDBDatabase> | null} */
let dbPromise = null;

/** @type {{ types: string[], conditions: string[], reminderDays: number } | null} */
let inMemorySettings = null;
/** @type {{ maxSeq: number, lastExportAt: number | null, lastModifiedAt: number | null, firstChangeSinceExportAt: number | null, hasChangesSinceExport: boolean } | null} */
let inMemoryMeta = null;

const storageDiagnostics = {
  metaWriteFailed: false,
  settingsWriteFailed: false,
  lastMetaError: /** @type {{ operation: string, key: string, errorName: string, timestamp: number } | null} */ (null),
  lastSettingsError: /** @type {{ operation: string, key: string, errorName: string, timestamp: number } | null} */ (null),
  lastReadError: /** @type {{ operation: string, key: string, errorName: string, timestamp: number } | null} */ (null)
};

function classifyStorageError(err) {
  if (!err) return 'StorageError';
  const name = typeof err.name === 'string' ? err.name : '';
  const code = typeof err.code === 'number' ? err.code : 0;
  if (
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    code === 22 ||
    code === 1014
  ) {
    return 'QuotaExceededError';
  }
  if (name === 'SecurityError' || code === 18) {
    return 'SecurityError';
  }
  return name || 'StorageError';
}

function safeLogStorageWarning(operation, key, errorName) {
  try {
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn(`[Bélyegtár][localStorage] ${operation} (${key}) sikertelen: ${errorName}`);
    }
  } catch {
    // Diagnostics must never throw even if console is restricted
  }
}

function recordStorageFailure(kind, operation, key, err) {
  const errorName = classifyStorageError(err);
  const entry = {
    operation: String(operation || 'unknown'),
    key: String(key || ''),
    errorName,
    timestamp: Date.now()
  };

  if (kind === 'read') {
    storageDiagnostics.lastReadError = entry;
  } else if (key === SETTINGS_KEY) {
    storageDiagnostics.settingsWriteFailed = true;
    storageDiagnostics.lastSettingsError = entry;
  } else {
    storageDiagnostics.metaWriteFailed = true;
    storageDiagnostics.lastMetaError = entry;
  }

  safeLogStorageWarning(entry.operation, entry.key, errorName);
  return errorName;
}

function getStorageHandle() {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
      return { storage: globalThis.localStorage, error: null };
    }
    return { storage: null, error: new Error('localStorage unavailable') };
  } catch (err) {
    return { storage: null, error: err };
  }
}

function safeLocalStorageGet(key, operation) {
  const { storage, error } = getStorageHandle();
  if (!storage) {
    const errorName = recordStorageFailure('read', operation, key, error);
    return { ok: false, value: null, errorName };
  }
  try {
    const value = storage.getItem(key);
    return { ok: true, value, errorName: null };
  } catch (err) {
    const errorName = recordStorageFailure('read', operation, key, err);
    return { ok: false, value: null, errorName };
  }
}

function safeLocalStorageSet(key, serializedValue, operation) {
  const { storage, error } = getStorageHandle();
  if (!storage) {
    const errorName = recordStorageFailure('write', operation, key, error);
    return { ok: false, errorName };
  }
  try {
    storage.setItem(key, serializedValue);
    if (key === SETTINGS_KEY) {
      storageDiagnostics.settingsWriteFailed = false;
      storageDiagnostics.lastSettingsError = null;
    } else if (key === META_KEY) {
      storageDiagnostics.metaWriteFailed = false;
      storageDiagnostics.lastMetaError = null;
    }
    return { ok: true, errorName: null };
  } catch (err) {
    const errorName = recordStorageFailure('write', operation, key, err);
    return { ok: false, errorName };
  }
}

export function getStorageDiagnostics() {
  return {
    metaWriteFailed: storageDiagnostics.metaWriteFailed,
    settingsWriteFailed: storageDiagnostics.settingsWriteFailed,
    hasError: storageDiagnostics.metaWriteFailed || storageDiagnostics.settingsWriteFailed,
    lastMetaError: storageDiagnostics.lastMetaError ? { ...storageDiagnostics.lastMetaError } : null,
    lastSettingsError: storageDiagnostics.lastSettingsError ? { ...storageDiagnostics.lastSettingsError } : null,
    lastReadError: storageDiagnostics.lastReadError ? { ...storageDiagnostics.lastReadError } : null
  };
}

export function resetStorageDiagnosticsForTests() {
  inMemorySettings = null;
  inMemoryMeta = null;
  storageDiagnostics.metaWriteFailed = false;
  storageDiagnostics.settingsWriteFailed = false;
  storageDiagnostics.lastMetaError = null;
  storageDiagnostics.lastSettingsError = null;
  storageDiagnostics.lastReadError = null;
}

export function generateUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Closes any cached IndexedDB connection cleanly (useful for tests/teardown).
 */
export async function closeDB() {
  if (!dbPromise) return;
  const pending = dbPromise;
  dbPromise = null;
  try {
    const db = await pending;
    db.close();
  } catch {
    // Ignore errors from rejected open requests
  }
}

/**
 * Opens (and upgrades if needed) the IndexedDB database with three stores:
 * "stamps", "images", and "meta".
 * Version 2 migrates all records to include a "uuid" field and re-links images via "stampUuid".
 * Version 3 creates the persistent "meta" store holding the monotonic "maxSeq" watermark.
 * @returns {Promise<IDBDatabase>}
 */
export function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onblocked = () => {
      safeLogStorageWarning('openDB:blocked', DB_NAME, 'VersionChangeBlocked');
    };

    request.onupgradeneeded = (event) => {
      const req = /** @type {IDBOpenDBRequest} */ (event.target);
      const db = req.result;
      const tx = req.transaction;
      if (!tx) return;

      const abortUpgrade = () => {
        try {
          tx.abort();
        } catch {
          // Upgrade transaction may already be aborting
        }
      };

      let stampsStore;
      if (!db.objectStoreNames.contains(STAMPS_STORE)) {
        stampsStore = db.createObjectStore(STAMPS_STORE, { keyPath: 'id' });
        stampsStore.createIndex('sorozatNeve', 'sorozatNeve', { unique: false });
        stampsStore.createIndex('tipus', 'tipus', { unique: false });
        stampsStore.createIndex('allapot', 'allapot', { unique: false });
        stampsStore.createIndex('ev', 'ev', { unique: false });
        stampsStore.createIndex('modositva', 'modositva', { unique: false });
        stampsStore.createIndex('uuid', 'uuid', { unique: true });
      } else {
        stampsStore = tx.objectStore(STAMPS_STORE);
        if (!stampsStore.indexNames.contains('uuid')) {
          stampsStore.createIndex('uuid', 'uuid', { unique: true });
        }
      }

      let imagesStore;
      if (!db.objectStoreNames.contains(IMAGES_STORE)) {
        imagesStore = db.createObjectStore(IMAGES_STORE, { keyPath: 'id' });
        imagesStore.createIndex('stampId', 'stampId', { unique: false });
        imagesStore.createIndex('stampUuid', 'stampUuid', { unique: false });
      } else {
        imagesStore = tx.objectStore(IMAGES_STORE);
        if (!imagesStore.indexNames.contains('stampUuid')) {
          imagesStore.createIndex('stampUuid', 'stampUuid', { unique: false });
        }
      }

      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: 'key' });
      }
      const metaStore = tx.objectStore(META_STORE);

      const seedOrRaiseSequenceWatermark = (stampsList) => {
        let computedMax = 0;
        for (const stamp of stampsList || []) {
          const seq = parseIdSequence(stamp && stamp.id);
          if (seq > computedMax) computedMax = seq;
        }

        const metaGetReq = metaStore.get(META_SEQUENCE_KEY);
        metaGetReq.onsuccess = () => {
          const existing = metaGetReq.result;
          const existingSeq = existing ? normalizeSequenceWatermark(existing.maxSeq) : 0;
          const finalSeq = Math.max(existingSeq, computedMax);
          const putReq = metaStore.put({
            key: META_SEQUENCE_KEY,
            maxSeq: finalSeq,
            updatedAt: new Date().toISOString()
          });
          putReq.onerror = abortUpgrade;
        };
        metaGetReq.onerror = abortUpgrade;
      };

      if (event.oldVersion === 0) {
        const initPutReq = metaStore.put({
          key: META_SEQUENCE_KEY,
          maxSeq: 0,
          updatedAt: new Date().toISOString()
        });
        initPutReq.onerror = abortUpgrade;
        return;
      }

      // Migrate v1 -> v3 (UUIDs + sequence watermark) or v2 -> v3 (sequence watermark)
      if (event.oldVersion > 0 && event.oldVersion < 3) {
        const stampsReq = stampsStore.getAll();
        stampsReq.onsuccess = () => {
          const existingStamps = stampsReq.result || [];

          if (event.oldVersion < 2) {
            /** @type {Map<string, string>} */
            const idToUuid = new Map();

            for (const stamp of existingStamps) {
              const uuid = stamp.uuid && String(stamp.uuid).trim() ? String(stamp.uuid).trim() : generateUuid();
              idToUuid.set(stamp.id, uuid);
              if (stamp.uuid !== uuid) {
                stampsStore.put({ ...stamp, uuid });
              }
            }

            const imagesReq = imagesStore.getAll();
            imagesReq.onsuccess = () => {
              const existingImages = imagesReq.result || [];
              for (const img of existingImages) {
                const targetUuid =
                  (img.stampId && idToUuid.get(img.stampId)) ||
                  (img.stampUuid && String(img.stampUuid).trim()) ||
                  null;
                if (!targetUuid) continue;

                const side = img.side || (String(img.id).endsWith('_back') ? 'back' : 'front');
                const newId = `${targetUuid}_${side}`;

                if (img.id !== newId) {
                  imagesStore.delete(img.id);
                }
                imagesStore.put({
                  ...img,
                  id: newId,
                  stampUuid: targetUuid,
                  side
                });
              }
              seedOrRaiseSequenceWatermark(existingStamps);
            };
            imagesReq.onerror = abortUpgrade;
          } else {
            seedOrRaiseSequenceWatermark(existingStamps);
          }
        };
        stampsReq.onerror = abortUpgrade;
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        try {
          db.close();
        } catch {
          // Ignore if already closed
        }
        dbPromise = null;
      };
      if ('onclose' in db) {
        db.onclose = () => {
          dbPromise = null;
        };
      }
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

function normalizeReminderDays(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_REMINDER_DAYS;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return DEFAULT_REMINDER_DAYS;
  return Math.floor(num);
}

function createDefaultSettings() {
  return {
    types: [...DEFAULT_TYPES],
    conditions: [...DEFAULT_CONDITIONS],
    reminderDays: DEFAULT_REMINDER_DAYS
  };
}

function cloneSettings(settings) {
  return {
    types: [...settings.types],
    conditions: [...settings.conditions],
    reminderDays: settings.reminderDays
  };
}

function normalizeSettings(parsed) {
  if (!parsed || typeof parsed !== 'object') return createDefaultSettings();
  return {
    types: Array.isArray(parsed.types) && parsed.types.length > 0 ? [...parsed.types] : [...DEFAULT_TYPES],
    conditions: Array.isArray(parsed.conditions) && parsed.conditions.length > 0 ? [...parsed.conditions] : [...DEFAULT_CONDITIONS],
    reminderDays: normalizeReminderDays(parsed.reminderDays)
  };
}

export function getSettings() {
  if (storageDiagnostics.settingsWriteFailed && inMemorySettings) {
    return cloneSettings(inMemorySettings);
  }

  const readRes = safeLocalStorageGet(SETTINGS_KEY, 'getSettings');
  if (!readRes.ok) {
    return inMemorySettings ? cloneSettings(inMemorySettings) : createDefaultSettings();
  }

  if (readRes.value) {
    try {
      const parsed = JSON.parse(readRes.value);
      const normalized = normalizeSettings(parsed);
      inMemorySettings = cloneSettings(normalized);
      return normalized;
    } catch (err) {
      recordStorageFailure('read', 'getSettings:parse', SETTINGS_KEY, err);
    }
  } else {
    inMemorySettings = null;
  }

  return createDefaultSettings();
}

export function saveSettings(settings) {
  const clean = normalizeSettings(settings);
  inMemorySettings = cloneSettings(clean);
  safeLocalStorageSet(SETTINGS_KEY, JSON.stringify(clean), 'saveSettings');
  return clean;
}

function createDefaultMeta() {
  return {
    maxSeq: 0,
    lastExportAt: null,
    lastModifiedAt: null,
    firstChangeSinceExportAt: null,
    hasChangesSinceExport: false
  };
}

function normalizeMeta(parsed) {
  if (!parsed || typeof parsed !== 'object') return createDefaultMeta();
  return {
    maxSeq: Number(parsed.maxSeq) || 0,
    lastExportAt: parsed.lastExportAt ? Number(parsed.lastExportAt) : null,
    lastModifiedAt: parsed.lastModifiedAt ? Number(parsed.lastModifiedAt) : null,
    firstChangeSinceExportAt: parsed.firstChangeSinceExportAt ? Number(parsed.firstChangeSinceExportAt) : null,
    hasChangesSinceExport: Boolean(parsed.hasChangesSinceExport)
  };
}

export function getMeta() {
  if (storageDiagnostics.metaWriteFailed && inMemoryMeta) {
    return { ...inMemoryMeta };
  }

  const readRes = safeLocalStorageGet(META_KEY, 'getMeta');
  if (!readRes.ok) {
    return inMemoryMeta ? { ...inMemoryMeta } : createDefaultMeta();
  }

  if (readRes.value) {
    try {
      const parsed = JSON.parse(readRes.value);
      const normalized = normalizeMeta(parsed);
      inMemoryMeta = { ...normalized };
      return normalized;
    } catch (err) {
      recordStorageFailure('read', 'getMeta:parse', META_KEY, err);
    }
  } else {
    inMemoryMeta = null;
  }

  return createDefaultMeta();
}

function saveMeta(meta, operation = 'saveMeta') {
  const normalized = normalizeMeta(meta);
  inMemoryMeta = { ...normalized };
  const writeRes = safeLocalStorageSet(META_KEY, JSON.stringify(normalized), operation);
  return {
    ok: writeRes.ok,
    meta: { ...normalized },
    errorName: writeRes.errorName
  };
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
  return saveMeta(meta, 'recordDataChange');
}

export function recordExportSuccess() {
  const meta = getMeta();
  meta.lastExportAt = Date.now();
  meta.hasChangesSinceExport = false;
  meta.firstChangeSinceExportAt = null;
  return saveMeta(meta, 'recordExportSuccess');
}

export function shouldShowBackupReminder(stampCount) {
  if (!stampCount || stampCount <= 0) return false;
  const { reminderDays } = getSettings();
  if (!reminderDays || reminderDays <= 0) return false;

  const meta = getMeta();
  if (!meta.hasChangesSinceExport) return false;

  const thresholdMs = reminderDays * DAY_MS;
  const now = Date.now();
  if (meta.lastExportAt) {
    return (now - meta.lastExportAt) >= thresholdMs;
  }
  if (meta.firstChangeSinceExportAt) {
    return (now - meta.firstChangeSinceExportAt) >= thresholdMs;
  }
  return false;
}

export const MAX_SAFE_SEQUENCE = Number.MAX_SAFE_INTEGER;
export const STAMP_ID_PATTERN = /^B\d+$/;

function normalizeSequenceWatermark(value) {
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 0) return 0;
  return num;
}

function nextSafeSequence(currentMaxSeq) {
  const safeCurrent = normalizeSequenceWatermark(currentMaxSeq);
  if (safeCurrent >= MAX_SAFE_SEQUENCE) {
    throw new Error(
      `Elérte a maximálisan kiosztható biztonságos sorszámhatárt (${MAX_SAFE_SEQUENCE}).`
    );
  }
  return safeCurrent + 1;
}

export function isValidStampId(id) {
  const trimmed = String(id || '').trim();
  if (!STAMP_ID_PATTERN.test(trimmed)) return false;
  const digits = trimmed.slice(1).replace(/^0+/, '') || '0';
  if (digits.length > 16) return false;
  const num = Number(digits);
  return Number.isSafeInteger(num) && num >= 0;
}

export function parseIdSequence(id) {
  const match = /^B(\d+)$/i.exec(String(id || '').trim());
  if (!match) return 0;
  const digits = match[1].replace(/^0+/, '') || '0';
  if (digits.length > 16) return 0;
  const num = Number(digits);
  if (!Number.isSafeInteger(num) || num < 0) return 0;
  return num;
}

export function formatIdFromSequence(seq) {
  const safeSeq = normalizeSequenceWatermark(seq);
  if (!Number.isSafeInteger(safeSeq) || safeSeq <= 0) {
    throw new Error(`Érvénytelen vagy biztonságos határon kívüli sorszám: ${seq}`);
  }
  return `B${String(safeSeq).padStart(4, '0')}`;
}

/**
 * Returns the persistent maxSeq watermark stored in IndexedDB (not localStorage).
 * @returns {Promise<number>}
 */
export async function getSequenceWatermark() {
  const db = await openDB();
  if (!db.objectStoreNames.contains(META_STORE)) return 0;
  return new Promise((resolve, reject) => {
    const tx = db.transaction([META_STORE], 'readonly');
    const req = tx.objectStore(META_STORE).get(META_SEQUENCE_KEY);
    req.onsuccess = () => {
      const rec = req.result;
      resolve(rec ? normalizeSequenceWatermark(rec.maxSeq) : 0);
    };
    req.onerror = () => reject(req.error || new Error('Nem sikerült beolvasni a sorszám-vízjelet.'));
  });
}

/**
 * Computes the next sequential ID preview (B0001, B0002, ...) strictly from IndexedDB.
 */
export async function previewNextId() {
  const db = await openDB();
  const hasMetaStore = db.objectStoreNames.contains(META_STORE);
  const storeNames = hasMetaStore ? [STAMPS_STORE, META_STORE] : [STAMPS_STORE];

  const { keys, metaSeq } = await new Promise((resolve, reject) => {
    const tx = db.transaction(storeNames, 'readonly');
    const stampsReq = tx.objectStore(STAMPS_STORE).getAllKeys();
    const metaReq = hasMetaStore ? tx.objectStore(META_STORE).get(META_SEQUENCE_KEY) : null;

    let keysResult = null;
    let metaResult = 0;
    let keysDone = false;
    let metaDone = !metaReq;

    const finishIfReady = () => {
      if (keysDone && metaDone) {
        resolve({ keys: keysResult || [], metaSeq: metaResult });
      }
    };

    stampsReq.onsuccess = () => {
      keysResult = stampsReq.result || [];
      keysDone = true;
      finishIfReady();
    };
    stampsReq.onerror = () => reject(stampsReq.error || new Error('Nem sikerült lekérni az azonosítókat.'));

    if (metaReq) {
      metaReq.onsuccess = () => {
        const rec = metaReq.result;
        metaResult = rec ? normalizeSequenceWatermark(rec.maxSeq) : 0;
        metaDone = true;
        finishIfReady();
      };
      metaReq.onerror = () => reject(metaReq.error || new Error('Nem sikerült lekérni a sorszám-vízjelet.'));
    }

    tx.onerror = () => reject(tx.error || new Error('Nem sikerült előkészíteni a következő azonosítót.'));
    tx.onabort = () => reject(tx.error || new Error('Az azonosító-lekérdezés megszakadt.'));
  });

  let maxNum = metaSeq;
  for (const k of keys) {
    const n = parseIdSequence(k);
    if (n > maxNum) maxNum = n;
  }
  return formatIdFromSequence(nextSafeSequence(maxNum));
}

/**
 * Saves a stamp record, allocates monotonic sequence watermark if new, and stores
 * front/back image Blobs inside ONE atomic IndexedDB readwrite transaction.
 * @param {Record<string, any>} stampData
 * @param {{ frontAction?: 'keep'|'set'|'delete', frontBlob?: Blob|null, backAction?: 'keep'|'set'|'delete', backBlob?: Blob|null }} imageChanges
 */
export async function saveStampWithImages(stampData, imageChanges = {}) {
  const db = await openDB();
  const isNew = !stampData.id;
  const nowIso = new Date().toISOString();
  const hasMetaStore = db.objectStoreNames.contains(META_STORE);

  return new Promise((resolve, reject) => {
    const storeNames = hasMetaStore
      ? [STAMPS_STORE, IMAGES_STORE, META_STORE]
      : [STAMPS_STORE, IMAGES_STORE];
    const tx = db.transaction(storeNames, 'readwrite');
    const stampsStore = tx.objectStore(STAMPS_STORE);
    const imagesStore = tx.objectStore(IMAGES_STORE);
    const metaStore = hasMetaStore ? tx.objectStore(META_STORE) : null;

    let savedRecord = null;
    let usedSeq = 0;
    /** @type {Error | null} */
    let customAbortError = null;
    const abortWith = (err) => {
      customAbortError = err instanceof Error ? err : new Error(String(err));
      try {
        tx.abort();
      } catch {
        // Transaction may already be aborting
      }
    };

    const persistRecordAndImages = (finalId, finalUuid, existingCreated) => {
      savedRecord = {
        id: finalId,
        uuid: finalUuid,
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
          id: `${finalUuid}_front`,
          stampUuid: finalUuid,
          stampId: finalId,
          side: 'front',
          blob: imageChanges.frontBlob,
          mimeType: imageChanges.frontBlob.type || 'image/jpeg',
          updatedAt: nowIso
        });
      } else if (imageChanges.frontAction === 'delete') {
        imagesStore.delete(`${finalUuid}_front`);
      }

      if (imageChanges.backAction === 'set' && imageChanges.backBlob) {
        imagesStore.put({
          id: `${finalUuid}_back`,
          stampUuid: finalUuid,
          stampId: finalId,
          side: 'back',
          blob: imageChanges.backBlob,
          mimeType: imageChanges.backBlob.type || 'image/jpeg',
          updatedAt: nowIso
        });
      } else if (imageChanges.backAction === 'delete') {
        imagesStore.delete(`${finalUuid}_back`);
      }
    };

    const metaReq = metaStore ? metaStore.get(META_SEQUENCE_KEY) : null;
    let metaExistingRec = null;
    let metaSeq = 0;
    let metaReady = !metaReq;

    if (isNew) {
      const keysReq = stampsStore.getAllKeys();
      let keys = null;
      let keysReady = false;

      const tryCommitNew = () => {
        if (!keysReady || !metaReady) return;
        try {
          const existingKeys = new Set(keys || []);
          let maxNum = metaSeq;
          for (const k of existingKeys) {
            const n = parseIdSequence(k);
            if (n > maxNum) maxNum = n;
          }
          let newId = '';
          do {
            maxNum = nextSafeSequence(maxNum);
            newId = formatIdFromSequence(maxNum);
          } while (existingKeys.has(newId));

          usedSeq = maxNum;
          if (metaStore) {
            metaStore.put({
              key: META_SEQUENCE_KEY,
              maxSeq: usedSeq,
              updatedAt: nowIso
            });
          }

          const newUuid = stampData.uuid ? String(stampData.uuid).trim() : generateUuid();
          persistRecordAndImages(newId, newUuid, nowIso);
        } catch (err) {
          abortWith(err);
        }
      };

      keysReq.onsuccess = () => {
        keys = keysReq.result || [];
        keysReady = true;
        tryCommitNew();
      };
      keysReq.onerror = () => abortWith(keysReq.error || new Error('Nem sikerült lekérni a bélyegkulcsokat.'));

      if (metaReq) {
        metaReq.onsuccess = () => {
          metaExistingRec = metaReq.result || null;
          metaSeq = metaExistingRec ? normalizeSequenceWatermark(metaExistingRec.maxSeq) : 0;
          metaReady = true;
          tryCommitNew();
        };
        metaReq.onerror = () => abortWith(metaReq.error || new Error('Nem sikerült olvasni a sorszám-vízjelet.'));
      }
    } else {
      const existingReq = stampsStore.get(stampData.id);
      let existing = undefined;
      let existingReady = false;

      const tryCommitUpdate = () => {
        if (!existingReady || !metaReady) return;
        try {
          usedSeq = Math.max(metaSeq, parseIdSequence(stampData.id));
          if (metaStore && (!metaExistingRec || metaSeq < usedSeq)) {
            metaStore.put({
              key: META_SEQUENCE_KEY,
              maxSeq: usedSeq,
              updatedAt: nowIso
            });
          }
          const finalUuid =
            (existing && existing.uuid) ||
            (stampData.uuid && String(stampData.uuid).trim()) ||
            generateUuid();
          persistRecordAndImages(stampData.id, finalUuid, existing ? existing.letrehozva : stampData.letrehozva);
        } catch (err) {
          abortWith(err);
        }
      };

      existingReq.onsuccess = () => {
        existing = existingReq.result;
        existingReady = true;
        tryCommitUpdate();
      };
      existingReq.onerror = () => abortWith(existingReq.error || new Error('Nem sikerült lekérni a bélyegrekordot.'));

      if (metaReq) {
        metaReq.onsuccess = () => {
          metaExistingRec = metaReq.result || null;
          metaSeq = metaExistingRec ? normalizeSequenceWatermark(metaExistingRec.maxSeq) : 0;
          metaReady = true;
          tryCommitUpdate();
        };
        metaReq.onerror = () => abortWith(metaReq.error || new Error('Nem sikerült olvasni a sorszám-vízjelet.'));
      }
    }

    tx.oncomplete = () => {
      try {
        recordDataChange(usedSeq);
      } catch (metaErr) {
        recordStorageFailure('write', 'saveStampWithImages:oncomplete', META_KEY, metaErr);
      }
      resolve(savedRecord);
    };
    tx.onerror = () => reject(customAbortError || tx.error || new Error('Sikertelen mentés az adatbázisba.'));
    tx.onabort = () => reject(customAbortError || tx.error || new Error('A mentési tranzakció megszakadt.'));
  });
}

/**
 * Deletes a stamp and all associated image Blobs in ONE atomic IndexedDB transaction.
 * Never lowers the persistent maxSeq watermark.
 * @param {string} stampId
 * @param {string | null} [stampUuid]
 */
export async function deleteStampWithImages(stampId, stampUuid = null) {
  const db = await openDB();
  const hasMetaStore = db.objectStoreNames.contains(META_STORE);

  return new Promise((resolve, reject) => {
    const storeNames = hasMetaStore
      ? [STAMPS_STORE, IMAGES_STORE, META_STORE]
      : [STAMPS_STORE, IMAGES_STORE];
    const tx = db.transaction(storeNames, 'readwrite');
    const stampsStore = tx.objectStore(STAMPS_STORE);
    const imagesStore = tx.objectStore(IMAGES_STORE);
    const metaStore = hasMetaStore ? tx.objectStore(META_STORE) : null;

    let preservedMaxSeq = parseIdSequence(stampId);

    if (metaStore) {
      const metaReq = metaStore.get(META_SEQUENCE_KEY);
      metaReq.onsuccess = () => {
        const rec = metaReq.result;
        const currentSeq = rec ? normalizeSequenceWatermark(rec.maxSeq) : 0;
        preservedMaxSeq = Math.max(currentSeq, parseIdSequence(stampId));
        if (!rec || currentSeq < preservedMaxSeq) {
          metaStore.put({
            key: META_SEQUENCE_KEY,
            maxSeq: preservedMaxSeq,
            updatedAt: new Date().toISOString()
          });
        }
      };
      metaReq.onerror = () => {
        try {
          tx.abort();
        } catch {
          // Ignore
        }
      };
    }

    const performDelete = (resolvedUuid) => {
      stampsStore.delete(stampId);

      if (resolvedUuid && imagesStore.indexNames.contains('stampUuid')) {
        const uuidIndex = imagesStore.index('stampUuid');
        const uuidKeysReq = uuidIndex.getAllKeys(resolvedUuid);
        uuidKeysReq.onsuccess = () => {
          for (const key of uuidKeysReq.result || []) {
            imagesStore.delete(key);
          }
        };
      }

      if (imagesStore.indexNames.contains('stampId')) {
        const idIndex = imagesStore.index('stampId');
        const idKeysReq = idIndex.getAllKeys(stampId);
        idKeysReq.onsuccess = () => {
          for (const key of idKeysReq.result || []) {
            imagesStore.delete(key);
          }
        };
      }
    };

    if (stampUuid) {
      performDelete(stampUuid);
    } else {
      const getReq = stampsStore.get(stampId);
      getReq.onsuccess = () => {
        const rec = getReq.result;
        performDelete(rec ? rec.uuid : null);
      };
    }

    tx.oncomplete = () => {
      try {
        recordDataChange(preservedMaxSeq);
      } catch (metaErr) {
        recordStorageFailure('write', 'deleteStampWithImages:oncomplete', META_KEY, metaErr);
      }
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
 * Returns front and back image records for a stampUuid (with stampId fallback).
 * @param {string} stampUuid
 * @param {string | null} [stampId]
 */
export async function getImagesForStamp(stampUuid, stampId = null) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([IMAGES_STORE], 'readonly');
    const store = tx.objectStore(IMAGES_STORE);

    const resolveFromRows = (rows) => {
      const front =
        rows.find((r) => r.side === 'front' || r.id === `${stampUuid}_front` || (stampId && r.id === `${stampId}_front`)) ||
        null;
      const back =
        rows.find((r) => r.side === 'back' || r.id === `${stampUuid}_back` || (stampId && r.id === `${stampId}_back`)) ||
        null;
      resolve({ front, back });
    };

    if (stampUuid && store.indexNames.contains('stampUuid')) {
      const req = store.index('stampUuid').getAll(stampUuid);
      req.onsuccess = () => {
        const rows = req.result || [];
        if (rows.length > 0 || !stampId || !store.indexNames.contains('stampId')) {
          resolveFromRows(rows);
          return;
        }
        const fallbackReq = store.index('stampId').getAll(stampId);
        fallbackReq.onsuccess = () => resolveFromRows(fallbackReq.result || []);
        fallbackReq.onerror = () => resolveFromRows([]);
      };
      req.onerror = () => reject(req.error);
    } else if (stampId && store.indexNames.contains('stampId')) {
      const req = store.index('stampId').getAll(stampId);
      req.onsuccess = () => resolveFromRows(req.result || []);
      req.onerror = () => reject(req.error);
    } else {
      resolve({ front: null, back: null });
    }
  });
}

/**
 * Returns the front thumbnail Blob (or back if front doesn't exist) for lazy loading.
 * Safely falls back to stampId only when the image does not belong to a different stamp.
 * @param {string} stampUuid
 * @param {string | null} [stampId]
 */
export async function getThumbnailBlob(stampUuid, stampId = null) {
  if (!stampUuid && !stampId) return null;
  const db = await openDB();

  const pickPreferredBlob = (rows) => {
    if (!rows || rows.length === 0) return null;
    const front = rows.find((r) => r && r.blob && (r.side === 'front' || String(r.id).endsWith('_front')));
    if (front && front.blob) return front.blob;
    const back = rows.find((r) => r && r.blob && (r.side === 'back' || String(r.id).endsWith('_back')));
    if (back && back.blob) return back.blob;
    const anyRow = rows.find((r) => r && r.blob);
    return anyRow ? anyRow.blob : null;
  };

  return new Promise((resolve, reject) => {
    const storeNames = db.objectStoreNames.contains(STAMPS_STORE)
      ? [IMAGES_STORE, STAMPS_STORE]
      : [IMAGES_STORE];
    const tx = db.transaction(storeNames, 'readonly');
    const imagesStore = tx.objectStore(IMAGES_STORE);
    const stampsStore = storeNames.includes(STAMPS_STORE) ? tx.objectStore(STAMPS_STORE) : null;

    const runStampIdLookup = (targetStampId) => {
      if (!targetStampId || !imagesStore.indexNames.contains('stampId')) {
        resolve(null);
        return;
      }

      const idReq = imagesStore.index('stampId').getAll(targetStampId);
      idReq.onsuccess = () => {
        const candidates = (idReq.result || []).filter((r) => r && r.blob);
        if (candidates.length === 0) {
          resolve(null);
          return;
        }

        if (!stampsStore || !stampsStore.indexNames.contains('uuid')) {
          resolve(pickPreferredBlob(candidates));
          return;
        }

        // Filter out any candidate whose stampUuid actively belongs to a DIFFERENT stamp
        const validCandidates = [];
        let pending = candidates.length;

        const finishCandidateCheck = () => {
          pending -= 1;
          if (pending === 0) {
            resolve(pickPreferredBlob(validCandidates));
          }
        };

        for (const row of candidates) {
          if (!row.stampUuid || (stampUuid && row.stampUuid === stampUuid)) {
            validCandidates.push(row);
            finishCandidateCheck();
            continue;
          }

          const ownerReq = stampsStore.index('uuid').get(row.stampUuid);
          ownerReq.onsuccess = () => {
            const owner = ownerReq.result;
            if (!owner || owner.id === targetStampId) {
              validCandidates.push(row);
            }
            finishCandidateCheck();
          };
          ownerReq.onerror = () => finishCandidateCheck();
        }
      };
      idReq.onerror = () => resolve(null);
    };

    const tryStampIdFallback = () => {
      if (stampId) {
        runStampIdLookup(stampId);
        return;
      }
      if (stampUuid && stampsStore && stampsStore.indexNames.contains('uuid')) {
        const stampReq = stampsStore.index('uuid').get(stampUuid);
        stampReq.onsuccess = () => {
          const foundStamp = stampReq.result;
          runStampIdLookup(foundStamp && foundStamp.id ? foundStamp.id : null);
        };
        stampReq.onerror = () => resolve(null);
        return;
      }
      resolve(null);
    };

    const tryUuidIndexOrFallback = () => {
      if (stampUuid && imagesStore.indexNames.contains('stampUuid')) {
        const idxReq = imagesStore.index('stampUuid').getAll(stampUuid);
        idxReq.onsuccess = () => {
          const blob = pickPreferredBlob(idxReq.result || []);
          if (blob) {
            resolve(blob);
            return;
          }
          tryStampIdFallback();
        };
        idxReq.onerror = () => tryStampIdFallback();
      } else {
        tryStampIdFallback();
      }
    };

    if (!stampUuid) {
      tryStampIdFallback();
      return;
    }

    const req = imagesStore.get(`${stampUuid}_front`);
    req.onsuccess = () => {
      if (req.result && req.result.blob) {
        resolve(req.result.blob);
        return;
      }
      const backReq = imagesStore.get(`${stampUuid}_back`);
      backReq.onsuccess = () => {
        if (backReq.result && backReq.result.blob) {
          resolve(backReq.result.blob);
          return;
        }
        tryUuidIndexOrFallback();
      };
      backReq.onerror = () => tryUuidIndexOrFallback();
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
 * Imports records and images in ONE atomic transaction while preserving and
 * monotonically advancing the persistent maxSeq watermark in IndexedDB.
 * Preserves existing stable UUIDs on displayed ID matches, keeps byUuid/byId
 * strictly synchronized, handles front/back images independently, and aborts
 * cleanly on conflicting cross-record identifiers.
 * @param {Array<{ record?: Record<string, any>, imageKey?: string, frontBlob?: Blob|null, backBlob?: Blob|null }>} items
 * @param {{ replaceAll?: boolean }} options
 */
export async function importBatchInTransaction(items, options = {}) {
  const db = await openDB();
  const replaceAll = Boolean(options.replaceAll);
  const hasMetaStore = db.objectStoreNames.contains(META_STORE);

  return new Promise((resolve, reject) => {
    const storeNames = hasMetaStore
      ? [STAMPS_STORE, IMAGES_STORE, META_STORE]
      : [STAMPS_STORE, IMAGES_STORE];
    const tx = db.transaction(storeNames, 'readwrite');
    const stampsStore = tx.objectStore(STAMPS_STORE);
    const imagesStore = tx.objectStore(IMAGES_STORE);
    const metaStore = hasMetaStore ? tx.objectStore(META_STORE) : null;

    /** @type {Error | null} */
    let customAbortError = null;
    const abortWith = (err) => {
      customAbortError = err instanceof Error ? err : new Error(String(err));
      try {
        tx.abort();
      } catch {
        // Transaction may already be aborting
      }
    };

    const getImageSide = (img) => (img && (img.side === 'back' || String(img.id).endsWith('_back')) ? 'back' : 'front');

    const processBatch = (existingStamps, existingImages, metaExistingRec, historicalMaxSeq) => {
      try {
        let maxNum = historicalMaxSeq;

        /** @type {Map<string, any>} */
        const byId = new Map();
        /** @type {Map<string, any>} */
        const byUuid = new Map();

        for (const s of existingStamps) {
          byId.set(s.id, s);
          if (s.uuid) byUuid.set(s.uuid, s);
          const n = parseIdSequence(s.id);
          if (n > maxNum) maxNum = n;
        }

        for (const item of items) {
          if (item && item.record && item.record.id) {
            const n = parseIdSequence(item.record.id);
            if (n > maxNum) maxNum = n;
          }
        }

        /** @type {Map<string, any>} */
        const imagesByKey = new Map();
        /** @type {Map<string, any[]>} */
        const imagesByStampId = new Map();
        /** @type {Map<string, any[]>} */
        const imagesByStampUuid = new Map();

        const indexImage = (img) => {
          if (!img || !img.id) return;
          imagesByKey.set(img.id, img);
          if (img.stampId) {
            const list = imagesByStampId.get(img.stampId) || [];
            if (!list.some((x) => x.id === img.id)) list.push(img);
            imagesByStampId.set(img.stampId, list);
          }
          if (img.stampUuid) {
            const list = imagesByStampUuid.get(img.stampUuid) || [];
            if (!list.some((x) => x.id === img.id)) list.push(img);
            imagesByStampUuid.set(img.stampUuid, list);
          }
        };

        const unindexImage = (imgId) => {
          const old = imagesByKey.get(imgId);
          if (!old) return;
          imagesByKey.delete(imgId);
          if (old.stampId && imagesByStampId.has(old.stampId)) {
            imagesByStampId.set(
              old.stampId,
              imagesByStampId.get(old.stampId).filter((x) => x.id !== imgId)
            );
          }
          if (old.stampUuid && imagesByStampUuid.has(old.stampUuid)) {
            imagesByStampUuid.set(
              old.stampUuid,
              imagesByStampUuid.get(old.stampUuid).filter((x) => x.id !== imgId)
            );
          }
        };

        for (const img of existingImages) {
          indexImage(img);
        }

        const isImageOwnedByOtherActiveStamp = (img, uuid, id) => {
          if (!img || !img.stampUuid) return false;
          if (img.stampUuid === uuid) return false;
          const owner = byUuid.get(img.stampUuid);
          return Boolean(owner && owner.id !== id);
        };

        const findSideCandidates = (uuid, id, side) => {
          /** @type {any[]} */
          const found = [];
          const seen = new Set();
          const addIfMatch = (img) => {
            if (!img || seen.has(img.id)) return;
            if (getImageSide(img) !== side) return;
            if (isImageOwnedByOtherActiveStamp(img, uuid, id)) return;
            seen.add(img.id);
            found.push(img);
          };

          addIfMatch(imagesByKey.get(`${uuid}_${side}`));
          addIfMatch(imagesByKey.get(`${id}_${side}`));
          for (const img of imagesByStampUuid.get(uuid) || []) addIfMatch(img);
          for (const img of imagesByStampId.get(id) || []) addIfMatch(img);
          return found;
        };

        const putNormalizedImage = (uuid, id, side, blob, nowIso, fallbackMime) => {
          const targetKey = `${uuid}_${side}`;
          const candidates = findSideCandidates(uuid, id, side);
          for (const old of candidates) {
            if (old.id !== targetKey) {
              imagesStore.delete(old.id);
              unindexImage(old.id);
            }
          }
          const imgRecord = {
            id: targetKey,
            stampUuid: uuid,
            stampId: id,
            side,
            blob,
            mimeType: (blob && blob.type) || fallbackMime || 'image/jpeg',
            updatedAt: nowIso
          };
          unindexImage(targetKey);
          imagesStore.put(imgRecord);
          indexImage(imgRecord);
        };

        const preserveOrMigrateSide = (uuid, id, side, nowIso) => {
          const targetKey = `${uuid}_${side}`;
          const existingCanonical = imagesByKey.get(targetKey);
          if (existingCanonical && existingCanonical.blob) {
            if (existingCanonical.stampUuid !== uuid || existingCanonical.stampId !== id) {
              const updated = { ...existingCanonical, stampUuid: uuid, stampId: id, side };
              unindexImage(targetKey);
              imagesStore.put(updated);
              indexImage(updated);
            }
            return;
          }

          const candidates = findSideCandidates(uuid, id, side).filter((c) => c && c.blob);
          if (candidates.length === 0) return;

          const source = candidates[0];
          putNormalizedImage(uuid, id, side, source.blob, source.updatedAt || nowIso, source.mimeType);
        };

        const nowIso = new Date().toISOString();
        let importedCount = 0;
        let imageCount = 0;

        for (const item of items) {
          if (!item) continue;

          if (item.record) {
            const incomingUuid = item.record.uuid ? String(item.record.uuid).trim() : '';
            const incomingId = item.record.id ? String(item.record.id).trim() : '';

            if (incomingId && !isValidStampId(incomingId)) {
              abortWith(
                new Error(
                  `Érvénytelen bélyegazonosító az importban ("${incomingId}"). Elvárt formátum: B0001 (vagy hagyd üresen új azonosító generálásához).`
                )
              );
              return;
            }

            const matchedByUuid = incomingUuid ? byUuid.get(incomingUuid) : null;
            const matchedById = incomingId ? byId.get(incomingId) : null;

            if (matchedByUuid && matchedById && matchedByUuid.id !== matchedById.id) {
              abortWith(
                new Error(
                  `Ütköző rekordazonosítók az importban: a(z) "${incomingId}" azonosító és az "${incomingUuid}" UUID két különböző meglévő bélyeghez tartozik.`
                )
              );
              return;
            }

            let id = incomingId;
            if (matchedByUuid) {
              id = matchedByUuid.id;
            } else if (matchedById) {
              id = matchedById.id;
            } else if (!id) {
              do {
                maxNum = nextSafeSequence(maxNum);
                id = formatIdFromSequence(maxNum);
              } while (byId.has(id));
            }

            if (!isValidStampId(id)) {
              abortWith(
                new Error(
                  `Érvénytelen bélyegazonosító az importban ("${id}"). Elvárt formátum: B0001.`
                )
              );
              return;
            }

            const existingById = byId.get(id);
            const previousRecord = matchedByUuid || existingById || null;

            // Preserve existing stable UUID when merging by displayed ID
            let uuid = '';
            if (matchedByUuid && matchedByUuid.uuid) {
              uuid = matchedByUuid.uuid;
            } else if (existingById && existingById.uuid) {
              uuid = existingById.uuid;
            } else {
              uuid = incomingUuid || generateUuid();
            }

            const record = {
              id,
              uuid,
              ev: item.record.ev !== undefined && item.record.ev !== null ? String(item.record.ev).trim() : '',
              megnevezes: String(item.record.megnevezes || '').trim() || 'Névtelen bélyeg',
              sorozatNeve: String(item.record.sorozatNeve || '').trim(),
              tipus: String(item.record.tipus || DEFAULT_TYPES[0]).trim(),
              allapot: String(item.record.allapot || DEFAULT_CONDITIONS[0]).trim(),
              db: Math.max(1, parseInt(item.record.db, 10) || 1),
              katalogusszam: String(item.record.katalogusszam || '').trim(),
              blokkSorszam: String(item.record.blokkSorszam || '').trim(),
              hely: String(item.record.hely || '').trim(),
              becsultErtek:
                item.record.becsultErtek === '' ||
                item.record.becsultErtek === null ||
                item.record.becsultErtek === undefined ||
                Number.isNaN(Number(item.record.becsultErtek))
                  ? null
                  : Number(item.record.becsultErtek),
              megjegyzes: String(item.record.megjegyzes || '').trim(),
              letrehozva: String(item.record.letrehozva || nowIso),
              modositva: String(item.record.modositva || nowIso)
            };

            // Keep byId and byUuid strictly 1-to-1 synchronized
            if (previousRecord && previousRecord.uuid && previousRecord.uuid !== record.uuid) {
              byUuid.delete(previousRecord.uuid);
            }
            for (const [mappedUuid, mappedRec] of byUuid.entries()) {
              if (mappedRec && mappedRec.id === record.id && mappedUuid !== record.uuid) {
                byUuid.delete(mappedUuid);
              }
            }

            stampsStore.put(record);
            byId.set(record.id, record);
            byUuid.set(record.uuid, record);
            importedCount += 1;

            if (item.frontBlob) {
              putNormalizedImage(uuid, id, 'front', item.frontBlob, nowIso);
              imageCount += 1;
            } else {
              preserveOrMigrateSide(uuid, id, 'front', nowIso);
            }

            if (item.backBlob) {
              putNormalizedImage(uuid, id, 'back', item.backBlob, nowIso);
              imageCount += 1;
            } else {
              preserveOrMigrateSide(uuid, id, 'back', nowIso);
            }
          } else if (item.imageKey) {
            const key = String(item.imageKey).trim();
            const targetStamp = byUuid.get(key) || byId.get(key);
            if (!targetStamp) continue;

            const uuid = targetStamp.uuid || generateUuid();
            const id = targetStamp.id;

            if (!targetStamp.uuid) {
              targetStamp.uuid = uuid;
              stampsStore.put(targetStamp);
              byUuid.set(uuid, targetStamp);
            }

            if (item.frontBlob) {
              putNormalizedImage(uuid, id, 'front', item.frontBlob, nowIso);
              imageCount += 1;
            }
            if (item.backBlob) {
              putNormalizedImage(uuid, id, 'back', item.backBlob, nowIso);
              imageCount += 1;
            }
          }
        }

        const finalMaxSeq = Math.max(historicalMaxSeq, maxNum);
        const existingMetaSeq = metaExistingRec ? normalizeSequenceWatermark(metaExistingRec.maxSeq) : 0;
        if (metaStore && (!metaExistingRec || existingMetaSeq < finalMaxSeq)) {
          metaStore.put({
            key: META_SEQUENCE_KEY,
            maxSeq: finalMaxSeq,
            updatedAt: nowIso
          });
        }

        tx.oncomplete = () => {
          try {
            if (replaceAll) {
              const now = Date.now();
              saveMeta(
                {
                  maxSeq: finalMaxSeq,
                  lastExportAt: getMeta().lastExportAt,
                  lastModifiedAt: now,
                  firstChangeSinceExportAt: now,
                  hasChangesSinceExport: true
                },
                'importBatchInTransaction:replaceAll'
              );
            } else {
              recordDataChange(finalMaxSeq);
            }
          } catch (metaErr) {
            recordStorageFailure('write', 'importBatchInTransaction:oncomplete', META_KEY, metaErr);
          }
          resolve({ importedCount, imageCount });
        };
      } catch (err) {
        abortWith(err);
      }
    };

    const existingReq = stampsStore.getAll();
    const metaReq = metaStore ? metaStore.get(META_SEQUENCE_KEY) : null;
    const existingImagesReq = replaceAll ? null : imagesStore.getAll();

    let stampsList = null;
    let imagesList = [];
    let metaExistingRec = null;
    let stampsDone = false;
    let imagesDone = !existingImagesReq;
    let metaDone = !metaReq;

    const tryStartBatch = () => {
      if (!stampsDone || !imagesDone || !metaDone) return;
      let historicalMaxSeq = metaExistingRec ? normalizeSequenceWatermark(metaExistingRec.maxSeq) : 0;
      for (const s of stampsList || []) {
        const n = parseIdSequence(s && s.id);
        if (n > historicalMaxSeq) historicalMaxSeq = n;
      }

      if (replaceAll) {
        stampsStore.clear();
        imagesStore.clear();
        processBatch([], [], metaExistingRec, historicalMaxSeq);
      } else {
        processBatch(stampsList || [], imagesList || [], metaExistingRec, historicalMaxSeq);
      }
    };

    existingReq.onsuccess = () => {
      stampsList = existingReq.result || [];
      stampsDone = true;
      tryStartBatch();
    };
    existingReq.onerror = () => abortWith(existingReq.error || new Error('Bélyegadatok olvasása sikertelen.'));

    if (existingImagesReq) {
      existingImagesReq.onsuccess = () => {
        imagesList = existingImagesReq.result || [];
        imagesDone = true;
        tryStartBatch();
      };
      existingImagesReq.onerror = () =>
        abortWith(existingImagesReq.error || new Error('Képadatok olvasása sikertelen.'));
    }

    if (metaReq) {
      metaReq.onsuccess = () => {
        metaExistingRec = metaReq.result || null;
        metaDone = true;
        tryStartBatch();
      };
      metaReq.onerror = () =>
        abortWith(metaReq.error || new Error('A sorszám-vízjel olvasása sikertelen.'));
    }

    tx.onerror = () => reject(customAbortError || tx.error || new Error('Sikertelen importálás.'));
    tx.onabort = () => reject(customAbortError || tx.error || new Error('Az importálási tranzakció megszakadt.'));
  });
}
