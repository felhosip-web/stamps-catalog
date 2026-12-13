// @ts-check

import { normalizeColnectNumberInput, normalizeWnsNumberInput } from './stamp-validation.js';

export const COLNECT_SUPPORTED_LANGS = ['hu', 'en', 'de', 'fr'];
export const COLNECT_AUTH_MODES = ['path', 'query', 'bearer'];
export const COLNECT_API_ORIGIN = 'https://api.colnect.net';
export const COLNECT_WEB_ORIGIN = 'https://colnect.com';
export const DEFAULT_COLNECT_USER_AGENT = 'BelyegtarCatalogApp/1.0 (+https://colnect.com)';

const COLNECT_ALLOWED_IMAGE_HOSTS = new Set([
  'i.colnect.net',
  'colnect.com',
  'www.colnect.com',
  'api.colnect.net'
]);

/**
 * Normalizes a requested Colnect API/Web language code.
 * @param {unknown} lang
 * @returns {'hu' | 'en' | 'de' | 'fr'}
 */
export function normalizeColnectLang(lang) {
  const clean = String(lang ?? '').trim().toLowerCase();
  if (clean === 'hu' || clean === 'en' || clean === 'de' || clean === 'fr') {
    return clean;
  }
  return 'hu';
}

/**
 * Normalizes server-side Colnect authentication adapter mode.
 * @param {unknown} mode
 * @returns {'path' | 'query' | 'bearer'}
 */
export function normalizeColnectAuthMode(mode) {
  const clean = String(mode ?? '').trim().toLowerCase();
  if (clean === 'query' || clean === 'bearer' || clean === 'path') {
    return clean;
  }
  return 'path';
}

/**
 * Clamps a requested upstream Colnect timeout safely between 2000 and 20000 ms.
 * @param {unknown} value
 * @param {number} [fallback]
 * @returns {number}
 */
export function clampColnectTimeoutMs(value, fallback = 10000) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(2000, Math.min(20000, Math.floor(num)));
}

/**
 * Validates whether an image URL strictly targets an allowed HTTPS Colnect host (SSRF protection).
 * @param {unknown} rawUrl
 * @returns {boolean}
 */
export function isValidColnectImageUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 1024) return false;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port) return false;

    const host = parsed.hostname.toLowerCase();
    if (!COLNECT_ALLOWED_IMAGE_HOSTS.has(host)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Builds a canonical Colnect web page URL for a numeric Colnect stamp ID.
 * @param {unknown} colnectId
 * @param {unknown} [lang]
 * @returns {string}
 */
export function buildColnectItemWebUrl(colnectId, lang = 'hu') {
  const normalized = normalizeColnectNumberInput(colnectId);
  if (!/^\d{1,12}$/.test(normalized)) return '';
  return `${COLNECT_WEB_ORIGIN}/${normalizeColnectLang(lang)}/stamps/stamp/${normalized}`;
}

/**
 * Builds an external WNS catalog lookup URL if a safe WNS stamp code is provided.
 * @param {unknown} wnsNumber
 * @returns {string}
 */
export function buildWnsItemWebUrl(wnsNumber) {
  const normalized = normalizeWnsNumberInput(wnsNumber);
  if (!normalized || !/^[A-Za-z0-9._/\-\s]{3,60}$/.test(normalized)) return '';
  if (normalized.includes('..')) return '';
  const compactCode = normalized.replace(/\s+/g, '');
  return `https://www.wnsstamps.post/en/stamps/${encodeURIComponent(compactCode)}`;
}

/**
 * Wraps a validated Colnect image URL in our same-origin CSP-compliant proxy route.
 * @param {unknown} rawImageUrl
 * @returns {string}
 */
export function buildColnectImageProxyUrl(rawImageUrl) {
  if (!isValidColnectImageUrl(rawImageUrl)) return '';
  return `/api/colnect/image?url=${encodeURIComponent(String(rawImageUrl).trim())}`;
}

/**
 * Converts a Colnect numeric picture ID (or full URL) into a validated HTTPS CDN URL.
 * @param {unknown} value
 * @param {unknown} [titleSlug]
 * @returns {string}
 */
export function resolveColnectPictureUrl(value, titleSlug = '') {
  if (value === null || value === undefined) return '';
  const str = String(value).trim();
  if (!str) return '';

  if (/^https?:\/\//i.test(str)) {
    const upgraded = str.replace(/^http:\/\//i, 'https://');
    return isValidColnectImageUrl(upgraded) ? upgraded : '';
  }

  if (/^\d{1,12}$/.test(str)) {
    const picId = Number(str);
    if (!Number.isSafeInteger(picId) || picId <= 0) return '';
    const folder = Math.floor(picId / 1000);
    const suffix = String(picId % 1000).padStart(3, '0');
    const cleanSlug =
      String(titleSlug || '')
        .trim()
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 60) || 'stamp';
    return `https://i.colnect.net/t/${folder}/${suffix}/${cleanSlug}.jpg`;
  }

  return '';
}

/**
 * Extracts a normalized 4-digit year (or YYYY-YYYY range) from Colnect issued dates.
 * @param {unknown} value
 * @returns {string}
 */
export function extractYearFromColnectDate(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const rangeMatch = /\b(1[89]\d{2}|20\d{2})\s*[-–]\s*(1[89]\d{2}|20\d{2})\b/.exec(text);
  if (rangeMatch) {
    return rangeMatch[1] === rangeMatch[2] ? rangeMatch[1] : `${rangeMatch[1]}–${rangeMatch[2]}`;
  }
  const singleMatch = /\b(1[89]\d{2}|20\d{2})\b/.exec(text);
  return singleMatch ? singleMatch[1] : '';
}

/**
 * Formats catalog codes field cleanly from string, array, or key-value map.
 * @param {unknown} rawCodes
 * @returns {string}
 */
function formatCatalogCodesValue(rawCodes) {
  if (!rawCodes) return '';
  if (typeof rawCodes === 'string') {
    return rawCodes.trim().replace(/\s+/g, ' ');
  }
  if (Array.isArray(rawCodes)) {
    return rawCodes
      .map((entry) => {
        if (typeof entry === 'string') return entry.trim();
        if (entry && typeof entry === 'object') {
          const cat = String(entry.catalog || entry.name || '').trim();
          const code = String(entry.code || entry.value || '').trim();
          return cat && code ? `${cat} ${code}` : code || cat;
        }
        return '';
      })
      .filter(Boolean)
      .join(', ');
  }
  if (typeof rawCodes === 'object') {
    return Object.entries(rawCodes)
      .map(([k, v]) => {
        const val = String(v ?? '').trim();
        return val ? `${k} ${val}` : '';
      })
      .filter(Boolean)
      .join(', ');
  }
  return '';
}

/**
 * Extracts a WNS stamp code if explicitly present in fields or catalog codes string.
 * @param {unknown} rawWns
 * @param {string} catalogCodesText
 * @returns {string}
 */
function extractWnsCode(rawWns, catalogCodesText) {
  const direct = normalizeWnsNumberInput(rawWns);
  if (direct) return direct;
  if (!catalogCodesText) return '';
  const match = /\bWNS\s*[:#-]?\s*([A-Za-z0-9._/-]{3,30})/i.exec(catalogCodesText);
  return match ? normalizeWnsNumberInput(match[1]) : '';
}

/**
 * Normalizes a single Colnect item object or tabular array row.
 * @param {unknown} rawItem
 * @param {unknown} [lang]
 * @param {string[] | null} [columnNames]
 * @returns {{
 *   colnectId: string,
 *   wnsNumber: string,
 *   title: string,
 *   series: string,
 *   year: string,
 *   country: string,
 *   catalogCodes: string,
 *   catalogMichel: string,
 *   catalogScott: string,
 *   catalogYvert: string,
 *   faceValue: string,
 *   description: string,
 *   rawImageUrl: string,
 *   colnectUrl: string
 * } | null}
 */
export function normalizeColnectStampItem(rawItem, lang = 'hu', columnNames = null) {
  if (!rawItem || typeof rawItem !== 'object') return null;

  const targetLang = normalizeColnectLang(lang);
  /** @type {Record<string, any>} */
  let record = {};

  if (Array.isArray(rawItem)) {
    if (Array.isArray(columnNames) && columnNames.length > 0) {
      for (let i = 0; i < columnNames.length; i += 1) {
        const key = String(columnNames[i] ?? '').trim();
        if (key) record[key] = rawItem[i];
      }
    } else {
      // Standard Colnect list fallback: [id, series, name, front_picture, back_picture, issued_on, ...]
      record = {
        id: rawItem[0],
        series: rawItem[1],
        name: rawItem[2],
        front_picture: rawItem[3],
        back_picture: rawItem[4],
        issued_on: rawItem[5],
        catalog_codes: rawItem[6],
        wns: rawItem[7]
      };
    }
  } else {
    record = /** @type {Record<string, any>} */ (rawItem);
  }

  const colnectId = normalizeColnectNumberInput(
    record.colnectId ?? record.colnect_id ?? record.id ?? record.item_id ?? record.stamp_id ?? ''
  );
  const title = String(
    record.title ?? record.name ?? record.item_name ?? record.stamp_name ?? ''
  )
    .trim()
    .replace(/\s+/g, ' ');
  const series = String(record.series ?? record.Series ?? record.series_name ?? '').trim().replace(/\s+/g, ' ');
  const year = extractYearFromColnectDate(
    record.year ?? record.Year ?? record.issued_on ?? record.issue_date ?? record.date ?? ''
  );
  const country = String(record.country ?? record.Country ?? record.country_name ?? '').trim().replace(/\s+/g, ' ');

  const catalogMichel = String(record.catalogMichel ?? record.catalog_michel ?? record.Michel ?? '').trim();
  const catalogScott = String(record.catalogScott ?? record.catalog_scott ?? record.Scott ?? '').trim();
  const catalogYvert = String(record.catalogYvert ?? record.catalog_yvert ?? record.Yvert ?? '').trim();

  let catalogCodes = formatCatalogCodesValue(
    record.catalogCodes ?? record.catalog_codes ?? record.codes ?? record.catalog_code ?? ''
  );
  if (!catalogCodes) {
    const splitParts = [];
    if (catalogMichel) splitParts.push(`Mi ${catalogMichel}`);
    if (catalogScott) splitParts.push(`Sc ${catalogScott}`);
    if (catalogYvert) splitParts.push(`Yv ${catalogYvert}`);
    catalogCodes = splitParts.join(', ');
  }

  const wnsNumber = extractWnsCode(
    record.wnsNumber ?? record.wnsId ?? record.wns ?? record.WNS ?? record.wns_code ?? record.wns_id ?? '',
    catalogCodes
  );

  let faceValue = '';
  const rawFaceValue = record.faceValue ?? record.FaceValue ?? record.face_value;
  if (rawFaceValue) {
    const currency = String(record.currency ?? record.currency_name ?? '').trim();
    const val = String(rawFaceValue).trim();
    faceValue = currency && !val.includes(currency) ? `${val} ${currency}` : val;
  }

  const description = String(record.description ?? record.notes ?? '').trim();
  const rawImageCandidate =
    record.rawImageUrl ??
    record.image_url ??
    record.imageUrl ??
    record.image ??
    record.thumbnail ??
    record.front_picture ??
    record.picture ??
    record.back_picture ??
    '';
  const rawImageUrl = resolveColnectPictureUrl(rawImageCandidate, title);
  const colnectUrl = buildColnectItemWebUrl(colnectId, targetLang);

  if (!colnectId && !title) {
    return null;
  }

  return {
    colnectId,
    wnsNumber,
    title: title || `Colnect #${colnectId}`,
    series,
    year,
    country,
    catalogCodes,
    catalogMichel,
    catalogScott,
    catalogYvert,
    faceValue,
    description,
    rawImageUrl,
    colnectUrl
  };
}

/**
 * Detects Colnect CAPI error string payloads without leaking credentials.
 * @param {unknown} payload
 * @returns {string | null}
 */
export function detectColnectApiErrorMessage(payload) {
  let msg = '';
  if (typeof payload === 'string') {
    msg = payload.trim();
  } else if (Array.isArray(payload) && payload.length === 1 && typeof payload[0] === 'string') {
    msg = payload[0].trim();
  } else if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const obj = /** @type {Record<string, any>} */ (payload);
    if (typeof obj.error === 'string') {
      msg = obj.error.trim();
    } else if (typeof obj.Error === 'string') {
      msg = obj.Error.trim();
    }
  }

  if (!msg) return null;
  const lower = msg.toLowerCase();
  if (lower.includes('incorrect key') || lower.includes('invalid key') || lower.includes('invalid capi key')) {
    return 'Érvénytelen Colnect API kulcs (ellenőrizd a COLNECT_API_KEY szerverbeállítást).';
  }
  if (lower.includes('unauthorized') || lower.includes('forbidden')) {
    return 'A Colnect API hozzáférés megtagadva (jogosultság vagy User-Agent hiba).';
  }
  if (lower.includes('limit') || lower.includes('too many') || lower.includes('quota')) {
    return 'A Colnect API kéréskorlát ideiglenesen betelt. Próbáld meg később.';
  }
  if (lower.includes('user-agent') || lower.includes('user agent')) {
    return 'A szerver User-Agent azonosítója nem megfelelő a Colnect API szabályzatához.';
  }
  return `Colnect API hiba: ${msg}`;
}

const KNOWN_TABULAR_HEADER_TOKENS = new Set([
  'id',
  'item_id',
  'stamp_id',
  'name',
  'item_name',
  'series',
  'series_name',
  'front_picture',
  'back_picture',
  'issued_on',
  'year',
  'country',
  'catalog_codes',
  'wns',
  'wns_code'
]);

/**
 * @param {unknown} row
 * @returns {row is string[]}
 */
function isTabularHeaderRow(row) {
  if (!Array.isArray(row) || row.length === 0) return false;
  if (!row.every((cell) => typeof cell === 'string')) return false;
  const normalized = row.map((c) => c.trim().toLowerCase());
  const matches = normalized.filter((c) => KNOWN_TABULAR_HEADER_TOKENS.has(c)).length;
  return matches >= 2;
}

/**
 * Normalizes a full Colnect search/list/item API JSON payload.
 * @param {unknown} payload
 * @param {unknown} [lang]
 * @returns {{ items: Array<NonNullable<ReturnType<typeof normalizeColnectStampItem>>>, total: number }}
 */
export function normalizeColnectSearchResponse(payload, lang = 'hu') {
  const apiError = detectColnectApiErrorMessage(payload);
  if (apiError) {
    throw new Error(apiError);
  }

  const targetLang = normalizeColnectLang(lang);
  /** @type {Array<NonNullable<ReturnType<typeof normalizeColnectStampItem>>>} */
  const items = [];

  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return { items: [], total: 0 };
    }
    let startIdx = 0;
    /** @type {string[] | null} */
    let columnNames = null;
    if (isTabularHeaderRow(payload[0])) {
      columnNames = payload[0].map((col) => String(col).trim());
      startIdx = 1;
    }

    for (let i = startIdx; i < payload.length; i += 1) {
      const normalized = normalizeColnectStampItem(payload[i], targetLang, columnNames);
      if (normalized) items.push(normalized);
    }
    return { items, total: items.length };
  }

  if (payload && typeof payload === 'object') {
    const obj = /** @type {Record<string, any>} */ (payload);
    const listCandidate = obj.items ?? obj.stamps ?? obj.results ?? obj.data ?? null;
    if (Array.isArray(listCandidate)) {
      return normalizeColnectSearchResponse(listCandidate, targetLang);
    }
    const single = normalizeColnectStampItem(obj, targetLang);
    if (single) items.push(single);
  }

  return { items, total: items.length };
}

/**
 * Reads Colnect API server configuration strictly from environment variables.
 * Never returns the raw secret to client payloads.
 * @param {Record<string, string | undefined>} [env]
 */
export function getColnectConfigFromEnv(env = {}) {
  const apiKey = String(env.COLNECT_API_KEY || '').trim();
  const userAgent = String(env.COLNECT_USER_AGENT || DEFAULT_COLNECT_USER_AGENT).trim();
  const rawBaseUrl = String(env.COLNECT_API_BASE_URL || COLNECT_API_ORIGIN).trim();
  const authMode = normalizeColnectAuthMode(env.COLNECT_AUTH_MODE);
  const timeoutMs = clampColnectTimeoutMs(env.COLNECT_TIMEOUT_MS, 10000);

  const rawCache = Number(env.COLNECT_IMAGE_CACHE_SECONDS);
  const imageCacheSeconds =
    Number.isFinite(rawCache) && rawCache >= 0 ? Math.min(86400, Math.floor(rawCache)) : 3600;

  const rawInterval = Number(env.COLNECT_MIN_REQUEST_INTERVAL_MS);
  const minRequestIntervalMs =
    Number.isFinite(rawInterval) && rawInterval >= 0 ? Math.min(5000, Math.floor(rawInterval)) : 0;

  let baseUrl = COLNECT_API_ORIGIN;
  if (rawBaseUrl) {
    try {
      const parsed = new URL(rawBaseUrl);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        baseUrl = parsed.origin + parsed.pathname.replace(/\/+$/, '');
      }
    } catch {
      baseUrl = COLNECT_API_ORIGIN;
    }
  }

  return {
    configured: apiKey.length > 0,
    apiKey,
    userAgent,
    userAgentValid: userAgent.length >= 16,
    baseUrl,
    authMode,
    timeoutMs,
    imageCacheSeconds,
    minRequestIntervalMs
  };
}

/**
 * Strips the secret API key from any diagnostic or error message.
 * @param {unknown} message
 * @param {string} apiKey
 * @returns {string}
 */
export function sanitizeColnectErrorMessage(message, apiKey = '') {
  let text = message instanceof Error ? message.message : String(message ?? 'Ismeretlen hiba.');
  if (apiKey) {
    text = text.split(apiKey).join('[REDACTED]');
    const encoded = encodeURIComponent(apiKey);
    if (encoded !== apiKey) {
      text = text.split(encoded).join('[REDACTED]');
    }
  }
  return text;
}

/**
 * Builds a Colnect CAPI endpoint URL safely (defaults to path-based CAPI auth).
 * @param {{ baseUrl?: string, apiKey: string, lang?: string, authMode?: string, endpointSegments: string[], queryParams?: Record<string, string | undefined> }} params
 * @returns {string}
 */
export function buildColnectApiUrl({
  baseUrl = COLNECT_API_ORIGIN,
  apiKey,
  lang = 'hu',
  authMode = 'path',
  endpointSegments,
  queryParams
}) {
  if (!apiKey || !String(apiKey).trim()) {
    throw new Error('A Colnect API kulcs nincs beállítva.');
  }
  const cleanBase = String(baseUrl || COLNECT_API_ORIGIN).replace(/\/+$/, '');
  const safeLang = normalizeColnectLang(lang);
  const safeAuthMode = normalizeColnectAuthMode(authMode);
  const cleanKey = String(apiKey).trim();
  const encodedSegments = endpointSegments
    .map((seg) => String(seg ?? '').trim())
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg));

  const qs = new URLSearchParams();
  if (queryParams && typeof queryParams === 'object') {
    for (const [k, v] of Object.entries(queryParams)) {
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        qs.set(k, String(v).trim());
      }
    }
  }
  if (safeAuthMode === 'query') {
    qs.set('api_key', cleanKey);
  }

  const basePath =
    safeAuthMode === 'path'
      ? `${cleanBase}/${safeLang}/api/${encodeURIComponent(cleanKey)}/${encodedSegments.join('/')}`
      : `${cleanBase}/${safeLang}/api/${encodedSegments.join('/')}`;
  const queryString = qs.toString();
  return queryString ? `${basePath}?${queryString}` : basePath;
}

/**
 * Centralized Colnect HTTP adapter supporting path, query (?api_key=...), and Bearer auth modes.
 * @param {{
 *   endpointSegments: string[],
 *   queryParams?: Record<string, string | undefined>,
 *   lang?: string,
 *   env?: Record<string, string | undefined>,
 *   fetchFn?: typeof fetch,
 *   timeoutMs?: number
 * }} params
 */
export async function fetchColnectApiJson({
  endpointSegments,
  queryParams,
  lang = 'hu',
  env = {},
  fetchFn = globalThis.fetch,
  timeoutMs
}) {
  const config = getColnectConfigFromEnv(env);
  if (!config.configured) {
    const err = new Error('A Colnect API kulcs (COLNECT_API_KEY) nincs beállítva a szerveren.');
    /** @type {any} */ (err).code = 'COLNECT_NOT_CONFIGURED';
    throw err;
  }

  if (typeof fetchFn !== 'function') {
    throw new Error('A szerver fetch kliense nem érhető el.');
  }

  const effectiveTimeoutMs = clampColnectTimeoutMs(timeoutMs, config.timeoutMs);

  const url = buildColnectApiUrl({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    lang,
    authMode: config.authMode,
    endpointSegments,
    queryParams
  });

  /** @type {Record<string, string>} */
  const headers = {
    Accept: 'application/json',
    'User-Agent': config.userAgent
  };
  if (config.authMode === 'bearer') {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);

  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers,
      signal: controller.signal
    });

    const rawText = await response.text();
    let parsed = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = rawText;
      }
    }

    if (!response.ok) {
      const apiMsg = detectColnectApiErrorMessage(parsed);
      throw new Error(apiMsg || `Colnect API HTTP ${response.status}`);
    }

    const apiError = detectColnectApiErrorMessage(parsed);
    if (apiError) {
      throw new Error(apiError);
    }

    return parsed;
  } catch (err) {
    if (err && typeof err === 'object' && /** @type {any} */ (err).name === 'AbortError') {
      throw new Error('A Colnect API kérés időtúllépéssel megszakadt.');
    }
    throw new Error(sanitizeColnectErrorMessage(err, config.apiKey));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probes live Colnect API connectivity without returning sensitive data.
 * @param {{ lang?: string, env?: Record<string, string | undefined>, fetchFn?: typeof fetch, timeoutMs?: number }} [options]
 */
export async function probeColnectConnection({
  lang = 'hu',
  env = {},
  fetchFn = globalThis.fetch,
  timeoutMs
} = {}) {
  const payload = await fetchColnectApiJson({
    endpointSegments: ['countries', 'cat', 'stamps'],
    lang,
    env,
    fetchFn,
    timeoutMs
  });
  const count = Array.isArray(payload) ? payload.length : payload && typeof payload === 'object' ? Object.keys(payload).length : 0;
  return { reachable: true, countryCount: count };
}

/**
 * Searches stamps via Colnect CAPI by Colnect ID, WNS, catalog code, country, year, or text query with pagination.
 * @param {{
 *   query?: string,
 *   country?: string,
 *   year?: string,
 *   wns?: string,
 *   catalog?: string,
 *   colnectId?: string,
 *   page?: number,
 *   limit?: number,
 *   lang?: string,
 *   env?: Record<string, string | undefined>,
 *   fetchFn?: typeof fetch,
 *   timeoutMs?: number
 * }} params
 */
export async function searchColnectStamps({
  query = '',
  country = '',
  year = '',
  wns = '',
  catalog = '',
  colnectId = '',
  page = 1,
  limit = 20,
  lang = 'hu',
  env = {},
  fetchFn = globalThis.fetch,
  timeoutMs
}) {
  const targetLang = normalizeColnectLang(lang);
  const cleanColnectId = normalizeColnectNumberInput(colnectId);
  const cleanWns = normalizeWnsNumberInput(wns);
  const cleanCatalog = String(catalog || '').trim();
  const cleanCountry = String(country || '').trim().replace(/\s+/g, ' ').slice(0, 100);
  const cleanYear = extractYearFromColnectDate(year);
  const cleanQuery = String(query || '').trim();
  const safePage = Number.isFinite(Number(page)) && Number(page) >= 1 ? Math.floor(Number(page)) : 1;
  const safeLimit =
    Number.isFinite(Number(limit)) && Number(limit) >= 1
      ? Math.min(50, Math.floor(Number(limit)))
      : 20;

  if (/^\d{1,12}$/.test(cleanColnectId)) {
    const itemPayload = await fetchColnectApiJson({
      endpointSegments: ['item', 'cat', 'stamps', 'id', cleanColnectId],
      lang: targetLang,
      env,
      fetchFn,
      timeoutMs
    });
    const normalized = normalizeColnectSearchResponse(itemPayload, targetLang);
    return {
      items: normalized.items,
      total: normalized.total,
      page: 1,
      limit: safeLimit,
      hasMore: false
    };
  }

  /** @type {string[]} */
  const segments = ['list', 'cat', 'stamps'];
  const combinedTerms = [cleanQuery, cleanCountry, cleanCatalog, cleanWns]
    .filter(Boolean)
    .join(' ')
    .trim();
  if (combinedTerms) {
    segments.push('description', combinedTerms.slice(0, 120));
  }
  if (/^\d{4}$/.test(cleanYear)) {
    segments.push('year', cleanYear);
  }

  if (segments.length <= 3) {
    throw new Error('Adj meg legalább egy keresőkifejezést, országot, évet, katalógus-, WNS- vagy Colnect-számot.');
  }

  const listPayload = await fetchColnectApiJson({
    endpointSegments: segments,
    queryParams: {
      page: safePage > 1 ? String(safePage) : undefined,
      limit: String(safeLimit)
    },
    lang: targetLang,
    env,
    fetchFn,
    timeoutMs
  });
  const normalized = normalizeColnectSearchResponse(listPayload, targetLang);

  let filteredItems = normalized.items;
  if (cleanCountry) {
    const countryNeedle = cleanCountry.toLowerCase();
    const byCountry = filteredItems.filter(
      (item) => !item.country || item.country.toLowerCase().includes(countryNeedle)
    );
    if (byCountry.length > 0) {
      filteredItems = byCountry;
    }
  }

  const total = filteredItems.length;
  const offset = (safePage - 1) * safeLimit;
  const pagedItems = filteredItems.slice(offset, offset + safeLimit);
  return {
    items: pagedItems,
    total,
    page: safePage,
    limit: safeLimit,
    hasMore: offset + pagedItems.length < total
  };
}

/**
 * Fetches full details for a single Colnect stamp ID.
 * @param {{
 *   colnectId: string,
 *   lang?: string,
 *   env?: Record<string, string | undefined>,
 *   fetchFn?: typeof fetch,
 *   timeoutMs?: number
 * }} params
 */
export async function getColnectStampDetails({
  colnectId,
  lang = 'hu',
  env = {},
  fetchFn = globalThis.fetch,
  timeoutMs
}) {
  const cleanId = normalizeColnectNumberInput(colnectId);
  if (!/^\d{1,12}$/.test(cleanId)) {
    throw new Error('Érvénytelen Colnect azonosító (numerikus ID szükséges).');
  }
  const targetLang = normalizeColnectLang(lang);
  const payload = await fetchColnectApiJson({
    endpointSegments: ['item', 'cat', 'stamps', 'id', cleanId],
    lang: targetLang,
    env,
    fetchFn,
    timeoutMs
  });
  const normalized = normalizeColnectSearchResponse(payload, targetLang);
  return normalized.items[0] || null;
}

/**
 * Maps a normalized Colnect item into stamp form field updates according to fill mode.
 * @param {NonNullable<ReturnType<typeof normalizeColnectStampItem>>} colnectItem
 * @param {Record<string, unknown>} [currentValues]
 * @param {'empty-only' | 'overwrite'} [autoFillMode]
 * @param {{ includeNotes?: boolean }} [options]
 */
export function buildColnectFormPatch(
  colnectItem,
  currentValues = {},
  autoFillMode = 'empty-only',
  options = {}
) {
  const mode = autoFillMode === 'overwrite' ? 'overwrite' : 'empty-only';
  const includeNotes = options.includeNotes !== false;
  const noteParts = [];
  if (includeNotes) {
    if (colnectItem.country) noteParts.push(`Ország: ${colnectItem.country}`);
    if (colnectItem.faceValue) noteParts.push(`Névérték: ${colnectItem.faceValue}`);
    if (colnectItem.description) noteParts.push(colnectItem.description);
  }

  /** @type {Record<string, string>} */
  const candidateValues = {
    megnevezes: String(colnectItem.title || '').trim(),
    ev: String(colnectItem.year || '').trim(),
    sorozatNeve: String(colnectItem.series || '').trim(),
    katalogusszam: String(colnectItem.catalogCodes || '').trim(),
    wnsSzam: String(colnectItem.wnsNumber || '').trim(),
    colnectSzam: String(colnectItem.colnectId || '').trim(),
    megjegyzes: noteParts.join(' · ').trim()
  };

  /** @type {Record<string, string>} */
  const patch = {};
  /** @type {string[]} */
  const appliedFields = [];
  /** @type {string[]} */
  const skippedFields = [];

  for (const [field, nextVal] of Object.entries(candidateValues)) {
    if (!nextVal) continue;
    const existingVal = String(currentValues[field] ?? '').trim();
    if (mode === 'empty-only' && existingVal) {
      skippedFields.push(field);
      continue;
    }
    patch[field] = nextVal;
    appliedFields.push(field);
  }

  return { patch, appliedFields, skippedFields };
}
