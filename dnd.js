import {
  EXPORT_MIME_TO_EXTENSION,
  MAX_CSV_IMPORT_BYTES,
  ZIP_IMPORT_LIMITS,
  detectExportImageMime,
  validateCsvFileSize
} from './export.js';

const IMAGE_HEADER_BYTES = 12;
const CSV_HEADER_SAMPLE_BYTES = 512;
const ALLOWED_IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'jfif']);
const ALLOWED_CSV_MIMES = new Set([
  'text/csv',
  'application/csv',
  'application/vnd.ms-excel',
  'text/plain'
]);
const ALLOWED_CATALOG_EXTS = new Set(['csv', 'tsv', 'json', 'xml']);
const ALLOWED_CATALOG_MIMES = new Set([
  'text/csv',
  'application/csv',
  'application/vnd.ms-excel',
  'text/tab-separated-values',
  'text/plain',
  'application/json',
  'text/json',
  'application/xml',
  'text/xml'
]);
const ALLOWED_ZIP_MIMES = new Set([
  'application/zip',
  'application/x-zip-compressed',
  'multipart/x-zip',
  'application/x-zip'
]);

/**
 * Normalizes MIME type string (lowercase, strips parameters, maps image/jpg -> image/jpeg).
 * @param {string | null | undefined} mime
 * @returns {string}
 */
export function normalizeMimeType(mime) {
  const base = String(mime || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (base === 'image/jpg') return 'image/jpeg';
  return base;
}

/**
 * Extracts lowercase extension without leading dot, or empty string if none.
 * @param {string | null | undefined} filename
 * @returns {string}
 */
export function getFileExtension(filename) {
  const name = String(filename || '').trim();
  if (!name) return '';
  const lastSlash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
  const base = lastSlash >= 0 ? name.slice(lastSlash + 1) : name;
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) return '';
  return base.slice(dotIdx + 1).toLowerCase();
}

/**
 * Returns true only when DataTransfer carries actual files (never blocks text/link drags).
 * @param {DataTransfer | null | undefined} dataTransfer
 * @returns {boolean}
 */
export function hasDraggedFiles(dataTransfer) {
  if (!dataTransfer) return false;
  const types = dataTransfer.types;
  if (types) {
    if (typeof (/** @type {any} */ (types).contains) === 'function' && /** @type {any} */ (types).contains('Files')) {
      return true;
    }
    if (Array.from(types).includes('Files')) {
      return true;
    }
  }
  return Boolean(dataTransfer.files && dataTransfer.files.length > 0);
}

/**
 * Returns true if any dragged DataTransferItem represents a directory.
 * @param {DataTransfer | null | undefined} dataTransfer
 * @returns {boolean}
 */
export function hasDraggedDirectory(dataTransfer) {
  const items = dataTransfer && dataTransfer.items;
  if (!items || typeof items.length !== 'number') return false;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item && typeof item.webkitGetAsEntry === 'function') {
      try {
        const entry = item.webkitGetAsEntry();
        if (entry && entry.isDirectory) return true;
      } catch {
        // Ignore entry inspection error in restricted environments
      }
    }
  }
  return false;
}

/**
 * Reads up to maxBytes from the beginning of a Blob/File.
 * @param {Blob} file
 * @param {number} maxBytes
 * @returns {Promise<Uint8Array>}
 */
async function readLeadingBytes(file, maxBytes) {
  if (typeof file.slice === 'function') {
    const buf = await file.slice(0, maxBytes).arrayBuffer();
    return new Uint8Array(buf);
  }
  const full = await file.arrayBuffer();
  const bytes = new Uint8Array(full);
  return bytes.subarray(0, Math.min(maxBytes, bytes.length));
}

/**
 * Checks whether bytes begin with a valid ZIP local header / empty archive / spanned header signature.
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function hasZipMagicBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return false;
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return false;
  return (
    (bytes[2] === 0x03 && bytes[3] === 0x04) ||
    (bytes[2] === 0x05 && bytes[3] === 0x06) ||
    (bytes[2] === 0x07 && bytes[3] === 0x08)
  );
}

/**
 * Validates a single photo file (from file input or desktop drag-and-drop)
 * using file size limits, extension sanity, MIME consistency, and binary magic bytes.
 * @param {File | Blob | null | undefined} file
 * @returns {Promise<{ mime: string, extension: string }>}
 */
export async function validateImageUploadFile(file) {
  if (!file || typeof file.arrayBuffer !== 'function') {
    throw new Error('Érvénytelen képfájl.');
  }
  if (typeof file.size === 'number' && file.size <= 0) {
    throw new Error('A kiválasztott képfájl üres (0 bájt).');
  }
  if (typeof file.size === 'number' && file.size > ZIP_IMPORT_LIMITS.MAX_IMAGE_ENTRY_BYTES) {
    const limitMb = Math.round(ZIP_IMPORT_LIMITS.MAX_IMAGE_ENTRY_BYTES / (1024 * 1024));
    throw new Error(`A képfájl túl nagy. Maximum ${limitMb} MB méretű kép tölthető fel.`);
  }

  const fileName = 'name' in file && typeof file.name === 'string' ? file.name : '';
  const ext = getFileExtension(fileName);
  if (ext && !ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
    throw new Error('Csak érvényes képfájl (JPEG, PNG, GIF vagy WebP) tölthető fel.');
  }

  const declaredMime = normalizeMimeType('type' in file ? file.type : '');
  if (declaredMime && !Object.hasOwn(EXPORT_MIME_TO_EXTENSION, declaredMime)) {
    throw new Error('Nem támogatott képformátum. Csak JPEG, PNG, GIF vagy WebP tölthető fel.');
  }

  const headerBytes = await readLeadingBytes(file, IMAGE_HEADER_BYTES);
  const detectedMime = detectExportImageMime(headerBytes);
  if (!detectedMime) {
    throw new Error(
      'A fájl tartalma nem érvényes kép (magic byte ellenőrzés sikertelen). Csak JPEG, PNG, GIF vagy WebP engedélyezett.'
    );
  }

  if (declaredMime && declaredMime !== detectedMime) {
    throw new Error('A képfájl típusa nem egyezik a tényleges bináris tartalommal.');
  }

  const extension = EXPORT_MIME_TO_EXTENSION[detectedMime];
  return { mime: detectedMime, extension };
}

/**
 * Validates a CSV import file before passing it to importCollection().
 * @param {File | Blob | null | undefined} file
 * @returns {Promise<void>}
 */
export async function validateImportCsvFile(file) {
  if (!file || typeof file.arrayBuffer !== 'function') {
    throw new Error('Érvénytelen CSV fájl.');
  }
  if (typeof file.size === 'number' && file.size <= 0) {
    throw new Error('A kiválasztott CSV fájl üres (0 bájt).');
  }
  validateCsvFileSize(file, MAX_CSV_IMPORT_BYTES);

  const fileName = 'name' in file && typeof file.name === 'string' ? file.name : '';
  const ext = getFileExtension(fileName);
  const declaredMime = normalizeMimeType('type' in file ? file.type : '');

  if (ext && ext !== 'csv') {
    throw new Error('CSV adatfájlként csak .csv kiterjesztésű fájl adható meg.');
  }
  if (!ext && declaredMime && !ALLOWED_CSV_MIMES.has(declaredMime)) {
    throw new Error('CSV adatfájlként csak érvényes CSV szövegfájl adható meg.');
  }
  if (declaredMime && !ALLOWED_CSV_MIMES.has(declaredMime)) {
    throw new Error('A kiválasztott fájl MIME-típusa nem támogatott CSV importáláshoz.');
  }

  const headerBytes = await readLeadingBytes(file, CSV_HEADER_SAMPLE_BYTES);
  if (headerBytes.length === 0) {
    throw new Error('A kiválasztott CSV fájl üres.');
  }
  if (hasZipMagicBytes(headerBytes) || detectExportImageMime(headerBytes)) {
    throw new Error('A CSV fájl bináris (ZIP vagy kép) tartalmú, ezért elutasítva.');
  }
  for (let i = 0; i < headerBytes.length; i++) {
    if (headerBytes[i] === 0x00) {
      throw new Error('A CSV fájl bináris NUL bájtokat tartalmaz, nem érvényes UTF-8 CSV.');
    }
  }
}

/**
 * Validates any supported stamp catalog data file (.csv, .tsv, .json, .xml)
 * before passing it to importCollection().
 * @param {File | Blob | null | undefined} file
 * @returns {Promise<'csv' | 'tsv' | 'json' | 'xml'>}
 */
export async function validateImportCatalogFile(file) {
  if (!file || typeof file.arrayBuffer !== 'function') {
    throw new Error('Érvénytelen katalógus adatfájl.');
  }
  if (typeof file.size === 'number' && file.size <= 0) {
    throw new Error('A kiválasztott katalógusfájl üres (0 bájt).');
  }
  validateCsvFileSize(file, MAX_CSV_IMPORT_BYTES);

  const fileName = 'name' in file && typeof file.name === 'string' ? file.name : '';
  const ext = getFileExtension(fileName);
  const declaredMime = normalizeMimeType('type' in file ? file.type : '');

  if (ext && !ALLOWED_CATALOG_EXTS.has(ext)) {
    throw new Error('Csak .csv, .tsv, .json vagy .xml katalógusfájl adható meg.');
  }
  if (!ext && declaredMime && !ALLOWED_CATALOG_MIMES.has(declaredMime)) {
    throw new Error('Csak érvényes CSV, TSV, JSON vagy XML katalógusfájl adható meg.');
  }
  if (declaredMime && !ALLOWED_CATALOG_MIMES.has(declaredMime)) {
    throw new Error('A kiválasztott fájl MIME-típusa nem támogatott katalógus importáláshoz.');
  }

  const headerBytes = await readLeadingBytes(file, CSV_HEADER_SAMPLE_BYTES);
  if (headerBytes.length === 0) {
    throw new Error('A kiválasztott katalógusfájl üres.');
  }
  if (hasZipMagicBytes(headerBytes) || detectExportImageMime(headerBytes)) {
    throw new Error('A katalógusfájl bináris (ZIP vagy kép) tartalmú, ezért elutasítva.');
  }
  for (let i = 0; i < headerBytes.length; i++) {
    if (headerBytes[i] === 0x00) {
      throw new Error('A katalógusfájl bináris NUL bájtokat tartalmaz, nem érvényes UTF-8 szövegfájl.');
    }
  }

  if (ext === 'json' || declaredMime.includes('json')) return 'json';
  if (ext === 'xml' || declaredMime.includes('xml')) return 'xml';
  if (ext === 'tsv' || declaredMime === 'text/tab-separated-values') return 'tsv';
  return 'csv';
}

/**
 * Validates a ZIP backup archive before passing it to importCollection() / zip-worker.js.
 * @param {File | Blob | null | undefined} file
 * @returns {Promise<void>}
 */
export async function validateImportZipFile(file) {
  if (!file || typeof file.arrayBuffer !== 'function') {
    throw new Error('Érvénytelen ZIP archívum.');
  }
  if (typeof file.size === 'number' && file.size <= 0) {
    throw new Error('A kiválasztott ZIP archívum üres (0 bájt).');
  }
  if (typeof file.size === 'number' && file.size > ZIP_IMPORT_LIMITS.MAX_COMPRESSED_BYTES) {
    const limitMb = Math.round(ZIP_IMPORT_LIMITS.MAX_COMPRESSED_BYTES / (1024 * 1024));
    throw new Error(`A ZIP archívum túl nagy. A megengedett legnagyobb fájlméret ${limitMb} MB.`);
  }

  const fileName = 'name' in file && typeof file.name === 'string' ? file.name : '';
  const ext = getFileExtension(fileName);
  const declaredMime = normalizeMimeType('type' in file ? file.type : '');

  if (ext && ext !== 'zip') {
    throw new Error('ZIP archívumként csak .zip kiterjesztésű fájl adható meg.');
  }
  if (!ext && declaredMime && !ALLOWED_ZIP_MIMES.has(declaredMime)) {
    throw new Error('ZIP archívumként csak érvényes .zip fájl adható meg.');
  }
  if (declaredMime && !ALLOWED_ZIP_MIMES.has(declaredMime)) {
    throw new Error('A kiválasztott fájl MIME-típusa nem ZIP archívum.');
  }

  const headerBytes = await readLeadingBytes(file, 4);
  if (!hasZipMagicBytes(headerBytes)) {
    throw new Error('A fájl nem érvényes ZIP archívum (hibás ZIP fejléc).');
  }
}

/**
 * Classifies and validates dropped files for the Settings import workflow.
 * Supports:
 * - targetSlot === 'csv': strictly 1 valid CSV
 * - targetSlot === 'zip': strictly 1 valid ZIP
 * - targetSlot === 'package': 1 CSV, 1 ZIP, or 1 CSV + 1 ZIP combined
 * Rejects mixed/invalid combinations without leaving partial mutations.
 *
 * @param {FileList | File[] | null | undefined} fileList
 * @param {'package' | 'csv' | 'zip'} [targetSlot]
 * @returns {Promise<{ csvFile: File | null, zipFile: File | null }>}
 */
export async function classifyAndValidateImportFiles(fileList, targetSlot = 'package') {
  const files = fileList ? Array.from(fileList) : [];
  if (files.length === 0) {
    throw new Error('Nem érkezett feldolgozható fájl.');
  }

  if (targetSlot === 'csv') {
    if (files.length > 1) {
      throw new Error('A CSV mezőbe egyszerre csak egy CSV fájl húzható.');
    }
    await validateImportCsvFile(files[0]);
    return { csvFile: files[0], zipFile: null };
  }

  if (targetSlot === 'zip') {
    if (files.length > 1) {
      throw new Error('A ZIP mezőbe egyszerre csak egy ZIP archívum húzható.');
    }
    await validateImportZipFile(files[0]);
    return { csvFile: null, zipFile: files[0] };
  }

  if (files.length > 2) {
    throw new Error('Egyszerre legfeljebb egy CSV és egy ZIP fájl húzható be az importáláshoz.');
  }

  /** @type {File | null} */
  let csvFile = null;
  /** @type {File | null} */
  let zipFile = null;

  for (const file of files) {
    const ext = getFileExtension(file && 'name' in file ? file.name : '');
    const mime = normalizeMimeType(file && 'type' in file ? file.type : '');
    const looksCsv = ext === 'csv' || (!ext && ALLOWED_CSV_MIMES.has(mime));
    const looksZip = ext === 'zip' || (!ext && ALLOWED_ZIP_MIMES.has(mime));

    if (looksCsv && !looksZip) {
      if (csvFile) {
        throw new Error('Egyszerre legfeljebb egy CSV fájl választható ki.');
      }
      csvFile = file;
    } else if (looksZip && !looksCsv) {
      if (zipFile) {
        throw new Error('Egyszerre legfeljebb egy ZIP archívum választható ki.');
      }
      zipFile = file;
    } else {
      throw new Error('Csak .csv adatfájl és .zip képarchívum húzható az importáló mezőbe.');
    }
  }

  if (csvFile) await validateImportCsvFile(csvFile);
  if (zipFile) await validateImportZipFile(zipFile);

  return { csvFile, zipFile };
}

/**
 * Classifies and validates dropped catalog files (.csv, .tsv, .json, .xml) and optional .zip archive
 * for the Settings import workflow.
 * @param {FileList | File[] | null | undefined} fileList
 * @param {'package' | 'csv' | 'zip'} [targetSlot]
 * @returns {Promise<{ csvFile: File | null, zipFile: File | null }>}
 */
export async function classifyAndValidateCatalogImportFiles(fileList, targetSlot = 'package') {
  const files = fileList ? Array.from(fileList) : [];
  if (files.length === 0) {
    throw new Error('Nem érkezett feldolgozható fájl.');
  }

  if (targetSlot === 'csv') {
    if (files.length > 1) {
      throw new Error('Az adatfájl mezőbe egyszerre csak egy katalógusfájl húzható.');
    }
    await validateImportCatalogFile(files[0]);
    return { csvFile: files[0], zipFile: null };
  }

  if (targetSlot === 'zip') {
    if (files.length > 1) {
      throw new Error('A ZIP mezőbe egyszerre csak egy ZIP archívum húzható.');
    }
    await validateImportZipFile(files[0]);
    return { csvFile: null, zipFile: files[0] };
  }

  if (files.length > 2) {
    throw new Error('Egyszerre legfeljebb egy katalógus adatfájl (CSV/TSV/JSON/XML) és egy ZIP fájl húzható be.');
  }

  /** @type {File | null} */
  let csvFile = null;
  /** @type {File | null} */
  let zipFile = null;

  for (const file of files) {
    const ext = getFileExtension(file && 'name' in file ? file.name : '');
    const mime = normalizeMimeType(file && 'type' in file ? file.type : '');
    const looksCatalog = ALLOWED_CATALOG_EXTS.has(ext) || (!ext && ALLOWED_CATALOG_MIMES.has(mime));
    const looksZip = ext === 'zip' || (!ext && ALLOWED_ZIP_MIMES.has(mime));

    if (looksCatalog && !looksZip) {
      if (csvFile) {
        throw new Error('Egyszerre legfeljebb egy katalógus adatfájl választható ki.');
      }
      csvFile = file;
    } else if (looksZip && !looksCatalog) {
      if (zipFile) {
        throw new Error('Egyszerre legfeljebb egy ZIP archívum választható ki.');
      }
      zipFile = file;
    } else {
      throw new Error('Csak .csv, .tsv, .json, .xml adatfájl és .zip képarchívum húzható az importáló mezőbe.');
    }
  }

  if (csvFile) await validateImportCatalogFile(csvFile);
  if (zipFile) await validateImportZipFile(zipFile);

  return { csvFile, zipFile };
}

/**
 * Classifies a file dropped outside an active dropzone so the user gets
 * contextual guidance without triggering any automatic database mutation.
 * @param {FileList | File[] | null | undefined} fileList
 * @returns {'import' | 'image' | 'unknown'}
 */
export function classifyOutOfZoneDrop(fileList) {
  const files = fileList ? Array.from(fileList) : [];
  if (files.length === 0) return 'unknown';

  const hasImportExt = files.some((f) => {
    const ext = getFileExtension(f && 'name' in f ? f.name : '');
    const mime = normalizeMimeType(f && 'type' in f ? f.type : '');
    const isCatalog = ALLOWED_CATALOG_EXTS.has(ext) || (!ext && ALLOWED_CATALOG_MIMES.has(mime));
    const isZip = ext === 'zip' || (!ext && ALLOWED_ZIP_MIMES.has(mime));
    return isCatalog || isZip;
  });
  if (hasImportExt) return 'import';

  const hasImageHint = files.some((f) => {
    const ext = getFileExtension(f && 'name' in f ? f.name : '');
    const mime = normalizeMimeType(f && 'type' in f ? f.type : '');
    return ALLOWED_IMAGE_EXTENSIONS.has(ext) || (!ext && Boolean(mime && Object.hasOwn(EXPORT_MIME_TO_EXTENSION, mime)));
  });
  return hasImageHint ? 'image' : 'unknown';
}
