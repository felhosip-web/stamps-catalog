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

const ZIP_READ_WINDOW_BYTES = 256 * 1024;

function formatLimitMiB(bytes) {
  return Math.max(1, Math.round(bytes / (1024 * 1024)));
}

/**
 * Az fflate@0.8.2 szinkron UnzipPassThrough és UnzipInflate osztályai nem rendelkeznek `.terminate()`
 * metódussal, így a nyers Unzip `file.terminate()` hívása hatástalan maradna.
 * Fontos korlátozás: a szinkron `Inflate.prototype.push()` az `inflt()` ciklust az egész bemeneti
 * szeletre (legfeljebb `UNZIP_CHUNK_BYTES = 8 KiB`) szinkron módon lefuttatja még az `ondata`
 * meghívása előtt, ezért egy *már futó* `push()` hívás futás közben nem szakítható meg.
 * Ezen csomagolók `terminate()` metódusa a belső `_inner` dekóder elengedésével (`null`) azt
 * garantálja, hogy megszakítás után *további* `_inner.push()` hívás és dekódolás már ne fusson le
 * (tehát nem pusztán a külső `ondata` callback szűréséről van szó).
 */
export function createTerminableZipDecoders(fflate) {
  class TerminableUnzipPassThrough {
    constructor() {
      this._terminated = false;
      this._inner = new fflate.UnzipPassThrough();
      /** @type {((err: any, dat: Uint8Array | null, final: boolean) => void) | null} */
      this.ondata = null;
      this._inner.ondata = (err, chunk, final) => {
        if (!this._terminated && typeof this.ondata === 'function') {
          this.ondata(err, chunk, final);
        }
      };
    }

    push(chunk, final) {
      if (this._terminated || !this._inner) return;
      this._inner.push(chunk, final);
    }

    terminate() {
      this._terminated = true;
      this._inner = null;
      this.ondata = null;
    }
  }
  TerminableUnzipPassThrough.compression = 0;

  class TerminableUnzipInflate {
    constructor() {
      this._terminated = false;
      this._inner = new fflate.UnzipInflate();
      /** @type {((err: any, dat: Uint8Array | null, final: boolean) => void) | null} */
      this.ondata = null;
      this._inner.ondata = (err, chunk, final) => {
        if (!this._terminated && typeof this.ondata === 'function') {
          this.ondata(err, chunk, final);
        }
      };
    }

    push(chunk, final) {
      if (this._terminated || !this._inner) return;
      this._inner.push(chunk, final);
    }

    terminate() {
      this._terminated = true;
      this._inner = null;
      this.ondata = null;
    }
  }
  TerminableUnzipInflate.compression = 8;

  return { TerminableUnzipPassThrough, TerminableUnzipInflate };
}

/**
 * Streaming módon, valódi kibontott bájtszámlálással és felesleges köztes tömbmásolások nélkül
 * dolgozza fel a ZIP archívumot; korlát-túllépéskor leállítja a dekódert és megszakítja az olvasást.
 * @param {File} zipFile
 * @param {{ hasExternalCsv: boolean, onStats?: (stats: any) => void }} options
 */
async function extractZipSafely(zipFile, { hasExternalCsv, onStats }) {
  const stats = {
    compressedTotalBytes: typeof zipFile.size === 'number' ? zipFile.size : null,
    compressedBytesFed: 0,
    entriesSeen: 0,
    entriesCompleted: 0,
    uncompressedBytesProcessed: 0,
    uncompressedBytesObserved: 0,
    maxChunkUncompressedBytes: 0,
    decoderTerminations: 0,
    aborted: false
  };

  /** @type {Map<string, { frontBlob?: Blob, backBlob?: Blob }>} */
  const imageMap = new Map();
  let csvFromZip = '';
  let csvFound = false;
  let totalUncompressedBytes = 0;
  /** @type {Error | null} */
  let abortError = null;
  /** @type {Set<() => void>} */
  const activeTerminators = new Set();

  const abortExtraction = (err) => {
    if (!abortError) {
      abortError = err instanceof Error ? err : new Error(String(err));
      stats.aborted = true;
    }
    for (const term of activeTerminators) {
      try {
        term();
      } catch {
        // ignore cleanup error
      }
    }
    activeTerminators.clear();
  };

  try {
    if (typeof zipFile.size === 'number' && zipFile.size > ZIP_IMPORT_LIMITS.MAX_COMPRESSED_BYTES) {
      throw new Error(
        `A ZIP archívum túl nagy. A megengedett legnagyobb tömörített fájlméret ${formatLimitMiB(ZIP_IMPORT_LIMITS.MAX_COMPRESSED_BYTES)} MB.`
      );
    }

    const fflate = await loadFflate();
    const { TerminableUnzipPassThrough, TerminableUnzipInflate } = createTerminableZipDecoders(fflate);

    const unzipper = new fflate.Unzip((file) => {
      if (abortError) return;

      stats.entriesSeen += 1;
      if (stats.entriesSeen > ZIP_IMPORT_LIMITS.MAX_ENTRY_COUNT) {
        abortExtraction(
          new Error(
            `A ZIP archívum túl sok bejegyzést tartalmaz (maximum ${ZIP_IMPORT_LIMITS.MAX_ENTRY_COUNT} engedélyezett).`
          )
        );
        return;
      }

      const rawPath = String(file.name || '');
      if (!rawPath || rawPath.endsWith('/')) return;

      const baseName = rawPath.split('/').pop() || rawPath;
      if (!baseName || baseName.startsWith('._')) return;

      const isCsv = !hasExternalCsv && !csvFound && baseName.toLowerCase().endsWith('.csv');
      const imgMatch = !isCsv ? /^(.+?)(?:_(h|hatoldal|back))?\.(jpe?g|png|webp)$/i.exec(baseName) : null;
      if (!isCsv && !imgMatch) return;

      if (file.compression !== 0 && file.compression !== 8) {
        abortExtraction(
          new Error(`A ZIP egyik bejegyzése ("${baseName}") nem támogatott tömörítési módot használ.`)
        );
        return;
      }

      if (isCsv) csvFound = true;

      const entryLimit = imgMatch ? ZIP_IMPORT_LIMITS.MAX_IMAGE_ENTRY_BYTES : ZIP_IMPORT_LIMITS.MAX_ENTRY_BYTES;
      let entryBytes = 0;
      /** @type {Uint8Array[]} */
      let entryChunks = [];
      /** @type {TextDecoder | null} */
      const csvDecoder = isCsv ? new TextDecoder('utf-8') : null;
      /** @type {string[]} */
      let csvParts = [];

      const terminateEntry = () => {
        entryChunks.length = 0;
        csvParts.length = 0;
        file.ondata = () => {};
        try {
          if (typeof file.terminate === 'function') {
            file.terminate();
            stats.decoderTerminations += 1;
          }
        } catch {
          // ignore
        }
      };
      activeTerminators.add(terminateEntry);

      file.ondata = (err, chunk, final) => {
        if (abortError) {
          entryChunks.length = 0;
          csvParts.length = 0;
          return;
        }
        if (err) {
          entryChunks.length = 0;
          csvParts.length = 0;
          abortExtraction(
            new Error(`A ZIP archívum egyik fájlja ("${baseName}") sérült vagy hibásan tömörített.`)
          );
          return;
        }

        if (chunk && chunk.length > 0) {
          stats.uncompressedBytesObserved += chunk.length;
          if (chunk.length > stats.maxChunkUncompressedBytes) {
            stats.maxChunkUncompressedBytes = chunk.length;
          }
          const nextEntryBytes = entryBytes + chunk.length;
          const nextTotalBytes = totalUncompressedBytes + chunk.length;

          if (nextEntryBytes > entryLimit) {
            abortExtraction(
              new Error(
                imgMatch
                  ? `A ZIP archívumban található kép ("${baseName}") kibontott mérete meghaladja a megengedett ${formatLimitMiB(ZIP_IMPORT_LIMITS.MAX_IMAGE_ENTRY_BYTES)} MB korlátot.`
                  : `A ZIP archívumban található fájl ("${baseName}") kibontott mérete meghaladja a megengedett ${formatLimitMiB(ZIP_IMPORT_LIMITS.MAX_ENTRY_BYTES)} MB korlátot.`
              )
            );
            return;
          }

          if (nextTotalBytes > ZIP_IMPORT_LIMITS.MAX_TOTAL_UNCOMPRESSED_BYTES) {
            abortExtraction(
              new Error(
                `A ZIP archívum kibontott adatai meghaladják a megengedett ${formatLimitMiB(ZIP_IMPORT_LIMITS.MAX_TOTAL_UNCOMPRESSED_BYTES)} MB összméretet.`
              )
            );
            return;
          }

          entryBytes = nextEntryBytes;
          totalUncompressedBytes = nextTotalBytes;
          stats.uncompressedBytesProcessed = totalUncompressedBytes;

          if (csvDecoder) {
            // Streaming UTF-8 dekódolás: elkerüli a nyers bájtpuffer megtartását és az összefűző másolást
            csvParts.push(csvDecoder.decode(chunk, { stream: true }));
          } else {
            // Képeknél a szeleteket közvetlenül a Blob konstruktor kapja meg, így elmarad a köztes Uint8Array összefűzés
            entryChunks.push(chunk);
          }
        }

        if (final) {
          activeTerminators.delete(terminateEntry);
          stats.entriesCompleted += 1;

          if (entryBytes === 0) {
            entryChunks.length = 0;
            csvParts.length = 0;
            return;
          }

          if (csvDecoder) {
            const tail = csvDecoder.decode();
            if (tail) csvParts.push(tail);
            csvFromZip = csvParts.join('');
            csvParts.length = 0;
            return;
          }

          if (imgMatch) {
            const stampId = imgMatch[1].trim();
            const isBack = Boolean(imgMatch[2]);
            const ext = imgMatch[3].toLowerCase();
            const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
            const blob = new Blob(/** @type {BlobPart[]} */ (entryChunks), { type: mime });
            entryChunks.length = 0;

            const current = imageMap.get(stampId) || {};
            if (isBack) {
              current.backBlob = blob;
            } else {
              current.frontBlob = blob;
            }
            imageMap.set(stampId, current);
          }
        }
      };

      file.start();
    });

    unzipper.register(TerminableUnzipPassThrough);
    unzipper.register(TerminableUnzipInflate);

    const pushWindowToUnzipper = (windowBytes, isLastWindow) => {
      const chunkSize = ZIP_IMPORT_LIMITS.UNZIP_CHUNK_BYTES;
      if (windowBytes.length === 0) {
        if (isLastWindow) {
          unzipper.push(windowBytes, true);
        }
        return;
      }
      for (let offset = 0; offset < windowBytes.length; offset += chunkSize) {
        if (abortError) break;
        const end = Math.min(offset + chunkSize, windowBytes.length);
        const slice = windowBytes.subarray(offset, end);
        stats.compressedBytesFed += slice.length;
        unzipper.push(slice, isLastWindow && end >= windowBytes.length);
      }
    };

    try {
      if (typeof zipFile.slice === 'function' && typeof zipFile.size === 'number') {
        const fileSize = zipFile.size;
        stats.compressedTotalBytes = fileSize;
        if (fileSize === 0) {
          unzipper.push(new Uint8Array(0), true);
        } else {
          let readOffset = 0;
          while (readOffset < fileSize && !abortError) {
            const windowEnd = Math.min(readOffset + ZIP_READ_WINDOW_BYTES, fileSize);
            const sliceBuf = new Uint8Array(await zipFile.slice(readOffset, windowEnd).arrayBuffer());
            if (readOffset + sliceBuf.byteLength > ZIP_IMPORT_LIMITS.MAX_COMPRESSED_BYTES) {
              abortExtraction(
                new Error(
                  `A ZIP archívum túl nagy. A megengedett legnagyobb tömörített fájlméret ${formatLimitMiB(ZIP_IMPORT_LIMITS.MAX_COMPRESSED_BYTES)} MB.`
                )
              );
              break;
            }
            pushWindowToUnzipper(sliceBuf, windowEnd >= fileSize);
            readOffset = windowEnd;
          }
        }
      } else {
        const buf = new Uint8Array(await zipFile.arrayBuffer());
        stats.compressedTotalBytes = buf.byteLength;
        if (buf.byteLength > ZIP_IMPORT_LIMITS.MAX_COMPRESSED_BYTES) {
          throw new Error(
            `A ZIP archívum túl nagy. A megengedett legnagyobb tömörített fájlméret ${formatLimitMiB(ZIP_IMPORT_LIMITS.MAX_COMPRESSED_BYTES)} MB.`
          );
        }
        pushWindowToUnzipper(buf, true);
      }
    } catch (err) {
      if (!abortError) {
        abortExtraction(
          new Error(
            'A ZIP archívum sérült vagy hibás formátumú.' + (err && err.message ? ` (${err.message})` : '')
          )
        );
      }
    }

    if (abortError) {
      imageMap.clear();
      csvFromZip = '';
      throw abortError;
    }

    return { imageMap, csvFromZip };
  } finally {
    if (typeof onStats === 'function') {
      onStats({ ...stats });
    }
  }
}

/**
 * Imports CSV and/or ZIP files back into IndexedDB in a single atomic transaction.
 * @param {{ csvFile?: File|null, zipFile?: File|null, replaceAll?: boolean }} params
 * @param {{ onStats?: (stats: any) => void }} [internalHooks]
 */
export async function importCollection({ csvFile = null, zipFile = null, replaceAll = false }, internalHooks = undefined) {
  if (!csvFile && !zipFile) {
    throw new Error('Válassz legalább egy CSV vagy egy képeket tartalmazó ZIP fájlt.');
  }

  let csvText = '';
  if (csvFile) {
    csvText = await csvFile.text();
  }

  /** @type {Map<string, { frontBlob?: Blob, backBlob?: Blob }>} */
  let imageMap = new Map();

  if (zipFile) {
    const extracted = await extractZipSafely(zipFile, {
      hasExternalCsv: Boolean(csvText),
      onStats: internalHooks && typeof internalHooks.onStats === 'function' ? internalHooks.onStats : undefined
    });
    imageMap = extracted.imageMap;
    if (!csvText && extracted.csvFromZip) {
      csvText = extracted.csvFromZip;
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
