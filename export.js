import {
  getAllImages,
  getAllStamps,
  importBatchInTransaction,
  isValidStampId,
  parseIdSequence,
  recordExportSuccess
} from './db.js';

const FFLATE_CDN_URL = 'https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/browser.js';

/** @type {any} */
let fflateModulePromise = null;

/**
 * Loads fflate from CDN (cached by service worker once fetched).
 */
export async function loadFflate() {
  if (!fflateModulePromise) {
    fflateModulePromise = import(/* @vite-ignore */ FFLATE_CDN_URL).catch((err) => {
      fflateModulePromise = null;
      throw new Error(
        'A ZIP-kezelő (fflate) betöltése sikertelen. Ellenőrizd az internetkapcsolatot az első használathoz.' +
          (err && err.message ? ` (${err.message})` : '')
      );
    });
  }
  return fflateModulePromise;
}

const CSV_HEADERS = [
  'id',
  'uuid',
  'év',
  'megnevezés',
  'sorozatNeve',
  'típus',
  'állapot',
  'db',
  'katalógusszám',
  'blokkSorszám',
  'hely',
  'becsültÉrték',
  'megjegyzés',
  'létrehozva',
  'módosítva'
];

const FORMULA_TRIGGER_PATTERN = /^[\s\u0000-\u001F\u007F-\u009F\u200B-\u200D\u2060\uFEFF]*[=+\-@\t\r]/;

export function escapeCsvCell(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  const isFormulaRisk = FORMULA_TRIGGER_PATTERN.test(str);
  const neutralized = isFormulaRisk ? `'${str}` : str;

  if (
    isFormulaRisk ||
    neutralized.includes(';') ||
    neutralized.includes(',') ||
    neutralized.includes('"') ||
    neutralized.includes('\n') ||
    neutralized.includes('\r') ||
    neutralized.includes('\t')
  ) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

export function buildCsvContent(stamps) {
  const sorted = [...stamps].sort((a, b) => {
    const na = parseIdSequence(a.id);
    const nb = parseIdSequence(b.id);
    if (na && nb && na !== nb) return na - nb;
    return String(a.id).localeCompare(String(b.id), 'hu');
  });

  const rows = [CSV_HEADERS.join(';')];
  for (const s of sorted) {
    rows.push(
      [
        escapeCsvCell(s.id),
        escapeCsvCell(s.uuid),
        escapeCsvCell(s.ev),
        escapeCsvCell(s.megnevezes),
        escapeCsvCell(s.sorozatNeve),
        escapeCsvCell(s.tipus),
        escapeCsvCell(s.allapot),
        escapeCsvCell(s.db ?? 1),
        escapeCsvCell(s.katalogusszam),
        escapeCsvCell(s.blokkSorszam),
        escapeCsvCell(s.hely),
        escapeCsvCell(s.becsultErtek === null || s.becsultErtek === undefined ? '' : s.becsultErtek),
        escapeCsvCell(s.megjegyzes),
        escapeCsvCell(s.letrehozva),
        escapeCsvCell(s.modositva)
      ].join(';')
    );
  }

  // UTF-8 BOM + CRLF line endings for seamless Excel / LibreOffice import
  return '\uFEFF' + rows.join('\r\n');
}

export function formatDateStamp() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  setTimeout(() => {
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, 1500);
}

/**
 * Generates the CSV Blob (UTF-8 BOM, semicolon-delimited).
 */
export async function exportCsvBlob() {
  const stamps = await getAllStamps();
  const csvString = buildCsvContent(stamps);
  const blob = new Blob([csvString], { type: 'text/csv;charset=utf-8;' });
  return { blob, count: stamps.length };
}

const EXPORT_IMAGE_MAGIC_BYTES = 12;

export const EXPORT_MIME_TO_EXTENSION = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp'
});

export const ZIP_SAFE_FILENAME_PATTERN = /^B\d+(?:_h)?\.(?:jpg|png|gif|webp)$/;

/**
 * Bináris magic byte fejléc alapján felismeri a támogatott képformátum MIME-típusát
 * (JPEG, PNG, GIF87a/89a, WebP). Ismeretlen vagy sérült fejléc esetén null-t ad vissza.
 * @param {Uint8Array} bytes
 * @returns {'image/jpeg'|'image/png'|'image/gif'|'image/webp'|null}
 */
export function detectExportImageMime(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // GIF87a / GIF89a: 47 49 46 38 (37|39) 61
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }

  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

/**
 * Biztonságosan meghatározza az exportálandó kép kiterjesztését és nyers bájtjait.
 * - Támogatott MIME-k: image/jpeg (.jpg), image/png (.png), image/gif (.gif), image/webp (.webp).
 * - Nem konvertálja át a kép bináris tartalmát (bájtról bájtra megőrzi).
 * - Régi rekordoknál, ahol a Blob MIME-típusa hiányzik, a bináris magic byte fejléc alapján
 *   határozza meg a formátumot; ismeretlen tartalmat nem állít be automatikusan JPEG-nek.
 * - Ha a Blob MIME-típusa nem támogatott vagy ellentmond a tényleges tartalomnak, biztonságosan kihagyja (null).
 * @param {any} img
 * @returns {Promise<{ extension: string, mime: string, bytes: Uint8Array } | null>}
 */
export async function resolveExportImageEntry(img) {
  if (!img || !img.blob || typeof img.blob.arrayBuffer !== 'function') return null;

  const blob = img.blob;
  const blobMime = String(blob.type || '').trim().toLowerCase();
  const recordMime = String(img.mimeType || '').trim().toLowerCase();

  if (blobMime && !Object.hasOwn(EXPORT_MIME_TO_EXTENSION, blobMime)) {
    return null;
  }
  if (!blobMime && recordMime && !Object.hasOwn(EXPORT_MIME_TO_EXTENSION, recordMime)) {
    return null;
  }

  /** @type {Uint8Array | null} */
  let headerBytes = null;
  /** @type {Uint8Array | null} */
  let fullBytes = null;

  if (typeof blob.slice === 'function') {
    const headerBuf = await blob.slice(0, EXPORT_IMAGE_MAGIC_BYTES).arrayBuffer();
    headerBytes = new Uint8Array(headerBuf);
  } else {
    const fullBuf = await blob.arrayBuffer();
    fullBytes = new Uint8Array(fullBuf);
    headerBytes = fullBytes.subarray(0, Math.min(EXPORT_IMAGE_MAGIC_BYTES, fullBytes.length));
  }

  const detectedMime = detectExportImageMime(headerBytes);
  if (!detectedMime) {
    return null;
  }

  if (blobMime && blobMime !== detectedMime) {
    return null;
  }

  const extension = EXPORT_MIME_TO_EXTENSION[detectedMime];
  if (!extension) {
    return null;
  }

  if (!fullBytes) {
    const fullBuf = await blob.arrayBuffer();
    fullBytes = new Uint8Array(fullBuf);
  }

  return { extension, mime: detectedMime, bytes: fullBytes };
}

/**
 * Generates the ZIP Blob containing images named {id}.{ext} (and {id}_h.{ext} if back side is present),
 * preserving the original image format (.jpg, .png, .gif, .webp) without re-encoding.
 */
export async function exportImagesZipBlob() {
  const images = await getAllImages();
  if (!images || images.length === 0) {
    return { blob: null, count: 0 };
  }

  const stamps = await getAllStamps();
  /** @type {Map<string, string>} */
  const uuidToId = new Map();
  /** @type {Set<string>} */
  const validIds = new Set();
  for (const s of stamps) {
    if (!s || !s.id) continue;
    validIds.add(s.id);
    if (s.uuid) uuidToId.set(s.uuid, s.id);
  }

  const fflate = await loadFflate();
  /** @type {Record<string, Uint8Array>} */
  const files = {};
  /** @type {Set<string>} */
  const lockedByActiveUuid = new Set();
  /** @type {Set<string>} */
  const exportedSlots = new Set();

  // Pass 1: active images linked by stampUuid take strict priority (locked by stamp slot regardless of extension)
  for (const img of images) {
    if (!img || !img.blob || !img.stampUuid) continue;
    const rawDisplayId = uuidToId.get(img.stampUuid);
    if (!rawDisplayId || !isValidStampId(rawDisplayId)) continue;

    const displayId = String(rawDisplayId).trim();
    const isBack = img.side === 'back' || String(img.id).endsWith('_back');
    const slotKey = `${displayId}_${isBack ? 'back' : 'front'}`;
    lockedByActiveUuid.add(slotKey);
    if (exportedSlots.has(slotKey)) continue;

    const resolved = await resolveExportImageEntry(img);
    if (!resolved) continue;

    const fileName = isBack
      ? `${displayId}_h.${resolved.extension}`
      : `${displayId}.${resolved.extension}`;
    if (!ZIP_SAFE_FILENAME_PATTERN.test(fileName)) continue;

    files[fileName] = resolved.bytes;
    exportedSlots.add(slotKey);
  }

  // Pass 2: fallback by stampId only for legacy/unowned images whose target slot isn't already owned by an active UUID
  for (const img of images) {
    if (!img || !img.blob) continue;
    if (img.stampUuid && uuidToId.has(img.stampUuid)) continue;
    const rawDisplayId = img.stampId && validIds.has(img.stampId) ? img.stampId : null;
    if (!rawDisplayId || !isValidStampId(rawDisplayId)) continue;

    const displayId = String(rawDisplayId).trim();
    const isBack = img.side === 'back' || String(img.id).endsWith('_back');
    const slotKey = `${displayId}_${isBack ? 'back' : 'front'}`;
    if (lockedByActiveUuid.has(slotKey) || exportedSlots.has(slotKey)) continue;

    const resolved = await resolveExportImageEntry(img);
    if (!resolved) continue;

    const fileName = isBack
      ? `${displayId}_h.${resolved.extension}`
      : `${displayId}.${resolved.extension}`;
    if (!ZIP_SAFE_FILENAME_PATTERN.test(fileName)) continue;

    files[fileName] = resolved.bytes;
    exportedSlots.add(slotKey);
  }

  const fileKeys = Object.keys(files);
  if (fileKeys.length === 0) {
    return { blob: null, count: 0 };
  }

  const zipped = fflate.zipSync(files, { level: 0 });
  const blob = new Blob([zipped], { type: 'application/zip' });
  return { blob, count: fileKeys.length };
}

/**
 * Exports CSV and (if images exist) ZIP archive, updating backup reminder metadata.
 * Returns summary and object URLs if user wants manual re-click on strict mobile browsers.
 */
export async function exportCollection({ includeCsv = true, includeZip = true } = {}) {
  const dateTag = formatDateStamp();
  const results = {
    csvCount: 0,
    imageCount: 0,
    csvFilename: `belyeggyujtemeny_${dateTag}.csv`,
    zipFilename: `belyeggyujtemeny_kepek_${dateTag}.zip`,
    csvBlob: /** @type {Blob|null} */ (null),
    zipBlob: /** @type {Blob|null} */ (null)
  };

  if (includeCsv) {
    const csvRes = await exportCsvBlob();
    results.csvCount = csvRes.count;
    results.csvBlob = csvRes.blob;
    triggerDownload(csvRes.blob, results.csvFilename);
  }

  if (includeZip) {
    const zipRes = await exportImagesZipBlob();
    results.imageCount = zipRes.count;
    results.zipBlob = zipRes.blob;
    if (zipRes.blob) {
      if (includeCsv) {
        await new Promise((r) => setTimeout(r, 350));
      }
      triggerDownload(zipRes.blob, results.zipFilename);
    }
  }

  if (includeCsv) {
    recordExportSuccess();
  }

  return results;
}

/**
 * Parses a semicolon (or comma) CSV string into rows of string arrays.
 */
export function parseCsvRows(rawText) {
  let text = rawText.replace(/^\uFEFF/, '');
  // Determine delimiter from first line
  const firstLineEnd = text.search(/\r?\n/);
  const firstLine = firstLineEnd === -1 ? text : text.slice(0, firstLineEnd);
  const semicolonCount = (firstLine.match(/;/g) || []).length;
  const commaCount = (firstLine.match(/,/g) || []).length;
  const delimiter = semicolonCount >= commaCount ? ';' : ',';

  /** @type {string[][]} */
  const rows = [];
  /** @type {string[]} */
  let currentRow = [];
  let currentVal = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          currentVal += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        currentVal += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      currentRow.push(currentVal);
      currentVal = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      currentRow.push(currentVal);
      rows.push(currentRow);
      currentRow = [];
      currentVal = '';
    } else if (ch === '\n') {
      currentRow.push(currentVal);
      rows.push(currentRow);
      currentRow = [];
      currentVal = '';
    } else {
      currentVal += ch;
    }
  }

  if (currentVal.length > 0 || currentRow.length > 0) {
    currentRow.push(currentVal);
    rows.push(currentRow);
  }

  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

function normalizeHeader(h) {
  return String(h || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

const HEADER_TO_FIELD = {
  id: 'id',
  uuid: 'uuid',
  ev: 'ev',
  year: 'ev',
  megnevezes: 'megnevezes',
  nev: 'megnevezes',
  sorozatneve: 'sorozatNeve',
  sorozat: 'sorozatNeve',
  tipus: 'tipus',
  allapot: 'allapot',
  db: 'db',
  darab: 'db',
  katalogusszam: 'katalogusszam',
  katalogus: 'katalogusszam',
  blokksorszam: 'blokkSorszam',
  hely: 'hely',
  becsultertek: 'becsultErtek',
  ertek: 'becsultErtek',
  megjegyzes: 'megjegyzes',
  letrehozva: 'letrehozva',
  modositva: 'modositva'
};

export function csvToStampRecords(csvText) {
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) return [];

  const headerFields = rows[0].map((col) => HEADER_TO_FIELD[normalizeHeader(col)] || null);
  const records = [];

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    /** @type {Record<string, any>} */
    const rec = {};
    for (let c = 0; c < headerFields.length; c++) {
      const field = headerFields[c];
      if (!field) continue;
      rec[field] = row[c] !== undefined ? row[c].trim() : '';
    }
    if (!rec.megnevezes && !rec.id && !rec.sorozatNeve) continue;
    if (rec.id && !isValidStampId(rec.id)) {
      throw new Error(
        `Érvénytelen bélyegazonosító a CSV ${i + 1}. sorában ("${rec.id}"). Elvárt formátum: B0001 (vagy hagyd üresen új azonosító generálásához).`
      );
    }
    records.push(rec);
  }

  return records;
}

/**
 * Központi ZIP-import biztonsági korlátok (STAMP-SEC2-002 DoS / memóriakimerítés ellen).
 * Szükség esetén itt hangolhatók át.
 */
export const ZIP_IMPORT_LIMITS = Object.freeze({
  /** Feltöltött ZIP archívum maximális tömörített mérete (100 MiB). */
  MAX_COMPRESSED_BYTES: 100 * 1024 * 1024,
  /** Maximális ZIP bejegyzésszám (minden bejegyzést, könyvtárat és rejtett fájlt beleértve). */
  MAX_ENTRY_COUNT: 5000,
  /** Összes feldolgozott bejegyzés maximális kibontott összmérete (150 MiB). */
  MAX_TOTAL_UNCOMPRESSED_BYTES: 150 * 1024 * 1024,
  /** Egyetlen nem-kép bejegyzés (pl. CSV) maximális kibontott mérete (20 MiB). */
  MAX_ENTRY_BYTES: 20 * 1024 * 1024,
  /** Egyetlen képfájl maximális kibontott mérete (10 MiB). */
  MAX_IMAGE_ENTRY_BYTES: 10 * 1024 * 1024,
  /** Streaming szeletméret (8 KiB) a lépésenkénti DEFLATE memória-korlátozáshoz. */
  UNZIP_CHUNK_BYTES: 8 * 1024
});

export const ZIP_READ_WINDOW_BYTES = 256 * 1024;
export const ZIP_WORKER_PROTOCOL_VERSION = 'belyegtar-zip-worker-v1';

function formatLimitMiB(bytes) {
  return Math.max(1, Math.round(bytes / (1024 * 1024)));
}

function createDefaultZipWorker() {
  if (typeof Worker !== 'function') {
    throw new Error('A böngésző nem támogatja a Web Worker alapú ZIP-feldolgozást.');
  }
  return new Worker(new URL('./zip-worker.js', import.meta.url), { type: 'module' });
}

/**
 * A teljes ZIP-feldolgozást külön Web Workerbe (zip-worker.js) szervezi ki.
 * A főszálon nem fut szinkron ZIP-dekódolás és nincs szinkron fallback.
 * Hiba, méretkorlát-túllépés vagy felhasználói megszakítás esetén a `worker.terminate()`
 * ténylegesen leállítja a háttérszálat és felszabadítja az erőforrásokat.
 *
 * @param {File} zipFile
 * @param {{
 *   hasExternalCsv: boolean,
 *   signal?: AbortSignal,
 *   onStats?: (stats: any) => void,
 *   createWorker?: () => Worker
 * }} options
 */
async function extractZipInWorker(zipFile, { hasExternalCsv, signal, onStats, createWorker }) {
  if (signal && signal.aborted) {
    throw new Error('Az importálás meg lett szakítva.');
  }

  if (typeof zipFile.size === 'number' && zipFile.size > ZIP_IMPORT_LIMITS.MAX_COMPRESSED_BYTES) {
    throw new Error(
      `A ZIP archívum túl nagy. A megengedett legnagyobb tömörített fájlméret ${formatLimitMiB(ZIP_IMPORT_LIMITS.MAX_COMPRESSED_BYTES)} MB.`
    );
  }

  /** @type {any} */
  let worker = null;
  try {
    worker = typeof createWorker === 'function' ? createWorker() : createDefaultZipWorker();
  } catch (err) {
    throw new Error(
      'A ZIP-feldolgozó háttérszál (Web Worker) indítása sikertelen.' +
        (err && err.message ? ` (${err.message})` : '')
    );
  }

  if (!worker || typeof worker.postMessage !== 'function' || typeof worker.terminate !== 'function') {
    throw new Error('A ZIP-feldolgozó háttérszál (Web Worker) nem támogatott ebben a környezetben.');
  }

  /** @type {any} */
  let lastStats = {
    compressedTotalBytes: typeof zipFile.size === 'number' ? zipFile.size : null,
    workerExecuted: false,
    workerTerminated: false,
    aborted: false
  };

  let settled = false;

  try {
    return await new Promise((resolve, reject) => {
      /** @type {(() => void) | null} */
      let abortListener = null;

      const cleanup = () => {
        if (signal && abortListener) {
          signal.removeEventListener('abort', abortListener);
          abortListener = null;
        }
        if (worker) {
          worker.onmessage = null;
          worker.onerror = null;
          worker.onmessageerror = null;
          try {
            worker.terminate();
            lastStats = { ...lastStats, workerTerminated: true };
          } catch {
            // ignore terminate error during cleanup
          }
          worker = null;
        }
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        lastStats = { ...lastStats, aborted: true };
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      const succeed = (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      if (signal) {
        abortListener = () => {
          fail(new Error('Az importálás meg lett szakítva.'));
        };
        if (signal.aborted) {
          fail(new Error('Az importálás meg lett szakítva.'));
          return;
        }
        signal.addEventListener('abort', abortListener, { once: true });
      }

      worker.onerror = (event) => {
        const msg = event && event.message ? ` (${event.message})` : '';
        fail(new Error(`A ZIP-feldolgozó háttérszál (Web Worker) futási hibával leállt.${msg}`));
      };

      worker.onmessageerror = () => {
        fail(new Error('Hiba történt a ZIP-feldolgozó háttérszál kommunikációja során.'));
      };

      worker.onmessage = async (event) => {
        if (settled) return;
        const msg = event && event.data;
        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'ready') {
          if (msg.protocolVersion !== ZIP_WORKER_PROTOCOL_VERSION) {
            fail(new Error('Inkompatibilis ZIP-feldolgozó Worker verzió. Kérjük, töltsd újra az oldalt.'));
          }
          return;
        }

        if (msg.type === 'read-slice') {
          try {
            if (typeof zipFile.slice !== 'function') {
              throw new Error('A fájl nem támogatja a szeletelt olvasást.');
            }
            const buffer = await zipFile.slice(msg.start, msg.end).arrayBuffer();
            if (settled || !worker) return;
            worker.postMessage(
              { type: 'slice-data', requestId: msg.requestId, buffer },
              [buffer]
            );
          } catch (err) {
            if (settled || !worker) return;
            worker.postMessage({
              type: 'slice-error',
              requestId: msg.requestId,
              message: err instanceof Error ? err.message : String(err)
            });
          }
          return;
        }

        if (msg.type === 'read-full') {
          try {
            const buffer = await zipFile.arrayBuffer();
            if (settled || !worker) return;
            if (buffer.byteLength > ZIP_IMPORT_LIMITS.MAX_COMPRESSED_BYTES) {
              fail(
                new Error(
                  `A ZIP archívum túl nagy. A megengedett legnagyobb tömörített fájlméret ${formatLimitMiB(ZIP_IMPORT_LIMITS.MAX_COMPRESSED_BYTES)} MB.`
                )
              );
              return;
            }
            worker.postMessage(
              { type: 'slice-data', requestId: msg.requestId, buffer },
              [buffer]
            );
          } catch (err) {
            if (settled || !worker) return;
            worker.postMessage({
              type: 'slice-error',
              requestId: msg.requestId,
              message: err instanceof Error ? err.message : String(err)
            });
          }
          return;
        }

        if (msg.type === 'error') {
          if (msg.stats && typeof msg.stats === 'object') {
            lastStats = { ...lastStats, ...msg.stats };
          }
          fail(new Error(msg.message || 'A ZIP archívum feldolgozása sikertelen.'));
          return;
        }

        if (msg.type === 'result') {
          if (msg.protocolVersion !== ZIP_WORKER_PROTOCOL_VERSION) {
            fail(new Error('Inkompatibilis ZIP-feldolgozó Worker válaszverzió. Kérjük, töltsd újra az oldalt.'));
            return;
          }
          if (msg.stats && typeof msg.stats === 'object') {
            lastStats = { ...lastStats, ...msg.stats };
          }
          const imageMap = new Map(Array.isArray(msg.images) ? msg.images : []);
          succeed({
            imageMap,
            csvFromZip: typeof msg.csvFromZip === 'string' ? msg.csvFromZip : ''
          });
        }
      };

      try {
        const isNativeBlob = typeof Blob !== 'undefined' && zipFile instanceof Blob;
        if (isNativeBlob) {
          worker.postMessage({
            type: 'start',
            protocolVersion: ZIP_WORKER_PROTOCOL_VERSION,
            hasExternalCsv,
            zipFile
          });
        } else {
          worker.postMessage({
            type: 'start',
            protocolVersion: ZIP_WORKER_PROTOCOL_VERSION,
            hasExternalCsv,
            zipMeta: {
              name: zipFile.name || 'archive.zip',
              size: typeof zipFile.size === 'number' ? zipFile.size : null,
              canSlice: typeof zipFile.slice === 'function'
            }
          });
        }
      } catch (err) {
        fail(
          new Error(
            'Nem sikerült átadni a ZIP archívumot a feldolgozó háttérszálnak.' +
              (err && err.message ? ` (${err.message})` : '')
          )
        );
      }
    });
  } finally {
    if (typeof onStats === 'function') {
      onStats({ ...lastStats });
    }
  }
}

/**
 * Imports CSV and/or ZIP files back into IndexedDB in a single atomic transaction.
 * @param {{ csvFile?: File|null, zipFile?: File|null, replaceAll?: boolean, signal?: AbortSignal }} params
 * @param {{ onStats?: (stats: any) => void, createWorker?: () => Worker }} [internalHooks]
 */
export async function importCollection(
  { csvFile = null, zipFile = null, replaceAll = false, signal = undefined },
  internalHooks = undefined
) {
  if (!csvFile && !zipFile) {
    throw new Error('Válassz legalább egy CSV vagy egy képeket tartalmazó ZIP fájlt.');
  }

  if (signal && signal.aborted) {
    throw new Error('Az importálás meg lett szakítva.');
  }

  let csvText = '';
  if (csvFile) {
    csvText = await csvFile.text();
  }

  if (signal && signal.aborted) {
    throw new Error('Az importálás meg lett szakítva.');
  }

  /** @type {Map<string, { frontBlob?: Blob, backBlob?: Blob }>} */
  let imageMap = new Map();

  if (zipFile) {
    const extracted = await extractZipInWorker(zipFile, {
      hasExternalCsv: Boolean(csvText),
      signal,
      onStats: internalHooks && typeof internalHooks.onStats === 'function' ? internalHooks.onStats : undefined,
      createWorker:
        internalHooks && typeof internalHooks.createWorker === 'function' ? internalHooks.createWorker : undefined
    });
    imageMap = extracted.imageMap;
    if (!csvText && extracted.csvFromZip) {
      csvText = extracted.csvFromZip;
    }
  }

  if (signal && signal.aborted) {
    throw new Error('Az importálás meg lett szakítva.');
  }

  const records = csvText ? csvToStampRecords(csvText) : [];
  const items = [];
  const attachedKeys = new Set();

  for (const rec of records) {
    const uuid = rec.uuid ? String(rec.uuid).trim() : '';
    const id = rec.id ? String(rec.id).trim() : '';

    const byUuidImgs = uuid && imageMap.has(uuid) ? imageMap.get(uuid) : null;
    const byIdImgs = id && id !== uuid && imageMap.has(id) ? imageMap.get(id) : null;

    if (byUuidImgs) attachedKeys.add(uuid);
    if (byIdImgs) attachedKeys.add(id);

    const frontBlob = (byUuidImgs && byUuidImgs.frontBlob) || (byIdImgs && byIdImgs.frontBlob) || null;
    const backBlob = (byUuidImgs && byUuidImgs.backBlob) || (byIdImgs && byIdImgs.backBlob) || null;

    items.push({
      record: rec,
      frontBlob,
      backBlob
    });
  }

  // If ZIP was imported without CSV (or has extra images matching existing uuid/id)
  for (const [imageKey, imgs] of imageMap.entries()) {
    if (attachedKeys.has(imageKey)) continue;
    items.push({
      imageKey,
      frontBlob: imgs.frontBlob || null,
      backBlob: imgs.backBlob || null
    });
  }

  if (items.length === 0) {
    throw new Error('Nem található feldolgozható bélyegadat vagy kép a kiválasztott fájlokban.');
  }

  return importBatchInTransaction(items, { replaceAll });
}
