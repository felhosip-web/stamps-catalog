const FFLATE_CDN_URL = 'https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/browser.js';

export const ZIP_WORKER_PROTOCOL_VERSION = 'belyegtar-zip-worker-v1';

export const ZIP_WORKER_LIMITS = Object.freeze({
  MAX_COMPRESSED_BYTES: 100 * 1024 * 1024,
  MAX_ENTRY_COUNT: 5000,
  MAX_TOTAL_UNCOMPRESSED_BYTES: 150 * 1024 * 1024,
  MAX_ENTRY_BYTES: 20 * 1024 * 1024,
  MAX_IMAGE_ENTRY_BYTES: 10 * 1024 * 1024,
  UNZIP_CHUNK_BYTES: 8 * 1024
});

export const ZIP_READ_WINDOW_BYTES = 256 * 1024;

/** @type {any} */
let workerFflatePromise = null;

export async function loadWorkerFflate() {
  if (!workerFflatePromise) {
    workerFflatePromise = import(/* @vite-ignore */ FFLATE_CDN_URL).catch((err) => {
      workerFflatePromise = null;
      throw new Error(
        'A ZIP-kezelő (fflate) betöltése sikertelen a feldolgozó szálon. Ellenőrizd az internetkapcsolatot az első használathoz.' +
          (err && err.message ? ` (${err.message})` : '')
      );
    });
  }
  return workerFflatePromise;
}

function formatLimitMiB(bytes) {
  return Math.max(1, Math.round(bytes / (1024 * 1024)));
}

export const IMAGE_MAGIC_INSPECT_BYTES = 12;

export const IMAGE_EXTENSION_SPECS = Object.freeze({
  jpg: Object.freeze({ format: 'jpeg', mime: 'image/jpeg', minMagicBytes: 3 }),
  jpeg: Object.freeze({ format: 'jpeg', mime: 'image/jpeg', minMagicBytes: 3 }),
  png: Object.freeze({ format: 'png', mime: 'image/png', minMagicBytes: 8 }),
  gif: Object.freeze({ format: 'gif', mime: 'image/gif', minMagicBytes: 6 }),
  webp: Object.freeze({ format: 'webp', mime: 'image/webp', minMagicBytes: 12 })
});

/**
 * Bináris magic byte fejléc alapján felismeri a támogatott képformátumot
 * (JPEG, PNG, GIF87a, GIF89a, WebP). Kizárólag a kezdő bájtokat vizsgálja.
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | null | undefined} input
 * @returns {{ format: 'jpeg'|'png'|'gif'|'webp', variant: string, mime: string } | null}
 */
export function detectImageFormatFromMagicBytes(input) {
  if (!input) return null;
  /** @type {Uint8Array} */
  let bytes;
  if (input instanceof Uint8Array) {
    bytes = input;
  } else if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else if (ArrayBuffer.isView(input)) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else {
    return null;
  }

  if (bytes.length === 0) return null;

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
    return { format: 'png', variant: 'PNG', mime: 'image/png' };
  }

  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { format: 'jpeg', variant: 'JPEG', mime: 'image/jpeg' };
  }

  // GIF87a / GIF89a: 47 49 46 38 (37|39) 61
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    bytes[5] === 0x61
  ) {
    if (bytes[4] === 0x37) {
      return { format: 'gif', variant: 'GIF87a', mime: 'image/gif' };
    }
    if (bytes[4] === 0x39) {
      return { format: 'gif', variant: 'GIF89a', mime: 'image/gif' };
    }
  }

  // WebP: "RIFF" (0..3) és "WEBP" (8..11)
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
    return { format: 'webp', variant: 'WEBP', mime: 'image/webp' };
  }

  return null;
}

/**
 * Ellenőrzi a kiterjesztés, a MIME-típus és a magic byte fejléc teljes összhangját.
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | null | undefined} headerBytes
 * @param {{ expectedExtension?: string, expectedMimeType?: string, fileName?: string }} options
 */
export function validateImageMagicBytes(
  headerBytes,
  { expectedExtension = '', expectedMimeType = undefined, fileName = '' } = {}
) {
  const label = fileName ? `"${fileName}"` : 'a képfájl';
  const ext = String(expectedExtension || '')
    .trim()
    .toLowerCase()
    .replace(/^\./, '');

  const spec = Object.hasOwn(IMAGE_EXTENSION_SPECS, ext)
    ? IMAGE_EXTENSION_SPECS[/** @type {keyof typeof IMAGE_EXTENSION_SPECS} */ (ext)]
    : null;
  if (!spec) {
    return {
      valid: false,
      error: `Nem támogatott képfájl-kiterjesztés (${label}). Támogatott formátumok: JPEG, PNG, GIF, WebP.`
    };
  }

  const normalizedMime =
    expectedMimeType !== undefined && expectedMimeType !== null
      ? String(expectedMimeType).trim().toLowerCase()
      : spec.mime;

  if (!normalizedMime || normalizedMime !== spec.mime) {
    return {
      valid: false,
      error: `A képfájl MIME-típusa ("${normalizedMime || 'ismeretlen'}") nem egyezik a várt kiterjesztéssel (${label}).`
    };
  }

  /** @type {Uint8Array} */
  let bytes;
  if (headerBytes instanceof Uint8Array) {
    bytes = headerBytes;
  } else if (headerBytes instanceof ArrayBuffer) {
    bytes = new Uint8Array(headerBytes);
  } else if (headerBytes && ArrayBuffer.isView(headerBytes)) {
    bytes = new Uint8Array(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
  } else {
    bytes = new Uint8Array(0);
  }

  if (bytes.length === 0) {
    return {
      valid: false,
      error: `A ZIP archívumban található kép (${label}) üres vagy sérült.`
    };
  }

  const detected = detectImageFormatFromMagicBytes(bytes);
  if (detected && (detected.format !== spec.format || detected.mime !== normalizedMime)) {
    return {
      valid: false,
      error: `A ZIP archívumban található kép (${label}) tartalma (${detected.variant}) nem egyezik a fájlkiterjesztéssel vagy a MIME-típussal.`
    };
  }

  if (bytes.length < spec.minMagicBytes) {
    return {
      valid: false,
      error: `A ZIP archívumban található kép (${label}) fejléce túl rövid vagy hiányos.`
    };
  }

  if (!detected) {
    return {
      valid: false,
      error: `A ZIP archívumban található kép (${label}) nem érvényes vagy nem támogatott képformátum (magic byte ellenőrzés sikertelen).`
    };
  }

  return {
    valid: true,
    format: detected.format,
    variant: detected.variant,
    mime: detected.mime
  };
}

/**
 * Az fflate@0.8.2 szinkron UnzipPassThrough és UnzipInflate dekódereinek csomagolói:
 * `terminate()` esetén elengedik a belső dekódert és megakadályozzák a további `_inner.push()` hívásokat.
 * A Worker-szálon belüli futás miatt a főszál `worker.terminate()` hívása ezen felül futás közben is
 * képes megszakítani a dekódolást.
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
 * Ellenőrzi, hogy a normalizált útvonal macOS metaadat-bejegyzésre mutat-e
 * (__MACOSX könyvtár/fájlok, AppleDouble ._* erőforrás-ágak, .DS_Store, .AppleDouble).
 * @param {string[]} segments
 * @param {string} baseName
 * @returns {boolean}
 */
export function isMacOsMetadataEntry(segments, baseName) {
  if (segments.some((seg) => seg.toUpperCase() === '__MACOSX' || seg === '.AppleDouble')) {
    return true;
  }
  if (baseName.startsWith('._')) {
    return true;
  }
  if (baseName.toLowerCase() === '.ds_store') {
    return true;
  }
  return false;
}

/**
 * Platformfüggetlen ZIP-bejegyzés útvonal-normalizálás és biztonsági ellenőrzés.
 * Mind a "/" (Unix), mind a "\" (Windows) elválasztót kezeli, és elutasítja a veszélyes
 * vagy kétértelmű útvonalakat (.., ., üres komponens, abszolút /, meghajtóbetű C:, UNC \\).
 *
 * @param {string} rawName
 * @returns {{
 *   valid: true,
 *   isDirectory: boolean,
 *   segments: string[],
 *   normalizedPath: string,
 *   baseName: string,
 *   isMetadata: boolean
 * } | {
 *   valid: false,
 *   error: string
 * }}
 */
export function normalizeZipEntryPath(rawName) {
  const rawPath = String(rawName || '');
  if (!rawPath) {
    return {
      valid: false,
      error: 'A ZIP archívum üres fájlnévvel rendelkező bejegyzést tartalmaz.'
    };
  }

  if (/[\u0000-\u001F\u007F]/.test(rawPath)) {
    return {
      valid: false,
      error: 'A ZIP archívum tiltott vezérlőkaraktert tartalmazó útvonalat tartalmaz.'
    };
  }

  if (rawPath.startsWith('\\\\') || rawPath.startsWith('//')) {
    return {
      valid: false,
      error: `A ZIP archívum nem engedélyezett UNC hálózati útvonalat tartalmaz ("${rawPath}").`
    };
  }

  if (rawPath.startsWith('/') || rawPath.startsWith('\\')) {
    return {
      valid: false,
      error: `A ZIP archívum nem engedélyezett abszolút útvonalat tartalmaz ("${rawPath}").`
    };
  }

  if (/^[A-Za-z]:/.test(rawPath)) {
    return {
      valid: false,
      error: `A ZIP archívum nem engedélyezett meghajtóbetűs útvonalat tartalmaz ("${rawPath}").`
    };
  }

  const isDirectory = rawPath.endsWith('/') || rawPath.endsWith('\\');
  const trimmed = isDirectory ? rawPath.slice(0, -1) : rawPath;
  if (!trimmed) {
    return {
      valid: false,
      error: `A ZIP archívum érvénytelen gyökérútvonalat tartalmaz ("${rawPath}").`
    };
  }

  const segments = trimmed.split(/[\\/]/);
  for (const seg of segments) {
    if (!seg) {
      return {
        valid: false,
        error: `A ZIP archívum üres útvonalkomponenst tartalmaz ("${rawPath}").`
      };
    }
    if (seg === '.' || seg === '..') {
      return {
        valid: false,
        error: `A ZIP archívum tiltott relatív útvonalkomponenst ("${seg}") tartalmaz ("${rawPath}").`
      };
    }
    if (/^[A-Za-z]:/.test(seg)) {
      return {
        valid: false,
        error: `A ZIP archívum nem engedélyezett meghajtóbetűs útvonalat tartalmaz ("${rawPath}").`
      };
    }
  }

  const baseName = segments[segments.length - 1];
  const normalizedPath = segments.join('/');
  const isMetadata = isMacOsMetadataEntry(segments, baseName);

  return {
    valid: true,
    isDirectory,
    segments,
    normalizedPath,
    baseName,
    isMetadata
  };
}

/**
 * Teljes streaming ZIP-feldolgozás és korlát-ellenőrzés a Worker-szálon belül.
 * @param {{
 *   zipFile?: Blob | null,
 *   zipMeta?: { size?: number | null, canSlice?: boolean } | null,
 *   hasExternalCsv: boolean,
 *   requestSlice?: (start: number, end: number) => Promise<ArrayBuffer>,
 *   requestFullBuffer?: () => Promise<ArrayBuffer>
 * }} params
 */
export async function runZipExtraction({
  zipFile = null,
  zipMeta = null,
  hasExternalCsv,
  requestSlice,
  requestFullBuffer
}) {
  const declaredSize =
    zipFile && typeof zipFile.size === 'number'
      ? zipFile.size
      : zipMeta && typeof zipMeta.size === 'number'
        ? zipMeta.size
        : null;

  const stats = {
    compressedTotalBytes: declaredSize,
    compressedBytesFed: 0,
    entriesSeen: 0,
    entriesCompleted: 0,
    metadataEntriesSkipped: 0,
    uncompressedBytesProcessed: 0,
    uncompressedBytesObserved: 0,
    maxChunkUncompressedBytes: 0,
    decoderTerminations: 0,
    aborted: false,
    workerExecuted: true
  };

  /** @type {Map<string, { frontBlob?: Blob, backBlob?: Blob }>} */
  const imageMap = new Map();
  /** @type {Set<string>} */
  const seenNormalizedPaths = new Set();
  /** @type {Map<string, string>} */
  const seenImageSlots = new Map();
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
    if (typeof declaredSize === 'number' && declaredSize > ZIP_WORKER_LIMITS.MAX_COMPRESSED_BYTES) {
      throw new Error(
        `A ZIP archívum túl nagy. A megengedett legnagyobb tömörített fájlméret ${formatLimitMiB(ZIP_WORKER_LIMITS.MAX_COMPRESSED_BYTES)} MB.`
      );
    }

    const fflate = await loadWorkerFflate();
    const { TerminableUnzipPassThrough, TerminableUnzipInflate } = createTerminableZipDecoders(fflate);

    const unzipper = new fflate.Unzip((file) => {
      if (abortError) return;

      stats.entriesSeen += 1;
      if (stats.entriesSeen > ZIP_WORKER_LIMITS.MAX_ENTRY_COUNT) {
        abortExtraction(
          new Error(
            `A ZIP archívum túl sok bejegyzést tartalmaz (maximum ${ZIP_WORKER_LIMITS.MAX_ENTRY_COUNT} engedélyezett).`
          )
        );
        return;
      }

      const pathInfo = normalizeZipEntryPath(String(file.name || ''));
      if (!pathInfo.valid) {
        abortExtraction(new Error(pathInfo.error));
        return;
      }

      const { baseName, normalizedPath, isMetadata } = pathInfo;

      // Könyvtárbejegyzések ("/" vagy "\" végződés):
      // Nem kerülnek az imageMap-be, CSV-be vagy IndexedDB-be, és nem foglalnak le képslotot.
      // A deklarált ZIP-fejlécméretben nem bízunk: a ténylegesen kibontott bájtokat
      // pufferelés nélkül, streaming módon ellenőrizzük a file.ondata callbackben,
      // és bármely nem üres könyvtárbejegyzést azonnal elutasítunk.
      if (pathInfo.isDirectory) {
        if (isMetadata) {
          stats.metadataEntriesSkipped += 1;
        }
        if (file.compression !== 0 && file.compression !== 8) {
          abortExtraction(
            new Error(`A ZIP egyik könyvtárbejegyzése ("${normalizedPath}/") nem támogatott tömörítési módot használ.`)
          );
          return;
        }
        let dirBytes = 0;
        const terminateDir = () => {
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
        activeTerminators.add(terminateDir);

        file.ondata = (err, chunk, final) => {
          if (abortError) return;
          if (err) {
            abortExtraction(
              new Error(`A ZIP archívum egyik könyvtárbejegyzése ("${normalizedPath}/") sérült vagy hibásan tömörített.`)
            );
            return;
          }
          if (chunk && chunk.length > 0) {
            stats.uncompressedBytesObserved += chunk.length;
            if (chunk.length > stats.maxChunkUncompressedBytes) {
              stats.maxChunkUncompressedBytes = chunk.length;
            }
            const nextEntryBytes = dirBytes + chunk.length;
            const nextTotalBytes = totalUncompressedBytes + chunk.length;
            if (nextEntryBytes > ZIP_WORKER_LIMITS.MAX_ENTRY_BYTES) {
              abortExtraction(
                new Error(
                  `A ZIP archívumban található könyvtárbejegyzés ("${normalizedPath}/") kibontott mérete meghaladja a megengedett ${formatLimitMiB(ZIP_WORKER_LIMITS.MAX_ENTRY_BYTES)} MB korlátot.`
                )
              );
              return;
            }
            if (nextTotalBytes > ZIP_WORKER_LIMITS.MAX_TOTAL_UNCOMPRESSED_BYTES) {
              abortExtraction(
                new Error(
                  `A ZIP archívum kibontott adatai meghaladják a megengedett ${formatLimitMiB(ZIP_WORKER_LIMITS.MAX_TOTAL_UNCOMPRESSED_BYTES)} MB összméretet.`
                )
              );
              return;
            }
            dirBytes = nextEntryBytes;
            totalUncompressedBytes = nextTotalBytes;
            stats.uncompressedBytesProcessed = totalUncompressedBytes;

            abortExtraction(
              new Error(
                `A ZIP archívumban található könyvtárbejegyzés ("${normalizedPath}/") nem üres adatot tartalmaz, ezért az import megszakadt.`
              )
            );
            return;
          }
          if (final) {
            activeTerminators.delete(terminateDir);
            stats.entriesCompleted += 1;
          }
        };

        file.start();
        return;
      }

      // macOS metaadat-bejegyzések (__MACOSX, ._*, .DS_Store):
      // Nem kerülnek az imageMap-be vagy CSV-be, de a kibontott méretüket pufferelés nélkül mérjük a DoS-korlátokhoz.
      if (isMetadata) {
        stats.metadataEntriesSkipped += 1;
        if (file.compression !== 0 && file.compression !== 8) {
          abortExtraction(
            new Error(`A ZIP egyik metaadat-bejegyzése ("${normalizedPath}") nem támogatott tömörítési módot használ.`)
          );
          return;
        }
        let metaBytes = 0;
        const terminateMeta = () => {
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
        activeTerminators.add(terminateMeta);

        file.ondata = (err, chunk, final) => {
          if (abortError) return;
          if (err) {
            abortExtraction(
              new Error(`A ZIP archívum egyik bejegyzése ("${normalizedPath}") sérült vagy hibásan tömörített.`)
            );
            return;
          }
          if (chunk && chunk.length > 0) {
            stats.uncompressedBytesObserved += chunk.length;
            if (chunk.length > stats.maxChunkUncompressedBytes) {
              stats.maxChunkUncompressedBytes = chunk.length;
            }
            const nextEntryBytes = metaBytes + chunk.length;
            const nextTotalBytes = totalUncompressedBytes + chunk.length;
            if (nextEntryBytes > ZIP_WORKER_LIMITS.MAX_ENTRY_BYTES) {
              abortExtraction(
                new Error(
                  `A ZIP archívumban található fájl ("${normalizedPath}") kibontott mérete meghaladja a megengedett ${formatLimitMiB(ZIP_WORKER_LIMITS.MAX_ENTRY_BYTES)} MB korlátot.`
                )
              );
              return;
            }
            if (nextTotalBytes > ZIP_WORKER_LIMITS.MAX_TOTAL_UNCOMPRESSED_BYTES) {
              abortExtraction(
                new Error(
                  `A ZIP archívum kibontott adatai meghaladják a megengedett ${formatLimitMiB(ZIP_WORKER_LIMITS.MAX_TOTAL_UNCOMPRESSED_BYTES)} MB összméretet.`
                )
              );
              return;
            }
            metaBytes = nextEntryBytes;
            totalUncompressedBytes = nextTotalBytes;
            stats.uncompressedBytesProcessed = totalUncompressedBytes;
          }
          if (final) {
            activeTerminators.delete(terminateMeta);
            stats.entriesCompleted += 1;
          }
        };

        file.start();
        return;
      }

      if (seenNormalizedPaths.has(normalizedPath)) {
        abortExtraction(
          new Error(`Duplikált normalizált fájlnév a ZIP archívumban: "${normalizedPath}".`)
        );
        return;
      }
      seenNormalizedPaths.add(normalizedPath);

      const isCsv = !hasExternalCsv && !csvFound && baseName.toLowerCase().endsWith('.csv');
      const imgMatch = !isCsv ? /^(.+?)(?:_(h|hatoldal|back))?\.(jpe?g|png|gif|webp)$/i.exec(baseName) : null;
      if (!isCsv && !imgMatch) {
        if (/^(.+?)(?:_(h|hatoldal|back))?\.(svg|bmp|tiff?|ico|heic|avif|raw)$/i.test(baseName)) {
          abortExtraction(
            new Error(
              `A ZIP archívumban található kép ("${baseName}") nem támogatott formátumú. Támogatott formátumok: JPEG, PNG, GIF, WebP.`
            )
          );
        }
        return;
      }

      if (imgMatch) {
        const candidateKey = imgMatch[1].trim();
        if (!candidateKey) {
          abortExtraction(
            new Error(`Érvénytelen bélyegkép-fájlnév a ZIP archívumban ("${normalizedPath}").`)
          );
          return;
        }
        const isBackSlot = Boolean(imgMatch[2]);
        const slotKey = `${candidateKey}:${isBackSlot ? 'back' : 'front'}`;
        const existingPath = seenImageSlots.get(slotKey);
        if (existingPath) {
          abortExtraction(
            new Error(
              `Fájlnév- vagy képslot-ütközés a ZIP archívumban: "${normalizedPath}" és "${existingPath}" ugyanarra a bélyegoldalra (${candidateKey}, ${isBackSlot ? 'hátoldal' : 'előoldal'}) mutat.`
            )
          );
          return;
        }
        seenImageSlots.set(slotKey, normalizedPath);
      }

      if (file.compression !== 0 && file.compression !== 8) {
        abortExtraction(
          new Error(`A ZIP egyik bejegyzése ("${baseName}") nem támogatott tömörítési módot használ.`)
        );
        return;
      }

      if (isCsv) csvFound = true;

      const imgExt = imgMatch ? imgMatch[3].toLowerCase() : '';
      const imgSpec = imgMatch
        ? IMAGE_EXTENSION_SPECS[/** @type {keyof typeof IMAGE_EXTENSION_SPECS} */ (imgExt)]
        : null;
      const entryLimit = imgMatch ? ZIP_WORKER_LIMITS.MAX_IMAGE_ENTRY_BYTES : ZIP_WORKER_LIMITS.MAX_ENTRY_BYTES;
      let entryBytes = 0;
      /** @type {Uint8Array[]} */
      let entryChunks = [];
      /** @type {Uint8Array | null} */
      const headerBytes = imgMatch ? new Uint8Array(IMAGE_MAGIC_INSPECT_BYTES) : null;
      let headerLength = 0;
      let headerValidated = false;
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
                  ? `A ZIP archívumban található kép ("${baseName}") kibontott mérete meghaladja a megengedett ${formatLimitMiB(ZIP_WORKER_LIMITS.MAX_IMAGE_ENTRY_BYTES)} MB korlátot.`
                  : `A ZIP archívumban található fájl ("${baseName}") kibontott mérete meghaladja a megengedett ${formatLimitMiB(ZIP_WORKER_LIMITS.MAX_ENTRY_BYTES)} MB korlátot.`
              )
            );
            return;
          }

          if (nextTotalBytes > ZIP_WORKER_LIMITS.MAX_TOTAL_UNCOMPRESSED_BYTES) {
            abortExtraction(
              new Error(
                `A ZIP archívum kibontott adatai meghaladják a megengedett ${formatLimitMiB(ZIP_WORKER_LIMITS.MAX_TOTAL_UNCOMPRESSED_BYTES)} MB összméretet.`
              )
            );
            return;
          }

          if (headerBytes && imgSpec) {
            if (headerLength < IMAGE_MAGIC_INSPECT_BYTES) {
              const copyLen = Math.min(IMAGE_MAGIC_INSPECT_BYTES - headerLength, chunk.length);
              headerBytes.set(chunk.subarray(0, copyLen), headerLength);
              headerLength += copyLen;
            }
            if (!headerValidated && headerLength >= imgSpec.minMagicBytes) {
              const earlyCheck = validateImageMagicBytes(headerBytes.subarray(0, headerLength), {
                expectedExtension: imgExt,
                expectedMimeType: imgSpec.mime,
                fileName: baseName
              });
              if (!earlyCheck.valid) {
                entryChunks.length = 0;
                abortExtraction(new Error(earlyCheck.error));
                return;
              }
              headerValidated = true;
            }
          }

          entryBytes = nextEntryBytes;
          totalUncompressedBytes = nextTotalBytes;
          stats.uncompressedBytesProcessed = totalUncompressedBytes;

          if (csvDecoder) {
            csvParts.push(csvDecoder.decode(chunk, { stream: true }));
          } else {
            entryChunks.push(chunk);
          }
        }

        if (final) {
          activeTerminators.delete(terminateEntry);

          if (imgMatch && imgSpec) {
            if (entryBytes === 0) {
              entryChunks.length = 0;
              abortExtraction(
                new Error(`A ZIP archívumban található kép ("${baseName}") üres (0 bájt), ezért nem importálható.`)
              );
              return;
            }

            if (!headerValidated) {
              const finalCheck = validateImageMagicBytes(
                headerBytes ? headerBytes.subarray(0, headerLength) : new Uint8Array(0),
                {
                  expectedExtension: imgExt,
                  expectedMimeType: imgSpec.mime,
                  fileName: baseName
                }
              );
              if (!finalCheck.valid) {
                entryChunks.length = 0;
                abortExtraction(new Error(finalCheck.error));
                return;
              }
              headerValidated = true;
            }

            stats.entriesCompleted += 1;
            const stampId = imgMatch[1].trim();
            const isBack = Boolean(imgMatch[2]);
            const blob = new Blob(/** @type {BlobPart[]} */ (entryChunks), { type: imgSpec.mime });
            entryChunks.length = 0;

            const current = imageMap.get(stampId) || {};
            if (isBack) {
              if (current.backBlob) {
                abortExtraction(new Error(`Ütköző hátoldali kép a ZIP archívumban ("${stampId}").`));
                return;
              }
              current.backBlob = blob;
            } else {
              if (current.frontBlob) {
                abortExtraction(new Error(`Ütköző előoldali kép a ZIP archívumban ("${stampId}").`));
                return;
              }
              current.frontBlob = blob;
            }
            imageMap.set(stampId, current);
            return;
          }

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
          }
        }
      };

      file.start();
    });

    unzipper.register(TerminableUnzipPassThrough);
    unzipper.register(TerminableUnzipInflate);

    const pushWindowToUnzipper = (windowBytes, isLastWindow) => {
      const chunkSize = ZIP_WORKER_LIMITS.UNZIP_CHUNK_BYTES;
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
      const canSliceDirectly = Boolean(
        zipFile && typeof zipFile.slice === 'function' && typeof zipFile.size === 'number'
      );
      const canSliceViaBridge = Boolean(
        !zipFile && zipMeta && zipMeta.canSlice && typeof zipMeta.size === 'number' && typeof requestSlice === 'function'
      );

      if (canSliceDirectly || canSliceViaBridge) {
        const fileSize = /** @type {number} */ (canSliceDirectly ? zipFile.size : zipMeta.size);
        stats.compressedTotalBytes = fileSize;
        if (fileSize === 0) {
          unzipper.push(new Uint8Array(0), true);
        } else {
          let readOffset = 0;
          while (readOffset < fileSize && !abortError) {
            const windowEnd = Math.min(readOffset + ZIP_READ_WINDOW_BYTES, fileSize);
            const rawBuffer = canSliceDirectly
              ? await zipFile.slice(readOffset, windowEnd).arrayBuffer()
              : await requestSlice(readOffset, windowEnd);
            const sliceBuf = new Uint8Array(rawBuffer);
            if (readOffset + sliceBuf.byteLength > ZIP_WORKER_LIMITS.MAX_COMPRESSED_BYTES) {
              abortExtraction(
                new Error(
                  `A ZIP archívum túl nagy. A megengedett legnagyobb tömörített fájlméret ${formatLimitMiB(ZIP_WORKER_LIMITS.MAX_COMPRESSED_BYTES)} MB.`
                )
              );
              break;
            }
            pushWindowToUnzipper(sliceBuf, windowEnd >= fileSize);
            readOffset = windowEnd;
          }
        }
      } else {
        const rawBuffer = zipFile
          ? await zipFile.arrayBuffer()
          : await requestFullBuffer();
        const buf = new Uint8Array(rawBuffer);
        stats.compressedTotalBytes = buf.byteLength;
        if (buf.byteLength > ZIP_WORKER_LIMITS.MAX_COMPRESSED_BYTES) {
          throw new Error(
            `A ZIP archívum túl nagy. A megengedett legnagyobb tömörített fájlméret ${formatLimitMiB(ZIP_WORKER_LIMITS.MAX_COMPRESSED_BYTES)} MB.`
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

    const images = Array.from(imageMap.entries());
    imageMap.clear();
    const outCsv = csvFromZip;
    csvFromZip = '';
    return { images, csvFromZip: outCsv, stats };
  } catch (err) {
    imageMap.clear();
    csvFromZip = '';
    const finalErr = err instanceof Error ? err : new Error(String(err));
    /** @type {any} */ (finalErr).zipStats = stats;
    throw finalErr;
  }
}

function isRunningInWorkerScope() {
  return (
    typeof self !== 'undefined' &&
    !('document' in self) &&
    typeof self.postMessage === 'function'
  );
}

if (isRunningInWorkerScope()) {
  const postToMain = (message, transfer) => {
    if (transfer && transfer.length > 0) {
      /** @type {any} */ (self).postMessage(message, transfer);
    } else {
      /** @type {any} */ (self).postMessage(message);
    }
  };

  /** @type {Map<number, { resolve: (buf: ArrayBuffer) => void, reject: (err: Error) => void }>} */
  const pendingReads = new Map();
  let nextReadId = 1;
  let running = false;

  const requestFromMain = (type, payload = {}) =>
    new Promise((resolve, reject) => {
      const requestId = nextReadId++;
      pendingReads.set(requestId, { resolve, reject });
      postToMain({ type, requestId, ...payload });
    });

  self.onmessage = async (event) => {
    const msg = event && event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'slice-data') {
      const entry = pendingReads.get(msg.requestId);
      if (entry) {
        pendingReads.delete(msg.requestId);
        entry.resolve(msg.buffer);
      }
      return;
    }

    if (msg.type === 'slice-error') {
      const entry = pendingReads.get(msg.requestId);
      if (entry) {
        pendingReads.delete(msg.requestId);
        entry.reject(new Error(msg.message || 'ZIP szelet olvasási hiba.'));
      }
      return;
    }

    if (msg.type === 'start') {
      if (running) return;
      running = true;

      if (msg.protocolVersion !== ZIP_WORKER_PROTOCOL_VERSION) {
        postToMain({
          type: 'error',
          protocolVersion: ZIP_WORKER_PROTOCOL_VERSION,
          message: 'Inkompatibilis ZIP-feldolgozó Worker verzió. Kérjük, frissítsd az alkalmazást.'
        });
        return;
      }

      try {
        const result = await runZipExtraction({
          zipFile: msg.zipFile || null,
          zipMeta: msg.zipMeta || null,
          hasExternalCsv: Boolean(msg.hasExternalCsv),
          requestSlice: (start, end) => requestFromMain('read-slice', { start, end }),
          requestFullBuffer: () => requestFromMain('read-full')
        });

        postToMain({
          type: 'result',
          protocolVersion: ZIP_WORKER_PROTOCOL_VERSION,
          images: result.images,
          csvFromZip: result.csvFromZip,
          stats: result.stats
        });
      } catch (err) {
        for (const pending of pendingReads.values()) {
          pending.reject(new Error('ZIP feldolgozás megszakítva.'));
        }
        pendingReads.clear();

        postToMain({
          type: 'error',
          protocolVersion: ZIP_WORKER_PROTOCOL_VERSION,
          message: err instanceof Error ? err.message : String(err),
          stats: (err && /** @type {any} */ (err).zipStats) || { aborted: true, workerExecuted: true }
        });
      }
    }
  };

  postToMain({ type: 'ready', protocolVersion: ZIP_WORKER_PROTOCOL_VERSION });
}
