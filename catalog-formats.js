// @ts-check

import { isValidStampId, parseIdSequence } from './db.js';
import { normalizeColnectNumberInput, normalizeWnsNumberInput } from './stamp-validation.js';

export const CATALOG_FORMATS = Object.freeze({
  'belyegtar-csv': Object.freeze({
    id: 'belyegtar-csv',
    label: 'Bélyegtár CSV (pontosvessző, Excel)',
    shortLabel: 'CSV',
    extension: 'csv',
    mimeType: 'text/csv;charset=utf-8;',
    filenamePrefix: 'belyeggyujtemeny'
  }),
  'colnect-csv': Object.freeze({
    id: 'colnect-csv',
    label: 'Colnect / Nemzetközi CSV (vessző)',
    shortLabel: 'Colnect CSV',
    extension: 'csv',
    mimeType: 'text/csv;charset=utf-8;',
    filenamePrefix: 'belyeggyujtemeny_colnect'
  }),
  json: Object.freeze({
    id: 'json',
    label: 'JSON katalógus (.json)',
    shortLabel: 'JSON',
    extension: 'json',
    mimeType: 'application/json;charset=utf-8;',
    filenamePrefix: 'belyeggyujtemeny'
  }),
  xml: Object.freeze({
    id: 'xml',
    label: 'XML katalógus (.xml)',
    shortLabel: 'XML',
    extension: 'xml',
    mimeType: 'application/xml;charset=utf-8;',
    filenamePrefix: 'belyeggyujtemeny'
  })
});

export const BelyegtarCsvHeaders = Object.freeze([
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
  'módosítva',
  'wnsSzám',
  'colnectSzám'
]);

export const ColnectCsvHeaders = Object.freeze([
  'ID',
  'UUID',
  'Issued on',
  'Name',
  'Series',
  'Type',
  'Condition',
  'Quantity',
  'Catalog codes',
  'WNS',
  'Colnect ID',
  'Block',
  'Location',
  'Estimated value',
  'Description',
  'Created',
  'Updated'
]);

export const FORMULA_TRIGGER_PATTERN = /^[\s\u0000-\u001F\u007F-\u009F\u200B-\u200D\u2060\uFEFF]*[=+\-@\t\r]/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_JSON_RECORDS = 50000;
const MAX_XML_NODES = 250000;
const MAX_XML_DEPTH = 16;

export const ALLOWED_CATALOG_EXTENSIONS = Object.freeze(['csv', 'tsv', 'json', 'xml']);

/**
 * Normalizes a header or tag name into lowercase ASCII alphanumeric form.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeCatalogKey(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Prototype-safe map from normalized CSV/TSV/JSON/XML keys to internal stamp fields or metadata slots.
 */
const FIELD_ALIAS_MAP = Object.freeze(
  Object.assign(Object.create(null), {
    // Primary Bélyegtár identifiers
    id: 'id',
    stampid: 'id',
    uuid: 'uuid',
    guid: 'uuid',

    // Year / issue date
    ev: 'ev',
    year: 'ev',
    issueyear: 'ev',
    issuedon: 'ev',
    issuedate: 'ev',
    dateofissue: 'ev',
    kiadasiev: 'ev',
    date: 'ev',

    // Title / name
    megnevezes: 'megnevezes',
    nev: 'megnevezes',
    name: 'megnevezes',
    title: 'megnevezes',
    stampname: 'megnevezes',
    itemname: 'megnevezes',
    subject: 'megnevezes',

    // Series
    sorozatneve: 'sorozatNeve',
    sorozat: 'sorozatNeve',
    series: 'sorozatNeve',
    seriesname: 'sorozatNeve',
    set: 'sorozatNeve',
    setname: 'sorozatNeve',

    // Type / format
    tipus: 'tipus',
    type: 'tipus',
    format: 'tipus',
    emission: 'tipus',

    // Condition / grade
    allapot: 'allapot',
    condition: 'allapot',
    grade: 'allapot',
    quality: 'allapot',

    // Quantity
    db: 'db',
    darab: 'db',
    qty: 'db',
    quantity: 'db',
    count: 'db',
    copies: 'db',

    // Catalog codes
    katalogusszam: 'katalogusszam',
    katalogus: 'katalogusszam',
    catalog: 'katalogusszam',
    catalogcode: 'katalogusszam',
    catalogcodes: 'katalogusszam',
    cataloguecodes: 'katalogusszam',
    catalogno: 'katalogusszam',
    catalognumber: 'katalogusszam',
    catno: 'katalogusszam',

    // Separate catalog numbers (combined into katalogusszam when missing)
    michel: '_michel',
    catalogmichel: '_michel',
    mi: '_michel',
    scott: '_scott',
    catalogscott: '_scott',
    sc: '_scott',
    yvert: '_yvert',
    yvertettellier: '_yvert',
    catalogyvert: '_yvert',
    yv: '_yvert',
    sg: '_sg',
    stanleygibbons: '_sg',
    catalogsg: '_sg',
    sn: '_sg',

    // Block / sheet number
    blokksorszam: 'blokkSorszam',
    blokk: 'blokkSorszam',
    block: 'blokkSorszam',
    blockno: 'blokkSorszam',
    blocknumber: 'blokkSorszam',
    sheetnumber: 'blokkSorszam',

    // Location / album
    hely: 'hely',
    location: 'hely',
    place: 'hely',
    album: 'hely',
    storage: 'hely',

    // Value
    becsultertek: 'becsultErtek',
    ertek: 'becsultErtek',
    estimatedvalue: 'becsultErtek',
    value: 'becsultErtek',
    price: 'becsultErtek',
    catalogvalue: 'becsultErtek',

    // Notes / description
    megjegyzes: 'megjegyzes',
    description: 'megjegyzes',
    notes: 'megjegyzes',
    note: 'megjegyzes',
    comment: 'megjegyzes',
    comments: 'megjegyzes',
    publiccomment: 'megjegyzes',
    privatecomment: 'megjegyzes',

    // Timestamps
    letrehozva: 'letrehozva',
    created: 'letrehozva',
    createdat: 'letrehozva',
    modositva: 'modositva',
    updated: 'modositva',
    updatedat: 'modositva',
    modified: 'modositva',

    // WNS & Colnect IDs
    wnsszam: 'wnsSzam',
    wns: 'wnsSzam',
    wnsnumber: 'wnsSzam',
    wnsid: 'wnsSzam',
    colnectszam: 'colnectSzam',
    colnect: 'colnectSzam',
    colnectid: 'colnectSzam',
    colnectnumber: 'colnectSzam',

    // Extra philatelic metadata (merged into megjegyzes so nothing is lost)
    country: '_country',
    countryname: '_country',
    orszag: '_country',
    facevalue: '_faceValue',
    denomination: '_faceValue',
    nevertek: '_faceValue',
    currency: '_currency',
    penznem: '_currency',
    perforation: '_perforation',
    fogazat: '_perforation',
    watermark: '_watermark',
    vizjel: '_watermark',
    printing: '_printing',
    nyomtatastechnika: '_printing',
    color: '_color',
    colour: '_color',
    szin: '_color'
  })
);

/**
 * Resolves an external header/key name to an internal field name safely.
 * @param {unknown} rawKey
 * @returns {string | null}
 */
export function resolveCatalogHeaderField(rawKey) {
  const rawStr = String(rawKey || '').trim().toLowerCase();
  if (UNSAFE_KEYS.has(rawStr)) return null;
  const normalized = normalizeCatalogKey(rawKey);
  if (!normalized || UNSAFE_KEYS.has(normalized)) return null;
  if (!Object.hasOwn(FIELD_ALIAS_MAP, normalized)) return null;
  return FIELD_ALIAS_MAP[normalized] || null;
}

/**
 * Escapes a single CSV/TSV cell with formula-injection neutralization.
 * @param {unknown} value
 * @param {string} [delimiter]
 * @returns {string}
 */
export function escapeDelimitedCell(value, delimiter = ';') {
  if (value === null || value === undefined) return '';
  const str = String(value);
  const isFormulaRisk = FORMULA_TRIGGER_PATTERN.test(str);
  const neutralized = isFormulaRisk ? `'${str}` : str;

  if (
    isFormulaRisk ||
    neutralized.includes(delimiter) ||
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

/**
 * Escapes text for safe XML element content and attribute values, stripping illegal XML 1.0 control characters.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeXml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Sorts stamps deterministically by numeric ID sequence, then locale string.
 * @param {any[]} stamps
 * @returns {any[]}
 */
export function sortStampsForExport(stamps) {
  return [...(Array.isArray(stamps) ? stamps : [])].sort((a, b) => {
    const na = parseIdSequence(a?.id);
    const nb = parseIdSequence(b?.id);
    if (na && nb && na !== nb) return na - nb;
    return String(a?.id || '').localeCompare(String(b?.id || ''), 'hu');
  });
}

/**
 * Measures UTF-8 byte length of a JS string without allocating a copy.
 * @param {string} text
 * @returns {number}
 */
export function measureUtf8ByteLength(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Checks whether text exceeds a UTF-8 byte cap.
 * @param {string} text
 * @param {number} maxBytes
 * @returns {boolean}
 */
export function exceedsUtf8ByteCap(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) return false;
  if (text.length > maxBytes) return true;
  if (text.length * 3 <= maxBytes) return false;
  return measureUtf8ByteLength(text) > maxBytes;
}

/**
 * Detects CSV/TSV delimiter from the header line (ignoring quoted segments).
 * @param {string} text
 * @returns {';' | ',' | '\t'}
 */
export function detectDelimitedSeparator(text) {
  let inQuotes = false;
  let semicolonCount = 0;
  let commaCount = 0;
  let tabCount = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') i += 1;
        else inQuotes = false;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === '\r' || ch === '\n') {
      break;
    } else if (ch === '\t') {
      tabCount += 1;
    } else if (ch === ';') {
      semicolonCount += 1;
    } else if (ch === ',') {
      commaCount += 1;
    }
  }

  if (tabCount > 0 && tabCount >= semicolonCount && tabCount >= commaCount) {
    return '\t';
  }
  return semicolonCount >= commaCount ? ';' : ',';
}

/**
 * Strict state-machine parser for CSV (semicolon/comma) and TSV (tab) content.
 * @param {string} rawText
 * @param {{ maxBytes?: number, delimiter?: ';' | ',' | '\t' }} [options]
 * @returns {string[][]}
 */
export function parseDelimitedRows(rawText, options = {}) {
  if (typeof rawText !== 'string') {
    throw new Error('Érvénytelen CSV/TSV bemenet: szöveges tartalom szükséges.');
  }

  const maxBytes =
    options && typeof options.maxBytes === 'number' ? options.maxBytes : 10 * 1024 * 1024;
  if (Number.isFinite(maxBytes) && exceedsUtf8ByteCap(rawText, maxBytes)) {
    const mib = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
    throw new Error(
      `A CSV fájl túl nagy. A megengedett legnagyobb CSV fájlméret ${mib} MiB (${maxBytes.toLocaleString('hu-HU')} bájt).`
    );
  }

  const text = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
  if (!text) return [];

  const delimiter = options.delimiter || detectDelimitedSeparator(text);

  const STATE_FIELD_START = 0;
  const STATE_UNQUOTED = 1;
  const STATE_QUOTED = 2;
  const STATE_AFTER_QUOTE = 3;

  /** @type {string[][]} */
  const rows = [];
  /** @type {string[]} */
  let currentRow = [];
  let currentVal = '';
  let state = STATE_FIELD_START;
  let currentLine = 1;
  let quotedFieldStartLine = 1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (state === STATE_FIELD_START) {
      if (ch === '"') {
        state = STATE_QUOTED;
        quotedFieldStartLine = currentLine;
      } else if (ch === delimiter) {
        currentRow.push(currentVal);
        currentVal = '';
      } else if (ch === '\r') {
        if (text[i + 1] === '\n') i += 1;
        currentRow.push(currentVal);
        rows.push(currentRow);
        currentRow = [];
        currentVal = '';
        currentLine += 1;
      } else if (ch === '\n') {
        currentRow.push(currentVal);
        rows.push(currentRow);
        currentRow = [];
        currentVal = '';
        currentLine += 1;
      } else {
        currentVal += ch;
        state = STATE_UNQUOTED;
      }
    } else if (state === STATE_UNQUOTED) {
      if (ch === '"') {
        throw new Error(
          `Hibás CSV idézőjel a(z) ${currentLine}. sorban: nem idézőjeles mező belsejében nem szerepelhet idézőjel.`
        );
      } else if (ch === delimiter) {
        currentRow.push(currentVal);
        currentVal = '';
        state = STATE_FIELD_START;
      } else if (ch === '\r') {
        if (text[i + 1] === '\n') i += 1;
        currentRow.push(currentVal);
        rows.push(currentRow);
        currentRow = [];
        currentVal = '';
        currentLine += 1;
        state = STATE_FIELD_START;
      } else if (ch === '\n') {
        currentRow.push(currentVal);
        rows.push(currentRow);
        currentRow = [];
        currentVal = '';
        currentLine += 1;
        state = STATE_FIELD_START;
      } else {
        currentVal += ch;
      }
    } else if (state === STATE_QUOTED) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          currentVal += '"';
          i += 1;
        } else {
          state = STATE_AFTER_QUOTE;
        }
      } else if (ch === '\r') {
        if (text[i + 1] === '\n') {
          currentVal += '\r\n';
          i += 1;
        } else {
          currentVal += '\r';
        }
        currentLine += 1;
      } else if (ch === '\n') {
        currentVal += '\n';
        currentLine += 1;
      } else {
        currentVal += ch;
      }
    } else if (state === STATE_AFTER_QUOTE) {
      if (ch === delimiter) {
        currentRow.push(currentVal);
        currentVal = '';
        state = STATE_FIELD_START;
      } else if (ch === '\r') {
        if (text[i + 1] === '\n') i += 1;
        currentRow.push(currentVal);
        rows.push(currentRow);
        currentRow = [];
        currentVal = '';
        currentLine += 1;
        state = STATE_FIELD_START;
      } else if (ch === '\n') {
        currentRow.push(currentVal);
        rows.push(currentRow);
        currentRow = [];
        currentVal = '';
        currentLine += 1;
        state = STATE_FIELD_START;
      } else if (ch === '"') {
        throw new Error(
          `Hibás CSV idézőjel a(z) ${currentLine}. sorban: a záró idézőjel után közvetlenül nem állhat újabb idézőjel (belső idézőjelhez dupla "" jelet használj).`
        );
      } else {
        throw new Error(
          `Hibás CSV mezőszerkezet a(z) ${currentLine}. sorban: a záró idézőjel után csak elválasztó vagy sorvég következhet.`
        );
      }
    }
  }

  if (state === STATE_QUOTED) {
    throw new Error(
      `Lezáratlan idézőjeles mező a CSV fájl végén (a mező a(z) ${quotedFieldStartLine}. sorban kezdődött).`
    );
  }

  if (currentVal.length > 0 || currentRow.length > 0 || state === STATE_AFTER_QUOTE) {
    currentRow.push(currentVal);
    rows.push(currentRow);
  }

  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

/**
 * Normalizes common international philatelic condition codes into Hungarian catalog labels.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeCatalogCondition(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const low = trimmed.toLowerCase();

  if (
    low === 'mnh' ||
    low === '**' ||
    low === 'um' ||
    low === 'unmounted mint' ||
    low === 'mint never hinged' ||
    low === 'never hinged' ||
    low === 'postfrisch' ||
    low === 'pf' ||
    low === 'neuf sans charniere' ||
    low === 'nsc'
  ) {
    return 'postatiszta';
  }
  if (
    low === 'mh' ||
    low === 'mlh' ||
    low === '*' ||
    low === 'hinged' ||
    low === 'mint hinged' ||
    low === 'lightly hinged' ||
    low === 'falc' ||
    low === 'falcos'
  ) {
    return 'falcos';
  }
  if (
    low === 'u' ||
    low === 'used' ||
    low === 'cto' ||
    low === 'cancelled' ||
    low === 'canceled' ||
    low === 'postmarked' ||
    low === 'gestempelt' ||
    low === 'oblitere' ||
    low === 'pecsetes'
  ) {
    return 'pecsétes';
  }
  if (
    low === 'damaged' ||
    low === 'faulty' ||
    low === 'defective' ||
    low === 'poor' ||
    low === 'hibas'
  ) {
    return 'hibás';
  }
  return trimmed;
}

/**
 * Extracts a normalized 4-digit year or YYYY-YYYY range from ISO date strings when applicable.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeCatalogYear(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const rangeMatch = trimmed.match(/^(\d{4})\s*[-–/]\s*(\d{4})$/);
  if (rangeMatch) {
    return `${rangeMatch[1]}-${rangeMatch[2]}`;
  }
  const isoMatch = trimmed.match(/^(\d{4})-\d{1,2}(?:-\d{1,2})?$/);
  if (isoMatch) {
    return isoMatch[1];
  }
  return trimmed;
}

/**
 * Parses numeric values cleanly, supporting Hungarian comma decimals and stripping spaces.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeCatalogNumericString(raw) {
  if (raw === null || raw === undefined) return '';
  const text = String(raw).trim();
  if (!text) return '';
  const compact = text.replace(/\s+/g, '');
  if (/^-?\d+,\d+$/.test(compact)) {
    return compact.replace(',', '.');
  }
  return text;
}

/**
 * Finalizes a raw mapped record by combining separate catalog codes and extra metadata cleanly.
 * @param {Record<string, any>} rawRec
 * @param {number} rowNum
 * @param {string} sourceLabel
 * @returns {Record<string, any> | null}
 */
function finalizeMappedRecord(rawRec, rowNum, sourceLabel) {
  /** @type {Record<string, any>} */
  const rec = {};

  for (const [k, v] of Object.entries(rawRec)) {
    if (k.startsWith('_')) continue;
    if (UNSAFE_KEYS.has(k)) continue;
    rec[k] = v === null || v === undefined ? '' : String(v).trim();
  }

  // Merge separate catalog numbers (Michel / Scott / Yvert / SG) if katalogusszam is absent
  const separateCatalogs = [];
  if (rawRec._michel && String(rawRec._michel).trim()) {
    separateCatalogs.push(`Mi ${String(rawRec._michel).trim()}`);
  }
  if (rawRec._scott && String(rawRec._scott).trim()) {
    separateCatalogs.push(`Sc ${String(rawRec._scott).trim()}`);
  }
  if (rawRec._yvert && String(rawRec._yvert).trim()) {
    separateCatalogs.push(`Yv ${String(rawRec._yvert).trim()}`);
  }
  if (rawRec._sg && String(rawRec._sg).trim()) {
    separateCatalogs.push(`SG ${String(rawRec._sg).trim()}`);
  }
  if (!rec.katalogusszam && separateCatalogs.length > 0) {
    rec.katalogusszam = separateCatalogs.join(', ');
  } else if (rec.katalogusszam && separateCatalogs.length > 0) {
    for (const part of separateCatalogs) {
      if (!rec.katalogusszam.toLowerCase().includes(part.toLowerCase())) {
        rec.katalogusszam = `${rec.katalogusszam}, ${part}`;
      }
    }
  }

  // Merge extra philatelic metadata into megjegyzes without duplicating
  const noteParts = [];
  const baseNotes = rec.megjegyzes || '';
  if (baseNotes) noteParts.push(baseNotes);

  /**
   * @param {string} label
   * @param {unknown} val
   */
  const appendMeta = (label, val) => {
    const clean = val === null || val === undefined ? '' : String(val).trim();
    if (!clean) return;
    if (baseNotes && baseNotes.toLowerCase().includes(clean.toLowerCase())) return;
    noteParts.push(`${label}: ${clean}`);
  };

  if (rawRec._country) appendMeta('Ország', rawRec._country);
  if (rawRec._faceValue) {
    const curr = rawRec._currency ? ` ${String(rawRec._currency).trim()}` : '';
    appendMeta('Névérték', `${String(rawRec._faceValue).trim()}${curr}`);
  }
  if (rawRec._perforation) appendMeta('Fogazat', rawRec._perforation);
  if (rawRec._watermark) appendMeta('Vízjel', rawRec._watermark);
  if (rawRec._printing) appendMeta('Nyomtatás', rawRec._printing);
  if (rawRec._color) appendMeta('Szín', rawRec._color);

  if (noteParts.length > 0) {
    rec.megjegyzes = noteParts.join(' · ');
  }

  if (rec.ev) rec.ev = normalizeCatalogYear(rec.ev);
  if (rec.allapot) rec.allapot = normalizeCatalogCondition(rec.allapot);
  if (rec.becsultErtek !== undefined && rec.becsultErtek !== '') {
    rec.becsultErtek = normalizeCatalogNumericString(rec.becsultErtek);
  }
  if (rec.wnsSzam) rec.wnsSzam = normalizeWnsNumberInput(rec.wnsSzam);
  if (rec.colnectSzam) rec.colnectSzam = normalizeColnectNumberInput(rec.colnectSzam);

  // Skip completely empty rows
  if (
    !rec.megnevezes &&
    !rec.id &&
    !rec.sorozatNeve &&
    !rec.katalogusszam &&
    !rec.wnsSzam &&
    !rec.colnectSzam
  ) {
    return null;
  }

  if (rec.id && !isValidStampId(rec.id)) {
    throw new Error(
      `Érvénytelen bélyegazonosító a(z) ${sourceLabel} ${rowNum}. rekordjában ("${rec.id}"). Elvárt formátum: B0001 (vagy hagyd üresen új azonosító generálásához).`
    );
  }

  return rec;
}

/**
 * Maps an arbitrary JSON/XML/CSV object with Hungarian or international keys into a Bélyegtár record.
 * @param {Record<string, any>} obj
 * @param {number} rowNum
 * @param {string} sourceLabel
 * @returns {Record<string, any> | null}
 */
function mapObjectToStampRecord(obj, rowNum, sourceLabel) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return null;
  }
  /** @type {Record<string, any>} */
  const raw = Object.create(null);

  for (const key of Object.keys(obj)) {
    if (UNSAFE_KEYS.has(key.toLowerCase())) continue;
    const mapped = resolveCatalogHeaderField(key);
    if (!mapped) continue;
    const val = obj[key];
    if (val === null || val === undefined) continue;
    if (typeof val === 'object') continue;
    if (!Object.hasOwn(raw, mapped) || String(raw[mapped] || '').trim() === '') {
      raw[mapped] = val;
    }
  }

  return finalizeMappedRecord(raw, rowNum, sourceLabel);
}

/**
 * Builds standard Colnect / International comma-delimited CSV (UTF-8 BOM + CRLF).
 * @param {any[]} stamps
 * @returns {string}
 */
export function buildColnectCsvContent(stamps) {
  const sorted = sortStampsForExport(stamps);
  const rows = [ColnectCsvHeaders.join(',')];

  for (const s of sorted) {
    rows.push(
      [
        escapeDelimitedCell(s.id, ','),
        escapeDelimitedCell(s.uuid, ','),
        escapeDelimitedCell(s.ev, ','),
        escapeDelimitedCell(s.megnevezes, ','),
        escapeDelimitedCell(s.sorozatNeve, ','),
        escapeDelimitedCell(s.tipus, ','),
        escapeDelimitedCell(s.allapot, ','),
        escapeDelimitedCell(s.db ?? 1, ','),
        escapeDelimitedCell(s.katalogusszam, ','),
        escapeDelimitedCell(s.wnsSzam, ','),
        escapeDelimitedCell(s.colnectSzam, ','),
        escapeDelimitedCell(s.blokkSorszam, ','),
        escapeDelimitedCell(s.hely, ','),
        escapeDelimitedCell(s.becsultErtek === null || s.becsultErtek === undefined ? '' : s.becsultErtek, ','),
        escapeDelimitedCell(s.megjegyzes, ','),
        escapeDelimitedCell(s.letrehozva, ','),
        escapeDelimitedCell(s.modositva, ',')
      ].join(',')
    );
  }

  return '\uFEFF' + rows.join('\r\n');
}

/**
 * Builds a schema-versioned structured JSON stamp catalog backup.
 * @param {any[]} stamps
 * @param {{ exportedAt?: string }} [meta]
 * @returns {string}
 */
export function buildJsonCatalogContent(stamps, meta = {}) {
  const sorted = sortStampsForExport(stamps);
  const exportedAt = meta.exportedAt || new Date().toISOString();
  const payload = {
    format: 'belyegtar-catalog',
    schemaVersion: 1,
    exportedAt,
    count: sorted.length,
    stamps: sorted.map((s) => ({
      id: s.id || '',
      uuid: s.uuid || '',
      ev: s.ev || '',
      megnevezes: s.megnevezes || '',
      sorozatNeve: s.sorozatNeve || '',
      tipus: s.tipus || '',
      allapot: s.allapot || '',
      db: Number.isFinite(Number(s.db)) && Number(s.db) >= 1 ? Math.floor(Number(s.db)) : 1,
      katalogusszam: s.katalogusszam || '',
      wnsSzam: s.wnsSzam || '',
      colnectSzam: s.colnectSzam || '',
      blokkSorszam: s.blokkSorszam || '',
      hely: s.hely || '',
      becsultErtek:
        s.becsultErtek === null || s.becsultErtek === undefined || s.becsultErtek === ''
          ? null
          : Number(s.becsultErtek),
      megjegyzes: s.megjegyzes || '',
      letrehozva: s.letrehozva || '',
      modositva: s.modositva || ''
    }))
  };

  return JSON.stringify(payload, null, 2);
}

/**
 * Builds an interoperable UTF-8 XML stamp catalog export (<stampCatalog>).
 * @param {any[]} stamps
 * @param {{ exportedAt?: string }} [meta]
 * @returns {string}
 */
export function buildXmlCatalogContent(stamps, meta = {}) {
  const sorted = sortStampsForExport(stamps);
  const exportedAt = meta.exportedAt || new Date().toISOString();

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<stampCatalog format="belyegtar-catalog" version="1" exportedAt="${escapeXml(exportedAt)}" count="${sorted.length}">`
  ];

  for (const s of sorted) {
    lines.push(`  <stamp id="${escapeXml(s.id || '')}" uuid="${escapeXml(s.uuid || '')}">`);
    lines.push(`    <year>${escapeXml(s.ev || '')}</year>`);
    lines.push(`    <name>${escapeXml(s.megnevezes || '')}</name>`);
    lines.push(`    <series>${escapeXml(s.sorozatNeve || '')}</series>`);
    lines.push(`    <type>${escapeXml(s.tipus || '')}</type>`);
    lines.push(`    <condition>${escapeXml(s.allapot || '')}</condition>`);
    lines.push(`    <quantity>${escapeXml(s.db ?? 1)}</quantity>`);
    lines.push(`    <catalogCodes>${escapeXml(s.katalogusszam || '')}</catalogCodes>`);
    lines.push(`    <wns>${escapeXml(s.wnsSzam || '')}</wns>`);
    lines.push(`    <colnectId>${escapeXml(s.colnectSzam || '')}</colnectId>`);
    lines.push(`    <block>${escapeXml(s.blokkSorszam || '')}</block>`);
    lines.push(`    <location>${escapeXml(s.hely || '')}</location>`);
    lines.push(
      `    <estimatedValue>${escapeXml(
        s.becsultErtek === null || s.becsultErtek === undefined ? '' : s.becsultErtek
      )}</estimatedValue>`
    );
    lines.push(`    <notes>${escapeXml(s.megjegyzes || '')}</notes>`);
    lines.push(`    <createdAt>${escapeXml(s.letrehozva || '')}</createdAt>`);
    lines.push(`    <updatedAt>${escapeXml(s.modositva || '')}</updatedAt>`);
    lines.push('  </stamp>');
  }

  lines.push('</stampCatalog>');
  return lines.join('\r\n') + '\r\n';
}

/**
 * Safely decodes the 5 predefined XML entities and numeric character references without external entities.
 * @param {string} raw
 * @returns {string}
 */
function decodeXmlEntities(raw) {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (match, entity) => {
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'amp') return '&';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    if (entity.startsWith('#x')) {
      const code = Number.parseInt(entity.slice(2), 16);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
      return String.fromCodePoint(code);
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
      return String.fromCodePoint(code);
    }
    return match;
  });
}

/**
 * Rejects dangerous XML declarations (DTD/ENTITY) and parses `<stamp>` / `<item>` / `<record>` nodes safely.
 * Pure JS parser: zero XXE, zero DOMParser injection risk, zero external network fetches.
 * @param {string} rawText
 * @param {{ maxBytes?: number }} [options]
 * @returns {Record<string, any>[]}
 */
export function parseXmlCatalogRecords(rawText, options = {}) {
  const maxBytes =
    options && typeof options.maxBytes === 'number' ? options.maxBytes : 10 * 1024 * 1024;
  if (Number.isFinite(maxBytes) && exceedsUtf8ByteCap(rawText, maxBytes)) {
    throw new Error('Az XML fájl túl nagy. A megengedett legnagyobb fájlméret 10 MiB.');
  }

  let text = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
  text = text.trim();
  if (!text) return [];

  if (/<!\s*(DOCTYPE|ENTITY)\b/i.test(text)) {
    throw new Error('Biztonsági okokból a DOCTYPE és ENTITY deklarációkat tartalmazó XML fájlok nem engedélyezettek.');
  }

  // Strip XML declaration and comments cleanly
  text = text.replace(/<\?xml[\s\S]*?\?>/gi, '');
  text = text.replace(/<!--[\s\S]*?-->/g, '');

  const TOKEN_REGEX = /<!\[CDATA\[([\s\S]*?)\]\]>|<\/?([A-Za-z_][\w:.-]*)((?:\s+[A-Za-z_][\w:.-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  const ATTR_REGEX = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const ITEM_TAGS = new Set(['stamp', 'item', 'record', 'entry', 'belyeg']);

  /** @type {Array<{ tag: string, attrs: Record<string, string>, text: string, children: any[] }>} */
  const stack = [];
  /** @type {Array<Record<string, any>>} */
  const itemObjects = [];
  let nodeCount = 0;

  let match;
  while ((match = TOKEN_REGEX.exec(text)) !== null) {
    if (match[1] !== undefined) {
      // CDATA section
      if (stack.length > 0) {
        stack[stack.length - 1].text += match[1];
      }
      continue;
    }

    if (match[5] !== undefined) {
      // Text node
      if (stack.length > 0) {
        stack[stack.length - 1].text += decodeXmlEntities(match[5]);
      }
      continue;
    }

    const fullTag = match[0];
    const tagName = match[2];
    const rawAttrs = match[3] || '';
    const isSelfClosing = match[4] === '/';
    const isClosing = fullTag.startsWith('</');

    if (isClosing) {
      const top = stack.pop();
      if (!top) {
        throw new Error(`Érvénytelen XML struktúra: váratlan záró tag (</${tagName}>).`);
      }
      if (top.tag !== tagName) {
        throw new Error(`Érvénytelen XML struktúra: <${top.tag}> helyett </${tagName}> záró tag található.`);
      }
      if (ITEM_TAGS.has(top.tag.toLowerCase())) {
        /** @type {Record<string, any>} */
        const obj = Object.create(null);
        for (const [ak, av] of Object.entries(top.attrs)) {
          obj[ak] = av;
        }
        for (const child of top.children) {
          if (child && child.children.length === 0) {
            obj[child.tag] = child.text.trim();
          }
        }
        itemObjects.push(obj);
      } else if (stack.length > 0) {
        stack[stack.length - 1].children.push(top);
      }
      continue;
    }

    nodeCount += 1;
    if (nodeCount > MAX_XML_NODES) {
      throw new Error('Az XML fájl túl sok elemet tartalmaz.');
    }
    if (stack.length >= MAX_XML_DEPTH) {
      throw new Error('Az XML fájl egymásba ágyazási mélysége meghaladja a biztonságos határt.');
    }

    /** @type {Record<string, string>} */
    const attrs = Object.create(null);
    ATTR_REGEX.lastIndex = 0;
    let attrMatch;
    while ((attrMatch = ATTR_REGEX.exec(rawAttrs)) !== null) {
      const attrName = attrMatch[1];
      if (UNSAFE_KEYS.has(attrName.toLowerCase())) continue;
      const attrVal = attrMatch[2] !== undefined ? attrMatch[2] : attrMatch[3] || '';
      attrs[attrName] = decodeXmlEntities(attrVal);
    }

    const node = { tag: tagName, attrs, text: '', children: [] };
    if (isSelfClosing) {
      if (ITEM_TAGS.has(tagName.toLowerCase())) {
        /** @type {Record<string, any>} */
        const obj = Object.create(null);
        for (const [ak, av] of Object.entries(attrs)) {
          obj[ak] = av;
        }
        itemObjects.push(obj);
      } else if (stack.length > 0) {
        stack[stack.length - 1].children.push(node);
      }
    } else {
      stack.push(node);
    }
  }

  if (stack.length > 0) {
    throw new Error(`Lezáratlan XML tag: <${stack[stack.length - 1].tag}>.`);
  }

  if (itemObjects.length === 0) {
    throw new Error('Az XML fájl nem tartalmaz felismerhető <stamp> / <item> / <record> bélyegbejegyzést.');
  }
  if (itemObjects.length > MAX_JSON_RECORDS) {
    throw new Error(`Túl sok rekord az XML fájlban (maximum ${MAX_JSON_RECORDS.toLocaleString('hu-HU')}).`);
  }

  const records = [];
  for (let i = 0; i < itemObjects.length; i++) {
    const rec = mapObjectToStampRecord(itemObjects[i], i + 1, 'XML');
    if (rec) records.push(rec);
  }
  return records;
}

/**
 * Safely parses JSON catalog exports (`{ stamps: [...] }`, `{ items: [...] }`, or plain `[...]`).
 * @param {string} rawText
 * @param {{ maxBytes?: number }} [options]
 * @returns {Record<string, any>[]}
 */
export function parseJsonCatalogRecords(rawText, options = {}) {
  const maxBytes =
    options && typeof options.maxBytes === 'number' ? options.maxBytes : 10 * 1024 * 1024;
  if (Number.isFinite(maxBytes) && exceedsUtf8ByteCap(rawText, maxBytes)) {
    throw new Error('A JSON fájl túl nagy. A megengedett legnagyobb fájlméret 10 MiB.');
  }

  const text = (rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText).trim();
  if (!text) return [];

  let parsed;
  try {
    parsed = JSON.parse(text, (key, value) => {
      if (UNSAFE_KEYS.has(key)) return undefined;
      return value;
    });
  } catch {
    throw new Error('Érvénytelen JSON szintaxis: a fájl nem olvasható JSON katalógusként.');
  }

  /** @type {any[] | null} */
  let list = null;
  if (Array.isArray(parsed)) {
    list = parsed;
  } else if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed.stamps)) list = parsed.stamps;
    else if (Array.isArray(parsed.items)) list = parsed.items;
    else if (Array.isArray(parsed.records)) list = parsed.records;
    else if (Array.isArray(parsed.belyegek)) list = parsed.belyegek;
  }

  if (!list) {
    throw new Error(
      'Ismeretlen JSON katalógusszerkezet. Elvárt forma: tömb [...] vagy { "stamps": [...] } / { "items": [...] } objektum.'
    );
  }

  if (list.length > MAX_JSON_RECORDS) {
    throw new Error(`Túl sok rekord a JSON fájlban (maximum ${MAX_JSON_RECORDS.toLocaleString('hu-HU')}).`);
  }

  const records = [];
  for (let i = 0; i < list.length; i++) {
    const rec = mapObjectToStampRecord(list[i], i + 1, 'JSON');
    if (rec) records.push(rec);
  }
  return records;
}

/**
 * Parses CSV or TSV rows into normalized Bélyegtár stamp records, recognizing both Hungarian and international headers.
 * @param {string} rawText
 * @param {{ maxBytes?: number, delimiter?: ';' | ',' | '\t', sourceLabel?: string }} [options]
 * @returns {Record<string, any>[]}
 */
export function parseDelimitedStampRecords(rawText, options = {}) {
  const rows = parseDelimitedRows(rawText, options);
  if (rows.length < 2) return [];

  const headerFields = rows[0].map((col) => resolveCatalogHeaderField(col));
  const label = options.sourceLabel || 'CSV';
  const records = [];

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    /** @type {Record<string, any>} */
    const raw = Object.create(null);
    for (let c = 0; c < headerFields.length; c++) {
      const field = headerFields[c];
      if (!field) continue;
      raw[field] = row[c] !== undefined ? row[c].trim() : '';
    }
    const rec = finalizeMappedRecord(raw, i + 1, label);
    if (rec) records.push(rec);
  }

  return records;
}

/**
 * Detects the catalog data format from filename extension and leading content.
 * @param {string} rawText
 * @param {string} [filename]
 * @returns {'json' | 'xml' | 'tsv' | 'colnect-csv' | 'belyegtar-csv'}
 */
export function detectCatalogFormat(rawText, filename = '') {
  const cleanName = String(filename || '').trim().toLowerCase();
  const text = (String(rawText || '').startsWith('\uFEFF') ? String(rawText).slice(1) : String(rawText || '')).trimStart();

  if (cleanName.endsWith('.json')) return 'json';
  if (cleanName.endsWith('.xml')) return 'xml';
  if (cleanName.endsWith('.tsv')) return 'tsv';

  if (text.startsWith('{') || text.startsWith('[')) return 'json';
  if (text.startsWith('<?xml') || (text.startsWith('<') && /<(stampCatalog|stamps|collection|catalog|stamp|item)\b/i.test(text.slice(0, 512)))) {
    return 'xml';
  }

  const sep = detectDelimitedSeparator(text);
  if (sep === '\t') return 'tsv';
  if (sep === ',') return 'colnect-csv';
  return 'belyegtar-csv';
}

/**
 * Parses any supported catalog data file (Bélyegtár CSV, Colnect/international CSV, TSV, JSON, XML).
 * @param {string} rawText
 * @param {{ filename?: string, maxBytes?: number }} [options]
 * @returns {{ format: 'json' | 'xml' | 'tsv' | 'colnect-csv' | 'belyegtar-csv', formatLabel: string, records: Record<string, any>[] }}
 */
export function parseCatalogText(rawText, options = {}) {
  const format = detectCatalogFormat(rawText, options.filename || '');
  const maxBytes = options.maxBytes;

  if (format === 'json') {
    return {
      format,
      formatLabel: 'JSON',
      records: parseJsonCatalogRecords(rawText, { maxBytes })
    };
  }
  if (format === 'xml') {
    return {
      format,
      formatLabel: 'XML',
      records: parseXmlCatalogRecords(rawText, { maxBytes })
    };
  }
  if (format === 'tsv') {
    return {
      format,
      formatLabel: 'TSV',
      records: parseDelimitedStampRecords(rawText, { maxBytes, delimiter: '\t', sourceLabel: 'TSV' })
    };
  }

  return {
    format,
    formatLabel: format === 'colnect-csv' ? 'Colnect / Nemzetközi CSV' : 'CSV',
    records: parseDelimitedStampRecords(rawText, { maxBytes, sourceLabel: 'CSV' })
  };
}
