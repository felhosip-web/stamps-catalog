// @ts-check

import { GoogleGenAI } from '@google/genai';

export const STAMP_RECOGNITION_MODEL = 'gemini-4-hydrogen';
export const MAX_GEMINI_IMAGE_BYTES = 6 * 1024 * 1024;
export const ALLOWED_GEMINI_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif'
]);

const VALID_CONFIDENCE_LEVELS = new Set(['magas', 'közepes', 'alacsony']);
const VALID_STAMP_TYPES = new Set(['egyedi', 'sorozat', 'blokk', 'kisív', 'boríték-FDC', 'egyéb']);
const VALID_STAMP_CONDITIONS = new Set(['postatiszta', 'pecsétes', 'falcos', 'hibás', '']);

/**
 * JSON Schema for Gemini Interactions API Structured Outputs (response_format).
 * Uses standard lowercase JSON Schema types per @google/genai 3.x specification.
 */
export const STAMP_RECOGNITION_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    megnevezes: {
      type: 'string',
      description: 'A bélyeg rövid magyar vagy eredeti megnevezése / fő motívuma (pl. Kossuth Lajos 1 Ft).'
    },
    orszag: {
      type: 'string',
      description: 'A kibocsátó ország magyar neve (pl. Magyarország), ha leolvasható vagy felismerhető.'
    },
    ev: {
      type: 'string',
      description: 'A kibocsátás éve (YYYY vagy YYYY-YYYY), üres string ha nem állapítható meg biztosan.'
    },
    sorozatNeve: {
      type: 'string',
      description: 'A sorozat neve, ha felismerhető, különben üres string.'
    },
    nevertEk: {
      type: 'string',
      description: 'A bélyegen látható névérték pénznemmel (pl. 1 Ft, 60 fillér), különben üres string.'
    },
    tipus: {
      type: 'string',
      enum: ['egyedi', 'sorozat', 'blokk', 'kisív', 'boríték-FDC', 'egyéb'],
      description: 'A bélyeg típusa.'
    },
    allapot: {
      type: 'string',
      enum: ['postatiszta', 'pecsétes', 'falcos', 'hibás', ''],
      description: 'A látható állapot. Ha a hátoldal nem látszik és nincs pecsét, csak feltételezésként vagy üresen add meg.'
    },
    katalogusszamJavaslat: {
      type: 'string',
      description: 'Katalógusszám javaslat (pl. Mi 1230), CSAK ha valószínűsíthető; különben üres string.'
    },
    wnsSzamJavaslat: {
      type: 'string',
      description: 'WNS szám javaslat (pl. HU001.02), ha ismert (2002 utáni kiadásoknál); különben üres string.'
    },
    szinEsMotivum: {
      type: 'string',
      description: 'A szín, feliratok, ábrázolt téma és esetleges postabélyegző rövid leírása magyarul.'
    },
    megjegyzes: {
      type: 'string',
      description: 'Egyéb hasznos filatéliai észrevételek magyarul (fogazat, felülnyomat, vízjelgyanú, állapotmegjegyzés).'
    },
    bizonyossag: {
      type: 'string',
      enum: ['magas', 'közepes', 'alacsony'],
      description: 'A felismerés össz-bizonyossága.'
    },
    bizonytalansagok: {
      type: 'array',
      items: { type: 'string' },
      description: 'Rövid lista arról, miben bizonytalan a felismerés (pl. hátoldal hiányzik, vízjel nem látható).'
    }
  },
  required: [
    'megnevezes',
    'orszag',
    'ev',
    'sorozatNeve',
    'nevertEk',
    'tipus',
    'allapot',
    'katalogusszamJavaslat',
    'wnsSzamJavaslat',
    'szinEsMotivum',
    'megjegyzes',
    'bizonyossag',
    'bizonytalansagok'
  ]
});

const STAMP_SYSTEM_INSTRUCTION = [
  'Szakértő filatelista és bélyegkatalógus-asszisztens vagy.',
  'Feladatod a feltöltött bélyegfotó(k) elemzése és a látható adatok pontos, strukturált JSON visszaadása magyar nyelven.',
  'Szigorú pontossági szabályok:',
  '- Soha ne találj ki katalógusszámot vagy WNS számot, ha nem vagy benne ésszerűen biztos — ilyenkor adj vissza üres stringet ("").',
  '- Ha a bélyegen nincs pecsét, de a hátoldal nincs lefényképezve, ne állítsd biztosra, hogy postatiszta vs. falcos — tüntesd fel a bizonytalansagok tömbben.',
  '- Csak a képen ténylegesen látható vagy megbízható filatéliai tudás alapján ismert adatokat írd le.',
  '- A szöveges válaszok legyenek tömörek, magyar nyelvűek.'
].join('\n');

/**
 * Strips any raw or URL-encoded API key from upstream error messages.
 * @param {unknown} err
 * @param {string} [apiKey]
 * @returns {string}
 */
export function sanitizeGeminiErrorMessage(err, apiKey = '') {
  let msg = err instanceof Error ? err.message : String(err ?? 'Ismeretlen Gemini API hiba.');
  if (apiKey) {
    const trimmed = String(apiKey).trim();
    if (trimmed.length >= 6) {
      msg = msg.split(trimmed).join('[REDACTED]');
      const encoded = encodeURIComponent(trimmed);
      if (encoded !== trimmed) {
        msg = msg.split(encoded).join('[REDACTED]');
      }
    }
  }
  return msg.slice(0, 400);
}

/**
 * Detects real image MIME type strictly from leading binary magic bytes.
 * @param {Uint8Array} bytes
 * @returns {'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' | null}
 */
export function detectImageMimeFromBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 3) return null;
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
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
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
 * Validates and decodes a base64 or data-URL image payload strictly checking MIME, size, and magic bytes.
 * @param {{ dataBase64?: unknown, mimeType?: unknown } | null | undefined} imgInput
 * @param {string} [label]
 * @returns {{ data: string, mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif', byteLength: number }}
 */
export function parseValidatedBase64Image(imgInput, label = 'kép') {
  if (!imgInput || typeof imgInput !== 'object') {
    throw new Error(`Hiányzó vagy érvénytelen ${label}.`);
  }

  let rawBase64 = typeof imgInput.dataBase64 === 'string' ? imgInput.dataBase64.trim() : '';
  let declaredMime = typeof imgInput.mimeType === 'string'
    ? imgInput.mimeType.split(';')[0].trim().toLowerCase()
    : '';

  if (declaredMime === 'image/jpg') declaredMime = 'image/jpeg';

  // Support optional data URL prefix safely
  const dataUrlMatch = rawBase64.match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i);
  if (dataUrlMatch) {
    const urlMime = dataUrlMatch[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : dataUrlMatch[1].toLowerCase();
    if (!declaredMime) declaredMime = urlMime;
    rawBase64 = dataUrlMatch[2].trim();
  }

  // Remove whitespace/newlines from base64
  rawBase64 = rawBase64.replace(/\s+/g, '');
  if (!rawBase64) {
    throw new Error(`A(z) ${label} tartalma üres.`);
  }
  if (!/^[A-Za-z0-9+/=]+$/.test(rawBase64)) {
    throw new Error(`A(z) ${label} érvénytelen base64 kódolású.`);
  }

  // Rough upper bound check before decoding
  const maxBase64Chars = Math.ceil((MAX_GEMINI_IMAGE_BYTES * 4) / 3) + 16;
  if (rawBase64.length > maxBase64Chars) {
    throw new Error(`A(z) ${label} mérete meghaladja a 6 MB határt.`);
  }

  const decoded = Buffer.from(rawBase64, 'base64');
  if (decoded.byteLength === 0) {
    throw new Error(`A(z) ${label} üres bináris adatot tartalmaz.`);
  }
  if (decoded.byteLength > MAX_GEMINI_IMAGE_BYTES) {
    throw new Error(`A(z) ${label} mérete meghaladja a 6 MB határt.`);
  }

  const detectedMime = detectImageMimeFromBytes(new Uint8Array(decoded.buffer, decoded.byteOffset, Math.min(16, decoded.byteLength)));
  if (!detectedMime || !ALLOWED_GEMINI_IMAGE_MIMES.has(detectedMime)) {
    throw new Error(`A(z) ${label} nem támogatott képformátum (csak JPEG, PNG, WebP vagy GIF engedélyezett).`);
  }

  if (declaredMime && declaredMime !== detectedMime) {
    throw new Error(`A(z) ${label} MIME-típusa nem egyezik a tényleges képformátummal.`);
  }

  return {
    data: decoded.toString('base64'),
    mimeType: detectedMime,
    byteLength: decoded.byteLength
  };
}

/**
 * Safely clamps and normalizes the structured JSON object returned by Gemini.
 * @param {unknown} raw
 * @returns {{
 *   megnevezes: string,
 *   orszag: string,
 *   ev: string,
 *   sorozatNeve: string,
 *   nevertEk: string,
 *   tipus: string,
 *   allapot: string,
 *   katalogusszamJavaslat: string,
 *   wnsSzamJavaslat: string,
 *   szinEsMotivum: string,
 *   megjegyzes: string,
 *   bizonyossag: 'magas' | 'közepes' | 'alacsony',
 *   bizonytalansagok: string[]
 * }}
 */
export function normalizeGeminiStampResult(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? /** @type {Record<string, any>} */ (raw) : {};
  /** @param {string} key @param {number} [max] */
  const str = (key, max = 200) => {
    if (!Object.hasOwn(src, key) || src[key] === null || src[key] === undefined) return '';
    return String(src[key]).trim().slice(0, max);
  };

  const rawTipus = str('tipus', 40);
  const rawAllapot = str('allapot', 40);
  const rawConf = str('bizonyossag', 20).toLowerCase();

  /** @type {string[]} */
  let bizonytalansagok = [];
  if (Object.hasOwn(src, 'bizonytalansagok') && Array.isArray(src.bizonytalansagok)) {
    bizonytalansagok = src.bizonytalansagok
      .map((item) => String(item ?? '').trim().slice(0, 180))
      .filter(Boolean)
      .slice(0, 8);
  }

  const normalizedYear = str('ev', 20).replace(/^(\d{4})-\d{2}-\d{2}$/, '$1');

  return {
    megnevezes: str('megnevezes', 200) || 'Ismeretlen bélyeg',
    orszag: str('orszag', 100),
    ev: normalizedYear,
    sorozatNeve: str('sorozatNeve', 160),
    nevertEk: str('nevertEk', 60),
    tipus: VALID_STAMP_TYPES.has(rawTipus) ? rawTipus : 'egyedi',
    allapot: VALID_STAMP_CONDITIONS.has(rawAllapot) ? rawAllapot : '',
    katalogusszamJavaslat: str('katalogusszamJavaslat', 120),
    wnsSzamJavaslat: str('wnsSzamJavaslat', 60),
    szinEsMotivum: str('szinEsMotivum', 500),
    megjegyzes: str('megjegyzes', 600),
    bizonyossag: VALID_CONFIDENCE_LEVELS.has(rawConf)
      ? /** @type {'magas' | 'közepes' | 'alacsony'} */ (rawConf)
      : 'alacsony',
    bizonytalansagok
  };
}

/**
 * Checks whether GEMINI_API_KEY is configured on the server.
 * @param {Record<string, string | undefined>} [env]
 */
export function getGeminiConfigFromEnv(env = process.env) {
  const apiKey = String(env.GEMINI_API_KEY || '').trim();
  return {
    configured: Boolean(apiKey),
    apiKey,
    model: STAMP_RECOGNITION_MODEL
  };
}

/**
 * Maps upstream Gemini SDK errors to safe HTTP status codes and clear Hungarian guidance.
 * @param {unknown} err
 * @param {string} apiKey
 * @returns {{ status: number, code: string, message: string }}
 */
export function mapGeminiError(err, apiKey) {
  const rawMsg = sanitizeGeminiErrorMessage(err, apiKey);
  const statusHint = Number(
    err && typeof err === 'object' && 'status' in err
      ? /** @type {any} */ (err).status
      : 0
  );

  if (statusHint === 401 || statusHint === 403 || /PERMISSION_DENIED|API_KEY_INVALID|invalid api key/i.test(rawMsg)) {
    return {
      status: 403,
      code: 'GEMINI_AUTH_ERROR',
      message: 'Érvénytelen vagy jogosulatlan GEMINI_API_KEY. Ellenőrizd a kulcsot a Settings > Secrets panelen.'
    };
  }
  if (statusHint === 429 || /RESOURCE_EXHAUSTED|quota|rate limit/i.test(rawMsg)) {
    return {
      status: 429,
      code: 'GEMINI_RATE_LIMITED',
      message: 'A Gemini API kvóta átmenetileg kimerült (429). Próbáld újra később, vagy válassz másik kulcsot a Settings > Secrets panelen.'
    };
  }
  if (statusHint === 404 || /NOT_FOUND/i.test(rawMsg)) {
    return {
      status: 502,
      code: 'GEMINI_MODEL_NOT_FOUND',
      message: `A kiválasztott Gemini modell (${STAMP_RECOGNITION_MODEL}) nem érhető el ezen a kulcson.`
    };
  }
  return {
    status: 502,
    code: 'GEMINI_UPSTREAM_ERROR',
    message: `Gemini felismerési hiba: ${rawMsg}`
  };
}

/**
 * Calls the Gemini Interactions API server-side with Structured Outputs JSON Schema to identify a photographed stamp.
 * Never returns simulated/mocked fallback outputs when unconfigured or failing.
 *
 * @param {{
 *   frontImage: { dataBase64?: unknown, mimeType?: unknown },
 *   backImage?: { dataBase64?: unknown, mimeType?: unknown } | null,
 *   hint?: unknown,
 *   env?: Record<string, string | undefined>,
 *   clientFactory?: (apiKey: string) => any
 * }} params
 */
export async function identifyStampWithGemini({
  frontImage,
  backImage = null,
  hint = '',
  env = process.env,
  clientFactory = undefined
}) {
  const config = getGeminiConfigFromEnv(env);
  if (!config.configured) {
    const err = new Error('A GEMINI_API_KEY nincs beállítva a szerveren. Állítsd be a Settings > Secrets panelen.');
    /** @type {any} */ (err).code = 'GEMINI_NOT_CONFIGURED';
    /** @type {any} */ (err).status = 503;
    throw err;
  }

  const validFront = parseValidatedBase64Image(frontImage, 'előlapi kép');
  const validBack = backImage ? parseValidatedBase64Image(backImage, 'hátoldali kép') : null;
  const cleanHint = String(hint ?? '').trim().slice(0, 240);

  /** @type {any[]} */
  const inputBlocks = [
    {
      type: 'image',
      mime_type: validFront.mimeType,
      data: validFront.data
    }
  ];

  if (validBack) {
    inputBlocks.push({
      type: 'image',
      mime_type: validBack.mimeType,
      data: validBack.data
    });
  }

  const promptParts = [
    validBack
      ? 'Az első kép a bélyeg előlapja, a második kép a hátoldala. Azonosítsd a bélyeget és add vissza az adatokat a megadott JSON sémában.'
      : 'Elemezd a bélyeg előlapját tartalmazó fényképet, és add vissza a felismerhető adatokat a megadott JSON sémában.'
  ];
  if (cleanHint) {
    promptParts.push(`Felhasználói megjegyzés / támpont: ${cleanHint}`);
  }
  inputBlocks.push({ type: 'text', text: promptParts.join('\n') });

  const ai = typeof clientFactory === 'function'
    ? clientFactory(config.apiKey)
    : new GoogleGenAI({
        apiKey: config.apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
      });

  const configuredTimeout = Number(env.GEMINI_PROVIDER_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout >= 10_000
    ? Math.min(120_000, configuredTimeout)
    : 60_000;

  let interaction = null;
  let lastError = null;
  const maxAttempts = 2;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      interaction = await ai.interactions.create({
        model: config.model,
        system_instruction: STAMP_SYSTEM_INSTRUCTION,
        input: inputBlocks,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: STAMP_RECOGNITION_SCHEMA
        },
        store: false,
        timeout_ms: timeoutMs
      });
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      const isTimeout = Boolean(err && typeof err === 'object' && (
        /** @type {any} */ (err).name === 'TimeoutError' ||
        /** @type {any} */ (err).name === 'AbortError' ||
        /** @type {any} */ (err).code === 'ETIMEDOUT' ||
        /** @type {any} */ (err).code === 'GEMINI_PROVIDER_TIMEOUT'
      ));
      if (isTimeout) {
        /** @type {any} */ (lastError).code = 'GEMINI_PROVIDER_TIMEOUT';
        break;
      }
      const statusHint = Number(err && typeof err === 'object' && 'status' in err ? /** @type {any} */ (err).status : 0);
      const isRetryable = statusHint >= 500 || statusHint === 0;
      if (!isRetryable || attempt >= maxAttempts) break;
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }

  if (lastError) {
    throw lastError;
  }

  const rawText = typeof interaction?.output_text === 'string' ? interaction.output_text.trim() : '';
  if (!rawText) {
    throw new Error('A Gemini API nem adott vissza strukturált JSON választ.');
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('A Gemini API válasza nem érvényes JSON formátumú.');
  }

  const normalized = normalizeGeminiStampResult(parsed);
  return {
    model: config.model,
    hasBackImage: Boolean(validBack),
    result: normalized,
    rawJson: JSON.stringify(normalized, null, 2)
  };
}
