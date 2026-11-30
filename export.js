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

function escapeCsvCell(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (str.includes(';') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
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

/**
 * Generates the ZIP Blob containing images named {id}.jpg (and {id}_h.jpg if back side is present).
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

  const ZIP_SAFE_FILENAME_PATTERN = /^B\d+(?:_h)?\.jpg$/;

  // Pass 1: active images linked by stampUuid take strict priority
  for (const img of images) {
    if (!img || !img.blob || !img.stampUuid) continue;
    const rawDisplayId = uuidToId.get(img.stampUuid);
    if (!rawDisplayId || !isValidStampId(rawDisplayId)) continue;

    const displayId = String(rawDisplayId).trim();
    const isBack = img.side === 'back' || String(img.id).endsWith('_back');
    const fileName = isBack ? `${displayId}_h.jpg` : `${displayId}.jpg`;
    if (!ZIP_SAFE_FILENAME_PATTERN.test(fileName)) continue;

    const buffer = await img.blob.arrayBuffer();
    files[fileName] = new Uint8Array(buffer);
    lockedByActiveUuid.add(fileName);
  }

  // Pass 2: fallback by stampId only for legacy/unowned images whose target slot isn't already owned by an active UUID
  for (const img of images) {
    if (!img || !img.blob) continue;
    if (img.stampUuid && uuidToId.has(img.stampUuid)) continue;
    const rawDisplayId = img.stampId && validIds.has(img.stampId) ? img.stampId : null;
    if (!rawDisplayId || !isValidStampId(rawDisplayId)) continue;

    const displayId = String(rawDisplayId).trim();
    const isBack = img.side === 'back' || String(img.id).endsWith('_back');
    const fileName = isBack ? `${displayId}_h.jpg` : `${displayId}.jpg`;
    if (!ZIP_SAFE_FILENAME_PATTERN.test(fileName)) continue;
    if (lockedByActiveUuid.has(fileName) || files[fileName]) continue;

    const buffer = await img.blob.arrayBuffer();
    files[fileName] = new Uint8Array(buffer);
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
 * Imports CSV and/or ZIP files back into IndexedDB in a single atomic transaction.
 * @param {{ csvFile?: File|null, zipFile?: File|null, replaceAll?: boolean }} params
 */
export async function importCollection({ csvFile = null, zipFile = null, replaceAll = false }) {
  if (!csvFile && !zipFile) {
    throw new Error('Válassz legalább egy CSV vagy egy képeket tartalmazó ZIP fájlt.');
  }

  let csvText = '';
  if (csvFile) {
    csvText = await csvFile.text();
  }

  /** @type {Map<string, { frontBlob?: Blob, backBlob?: Blob }>} */
  const imageMap = new Map();

  if (zipFile) {
    const fflate = await loadFflate();
    const buf = new Uint8Array(await zipFile.arrayBuffer());
    const entries = fflate.unzipSync(buf);

    for (const [rawPath, bytes] of Object.entries(entries)) {
      if (!bytes || bytes.length === 0) continue;
      const baseName = rawPath.split('/').pop() || rawPath;
      if (!baseName || baseName.startsWith('._')) continue;

      if (!csvText && baseName.toLowerCase().endsWith('.csv')) {
        csvText = new TextDecoder('utf-8').decode(bytes);
        continue;
      }

      const imgMatch = /^(.+?)(?:_(h|hatoldal|back))?\.(jpe?g|png|webp)$/i.exec(baseName);
      if (!imgMatch) continue;

      const stampId = imgMatch[1].trim();
      const isBack = Boolean(imgMatch[2]);
      const ext = imgMatch[3].toLowerCase();
      const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
      const blob = new Blob([bytes], { type: mime });

      const current = imageMap.get(stampId) || {};
      if (isBack) {
        current.backBlob = blob;
      } else {
        current.frontBlob = blob;
      }
      imageMap.set(stampId, current);
    }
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
