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
    uncompressedBytesProcessed: 0,
    uncompressedBytesObserved: 0,
    maxChunkUncompressedBytes: 0,
    decoderTerminations: 0,
    aborted: false,
    workerExecuted: true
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

      const entryLimit = imgMatch ? ZIP_WORKER_LIMITS.MAX_IMAGE_ENTRY_BYTES : ZIP_WORKER_LIMITS.MAX_ENTRY_BYTES;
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
