import {
  assessStampDuplicate,
  normalizeColnectNumberInput,
  normalizeWnsNumberInput,
  prepareDuplicateCandidate
} from './stamp-validation.js';
import { assessImageSimilarity } from './image-similarity.js';
import {
  CATALOG_DB_NAME as DB_NAME,
  CATALOG_DB_VERSION as DB_VERSION,
  CATALOG_STAMPS_STORE as STAMPS_STORE,
  CATALOG_IMAGES_STORE as IMAGES_STORE,
  CATALOG_META_STORE as META_STORE,
  CATALOG_META_SEQUENCE_KEY as META_SEQUENCE_KEY,
  CATALOG_META_IMAGE_HASHES_KEY as META_IMAGE_HASHES_KEY
} from './catalog-db-constants.js';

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

export const COLNECT_SUPPORTED_LANGS = ['hu', 'en', 'de', 'fr'];
export const COLNECT_PAGE_SIZES = [10, 20, 30, 50];
export const COLNECT_TIMEOUT_OPTIONS = [5000, 10000, 15000];

function normalizeColnectLang(value) {
  const clean = String(value || '').trim().toLowerCase();
  return COLNECT_SUPPORTED_LANGS.includes(clean) ? clean : 'hu';
}

function normalizeColnectAutoFillMode(value) {
  return value === 'overwrite' ? 'overwrite' : 'empty-only';
}

function normalizeColnectDefaultCountry(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 80);
}

function normalizeColnectPageSize(value) {
  const num = Number(value);
  return COLNECT_PAGE_SIZES.includes(num) ? num : 20;
}

function normalizeColnectTimeoutMs(value) {
  const num = Number(value);
  return COLNECT_TIMEOUT_OPTIONS.includes(num) ? num : 10000;
}

function createDefaultSettings() {
  return {
    types: [...DEFAULT_TYPES],
    conditions: [...DEFAULT_CONDITIONS],
    reminderDays: DEFAULT_REMINDER_DAYS,
    colnectEnabled: true,
    colnectLang: 'hu',
    colnectAutoFillMode: 'empty-only',
    colnectDefaultCountry: '',
    colnectPageSize: 20,
    colnectIncludeNotes: true,
    colnectTimeoutMs: 10000,
    colnectLoadThumbs: true
  };
}

function cloneSettings(settings) {
  return {
    types: [...settings.types],
    conditions: [...settings.conditions],
    reminderDays: settings.reminderDays,
    colnectEnabled: Boolean(settings.colnectEnabled),
    colnectLang: normalizeColnectLang(settings.colnectLang),
    colnectAutoFillMode: normalizeColnectAutoFillMode(settings.colnectAutoFillMode),
    colnectDefaultCountry: normalizeColnectDefaultCountry(settings.colnectDefaultCountry),
    colnectPageSize: normalizeColnectPageSize(settings.colnectPageSize),
    colnectIncludeNotes: typeof settings.colnectIncludeNotes === 'boolean' ? settings.colnectIncludeNotes : true,
    colnectTimeoutMs: normalizeColnectTimeoutMs(settings.colnectTimeoutMs),
    colnectLoadThumbs: typeof settings.colnectLoadThumbs === 'boolean' ? settings.colnectLoadThumbs : true
  };
}

function normalizeSettings(parsed) {
  if (!parsed || typeof parsed !== 'object') return createDefaultSettings();
  return {
    types: Array.isArray(parsed.types) && parsed.types.length > 0 ? [...parsed.types] : [...DEFAULT_TYPES],
    conditions: Array.isArray(parsed.conditions) && parsed.conditions.length > 0 ? [...parsed.conditions] : [...DEFAULT_CONDITIONS],
    reminderDays: normalizeReminderDays(parsed.reminderDays),
    colnectEnabled: typeof parsed.colnectEnabled === 'boolean' ? parsed.colnectEnabled : true,
    colnectLang: normalizeColnectLang(parsed.colnectLang),
    colnectAutoFillMode: normalizeColnectAutoFillMode(parsed.colnectAutoFillMode),
    colnectDefaultCountry: normalizeColnectDefaultCountry(parsed.colnectDefaultCountry),
    colnectPageSize: normalizeColnectPageSize(parsed.colnectPageSize),
    colnectIncludeNotes: typeof parsed.colnectIncludeNotes === 'boolean' ? parsed.colnectIncludeNotes : true,
    colnectTimeoutMs: normalizeColnectTimeoutMs(parsed.colnectTimeoutMs),
    colnectLoadThumbs: typeof parsed.colnectLoadThumbs === 'boolean' ? parsed.colnectLoadThumbs : true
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

    const extractImageHashFields = (hashes) => {
      if (!hashes || typeof hashes !== 'object') return {};
      return {
        sha256: String(hashes.sha256 || ''),
        rawSha256: String(hashes.rawSha256 || hashes.sha256 || ''),
        dhash: String(hashes.dhash || ''),
        ahash: String(hashes.ahash || ''),
        colorSig: String(hashes.colorSig || ''),
        isFlat: Boolean(hashes.isFlat),
        width: Number(hashes.width) || 0,
        height: Number(hashes.height) || 0
      };
    };

    const buildImageHashIndexEntry = (imgRec) => ({
      id: String(imgRec.id),
      stampUuid: String(imgRec.stampUuid || ''),
      stampId: String(imgRec.stampId || ''),
      side: imgRec.side === 'back' ? 'back' : 'front',
      sha256: String(imgRec.sha256 || ''),
      rawSha256: String(imgRec.rawSha256 || imgRec.sha256 || ''),
      dhash: String(imgRec.dhash || ''),
      ahash: String(imgRec.ahash || ''),
      colorSig: String(imgRec.colorSig || ''),
      isFlat: Boolean(imgRec.isFlat),
      width: Number(imgRec.width) || 0,
      height: Number(imgRec.height) || 0
    });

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
        wnsSzam: normalizeWnsNumberInput(stampData.wnsSzam),
        colnectSzam: normalizeColnectNumberInput(stampData.colnectSzam),
        hely: String(stampData.hely || '').trim(),
        becsultErtek: stampData.becsultErtek === '' || stampData.becsultErtek === null || stampData.becsultErtek === undefined
          ? null
          : Number(stampData.becsultErtek),
        megjegyzes: String(stampData.megjegyzes || '').trim(),
        letrehozva: existingCreated || stampData.letrehozva || nowIso,
        modositva: nowIso
      };

      stampsStore.put(savedRecord);

      let imageHashesMutated = false;

      if (imageChanges.frontAction === 'set' && imageChanges.frontBlob) {
        const frontRec = {
          id: `${finalUuid}_front`,
          stampUuid: finalUuid,
          stampId: finalId,
          side: 'front',
          blob: imageChanges.frontBlob,
          mimeType: imageChanges.frontBlob.type || 'image/jpeg',
          ...extractImageHashFields(imageChanges.frontHashes),
          updatedAt: nowIso
        };
        imagesStore.put(frontRec);
        if (metaStore) {
          imageHashesEntries[frontRec.id] = buildImageHashIndexEntry(frontRec);
          imageHashesMutated = true;
        }
      } else if (imageChanges.frontAction === 'delete') {
        imagesStore.delete(`${finalUuid}_front`);
        if (metaStore) {
          delete imageHashesEntries[`${finalUuid}_front`];
          delete imageHashesEntries[`${finalId}_front`];
          imageHashesMutated = true;
        }
      }

      if (imageChanges.backAction === 'set' && imageChanges.backBlob) {
        const backRec = {
          id: `${finalUuid}_back`,
          stampUuid: finalUuid,
          stampId: finalId,
          side: 'back',
          blob: imageChanges.backBlob,
          mimeType: imageChanges.backBlob.type || 'image/jpeg',
          ...extractImageHashFields(imageChanges.backHashes),
          updatedAt: nowIso
        };
        imagesStore.put(backRec);
        if (metaStore) {
          imageHashesEntries[backRec.id] = buildImageHashIndexEntry(backRec);
          imageHashesMutated = true;
        }
      } else if (imageChanges.backAction === 'delete') {
        imagesStore.delete(`${finalUuid}_back`);
        if (metaStore) {
          delete imageHashesEntries[`${finalUuid}_back`];
          delete imageHashesEntries[`${finalId}_back`];
          imageHashesMutated = true;
        }
      }

      if (metaStore && imageHashesMutated) {
        metaStore.put({
          key: META_IMAGE_HASHES_KEY,
          entries: imageHashesEntries,
          updatedAt: nowIso
        });
      }
    };

    const needsHashIndex =
      Boolean(metaStore) &&
      ((imageChanges.frontAction && imageChanges.frontAction !== 'keep') ||
        (imageChanges.backAction && imageChanges.backAction !== 'keep'));
    const imageHashesReq = needsHashIndex && metaStore ? metaStore.get(META_IMAGE_HASHES_KEY) : null;
    /** @type {Record<string, any>} */
    let imageHashesEntries = {};
    let imageHashesReady = !imageHashesReq;

    if (imageHashesReq) {
      imageHashesReq.onsuccess = () => {
        const existingHashesRec = imageHashesReq.result;
        imageHashesEntries =
          existingHashesRec && existingHashesRec.entries && typeof existingHashesRec.entries === 'object'
            ? { ...existingHashesRec.entries }
            : {};
        imageHashesReady = true;
        if (isNew) tryCommitNew();
        else tryCommitUpdate();
      };
      imageHashesReq.onerror = () => {
        imageHashesEntries = {};
        imageHashesReady = true;
        if (isNew) tryCommitNew();
        else tryCommitUpdate();
      };
    }

    const metaReq = metaStore ? metaStore.get(META_SEQUENCE_KEY) : null;
    let metaExistingRec = null;
    let metaSeq = 0;
    let metaReady = !metaReq;

    let tryCommitNew = () => {};
    let tryCommitUpdate = () => {};

    if (isNew) {
      const keysReq = stampsStore.getAllKeys();
      let keys = null;
      let keysReady = false;

      tryCommitNew = () => {
        if (!keysReady || !metaReady || !imageHashesReady) return;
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

      tryCommitUpdate = () => {
        if (!existingReady || !metaReady || !imageHashesReady) return;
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

    let resolvedUuidForHashes = stampUuid || null;
    let uuidResolvedForHashes = Boolean(stampUuid);
    let deleteHashesRec = null;
    let deleteHashesReady = !metaStore;

    const pruneDeletedImageHashes = () => {
      if (!metaStore || !uuidResolvedForHashes || !deleteHashesReady) return;
      if (!deleteHashesRec || !deleteHashesRec.entries || typeof deleteHashesRec.entries !== 'object') return;
      const nextEntries = { ...deleteHashesRec.entries };
      let changed = false;
      for (const [k, v] of Object.entries(nextEntries)) {
        if (
          k === `${stampId}_front` ||
          k === `${stampId}_back` ||
          (resolvedUuidForHashes &&
            (k === `${resolvedUuidForHashes}_front` || k === `${resolvedUuidForHashes}_back`)) ||
          (v &&
            ((v.stampId && v.stampId === stampId) ||
              (resolvedUuidForHashes && v.stampUuid === resolvedUuidForHashes)))
        ) {
          delete nextEntries[k];
          changed = true;
        }
      }
      if (changed) {
        metaStore.put({
          key: META_IMAGE_HASHES_KEY,
          entries: nextEntries,
          updatedAt: new Date().toISOString()
        });
      }
    };

    if (metaStore) {
      const hashesMetaReq = metaStore.get(META_IMAGE_HASHES_KEY);
      hashesMetaReq.onsuccess = () => {
        deleteHashesRec = hashesMetaReq.result || null;
        deleteHashesReady = true;
        pruneDeletedImageHashes();
      };
      hashesMetaReq.onerror = () => {
        deleteHashesRec = null;
        deleteHashesReady = true;
      };
    }

    const performDelete = (resolvedUuid) => {
      resolvedUuidForHashes = resolvedUuid;
      uuidResolvedForHashes = true;
      pruneDeletedImageHashes();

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
 * Streams through the stamps store via an IndexedDB cursor without calling getAll()
 * and returns top exact/similar duplicate candidates for the given stamp payload.
 * @param {Record<string, any>} candidate
 * @param {{ excludeId?: string | null, maxResults?: number }} [options]
 * @returns {Promise<{
 *   totalMatches: number,
 *   exactCount: number,
 *   similarCount: number,
 *   hasExactMatch: boolean,
 *   matches: Array<{
 *     stamp: Record<string, any>,
 *     matchKind: 'exact' | 'similar',
 *     score: number,
 *     reasons: string[]
 *   }>
 * }>}
 */
export async function findPotentialDuplicateStamps(
  candidate,
  { excludeId = null, maxResults = 8 } = {}
) {
  const safeMax = Math.max(1, Math.min(25, Math.floor(maxResults || 8)));
  const effectiveExcludeId = excludeId ? String(excludeId).trim() : candidate?.id ? String(candidate.id).trim() : '';
  const preparedCandidate = prepareDuplicateCandidate({
    ...candidate,
    id: effectiveExcludeId
  });

  if (
    !preparedCandidate.nameFold &&
    !preparedCandidate.catalogKey &&
    !preparedCandidate.blockKey &&
    !preparedCandidate.wnsKey &&
    !preparedCandidate.colnectKey
  ) {
    return {
      totalMatches: 0,
      exactCount: 0,
      similarCount: 0,
      hasExactMatch: false,
      matches: []
    };
  }

  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STAMPS_STORE], 'readonly');
    const store = tx.objectStore(STAMPS_STORE);
    const req = store.openCursor();

    /** @type {Array<{ stamp: Record<string, any>, matchKind: 'exact' | 'similar', score: number, reasons: string[] }>} */
    const matches = [];
    let totalMatches = 0;
    let exactCount = 0;
    let similarCount = 0;

    const compareMatches = (a, b) => {
      const rankDiff = (b.matchKind === 'exact' ? 1 : 0) - (a.matchKind === 'exact' ? 1 : 0);
      if (rankDiff !== 0) return rankDiff;
      if (b.score !== a.score) return b.score - a.score;
      return parseIdSequence(a.stamp.id) - parseIdSequence(b.stamp.id);
    };

    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        matches.sort(compareMatches);
        resolve({
          totalMatches,
          exactCount,
          similarCount,
          hasExactMatch: exactCount > 0,
          matches: matches.slice(0, safeMax)
        });
        return;
      }

      const record = cursor.value;
      if (record && (!effectiveExcludeId || record.id !== effectiveExcludeId)) {
        const assessment = assessStampDuplicate(preparedCandidate, record);
        if (assessment) {
          totalMatches += 1;
          if (assessment.matchKind === 'exact') {
            exactCount += 1;
          } else {
            similarCount += 1;
          }

          const entry = {
            stamp: {
              id: record.id,
              uuid: record.uuid,
              ev: record.ev || '',
              megnevezes: record.megnevezes || '',
              sorozatNeve: record.sorozatNeve || '',
              tipus: record.tipus || '',
              allapot: record.allapot || '',
              db: record.db || 1,
              katalogusszam: record.katalogusszam || '',
              blokkSorszam: record.blokkSorszam || '',
              wnsSzam: record.wnsSzam || '',
              colnectSzam: record.colnectSzam || '',
              hely: record.hely || '',
              becsultErtek: record.becsultErtek ?? null,
              megjegyzes: record.megjegyzes || '',
              letrehozva: record.letrehozva || '',
              modositva: record.modositva || ''
            },
            matchKind: assessment.matchKind,
            score: assessment.score,
            reasons: assessment.reasons
          };

          matches.push(entry);
          if (matches.length > safeMax * 2) {
            matches.sort(compareMatches);
            matches.length = safeMax;
          }
        }
      }

      cursor.continue();
    };

    req.onerror = () =>
      reject(req.error || new Error('Nem sikerült ellenőrizni a duplikátumokat.'));
    tx.onabort = () =>
      reject(tx.error || new Error('A duplikátum-ellenőrzési tranzakció megszakadt.'));
  });
}

/**
 * Updates stored hash fields on existing image records and syncs META_IMAGE_HASHES_KEY atomically.
 * @param {Array<{
 *   id: string,
 *   sha256?: string,
 *   rawSha256?: string,
 *   dhash?: string,
 *   ahash?: string,
 *   colorSig?: string,
 *   isFlat?: boolean,
 *   width?: number,
 *   height?: number
 * }>} updates
 */
export async function updateStoredImageHashes(updates) {
  if (!Array.isArray(updates) || updates.length === 0) return 0;
  const db = await openDB();
  const hasMetaStore = db.objectStoreNames.contains(META_STORE);

  return new Promise((resolve, reject) => {
    const storeNames = hasMetaStore ? [IMAGES_STORE, META_STORE] : [IMAGES_STORE];
    const tx = db.transaction(storeNames, 'readwrite');
    const imagesStore = tx.objectStore(IMAGES_STORE);
    const metaStore = hasMetaStore ? tx.objectStore(META_STORE) : null;

    let updatedCount = 0;
    /** @type {Record<string, any>} */
    let entries = {};
    let metaDone = !metaStore;
    let rowsDone = false;
    /** @type {Array<{ id: string, record: any, patch: any }>} */
    const loadedRows = [];

    const tryApply = () => {
      if (!metaDone || !rowsDone) return;
      const nowIso = new Date().toISOString();
      for (const item of loadedRows) {
        const merged = {
          ...item.record,
          sha256: String(item.patch.sha256 || item.record.sha256 || ''),
          rawSha256: String(item.patch.rawSha256 || item.record.rawSha256 || item.patch.sha256 || ''),
          dhash: String(item.patch.dhash || item.record.dhash || ''),
          ahash: String(item.patch.ahash || item.record.ahash || ''),
          colorSig: String(item.patch.colorSig || item.record.colorSig || ''),
          isFlat: Boolean(item.patch.isFlat),
          width: Number(item.patch.width) || Number(item.record.width) || 0,
          height: Number(item.patch.height) || Number(item.record.height) || 0
        };
        imagesStore.put(merged);
        entries[merged.id] = {
          id: String(merged.id),
          stampUuid: String(merged.stampUuid || ''),
          stampId: String(merged.stampId || ''),
          side: merged.side === 'back' || String(merged.id).endsWith('_back') ? 'back' : 'front',
          sha256: merged.sha256,
          rawSha256: merged.rawSha256,
          dhash: merged.dhash,
          ahash: merged.ahash,
          colorSig: merged.colorSig,
          isFlat: merged.isFlat,
          width: merged.width,
          height: merged.height
        };
        updatedCount += 1;
      }

      if (metaStore && updatedCount > 0) {
        metaStore.put({
          key: META_IMAGE_HASHES_KEY,
          entries,
          updatedAt: nowIso
        });
      }
    };

    if (metaStore) {
      const metaReq = metaStore.get(META_IMAGE_HASHES_KEY);
      metaReq.onsuccess = () => {
        const res = metaReq.result;
        entries = res && res.entries && typeof res.entries === 'object' ? { ...res.entries } : {};
        metaDone = true;
        tryApply();
      };
      metaReq.onerror = () => {
        entries = {};
        metaDone = true;
        tryApply();
      };
    }

    let pendingRows = updates.length;
    for (const patch of updates) {
      if (!patch || !patch.id) {
        pendingRows -= 1;
        if (pendingRows === 0) {
          rowsDone = true;
          tryApply();
        }
        continue;
      }
      const req = imagesStore.get(patch.id);
      req.onsuccess = () => {
        if (req.result) {
          loadedRows.push({ id: patch.id, record: req.result, patch });
        }
        pendingRows -= 1;
        if (pendingRows === 0) {
          rowsDone = true;
          tryApply();
        }
      };
      req.onerror = () => {
        pendingRows -= 1;
        if (pendingRows === 0) {
          rowsDone = true;
          tryApply();
        }
      };
    }

    tx.oncomplete = () => resolve(updatedCount);
    tx.onerror = () => reject(tx.error || new Error('Nem sikerült menteni a kép-ujjlenyomatokat.'));
    tx.onabort = () => reject(tx.error || new Error('A kép-ujjlenyomat mentése megszakadt.'));
  });
}

/**
 * Computes and stores missing SHA-256 and perceptual hashes for legacy or newly imported images in small batches.
 * @param {(blob: Blob) => Promise<{ sha256: string, rawSha256: string, dhash: string, ahash: string, colorSig: string, isFlat: boolean, width: number, height: number }>} computeFingerprintsFn
 * @param {{ batchSize?: number }} [options]
 * @returns {Promise<number>}
 */
export async function backfillMissingImageHashes(computeFingerprintsFn, { batchSize = 15 } = {}) {
  if (typeof computeFingerprintsFn !== 'function') return 0;
  const db = await openDB();
  const hasMetaStore = db.objectStoreNames.contains(META_STORE);

  const { keys, entries } = await new Promise((resolve, reject) => {
    const storeNames = hasMetaStore ? [IMAGES_STORE, META_STORE] : [IMAGES_STORE];
    const tx = db.transaction(storeNames, 'readonly');
    const imagesStore = tx.objectStore(IMAGES_STORE);
    const metaStore = hasMetaStore ? tx.objectStore(META_STORE) : null;

    /** @type {string[]} */
    let allKeys = [];
    /** @type {Record<string, any>} */
    let hashEntries = {};
    let keysDone = false;
    let metaDone = !metaStore;

    const finish = () => {
      if (keysDone && metaDone) resolve({ keys: allKeys, entries: hashEntries });
    };

    const keysReq = imagesStore.getAllKeys();
    keysReq.onsuccess = () => {
      allKeys = (keysReq.result || []).map((k) => String(k));
      keysDone = true;
      finish();
    };
    keysReq.onerror = () => reject(keysReq.error || new Error('Nem sikerült lekérni a képkulcsokat.'));

    if (metaStore) {
      const metaReq = metaStore.get(META_IMAGE_HASHES_KEY);
      metaReq.onsuccess = () => {
        const res = metaReq.result;
        hashEntries = res && res.entries && typeof res.entries === 'object' ? res.entries : {};
        metaDone = true;
        finish();
      };
      metaReq.onerror = () => {
        hashEntries = {};
        metaDone = true;
        finish();
      };
    }
  });

  const missingKeys = keys.filter((k) => {
    const entry = entries[k];
    return !entry || !entry.sha256 || !entry.dhash;
  });

  if (missingKeys.length === 0) return 0;

  let processed = 0;
  const safeBatch = Math.max(1, Math.min(50, Math.floor(batchSize || 15)));
  for (let i = 0; i < missingKeys.length; i += safeBatch) {
    const chunkKeys = missingKeys.slice(i, i + safeBatch);
    const rows = await new Promise((resolve) => {
      const tx = db.transaction([IMAGES_STORE], 'readonly');
      const store = tx.objectStore(IMAGES_STORE);
      /** @type {any[]} */
      const out = [];
      let pending = chunkKeys.length;
      for (const key of chunkKeys) {
        const req = store.get(key);
        req.onsuccess = () => {
          if (req.result && req.result.blob) out.push(req.result);
          pending -= 1;
          if (pending === 0) resolve(out);
        };
        req.onerror = () => {
          pending -= 1;
          if (pending === 0) resolve(out);
        };
      }
    });

    const updates = [];
    for (const row of rows) {
      try {
        const fp = await computeFingerprintsFn(row.blob);
        if (fp && (fp.sha256 || fp.dhash)) {
          updates.push({
            id: row.id,
            ...fp
          });
        }
      } catch {
        // Ignore corrupt single image during backfill
      }
    }

    if (updates.length > 0) {
      processed += await updateStoredImageHashes(updates);
    }
  }

  return processed;
}

/**
 * Searches stored stamp image fingerprints (from META_IMAGE_HASHES_KEY, with cursor fallback)
 * for exact SHA-256 identity or perceptual visual similarity, hydrating only top matching
 * stamps & image Blobs for comparison UI.
 * @param {Record<string, any>} candidateFp
 * @param {{ excludeStampId?: string | null, excludeImageId?: string | null, maxResults?: number }} [options]
 * @returns {Promise<{
 *   totalMatches: number,
 *   exactCount: number,
 *   similarCount: number,
 *   hasExactMatch: boolean,
 *   matches: Array<{
 *     imageId: string,
 *     stampId: string,
 *     stampUuid: string,
 *     side: 'front' | 'back',
 *     hashes: { sha256: string, rawSha256: string, dhash: string, ahash: string, colorSig: string, width: number, height: number },
 *     blob: Blob | null,
 *     stamp: Record<string, any> | null,
 *     matchKind: 'exact' | 'similar',
 *     similarity: number,
 *     dDistance: number,
 *     aDistance: number,
 *     reasons: string[]
 *   }>
 * }>}
 */
export async function findPotentialDuplicateImages(
  candidateFp,
  { excludeStampId = null, excludeImageId = null, maxResults = 6 } = {}
) {
  if (!candidateFp || (!candidateFp.sha256 && !candidateFp.rawSha256 && !candidateFp.dhash)) {
    return {
      totalMatches: 0,
      exactCount: 0,
      similarCount: 0,
      hasExactMatch: false,
      matches: []
    };
  }

  const safeMax = Math.max(1, Math.min(20, Math.floor(maxResults || 6)));
  const cleanExcludeStampId = excludeStampId ? String(excludeStampId).trim() : '';
  const cleanExcludeImageId = excludeImageId ? String(excludeImageId).trim() : '';
  const db = await openDB();
  const hasMetaStore = db.objectStoreNames.contains(META_STORE);

  /** @type {Array<Record<string, any>>} */
  let candidateIndexEntries = [];

  if (hasMetaStore) {
    const metaRec = await new Promise((resolve) => {
      const tx = db.transaction([META_STORE], 'readonly');
      const req = tx.objectStore(META_STORE).get(META_IMAGE_HASHES_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
    if (metaRec && metaRec.entries && typeof metaRec.entries === 'object') {
      candidateIndexEntries = Object.values(metaRec.entries);
    }
  }

  // Fallback cursor scan if hash index hasn't been created yet
  if (candidateIndexEntries.length === 0) {
    candidateIndexEntries = await new Promise((resolve) => {
      const tx = db.transaction([IMAGES_STORE], 'readonly');
      const store = tx.objectStore(IMAGES_STORE);
      if (typeof store.openCursor !== 'function') {
        resolve([]);
        return;
      }
      /** @type {Array<Record<string, any>>} */
      const scanned = [];
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve(scanned);
          return;
        }
        const row = cursor.value;
        if (row && (row.sha256 || row.dhash)) {
          scanned.push({
            id: row.id,
            stampUuid: row.stampUuid || '',
            stampId: row.stampId || '',
            side: row.side === 'back' || String(row.id).endsWith('_back') ? 'back' : 'front',
            sha256: row.sha256 || '',
            rawSha256: row.rawSha256 || row.sha256 || '',
            dhash: row.dhash || '',
            ahash: row.ahash || '',
            colorSig: row.colorSig || '',
            isFlat: Boolean(row.isFlat),
            width: Number(row.width) || 0,
            height: Number(row.height) || 0
          });
        }
        cursor.continue();
      };
      req.onerror = () => resolve(scanned);
    });
  }

  /** @type {Array<{ entry: Record<string, any>, assessment: NonNullable<ReturnType<typeof assessImageSimilarity>> }>} */
  const rawMatches = [];
  let exactCount = 0;
  let similarCount = 0;

  for (const entry of candidateIndexEntries) {
    if (!entry || !entry.id) continue;
    if (cleanExcludeImageId && entry.id === cleanExcludeImageId) continue;
    if (cleanExcludeStampId && entry.stampId === cleanExcludeStampId) continue;

    const assessment = assessImageSimilarity(candidateFp, entry);
    if (!assessment) continue;

    if (assessment.matchKind === 'exact') exactCount += 1;
    else similarCount += 1;

    rawMatches.push({ entry, assessment });
  }

  if (rawMatches.length === 0) {
    return {
      totalMatches: 0,
      exactCount: 0,
      similarCount: 0,
      hasExactMatch: false,
      matches: []
    };
  }

  rawMatches.sort((a, b) => {
    const kindDiff = (b.assessment.matchKind === 'exact' ? 1 : 0) - (a.assessment.matchKind === 'exact' ? 1 : 0);
    if (kindDiff !== 0) return kindDiff;
    if (b.assessment.similarity !== a.assessment.similarity) {
      return b.assessment.similarity - a.assessment.similarity;
    }
    return parseIdSequence(a.entry.stampId) - parseIdSequence(b.entry.stampId);
  });

  const topMatches = rawMatches.slice(0, safeMax);

  const hydrated = await new Promise((resolve) => {
    const tx = db.transaction([STAMPS_STORE, IMAGES_STORE], 'readonly');
    const stampsStore = tx.objectStore(STAMPS_STORE);
    const imagesStore = tx.objectStore(IMAGES_STORE);
    /** @type {Array<any>} */
    const out = new Array(topMatches.length).fill(null);
    let pending = topMatches.length * 2;

    const doneOne = () => {
      pending -= 1;
      if (pending === 0) {
        resolve(out.filter(Boolean));
      }
    };

    topMatches.forEach((item, idx) => {
      const entry = item.entry;
      const base = {
        imageId: String(entry.id),
        stampId: String(entry.stampId || ''),
        stampUuid: String(entry.stampUuid || ''),
        side: /** @type {'front' | 'back'} */ (entry.side === 'back' ? 'back' : 'front'),
        hashes: {
          sha256: String(entry.sha256 || ''),
          rawSha256: String(entry.rawSha256 || ''),
          dhash: String(entry.dhash || ''),
          ahash: String(entry.ahash || ''),
          colorSig: String(entry.colorSig || ''),
          width: Number(entry.width) || 0,
          height: Number(entry.height) || 0
        },
        blob: null,
        stamp: null,
        matchKind: item.assessment.matchKind,
        similarity: item.assessment.similarity,
        dDistance: item.assessment.dDistance,
        aDistance: item.assessment.aDistance,
        reasons: item.assessment.reasons
      };
      out[idx] = base;

      if (entry.stampId) {
        const sReq = stampsStore.get(entry.stampId);
        sReq.onsuccess = () => {
          base.stamp = sReq.result || null;
          doneOne();
        };
        sReq.onerror = doneOne;
      } else {
        doneOne();
      }

      const iReq = imagesStore.get(entry.id);
      iReq.onsuccess = () => {
        if (iReq.result && iReq.result.blob) {
          base.blob = iReq.result.blob;
        }
        doneOne();
      };
      iReq.onerror = doneOne;
    });
  });

  return {
    totalMatches: rawMatches.length,
    exactCount,
    similarCount,
    hasExactMatch: exactCount > 0,
    matches: hydrated
  };
}

/**
 * Returns total stamp count in O(1) without reading records.
 * @returns {Promise<number>}
 */
export async function countStamps() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STAMPS_STORE], 'readonly');
    const req = tx.objectStore(STAMPS_STORE).count();
    req.onsuccess = () => resolve(Number(req.result) || 0);
    req.onerror = () => reject(req.error || new Error('Nem sikerült megszámolni a bélyegeket.'));
  });
}

/**
 * Reads unique filter facet values (types, conditions, series) strictly via
 * IndexedDB key cursors ('nextunique') without deserializing stamp records.
 * @returns {Promise<{ types: string[], conditions: string[], series: string[] }>}
 */
export async function getFilterFacets() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STAMPS_STORE], 'readonly');
    const store = tx.objectStore(STAMPS_STORE);

    /** @type {Set<string>} */
    const types = new Set();
    /** @type {Set<string>} */
    const conditions = new Set();
    /** @type {Set<string>} */
    const series = new Set();

    const collectDistinctKeys = (indexName, targetSet) =>
      new Promise((res, rej) => {
        if (!store.indexNames.contains(indexName)) {
          res();
          return;
        }
        const index = store.index(indexName);
        const req =
          typeof index.openKeyCursor === 'function'
            ? index.openKeyCursor(null, 'nextunique')
            : index.openCursor(null, 'nextunique');

        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) {
            res();
            return;
          }
          const val = String(cursor.key ?? '').trim();
          if (val) targetSet.add(val);
          cursor.continue();
        };
        req.onerror = () => rej(req.error);
      });

    Promise.all([
      collectDistinctKeys('tipus', types),
      collectDistinctKeys('allapot', conditions),
      collectDistinctKeys('sorozatNeve', series)
    ])
      .then(() => {
        resolve({
          types: Array.from(types),
          conditions: Array.from(conditions),
          series: Array.from(series).sort((a, b) => a.localeCompare(b, 'hu'))
        });
      })
      .catch(reject);
  });
}

function matchesStampFilters(s, { searchLower = '', filterType = '', filterCondition = '', filterSeries = '' }) {
  if (filterType && s.tipus !== filterType) return false;
  if (filterCondition && s.allapot !== filterCondition) return false;
  if (filterSeries && String(s.sorozatNeve || '').trim() !== filterSeries) return false;

  if (searchLower) {
    const haystack = [
      s.id,
      s.ev,
      s.megnevezes,
      s.sorozatNeve,
      s.tipus,
      s.allapot,
      s.katalogusszam,
      s.blokkSorszam,
      s.wnsSzam,
      s.colnectSzam,
      s.hely,
      s.megjegyzes
    ]
      .join(' ')
      .toLowerCase();
    if (!haystack.includes(searchLower)) return false;
  }

  return true;
}

function openNarrowedStampsCursor(stampsStore, { filterType = '', filterCondition = '', filterSeries = '' }) {
  if (filterSeries && stampsStore.indexNames.contains('sorozatNeve')) {
    return stampsStore.index('sorozatNeve').openCursor(IDBKeyRange.only(filterSeries));
  }
  if (filterType && stampsStore.indexNames.contains('tipus')) {
    return stampsStore.index('tipus').openCursor(IDBKeyRange.only(filterType));
  }
  if (filterCondition && stampsStore.indexNames.contains('allapot')) {
    return stampsStore.index('allapot').openCursor(IDBKeyRange.only(filterCondition));
  }
  return stampsStore.openCursor();
}

function extractCompactSortEntry(stamp, sortBy) {
  let k;
  switch (sortBy) {
    case 'id-asc':
    case 'id-desc':
      k = parseIdSequence(stamp.id);
      break;
    case 'ev-asc': {
      const y = parseInt(stamp.ev, 10);
      k = Number.isNaN(y) ? 999999 : y;
      break;
    }
    case 'ev-desc': {
      const y = parseInt(stamp.ev, 10);
      k = Number.isNaN(y) ? -1 : y;
      break;
    }
    case 'nev-asc':
      k = String(stamp.megnevezes || '');
      break;
    case 'ertek-desc': {
      const n = Number(stamp.becsultErtek);
      k = stamp.becsultErtek === null || stamp.becsultErtek === undefined || stamp.becsultErtek === '' || Number.isNaN(n)
        ? -1
        : n;
      break;
    }
    case 'modositva-desc':
    default:
      k = String(stamp.modositva || '');
      break;
  }
  return {
    id: String(stamp.id),
    k,
    name: sortBy === 'ev-asc' || sortBy === 'ev-desc' ? String(stamp.megnevezes || '') : ''
  };
}

function compareCompactSortEntries(a, b, sortBy) {
  let cmp = 0;
  switch (sortBy) {
    case 'id-asc':
      cmp = a.k - b.k;
      break;
    case 'id-desc':
      cmp = b.k - a.k;
      break;
    case 'ev-asc':
      cmp = a.k - b.k || String(a.name).localeCompare(String(b.name), 'hu');
      break;
    case 'ev-desc':
      cmp = b.k - a.k || String(a.name).localeCompare(String(b.name), 'hu');
      break;
    case 'nev-asc':
      cmp = String(a.k).localeCompare(String(b.k), 'hu');
      break;
    case 'ertek-desc':
      cmp = b.k - a.k;
      break;
    case 'modositva-desc':
    default:
      cmp = String(b.k).localeCompare(String(a.k));
      break;
  }
  if (cmp !== 0) return cmp;
  // Deterministic tie-breaker for stable pagination
  return parseIdSequence(a.id) - parseIdSequence(b.id) || a.id.localeCompare(b.id, 'hu');
}

/**
 * Fetches a specific list of stamps by primary key inside ONE readonly transaction,
 * preserving caller order. Used by the virtualized grid to hydrate only visible rows.
 * @param {string[]} ids
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function getStampsByIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STAMPS_STORE], 'readonly');
    const store = tx.objectStore(STAMPS_STORE);
    /** @type {Array<Record<string, any> | null>} */
    const results = new Array(ids.length).fill(null);
    let pending = ids.length;

    ids.forEach((id, idx) => {
      const req = store.get(id);
      req.onsuccess = () => {
        results[idx] = req.result || null;
        pending -= 1;
        if (pending === 0) {
          resolve(results.filter(Boolean));
        }
      };
      req.onerror = () => {
        pending -= 1;
        if (pending === 0) {
          resolve(results.filter(Boolean));
        }
      };
    });

    tx.onerror = () => reject(tx.error || new Error('Nem sikerült beolvasni a kért tételeket.'));
  });
}

/**
 * Direct O(offset + limit) / O(limit) index cursor page fetch for default
 * 'modositva-desc' unfiltered browsing (never calls getAll()).
 * Supports optional AbortSignal for immediate cursor cancellation.
 * @param {{ offset?: number, limit?: number, signal?: AbortSignal | null }} [options]
 * @returns {Promise<{ cancelled: boolean, items: Array<Record<string, any>> }>}
 */
export async function fetchDirectModifiedPage({ offset = 0, limit = 60, signal = null } = {}) {
  if (signal && signal.aborted) {
    return { cancelled: true, items: [] };
  }
  const db = await openDB();
  const safeOffset = Math.max(0, Math.floor(offset));
  const safeLimit = Math.max(1, Math.floor(limit));

  return new Promise((resolve, reject) => {
    const tx = db.transaction([STAMPS_STORE], 'readonly');
    const store = tx.objectStore(STAMPS_STORE);
    const req = store.indexNames.contains('modositva')
      ? store.index('modositva').openCursor(null, 'prev')
      : store.openCursor(null, 'prev');

    /** @type {Array<Record<string, any>>} */
    const items = [];
    let advanced = safeOffset === 0;
    let settled = false;

    const finish = (cancelled) => {
      if (settled) return;
      settled = true;
      resolve({ cancelled, items: cancelled ? [] : items });
    };

    req.onsuccess = () => {
      if (signal && signal.aborted) {
        finish(true);
        return;
      }
      const cursor = req.result;
      if (!cursor) {
        finish(false);
        return;
      }
      if (!advanced) {
        advanced = true;
        cursor.advance(safeOffset);
        return;
      }
      items.push(cursor.value);
      if (items.length >= safeLimit) {
        finish(false);
        return;
      }
      cursor.continue();
    };

    req.onerror = () => {
      if (!settled) {
        settled = true;
        reject(req.error || new Error('Kurzoros oldalbetöltés sikertelen.'));
      }
    };
    tx.onabort = () => {
      if (signal && signal.aborted) {
        finish(true);
      } else if (!settled) {
        settled = true;
        reject(tx.error || new Error('Az adatlekérés megszakadt.'));
      }
    };
  });
}

/**
 * Streams through matching records via an IndexedDB cursor (narrowed by filter index
 * whenever available) without retaining full stamp records in memory. Collects only
 * minimal { id, k } sort keys + scalar totalPieces, and supports mid-scan cancellation.
 * @param {{
 *   search?: string,
 *   filterType?: string,
 *   filterCondition?: string,
 *   filterSeries?: string,
 *   sortBy?: string,
 *   signal?: AbortSignal | null
 * }} [query]
 * @returns {Promise<{ cancelled: boolean, ids: string[], totalCount: number, totalPieces: number }>}
 */
export async function queryMatchedStampIds(query = {}) {
  const {
    search = '',
    filterType = '',
    filterCondition = '',
    filterSeries = '',
    sortBy = 'modositva-desc',
    signal = null
  } = query;

  if (signal && signal.aborted) {
    return { cancelled: true, ids: [], totalCount: 0, totalPieces: 0 };
  }

  const db = await openDB();
  const searchLower = String(search || '').trim().toLowerCase();

  return new Promise((resolve, reject) => {
    const tx = db.transaction([STAMPS_STORE], 'readonly');
    const store = tx.objectStore(STAMPS_STORE);
    const req = openNarrowedStampsCursor(store, { filterType, filterCondition, filterSeries });

    /** @type {Array<{ id: string, k: any, name: string }>} */
    const compact = [];
    let totalPieces = 0;
    let settled = false;

    const finish = (cancelled) => {
      if (settled) return;
      settled = true;
      if (cancelled) {
        resolve({ cancelled: true, ids: [], totalCount: 0, totalPieces: 0 });
        return;
      }
      compact.sort((a, b) => compareCompactSortEntries(a, b, sortBy));
      const ids = compact.map((entry) => entry.id);
      resolve({
        cancelled: false,
        ids,
        totalCount: ids.length,
        totalPieces
      });
    };

    req.onsuccess = () => {
      if (signal && signal.aborted) {
        finish(true);
        return;
      }
      const cursor = req.result;
      if (!cursor) {
        finish(false);
        return;
      }
      const val = cursor.value;
      if (val && matchesStampFilters(val, { searchLower, filterType, filterCondition, filterSeries })) {
        totalPieces += Math.max(1, Number(val.db) || 1);
        compact.push(extractCompactSortEntry(val, sortBy));
      }
      cursor.continue();
    };

    req.onerror = () => {
      if (!settled) {
        settled = true;
        reject(req.error || new Error('Kurzoros keresés sikertelen.'));
      }
    };
    tx.onabort = () => {
      if (signal && signal.aborted) {
        finish(true);
      } else if (!settled) {
        settled = true;
        reject(tx.error || new Error('A keresési tranzakció megszakadt.'));
      }
    };
  });
}

/**
 * Streams matching stamps to compute lightweight per-series summary headers without
 * keeping stamp objects in memory.
 * @param {{
 *   search?: string,
 *   filterType?: string,
 *   filterCondition?: string,
 *   filterSeries?: string,
 *   signal?: AbortSignal | null
 * }} [query]
 */
export async function getSeriesGroupsSummary(query = {}) {
  const {
    search = '',
    filterType = '',
    filterCondition = '',
    filterSeries = '',
    signal = null
  } = query;

  if (signal && signal.aborted) {
    return { cancelled: true, groups: [], totalCount: 0, totalPieces: 0 };
  }

  const db = await openDB();
  const searchLower = String(search || '').trim().toLowerCase();
  const UNGROUPED_KEY = '__NO_SERIES__';

  return new Promise((resolve, reject) => {
    const tx = db.transaction([STAMPS_STORE], 'readonly');
    const store = tx.objectStore(STAMPS_STORE);
    const req = openNarrowedStampsCursor(store, { filterType, filterCondition, filterSeries });

    /** @type {Map<string, { key: string, count: number, totalDb: number, minYear: number | null, maxYear: number | null }>} */
    const map = new Map();
    let totalCount = 0;
    let totalPieces = 0;
    let settled = false;

    const finish = (cancelled) => {
      if (settled) return;
      settled = true;
      if (cancelled) {
        resolve({ cancelled: true, groups: [], totalCount: 0, totalPieces: 0 });
        return;
      }
      const keys = Array.from(map.keys()).sort((a, b) => {
        if (a === UNGROUPED_KEY) return 1;
        if (b === UNGROUPED_KEY) return -1;
        return a.localeCompare(b, 'hu');
      });
      const groups = keys.map((k) => {
        const g = map.get(k);
        const yearSpan =
          g.minYear !== null && g.maxYear !== null
            ? g.minYear === g.maxYear
              ? `${g.minYear}`
              : `${g.minYear}–${g.maxYear}`
            : '';
        return {
          key: g.key,
          displayName: g.key === UNGROUPED_KEY ? 'Sorozat nélküli tételek' : g.key,
          count: g.count,
          totalDb: g.totalDb,
          yearSpan
        };
      });
      resolve({ cancelled: false, groups, totalCount, totalPieces });
    };

    req.onsuccess = () => {
      if (signal && signal.aborted) {
        finish(true);
        return;
      }
      const cursor = req.result;
      if (!cursor) {
        finish(false);
        return;
      }
      const val = cursor.value;
      if (val && matchesStampFilters(val, { searchLower, filterType, filterCondition, filterSeries })) {
        const qty = Math.max(1, Number(val.db) || 1);
        totalCount += 1;
        totalPieces += qty;

        const key = String(val.sorozatNeve || '').trim() || UNGROUPED_KEY;
        let entry = map.get(key);
        if (!entry) {
          entry = { key, count: 0, totalDb: 0, minYear: null, maxYear: null };
          map.set(key, entry);
        }
        entry.count += 1;
        entry.totalDb += qty;
        const yr = parseInt(val.ev, 10);
        if (!Number.isNaN(yr)) {
          entry.minYear = entry.minYear === null ? yr : Math.min(entry.minYear, yr);
          entry.maxYear = entry.maxYear === null ? yr : Math.max(entry.maxYear, yr);
        }
      }
      cursor.continue();
    };

    req.onerror = () => {
      if (!settled) {
        settled = true;
        reject(req.error || new Error('Sorozatok összesítése sikertelen.'));
      }
    };
    tx.onabort = () => {
      if (signal && signal.aborted) {
        finish(true);
      } else if (!settled) {
        settled = true;
        reject(tx.error || new Error('A sorozat-lekérdezés megszakadt.'));
      }
    };
  });
}

/**
 * Fetches a paginated slice of items belonging to ONE series group via IndexedDB cursor.
 */
export async function getSeriesItemsPage({
  seriesKey,
  search = '',
  filterType = '',
  filterCondition = '',
  filterSeries = '',
  sortBy = 'modositva-desc',
  offset = 0,
  limit = 50,
  signal = null
}) {
  if (signal && signal.aborted) {
    return { cancelled: true, total: 0, items: [] };
  }
  const db = await openDB();
  const UNGROUPED_KEY = '__NO_SERIES__';
  const targetSeries = seriesKey === UNGROUPED_KEY ? '' : String(seriesKey || '').trim();
  const searchLower = String(search || '').trim().toLowerCase();

  const matchingCompact = await new Promise((resolve, reject) => {
    const tx = db.transaction([STAMPS_STORE], 'readonly');
    const store = tx.objectStore(STAMPS_STORE);
    const req =
      targetSeries !== '' && store.indexNames.contains('sorozatNeve')
        ? store.index('sorozatNeve').openCursor(IDBKeyRange.only(targetSeries))
        : store.openCursor();

    /** @type {Array<{ id: string, k: any, name: string }>} */
    const compact = [];
    let settled = false;

    const finish = (cancelled) => {
      if (settled) return;
      settled = true;
      if (cancelled) {
        resolve(null);
        return;
      }
      compact.sort((a, b) => compareCompactSortEntries(a, b, sortBy));
      resolve(compact);
    };

    req.onsuccess = () => {
      if (signal && signal.aborted) {
        finish(true);
        return;
      }
      const cursor = req.result;
      if (!cursor) {
        finish(false);
        return;
      }
      const val = cursor.value;
      if (val) {
        const recSeries = String(val.sorozatNeve || '').trim();
        if (recSeries === targetSeries && matchesStampFilters(val, { searchLower, filterType, filterCondition, filterSeries })) {
          compact.push(extractCompactSortEntry(val, sortBy));
        }
      }
      cursor.continue();
    };

    req.onerror = () => {
      if (!settled) {
        settled = true;
        reject(req.error || new Error('Sorozat tételeinek betöltése sikertelen.'));
      }
    };
  });

  if (!matchingCompact || (signal && signal.aborted)) {
    return { cancelled: true, total: 0, items: [] };
  }

  const sliceIds = matchingCompact.slice(offset, offset + limit).map((e) => e.id);
  const items = await getStampsByIds(sliceIds);
  return { cancelled: false, total: matchingCompact.length, items };
}

/**
 * Computes full collection statistics strictly via streaming IndexedDB cursors
 * without loading full stamp records or image Blobs into memory.
 * @param {{ signal?: AbortSignal | null }} [options]
 */
export async function getCollectionSummary({ signal = null } = {}) {
  if (signal && signal.aborted) {
    return null;
  }
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STAMPS_STORE, IMAGES_STORE], 'readonly');
    const stampsStore = tx.objectStore(STAMPS_STORE);
    const imagesStore = tx.objectStore(IMAGES_STORE);

    let totalRecords = 0;
    let totalPieces = 0;
    let mintPieces = 0;
    let usedPieces = 0;
    let totalValue = 0;
    const seriesSet = new Set();
    /** @type {Map<string, { records: number, pieces: number }>} */
    const byCondition = new Map();
    /** @type {Map<string, { records: number, pieces: number }>} */
    const byType = new Map();
    /** @type {Set<string>} */
    const imageRefs = new Set();

    let stampsDone = false;
    let imagesDone = false;
    let settled = false;

    const tryFinish = (cancelled = false) => {
      if (settled) return;
      if (cancelled) {
        settled = true;
        resolve(null);
        return;
      }
      if (stampsDone && imagesDone) {
        settled = true;
        resolve({
          totalRecords,
          totalPieces,
          mintPieces,
          usedPieces,
          totalValue,
          seriesCount: seriesSet.size,
          stampsWithImagesCount: imageRefs.size,
          byCondition,
          byType
        });
      }
    };

    const stampsReq = stampsStore.openCursor();
    stampsReq.onsuccess = () => {
      if (signal && signal.aborted) {
        tryFinish(true);
        return;
      }
      const cursor = stampsReq.result;
      if (!cursor) {
        stampsDone = true;
        tryFinish(false);
        return;
      }
      const s = cursor.value;
      if (s) {
        totalRecords += 1;
        const qty = Math.max(1, Number(s.db) || 1);
        totalPieces += qty;

        const cond = String(s.allapot || 'egyéb').trim();
        const condNorm = cond.toLowerCase();
        if (condNorm === 'postatiszta') mintPieces += qty;
        if (condNorm === 'pecsétes' || condNorm === 'pecsetes') usedPieces += qty;

        const cEntry = byCondition.get(cond) || { records: 0, pieces: 0 };
        cEntry.records += 1;
        cEntry.pieces += qty;
        byCondition.set(cond, cEntry);

        const typ = String(s.tipus || 'egyéb').trim();
        const tEntry = byType.get(typ) || { records: 0, pieces: 0 };
        tEntry.records += 1;
        tEntry.pieces += qty;
        byType.set(typ, tEntry);

        if (s.sorozatNeve && String(s.sorozatNeve).trim()) {
          seriesSet.add(String(s.sorozatNeve).trim());
        }
        if (s.becsultErtek !== null && s.becsultErtek !== undefined && !Number.isNaN(Number(s.becsultErtek))) {
          totalValue += Number(s.becsultErtek);
        }
      }
      cursor.continue();
    };
    stampsReq.onerror = () => {
      if (!settled) {
        settled = true;
        reject(stampsReq.error || new Error('Összesítés olvasása sikertelen.'));
      }
    };

    // Count unique photographed stamps via key cursor ONLY (zero Blob reads!)
    const imgKeyReq =
      typeof imagesStore.openKeyCursor === 'function'
        ? imagesStore.openKeyCursor()
        : imagesStore.openCursor();

    imgKeyReq.onsuccess = () => {
      if (signal && signal.aborted) {
        tryFinish(true);
        return;
      }
      const cursor = imgKeyReq.result;
      if (!cursor) {
        imagesDone = true;
        tryFinish(false);
        return;
      }
      const pk = String(cursor.primaryKey ?? cursor.key ?? '');
      const ownerKey = pk.replace(/_(front|back)$/, '');
      if (ownerKey) imageRefs.add(ownerKey);
      cursor.continue();
    };
    imgKeyReq.onerror = () => {
      imagesDone = true;
      tryFinish(false);
    };
  });
}

/**
 * Streams lightweight stamp metadata records (no image Blobs) plus image-presence
 * flags for the Atlas view (regions, countries, chronology).
 * @param {{ signal?: AbortSignal | null }} [options]
 */
export async function getAtlasStampSummaries({ signal = null } = {}) {
  if (signal && signal.aborted) {
    return null;
  }
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STAMPS_STORE, IMAGES_STORE], 'readonly');
    const stampsStore = tx.objectStore(STAMPS_STORE);
    const imagesStore = tx.objectStore(IMAGES_STORE);

    /** @type {Array<Record<string, any>>} */
    const rows = [];
    /** @type {Set<string>} */
    const frontImageRefs = new Set();

    let stampsDone = false;
    let imagesDone = false;
    let settled = false;

    const tryFinish = (cancelled = false) => {
      if (settled) return;
      if (cancelled) {
        settled = true;
        resolve(null);
        return;
      }
      if (stampsDone && imagesDone) {
        settled = true;
        for (const r of rows) {
          r.hasImage = Boolean(
            (r.uuid && frontImageRefs.has(r.uuid)) || frontImageRefs.has(r.id)
          );
        }
        resolve(rows);
      }
    };

    const stampsReq = stampsStore.openCursor();
    stampsReq.onsuccess = () => {
      if (signal && signal.aborted) {
        tryFinish(true);
        return;
      }
      const cursor = stampsReq.result;
      if (!cursor) {
        stampsDone = true;
        tryFinish(false);
        return;
      }
      const s = cursor.value;
      if (s && s.id) {
        rows.push({
          id: s.id,
          uuid: s.uuid || '',
          megnevezes: s.megnevezes || '',
          ev: s.ev || '',
          db: Math.max(1, Number(s.db) || 1),
          sorozatNeve: s.sorozatNeve || '',
          tipus: s.tipus || '',
          allapot: s.allapot || '',
          katalogusszam: s.katalogusszam || '',
          wnsSzam: s.wnsSzam || '',
          colnectSzam: s.colnectSzam || '',
          hely: s.hely || '',
          megjegyzes: s.megjegyzes || '',
          orszag: s.orszag || '',
          hasImage: false
        });
      }
      cursor.continue();
    };
    stampsReq.onerror = () => {
      if (!settled) {
        settled = true;
        reject(stampsReq.error || new Error('Atlasz adatok olvasása sikertelen.'));
      }
    };

    const imgKeyReq =
      typeof imagesStore.openKeyCursor === 'function'
        ? imagesStore.openKeyCursor()
        : imagesStore.openCursor();

    imgKeyReq.onsuccess = () => {
      if (signal && signal.aborted) {
        tryFinish(true);
        return;
      }
      const cursor = imgKeyReq.result;
      if (!cursor) {
        imagesDone = true;
        tryFinish(false);
        return;
      }
      const pk = String(cursor.primaryKey ?? cursor.key ?? '');
      const ownerKey = pk.replace(/_(front|back)$/, '');
      if (ownerKey) frontImageRefs.add(ownerKey);
      cursor.continue();
    };
    imgKeyReq.onerror = () => {
      imagesDone = true;
      tryFinish(false);
    };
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

        const putNormalizedImage = (uuid, id, side, blob, nowIso, fallbackMime, hashes = null) => {
          const targetKey = `${uuid}_${side}`;
          const candidates = findSideCandidates(uuid, id, side);
          for (const old of candidates) {
            if (old.id !== targetKey) {
              imagesStore.delete(old.id);
              unindexImage(old.id);
              delete importImageHashEntries[old.id];
            }
          }
          const resolvedHashes = hashes || {};
          const imgRecord = {
            id: targetKey,
            stampUuid: uuid,
            stampId: id,
            side,
            blob,
            mimeType: (blob && blob.type) || fallbackMime || 'image/jpeg',
            sha256: String(resolvedHashes.sha256 || ''),
            rawSha256: String(resolvedHashes.rawSha256 || resolvedHashes.sha256 || ''),
            dhash: String(resolvedHashes.dhash || ''),
            ahash: String(resolvedHashes.ahash || ''),
            colorSig: String(resolvedHashes.colorSig || ''),
            isFlat: Boolean(resolvedHashes.isFlat),
            width: Number(resolvedHashes.width) || 0,
            height: Number(resolvedHashes.height) || 0,
            updatedAt: nowIso
          };
          unindexImage(targetKey);
          imagesStore.put(imgRecord);
          indexImage(imgRecord);
          if (imgRecord.sha256 || imgRecord.dhash) {
            importImageHashEntries[targetKey] = {
              id: targetKey,
              stampUuid: uuid,
              stampId: id,
              side,
              sha256: imgRecord.sha256,
              rawSha256: imgRecord.rawSha256,
              dhash: imgRecord.dhash,
              ahash: imgRecord.ahash,
              colorSig: imgRecord.colorSig,
              isFlat: imgRecord.isFlat,
              width: imgRecord.width,
              height: imgRecord.height
            };
          } else {
            delete importImageHashEntries[targetKey];
          }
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
            if (existingCanonical.sha256 || existingCanonical.dhash) {
              importImageHashEntries[targetKey] = {
                id: targetKey,
                stampUuid: uuid,
                stampId: id,
                side,
                sha256: String(existingCanonical.sha256 || ''),
                rawSha256: String(existingCanonical.rawSha256 || existingCanonical.sha256 || ''),
                dhash: String(existingCanonical.dhash || ''),
                ahash: String(existingCanonical.ahash || ''),
                colorSig: String(existingCanonical.colorSig || ''),
                isFlat: Boolean(existingCanonical.isFlat),
                width: Number(existingCanonical.width) || 0,
                height: Number(existingCanonical.height) || 0
              };
            }
            return;
          }

          const candidates = findSideCandidates(uuid, id, side).filter((c) => c && c.blob);
          if (candidates.length === 0) return;

          const source = candidates[0];
          putNormalizedImage(uuid, id, side, source.blob, source.updatedAt || nowIso, source.mimeType, source);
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
              wnsSzam: normalizeWnsNumberInput(item.record.wnsSzam),
              colnectSzam: normalizeColnectNumberInput(item.record.colnectSzam),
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
        if (metaStore) {
          metaStore.put({
            key: META_IMAGE_HASHES_KEY,
            entries: importImageHashEntries,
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
    const importHashesReq = !replaceAll && metaStore ? metaStore.get(META_IMAGE_HASHES_KEY) : null;
    const existingImagesReq = replaceAll ? null : imagesStore.getAll();

    let stampsList = null;
    let imagesList = [];
    let metaExistingRec = null;
    /** @type {Record<string, any>} */
    let importImageHashEntries = {};
    let stampsDone = false;
    let imagesDone = !existingImagesReq;
    let metaDone = !metaReq;
    let importHashesDone = !importHashesReq;

    const tryStartBatch = () => {
      if (!stampsDone || !imagesDone || !metaDone || !importHashesDone) return;
      let historicalMaxSeq = metaExistingRec ? normalizeSequenceWatermark(metaExistingRec.maxSeq) : 0;
      for (const s of stampsList || []) {
        const n = parseIdSequence(s && s.id);
        if (n > historicalMaxSeq) historicalMaxSeq = n;
      }

      if (replaceAll) {
        importImageHashEntries = {};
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

    if (importHashesReq) {
      importHashesReq.onsuccess = () => {
        const res = importHashesReq.result;
        importImageHashEntries =
          res && res.entries && typeof res.entries === 'object' ? { ...res.entries } : {};
        importHashesDone = true;
        tryStartBatch();
      };
      importHashesReq.onerror = () => {
        importImageHashEntries = {};
        importHashesDone = true;
        tryStartBatch();
      };
    }

    tx.onerror = () => reject(customAbortError || tx.error || new Error('Sikertelen importálás.'));
    tx.onabort = () => reject(customAbortError || tx.error || new Error('Az importálási tranzakció megszakadt.'));
  });
}
