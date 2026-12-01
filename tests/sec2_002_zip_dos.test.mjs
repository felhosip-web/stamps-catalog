import assert from 'node:assert/strict';
import { randomFillSync } from 'node:crypto';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installNodeWebWorker } from './helpers/node-web-worker.mjs';

const localFflateUrl = pathToFileURL(path.resolve(process.cwd(), 'node_modules/fflate/esm/browser.js')).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/browser.js') {
      return { url: localFflateUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  }
});

function createStorageMock() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    clear() {
      map.clear();
    }
  };
}

function createIdbHarness() {
  const databases = new Map();

  class MockDOMStringList extends Array {
    contains(name) {
      return this.includes(name);
    }
  }

  class MockDatabase {
    constructor(name, version) {
      this.name = name;
      this.version = version;
      this.stores = new Map();
    }

    get objectStoreNames() {
      return new MockDOMStringList(...this.stores.keys());
    }

    createObjectStore(name, options) {
      const store = {
        name,
        keyPath: options.keyPath,
        indexes: new Map(),
        records: new Map()
      };
      this.stores.set(name, store);
      return new MockObjectStoreHandle(store, null);
    }

    transaction(storeNames, mode) {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      return new MockTransaction(this, names, mode);
    }

    snapshot() {
      const snap = new Map();
      for (const [name, store] of this.stores.entries()) {
        const recSnap = new Map();
        for (const [k, v] of store.records.entries()) {
          recSnap.set(k, { ...v });
        }
        snap.set(name, recSnap);
      }
      return snap;
    }

    restore(snap) {
      for (const [name, recSnap] of snap.entries()) {
        const store = this.stores.get(name);
        if (store) store.records = recSnap;
      }
    }
  }

  class MockIndexHandle {
    constructor(store, indexDef, tx) {
      this.store = store;
      this.indexDef = indexDef;
      this.tx = tx;
    }

    get(key) {
      return this.tx._enqueue(() => {
        for (const rec of this.store.records.values()) {
          if (rec && rec[this.indexDef.keyPath] === key) return { ...rec };
        }
        return undefined;
      });
    }

    getAll(key) {
      return this.tx._enqueue(() => {
        const out = [];
        for (const rec of this.store.records.values()) {
          if (rec && rec[this.indexDef.keyPath] === key) out.push({ ...rec });
        }
        return out;
      });
    }

    getAllKeys(key) {
      return this.tx._enqueue(() => {
        const out = [];
        for (const [pk, rec] of this.store.records.entries()) {
          if (rec && rec[this.indexDef.keyPath] === key) out.push(pk);
        }
        return out;
      });
    }
  }

  class MockObjectStoreHandle {
    constructor(store, tx) {
      this.store = store;
      this.tx = tx;
    }

    get indexNames() {
      return new MockDOMStringList(...this.store.indexes.keys());
    }

    createIndex(name, keyPath, options = {}) {
      this.store.indexes.set(name, { name, keyPath, unique: Boolean(options.unique) });
      return new MockIndexHandle(this.store, this.store.indexes.get(name), this.tx);
    }

    index(name) {
      const def = this.store.indexes.get(name);
      if (!def) throw new Error(`Missing index ${name}`);
      return new MockIndexHandle(this.store, def, this.tx);
    }

    get(key) {
      return this.tx._enqueue(() => {
        const val = this.store.records.get(key);
        return val ? { ...val } : undefined;
      });
    }

    getAll() {
      return this.tx._enqueue(() => Array.from(this.store.records.values()).map((r) => ({ ...r })));
    }

    getAllKeys() {
      return this.tx._enqueue(() => Array.from(this.store.records.keys()));
    }

    put(record) {
      return this.tx._enqueue(() => {
        for (const idx of this.store.indexes.values()) {
          if (!idx.unique) continue;
          const idxVal = record[idx.keyPath];
          if (idxVal === undefined || idxVal === null || idxVal === '') continue;
          for (const [pk, existing] of this.store.records.entries()) {
            if (pk !== record[this.store.keyPath] && existing[idx.keyPath] === idxVal) {
              throw new Error(`ConstraintError: duplicate unique index "${idx.name}" value "${idxVal}"`);
            }
          }
        }
        const pk = record[this.store.keyPath];
        this.store.records.set(pk, { ...record });
        return pk;
      });
    }

    delete(key) {
      return this.tx._enqueue(() => {
        this.store.records.delete(key);
        return undefined;
      });
    }

    clear() {
      return this.tx._enqueue(() => {
        this.store.records.clear();
        return undefined;
      });
    }
  }

  class MockTransaction {
    constructor(db, storeNames, mode) {
      this.db = db;
      this.storeNames = storeNames;
      this.mode = mode;
      this.aborted = false;
      this.finished = false;
      this.error = null;
      this.oncomplete = null;
      this.onerror = null;
      this.onabort = null;
      this._pending = 0;
      this._snapshot = mode === 'readwrite' ? db.snapshot() : null;
      this._scheduledFinish = false;
    }

    objectStore(name) {
      const store = this.db.stores.get(name);
      if (!store) throw new Error(`ObjectStore not found: ${name}`);
      return new MockObjectStoreHandle(store, this);
    }

    abort() {
      if (this.finished || this.aborted) return;
      this.aborted = true;
      this.finished = true;
      if (this._snapshot) this.db.restore(this._snapshot);
      queueMicrotask(() => {
        if (typeof this.onabort === 'function') this.onabort();
      });
    }

    _maybeComplete() {
      if (this.aborted || this.finished || this._pending > 0 || this._scheduledFinish) return;
      this._scheduledFinish = true;
      queueMicrotask(() => {
        this._scheduledFinish = false;
        if (!this.aborted && !this.finished && this._pending === 0) {
          this.finished = true;
          if (typeof this.oncomplete === 'function') this.oncomplete();
        }
      });
    }

    _enqueue(fn) {
      const req = {
        result: undefined,
        error: null,
        onsuccess: null,
        onerror: null
      };
      this._pending += 1;
      queueMicrotask(() => {
        if (this.aborted || this.finished) {
          this._pending -= 1;
          return;
        }
        try {
          req.result = fn();
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
        } catch (err) {
          req.error = err;
          this.error = err;
          if (typeof req.onerror === 'function') req.onerror({ target: req });
          if (!this.aborted) {
            this.aborted = true;
            this.finished = true;
            if (this._snapshot) this.db.restore(this._snapshot);
            if (typeof this.onerror === 'function') this.onerror();
          }
        } finally {
          this._pending -= 1;
          this._maybeComplete();
        }
      });
      return req;
    }
  }

  return {
    indexedDB: {
      open(name, version = 1) {
        const req = {
          result: null,
          error: null,
          onsuccess: null,
          onerror: null,
          onupgradeneeded: null
        };
        queueMicrotask(() => {
          let db = databases.get(name);
          const oldVersion = db ? db.version : 0;
          if (!db) {
            db = new MockDatabase(name, version);
            databases.set(name, db);
          }
          req.result = db;
          if (oldVersion < version && typeof req.onupgradeneeded === 'function') {
            db.version = version;
            const upgradeTx = new MockTransaction(db, [], 'versionchange');
            req.transaction = upgradeTx;
            req.onupgradeneeded({ target: req, oldVersion, newVersion: version });
          }
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
        });
        return req;
      }
    },
    resetAll() {
      for (const db of databases.values()) {
        for (const store of db.stores.values()) {
          store.records.clear();
        }
      }
    }
  };
}

const idbHarness = createIdbHarness();
const localStorageMock = createStorageMock();
globalThis.indexedDB = idbHarness.indexedDB;
globalThis.localStorage = localStorageMock;
installNodeWebWorker();

const dbMod = await import('../db.js');
const exportMod = await import('../export.js');
const workerMod = await import('../zip-worker.js');
const fflate = await exportMod.loadFflate();

const JPEG_MAGIC = [0xff, 0xd8, 0xff, 0xe0];
const makeJpegBytes = (text) => {
  const payload = new TextEncoder().encode(String(text));
  const out = new Uint8Array(JPEG_MAGIC.length + payload.length);
  out.set(JPEG_MAGIC, 0);
  out.set(payload, JPEG_MAGIC.length);
  return out;
};
const decodeJpegLabel = (bytes) => {
  const hasHdr =
    bytes.length >= 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff &&
    bytes[3] === 0xe0;
  return new TextDecoder().decode(hasHdr ? bytes.subarray(4) : bytes);
};
const makeBlob = (text, type = 'image/jpeg') =>
  new Blob([type === 'image/jpeg' ? makeJpegBytes(text) : new TextEncoder().encode(text)], { type });
const readBlobText = async (blob) =>
  blob ? decodeJpegLabel(new Uint8Array(await blob.arrayBuffer())) : null;

const makeCsvFile = (csvText, name = 'test.csv') => ({
  name,
  async text() {
    return csvText;
  }
});

const wrapZipBytes = (zipBytes, name = 'test.zip', declaredFileSize = zipBytes.byteLength) => ({
  name,
  size: declaredFileSize,
  async arrayBuffer() {
    return zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength);
  }
});

const wrapZipSliceFile = (zipBytes, name = 'slice.zip', declaredFileSize = zipBytes.byteLength) => {
  const tracker = {
    sliceCount: 0,
    bytesRead: 0,
    maxByteOffsetRead: 0,
    fullArrayBufferCalled: false
  };
  const file = {
    name,
    size: declaredFileSize,
    slice(start = 0, end = zipBytes.byteLength) {
      const clampedStart = Math.max(0, Math.min(zipBytes.byteLength, start));
      const clampedEnd = Math.max(clampedStart, Math.min(zipBytes.byteLength, end));
      tracker.sliceCount += 1;
      tracker.bytesRead += clampedEnd - clampedStart;
      if (clampedEnd > tracker.maxByteOffsetRead) tracker.maxByteOffsetRead = clampedEnd;
      return {
        async arrayBuffer() {
          return zipBytes.buffer.slice(
            zipBytes.byteOffset + clampedStart,
            zipBytes.byteOffset + clampedEnd
          );
        }
      };
    },
    async arrayBuffer() {
      tracker.fullArrayBufferCalled = true;
      return zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength);
    }
  };
  return { file, tracker };
};

const makeZipFile = (entries, { level = 0, name = 'test.zip' } = {}) => {
  /** @type {Record<string, Uint8Array>} */
  const files = {};
  for (const [fileName, content] of Object.entries(entries)) {
    files[fileName] = content instanceof Uint8Array ? content : new TextEncoder().encode(String(content));
  }
  const zipped = fflate.zipSync(files, { level });
  return wrapZipBytes(zipped, name, zipped.byteLength);
};

const seedStamp = (stampData, frontBlob = null, backBlob = null) =>
  dbMod.saveStampWithImages(stampData, {
    frontAction: frontBlob ? 'set' : 'keep',
    frontBlob,
    backAction: backBlob ? 'set' : 'keep',
    backBlob
  });

async function clearDbState() {
  await dbMod.openDB();
  idbHarness.resetAll();
  localStorageMock.clear();
}

function patchZipDeclaredSizes(zipBytes, newUncompressedSize) {
  const out = new Uint8Array(zipBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (let i = 0; i <= out.length - 30; i++) {
    const sig = view.getUint32(i, true);
    if (sig === 0x04034b50) {
      // Local file header uncompressed size at +22
      view.setUint32(i + 22, newUncompressedSize >>> 0, true);
    } else if (sig === 0x02014b50 && i <= out.length - 46) {
      // Central directory header uncompressed size at +24
      view.setUint32(i + 24, newUncompressedSize >>> 0, true);
    }
  }
  return out;
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// 1. Normal valid ZIP+CSV import succeeds
test('SEC2-002-01: Normal valid ZIP (CSV + front/back JPEG) imports cleanly', async () => {
  await clearDbState();
  const csv = 'id;uuid;megnevezes\r\nB0001;u-001;Magyar bélyeg';
  const zip = makeZipFile(
    {
      'backup.csv': csv,
      'B0001.jpg': makeJpegBytes('VALID-FRONT'),
      'B0001_h.jpg': makeJpegBytes('VALID-BACK')
    },
    { level: 6 }
  );

  const res = await exportMod.importCollection({ zipFile: zip });
  assert.equal(res.importedCount, 1);
  assert.equal(res.imageCount, 2);

  const pair = await dbMod.getImagesForStamp('u-001', 'B0001');
  assert.equal(await readBlobText(pair.front?.blob), 'VALID-FRONT');
  assert.equal(await readBlobText(pair.back?.blob), 'VALID-BACK');
});

// 2. Archive at or under MAX_COMPRESSED_BYTES is accepted
test('SEC2-002-02: Archive under MAX_COMPRESSED_BYTES (including exact boundary) is accepted', async () => {
  await clearDbState();
  const zip = makeZipFile({
    'backup.csv': 'id;uuid;megnevezes\r\nB0001;u-002;Határérték teszt',
    'B0001.jpg': makeJpegBytes('OK-BOUNDARY')
  });
  // Confirm zipFile.size === MAX_COMPRESSED_BYTES does not trigger false rejection
  const exactBoundaryFile = {
    name: 'boundary.zip',
    size: exportMod.ZIP_IMPORT_LIMITS.MAX_COMPRESSED_BYTES,
    async arrayBuffer() {
      return zip.arrayBuffer();
    }
  };

  const res = await exportMod.importCollection({ zipFile: exactBoundaryFile });
  assert.equal(res.importedCount, 1);
  assert.equal(res.imageCount, 1);
});

// 3. Archive over MAX_COMPRESSED_BYTES is rejected (both via .size pre-check and actual byte length)
test('SEC2-002-03: Archive exceeding MAX_COMPRESSED_BYTES is rejected before reading or when spoofed size exceeds limit', async () => {
  await clearDbState();

  // Case A: File.size exceeds limit -> must reject BEFORE arrayBuffer() is called
  let arrayBufferCalled = false;
  const oversizedBySize = {
    name: 'huge.zip',
    size: exportMod.ZIP_IMPORT_LIMITS.MAX_COMPRESSED_BYTES + 1,
    async arrayBuffer() {
      arrayBufferCalled = true;
      return new ArrayBuffer(0);
    }
  };

  await assert.rejects(
    () => exportMod.importCollection({ zipFile: oversizedBySize }),
    /túl nagy/i
  );
  assert.equal(arrayBufferCalled, false);

  // Case B: Spoofed small File.size, but actual buffer > MAX_COMPRESSED_BYTES
  const overBytes = new Uint8Array(exportMod.ZIP_IMPORT_LIMITS.MAX_COMPRESSED_BYTES + 1);
  const spoofedZip = wrapZipBytes(overBytes, 'spoofed.zip', 128);
  await assert.rejects(
    () => exportMod.importCollection({ zipFile: spoofedZip }),
    /túl nagy/i
  );
});

// 4. Archive with <= MAX_ENTRY_COUNT entries is accepted
test('SEC2-002-04: Archive right at MAX_ENTRY_COUNT (5000 entries) is accepted', async () => {
  await clearDbState();
  /** @type {Record<string, Uint8Array>} */
  const entries = {};
  entries['B0001.jpg'] = makeJpegBytes('IMG-5000');
  entries['data.csv'] = new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-5000;Ötezredik');
  const empty = new Uint8Array(0);
  for (let i = 0; i < exportMod.ZIP_IMPORT_LIMITS.MAX_ENTRY_COUNT - 2; i++) {
    entries[`dirs/d${i}/`] = empty;
  }

  const zip = makeZipFile(entries, { level: 0 });
  const res = await exportMod.importCollection({ zipFile: zip });
  assert.equal(res.importedCount, 1);
  assert.equal(res.imageCount, 1);
});

// 5. Archive exceeding MAX_ENTRY_COUNT (including directories / non-processed files) is rejected
test('SEC2-002-05: Archive exceeding MAX_ENTRY_COUNT via directory entries is rejected cleanly', async () => {
  await clearDbState();
  /** @type {Record<string, Uint8Array>} */
  const entries = {};
  entries['data.csv'] = new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-5001;Túl sok');
  const empty = new Uint8Array(0);
  for (let i = 0; i < exportMod.ZIP_IMPORT_LIMITS.MAX_ENTRY_COUNT; i++) {
    entries[`extra/d${i}/`] = empty;
  }
  // Total = 5001 entries
  const zip = makeZipFile(entries, { level: 0 });

  await assert.rejects(
    () => exportMod.importCollection({ zipFile: zip }),
    /túl sok bejegyzést tartalmaz/i
  );
  assert.equal((await dbMod.getAllStamps()).length, 0);
});

// 6. Archive exceeding MAX_TOTAL_UNCOMPRESSED_BYTES across multiple under-limit images is rejected
test('SEC2-002-06: Archive whose cumulative uncompressed size exceeds MAX_TOTAL_UNCOMPRESSED_BYTES is rejected mid-stream with exact early stop', async () => {
  await clearDbState();
  // Each image is 9.5 MiB (< 10 MiB image limit), 17 images = 161.5 MiB (> 150 MiB total limit)
  const entrySize = Math.floor(9.5 * 1024 * 1024);
  const chunk95 = new Uint8Array(entrySize);
  chunk95.set(JPEG_MAGIC, 0);
  /** @type {Record<string, Uint8Array>} */
  const entries = {};
  for (let i = 1; i <= 17; i++) {
    entries[`B${String(i).padStart(4, '0')}.jpg`] = chunk95;
  }
  const zipped = fflate.zipSync(entries, { level: 9 });
  assert.ok(zipped.byteLength < 2 * 1024 * 1024);

  const { file, tracker } = wrapZipSliceFile(zipped, 'multi-161m.zip');
  let stats = null;

  await assert.rejects(
    () =>
      exportMod.importCollection(
        { zipFile: file },
        {
          onStats: (s) => {
            stats = s;
          }
        }
      ),
    /összméretet/i
  );

  assert.ok(stats);
  assert.equal(stats.aborted, true);
  // 15 * 9.5 MiB = 142.5 MiB fits under 150 MiB; entry #16 crosses 150 MiB mid-stream; #17 is never reached.
  assert.equal(stats.entriesCompleted, 15);
  assert.equal(stats.entriesSeen, 16);
  assert.equal(stats.decoderTerminations, 1);
  assert.ok(stats.uncompressedBytesProcessed <= exportMod.ZIP_IMPORT_LIMITS.MAX_TOTAL_UNCOMPRESSED_BYTES);
  assert.ok(stats.uncompressedBytesObserved <= exportMod.ZIP_IMPORT_LIMITS.MAX_TOTAL_UNCOMPRESSED_BYTES + 2 * 1024 * 1024);
  assert.ok(stats.compressedBytesFed < stats.compressedTotalBytes);
  assert.equal(tracker.fullArrayBufferCalled, false);
  assert.equal((await dbMod.getAllImages()).length, 0);
  console.log(
    `  [SEC2-002-06 measured] entriesSeen=${stats.entriesSeen}/17, entriesCompleted=${stats.entriesCompleted}, ` +
      `processed=${stats.uncompressedBytesProcessed}, observed=${stats.uncompressedBytesObserved}, ` +
      `compressedFed=${stats.compressedBytesFed}/${stats.compressedTotalBytes}, terminations=${stats.decoderTerminations}`
  );
});

// 7. Single non-image entry exceeding MAX_ENTRY_BYTES (20 MiB) is rejected
test('SEC2-002-07: Single CSV entry exceeding MAX_ENTRY_BYTES (20 MiB) is rejected', async () => {
  await clearDbState();
  const header = 'id;uuid;megnevezes\r\nB0001;u-bigcsv;';
  const paddingLen = exportMod.ZIP_IMPORT_LIMITS.MAX_ENTRY_BYTES + 64 * 1024;
  const bigCsvBytes = new Uint8Array(header.length + paddingLen);
  bigCsvBytes.set(new TextEncoder().encode(header), 0);
  bigCsvBytes.fill(0x41, header.length); // 'A'

  const zip = makeZipFile({ 'huge.csv': bigCsvBytes }, { level: 9 });
  assert.ok(zip.size < 1024 * 1024);

  await assert.rejects(
    () => exportMod.importCollection({ zipFile: zip }),
    /20 MB korlátot/i
  );
  assert.equal((await dbMod.getAllStamps()).length, 0);
});

// 8. Manipulated / spoofed declared ZIP uncompressed sizes (both under-declared and over-declared)
test('SEC2-002-08: Rejects under-declared bomb sizes and handles over-declared tiny entries without OOM', async () => {
  await clearDbState();

  // 8a: Header lies and claims originalSize = 10 bytes, actual DEFLATE stream is 11 MiB image (> 10 MiB)
  const payload11M = new Uint8Array(11 * 1024 * 1024);
  payload11M.set(JPEG_MAGIC, 0);
  const rawBomb = fflate.zipSync({ 'B0001.jpg': payload11M }, { level: 9 });
  const patchedUnder = patchZipDeclaredSizes(rawBomb, 10);

  await assert.rejects(
    () => exportMod.importCollection({ zipFile: wrapZipBytes(patchedUnder, 'under.zip') }),
    /10 MB korlátot/i
  );

  // 8b: Header lies and claims originalSize = 2 GiB (0x7fffffff), actual payload is tiny valid 16-byte image
  // unzipSync would OOM trying new Uint8Array(2GB); streaming Unzip must ignore header size & succeed cleanly.
  const tinyRaw = fflate.zipSync(
    {
      'data.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-spoof;Érvényes kicsi'),
      'B0001.jpg': makeJpegBytes('TINY-VALID-IMAGE')
    },
    { level: 6 }
  );
  const patchedOver = patchZipDeclaredSizes(tinyRaw, 0x7fffffff);

  const res = await exportMod.importCollection({ zipFile: wrapZipBytes(patchedOver, 'over.zip') });
  assert.equal(res.importedCount, 1);
  assert.equal(res.imageCount, 1);
  assert.equal(await readBlobText(await dbMod.getThumbnailBlob('u-spoof', 'B0001')), 'TINY-VALID-IMAGE');
});

// 9. Small compressed DEFLATE ZIP bomb aborts mid-stream without unpacking or reading the entire bomb
test('SEC2-002-09: High-ratio 120 MiB DEFLATE bomb aborts early (~10 MiB) without reading trailing ZIP windows', async () => {
  await clearDbState();
  // Entry #1: 120 MiB compressible bomb; Entry #2: 400 KiB deterministic incompressible payload
  // so total compressed ZIP exceeds 256 KiB read window and proves trailing slice() reads never occur.
  const bombBytes = new Uint8Array(120 * 1024 * 1024);
  bombBytes.set(JPEG_MAGIC, 0);
  const trailingTail = new Uint8Array(400 * 1024);
  randomFillSync(trailingTail);
  const compressedBomb = fflate.zipSync(
    {
      'B0001.jpg': bombBytes,
      'B0002.jpg': trailingTail
    },
    { level: 9 }
  );
  assert.ok(compressedBomb.byteLength > 350 * 1024);
  assert.ok(compressedBomb.byteLength < 1024 * 1024);

  const { file, tracker } = wrapZipSliceFile(compressedBomb, 'bomb-120m.zip');
  let stats = null;

  await assert.rejects(
    () =>
      exportMod.importCollection(
        { zipFile: file },
        {
          onStats: (s) => {
            stats = s;
          }
        }
      ),
    /10 MB korlátot/i
  );

  assert.ok(stats);
  assert.equal(stats.aborted, true);
  assert.equal(stats.entriesSeen, 1); // B0002.jpg was never even discovered
  assert.equal(stats.entriesCompleted, 0);
  assert.equal(stats.decoderTerminations, 1);
  assert.ok(stats.uncompressedBytesProcessed <= exportMod.ZIP_IMPORT_LIMITS.MAX_IMAGE_ENTRY_BYTES);
  assert.ok(stats.uncompressedBytesObserved < 20 * 1024 * 1024); // Way below 120 MiB!
  assert.ok(stats.compressedBytesFed < stats.compressedTotalBytes);
  assert.equal(tracker.fullArrayBufferCalled, false);
  assert.ok(tracker.maxByteOffsetRead < compressedBomb.byteLength); // Trailing slice() window never read
  assert.equal((await dbMod.getAllImages()).length, 0);
  console.log(
    `  [SEC2-002-09 measured] entriesSeen=${stats.entriesSeen}/2, processed=${stats.uncompressedBytesProcessed}, ` +
      `observed=${stats.uncompressedBytesObserved}, compressedFed=${stats.compressedBytesFed}/${stats.compressedTotalBytes}, ` +
      `maxSliceRead=${tracker.maxByteOffsetRead}/${compressedBomb.byteLength}, terminations=${stats.decoderTerminations}`
  );
});

// 10. Failed ZIP import (even with external CSV and replaceAll: true) leaves IndexedDB completely untouched
test('SEC2-002-10: Rejected ZIP bomb with external CSV and replaceAll:true leaves existing DB records & images untouched', async () => {
  await clearDbState();
  await seedStamp({ id: 'B0001', uuid: 'u-keep', megnevezes: 'Eredeti védett' }, makeBlob('KEEP-F'), makeBlob('KEEP-B'));

  const bombPayload = new Uint8Array(11 * 1024 * 1024);
  bombPayload.set(JPEG_MAGIC, 0);
  const bombZip = makeZipFile({ 'B0001.jpg': bombPayload }, { level: 9 });
  const externalCsv = makeCsvFile('id;uuid;megnevezes\r\nB0099;u-new;Felülíró próba');

  await assert.rejects(
    () => exportMod.importCollection({ csvFile: externalCsv, zipFile: bombZip, replaceAll: true }),
    /10 MB korlátot/i
  );

  const stamps = await dbMod.getAllStamps();
  const images = await dbMod.getAllImages();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].id, 'B0001');
  assert.equal(stamps[0].uuid, 'u-keep');
  assert.equal(stamps[0].megnevezes, 'Eredeti védett');
  assert.equal(images.length, 2);
  assert.equal(await readBlobText(await dbMod.getThumbnailBlob('u-keep', 'B0001')), 'KEEP-F');
});

// 11. Image-specific limit (10 MiB) vs generic entry limit (20 MiB)
test('SEC2-002-11: Image exceeding 10 MiB MAX_IMAGE_ENTRY_BYTES is rejected while valid 1 MiB image + 12 MiB CSV succeed', async () => {
  await clearDbState();

  const overImg = new Uint8Array(exportMod.ZIP_IMPORT_LIMITS.MAX_IMAGE_ENTRY_BYTES + 4096);
  overImg.set(JPEG_MAGIC, 0);
  const badZip = makeZipFile({ 'B0001.jpg': overImg }, { level: 9 });
  await assert.rejects(
    () => exportMod.importCollection({ zipFile: badZip }),
    /10 MB korlátot/i
  );

  // Meanwhile a 12 MiB CSV (>10 MiB image limit, <20 MiB CSV entry limit) + 512 KiB image succeeds
  const csvBase = 'id;uuid;megnevezes;megjegyzés\r\nB0001;u-ok;Nagy megjegyzés;';
  const padBytes = new Uint8Array(12 * 1024 * 1024);
  padBytes.fill(0x78); // 'x'
  const bigValidCsv = new Uint8Array(csvBase.length + padBytes.length);
  bigValidCsv.set(new TextEncoder().encode(csvBase), 0);
  bigValidCsv.set(padBytes, csvBase.length);

  const okImg = new Uint8Array(512 * 1024);
  okImg.fill(0x55);
  okImg.set(JPEG_MAGIC, 0);
  const okZip = makeZipFile({ 'data.csv': bigValidCsv, 'B0001.jpg': okImg }, { level: 9 });
  const res = await exportMod.importCollection({ zipFile: okZip });
  assert.equal(res.importedCount, 1);
  assert.equal(res.imageCount, 1);
});

// 12. Combined P0-1 UUID preservation & SEC2-001 ID validation integrity through streaming unzip
test('SEC2-002-12: Preserves P0-1 UUID-preserving merge and SEC2-001 ID rejection with streaming unzip active', async () => {
  await clearDbState();
  await seedStamp({ id: 'B0001', uuid: 'u-local-stable', megnevezes: 'Stabil' }, makeBlob('OLD-F'), makeBlob('OLD-B'));

  // Valid P0-1 merge with different CSV UUID and front-only ZIP
  const mergeCsv = makeCsvFile('id;uuid;megnevezes\r\nB0001;u-foreign;Frissített');
  const mergeZip = makeZipFile({ 'B0001.jpg': makeJpegBytes('NEW-F') }, { level: 6 });
  await exportMod.importCollection({ csvFile: mergeCsv, zipFile: mergeZip });

  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].uuid, 'u-local-stable');
  const pair = await dbMod.getImagesForStamp('u-local-stable', 'B0001');
  assert.equal(await readBlobText(pair.front?.blob), 'NEW-F');
  assert.equal(await readBlobText(pair.back?.blob), 'OLD-B');

  // SEC2-001 invalid CSV ID inside ZIP is still rejected without touching DB
  const evilZip = makeZipFile({
    'evil.csv': 'id;uuid;megnevezes\r\n../../evil;u-evil;Rossz',
    'B0001.jpg': makeJpegBytes('SHOULD-NOT-OVERWRITE')
  });
  await assert.rejects(
    () => exportMod.importCollection({ zipFile: evilZip }),
    /Érvénytelen bélyegazonosító/
  );
  assert.equal(await readBlobText((await dbMod.getImagesForStamp('u-local-stable', 'B0001')).front?.blob), 'NEW-F');
});

// 13. Distinguish outer callback filtering from true halt of subsequent inner.push() calls & inspect fflate@0.8.2 AsyncUnzipInflate fallback
test('SEC2-002-13: Proves terminate() stops subsequent inner.push() calls (not just outer callbacks) and checks AsyncUnzipInflate spoofed-size fallback', async () => {
  // 13a. Stock fflate@0.8.2 sync decoders lack .terminate(), and AsyncUnzipInflate falls back to sync Inflate if declared sz < 320000
  assert.equal(typeof fflate.UnzipPassThrough.prototype.terminate, 'undefined');
  assert.equal(typeof fflate.UnzipInflate.prototype.terminate, 'undefined');
  const asyncSmall = new fflate.AsyncUnzipInflate('spoofed.jpg', 10);
  assert.equal(typeof asyncSmall.terminate, 'undefined');

  // Instrument an inner UnzipInflate instance to observe ACTUAL inner.push() and inner.ondata executions
  let innerPushBeforeTerm = 0;
  let innerPushAfterTerm = 0;
  let innerOndataBeforeTerm = 0;
  let innerOndataAfterTerm = 0;
  let terminated = false;

  class SpiedUnzipInflate extends fflate.UnzipInflate {
    constructor() {
      super();
      const origOnDataSetter = Object.getOwnPropertyDescriptor(this, 'ondata');
      void origOnDataSetter;
    }
    push(chunk, final) {
      if (terminated) {
        innerPushAfterTerm += 1;
      } else {
        innerPushBeforeTerm += 1;
      }
      return super.push(chunk, final);
    }
  }
  SpiedUnzipInflate.compression = 8;

  const spiedFflate = {
    UnzipPassThrough: fflate.UnzipPassThrough,
    UnzipInflate: SpiedUnzipInflate
  };

  const { TerminableUnzipPassThrough, TerminableUnzipInflate } = workerMod.createTerminableZipDecoders(spiedFflate);
  assert.equal(typeof TerminableUnzipPassThrough.prototype.terminate, 'function');
  assert.equal(typeof TerminableUnzipInflate.prototype.terminate, 'function');

  // Build an archive with an incompressible 512 KiB deflated entry and push it in 4 KiB slices
  const payload = new Uint8Array(512 * 1024);
  randomFillSync(payload);
  const zippedDeflate = fflate.zipSync({ 'big.bin': payload }, { level: 6 });
  assert.ok(zippedDeflate.byteLength > 400 * 1024);

  let emittedChunksBeforeTerm = 0;
  let emittedBytesBeforeTerm = 0;
  let outerEmittedAfterTerm = 0;
  let createdWrapper = null;

  class InstrumentedTerminableUnzipInflate extends TerminableUnzipInflate {
    constructor() {
      super();
      createdWrapper = this;
      const realInner = this._inner;
      const origInnerOnData = realInner.ondata;
      realInner.ondata = (err, chunk, final) => {
        if (terminated) innerOndataAfterTerm += 1;
        else innerOndataBeforeTerm += 1;
        origInnerOnData(err, chunk, final);
      };
    }
  }
  InstrumentedTerminableUnzipInflate.compression = 8;

  const unzip = new fflate.Unzip((file) => {
    file.ondata = (err, chunk) => {
      assert.ifError(err);
      if (terminated) {
        outerEmittedAfterTerm += 1;
        return;
      }
      if (chunk && chunk.length > 0) {
        emittedChunksBeforeTerm += 1;
        emittedBytesBeforeTerm += chunk.length;
        if (emittedBytesBeforeTerm >= 65536) {
          terminated = true;
          file.terminate();
        }
      }
    };
    file.start();
  });
  unzip.register(TerminableUnzipPassThrough);
  unzip.register(InstrumentedTerminableUnzipInflate);

  let totalCompressedPushes = 0;
  for (let off = 0; off < zippedDeflate.length; off += 4096) {
    totalCompressedPushes += 1;
    unzip.push(zippedDeflate.subarray(off, Math.min(off + 4096, zippedDeflate.length)), off + 4096 >= zippedDeflate.length);
  }

  assert.equal(terminated, true);
  assert.ok(totalCompressedPushes > 100);
  assert.ok(emittedChunksBeforeTerm >= 2);
  assert.ok(emittedBytesBeforeTerm >= 65536);
  assert.ok(emittedBytesBeforeTerm < 128 * 1024);
  assert.equal(createdWrapper._inner, null); // Inner decoder released
  // Crucial distinction: not only outerEmittedAfterTerm === 0, the inner Inflate.push() itself never ran again!
  assert.equal(outerEmittedAfterTerm, 0);
  assert.equal(innerPushAfterTerm, 0);
  assert.equal(innerOndataAfterTerm, 0);
  assert.ok(innerPushBeforeTerm < totalCompressedPushes);
  console.log(
    `  [SEC2-002-13 measured] innerPushesBeforeTerm=${innerPushBeforeTerm}/${totalCompressedPushes}, ` +
      `innerPushAfterTerm=${innerPushAfterTerm}, innerOndataBeforeTerm=${innerOndataBeforeTerm}, ` +
      `innerOndataAfterTerm=${innerOndataAfterTerm}, bytesBeforeTerm=${emittedBytesBeforeTerm}/${payload.length}`
  );

  // Verify TerminableUnzipPassThrough (compression 0) also stops inner.push() and releases _inner
  const pt = new TerminableUnzipPassThrough();
  let ptOuterCalls = 0;
  let ptInnerCalls = 0;
  const origPtPush = pt._inner.push.bind(pt._inner);
  pt._inner.push = (c, f) => {
    ptInnerCalls += 1;
    return origPtPush(c, f);
  };
  pt.ondata = () => {
    ptOuterCalls += 1;
  };
  pt.push(new Uint8Array([1, 2, 3]), false);
  assert.equal(ptOuterCalls, 1);
  assert.equal(ptInnerCalls, 1);
  pt.terminate();
  assert.equal(pt._inner, null);
  pt.push(new Uint8Array([4, 5, 6]), true);
  assert.equal(ptOuterCalls, 1);
  assert.equal(ptInnerCalls, 1);
});

// 15. Measure sync Inflate.push() non-interruptibility & worst-case 8 KiB DEFLATE chunk burst amplification
test('SEC2-002-15: Measures sync Inflate.push() non-interruptibility mid-call and worst-case 8 KiB chunk burst overshoot', async () => {
  await clearDbState();
  const { TerminableUnzipInflate } = workerMod.createTerminableZipDecoders(fflate);

  // Build 24 MiB of zeros compressed at level 9 (~24 KiB compressed): maximum DEFLATE run-length amplification (~1024x-1032x)
  const zeros24M = new Uint8Array(24 * 1024 * 1024);
  zeros24M.set(JPEG_MAGIC, 0);
  const rawDeflate = fflate.deflateSync(zeros24M, { level: 9 });
  assert.ok(rawDeflate.byteLength > 16 * 1024);

  // Part A: Directly push ONE 8 KiB compressed slice into TerminableUnzipInflate and prove:
  // (1) inflt() finishes decompressing the ENTIRE 8 KiB slice synchronously BEFORE ondata runs once,
  // (2) calling terminate() inside ondata does NOT prevent that chunk's full burst (~8 MiB) from having already run,
  // (3) calling terminate() DOES block the second 8 KiB chunk from entering _inner.push().
  const dec = new TerminableUnzipInflate();
  const chunkEvents = [];
  let inFlightBytesProducedBeforeOndata = 0;
  let innerPushCount = 0;

  const realInner = dec._inner;
  const origInnerPush = realInner.push.bind(realInner);
  realInner.push = (c, f) => {
    innerPushCount += 1;
    return origInnerPush(c, f);
  };

  dec.ondata = (err, outChunk) => {
    assert.ifError(err);
    inFlightBytesProducedBeforeOndata = outChunk ? outChunk.length : 0;
    chunkEvents.push(inFlightBytesProducedBeforeOndata);
    dec.terminate();
  };

  const first8k = rawDeflate.subarray(0, exportMod.ZIP_IMPORT_LIMITS.UNZIP_CHUNK_BYTES);
  const second8k = rawDeflate.subarray(
    exportMod.ZIP_IMPORT_LIMITS.UNZIP_CHUNK_BYTES,
    exportMod.ZIP_IMPORT_LIMITS.UNZIP_CHUNK_BYTES * 2
  );
  dec.push(first8k, false); // Synchronous Inflate.push() completes whole 8 KiB burst before ondata terminates
  dec.push(second8k, false); // Blocked because _terminated === true and _inner === null

  assert.equal(chunkEvents.length, 1);
  assert.equal(innerPushCount, 1); // Second chunk never reached inner.push()
  assert.ok(inFlightBytesProducedBeforeOndata > 7 * 1024 * 1024); // ~8.0 MiB single sync burst!

  // Part B: Measure real importCollection() worst-case single-chunk burst & overshoot across 10 MiB image limit
  const bombZip = fflate.zipSync({ 'B0001.jpg': zeros24M }, { level: 9 });
  let stats = null;
  await assert.rejects(
    () =>
      exportMod.importCollection(
        { zipFile: wrapZipSliceFile(bombZip, 'worst-case-8k.zip').file },
        {
          onStats: (s) => {
            stats = s;
          }
        }
      ),
    /10 MB korlátot/i
  );

  assert.ok(stats);
  const overshootAboveImageLimit = stats.uncompressedBytesObserved - exportMod.ZIP_IMPORT_LIMITS.MAX_IMAGE_ENTRY_BYTES;
  assert.ok(stats.maxChunkUncompressedBytes > 7 * 1024 * 1024);
  assert.ok(stats.maxChunkUncompressedBytes <= 9 * 1024 * 1024);
  assert.ok(overshootAboveImageLimit > 0);
  assert.ok(overshootAboveImageLimit <= stats.maxChunkUncompressedBytes);
  console.log(
    `  [SEC2-002-15 measured] single8KiBBurst=${inFlightBytesProducedBeforeOndata} bytes, ` +
      `maxChunkObserved=${stats.maxChunkUncompressedBytes} bytes, processed=${stats.uncompressedBytesProcessed}, ` +
      `observed=${stats.uncompressedBytesObserved}, overshootAbove10MiB=${overshootAboveImageLimit} bytes`
  );
});

// 14. Multi-chunk memory optimization regression (stored + deflated >256 KiB images via Blob(chunks) + streaming UTF-8 Hungarian CSV)
test('SEC2-002-14: Preserves byte-exact multi-chunk stored/deflated images and multi-byte Hungarian UTF-8 CSV across 8 KiB / 256 KiB boundaries', async () => {
  await clearDbState();

  const imgStored = new Uint8Array(320 * 1024);
  for (let i = 0; i < imgStored.length; i++) imgStored[i] = (i * 29 + 3) & 0xff;
  imgStored.set(JPEG_MAGIC, 0);

  const imgDeflated = new Uint8Array(320 * 1024);
  for (let i = 0; i < imgDeflated.length; i++) imgDeflated[i] = (i * 7 + (i >> 5)) & 0xff;
  imgDeflated.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);

  // Construct CSV > 40 KiB with multi-byte Hungarian glyphs positioned right across 8 KiB boundaries
  const padChunk = 'őűÁÉŐŰ'.repeat(1365); // ~16,380 UTF-8 bytes
  const csv =
    'id;uuid;megnevezes;megjegyzes\r\n' +
    `B0001;u-utf8-1;Árvíztűrő tükörfúrógép;${padChunk}—VÉGE\r\n` +
    'B0002;u-utf8-2;Második ŰÁÉÓÖŐÚÜÍ bélyeg;rövid\r\n';

  // Pack mixed compression (0 for B0001.jpg, 6 for B0001_h.png and data.csv)
  const zip = fflate.zipSync({
    'data.csv': [new TextEncoder().encode(csv), { level: 6 }],
    'B0001.jpg': [imgStored, { level: 0 }],
    'B0001_h.png': [imgDeflated, { level: 6 }]
  });
  assert.ok(zip.byteLength > 260 * 1024); // Forces multiple 256 KiB file.slice() read windows

  const { file, tracker } = wrapZipSliceFile(zip, 'multichunk.zip');
  let stats = null;

  const res = await exportMod.importCollection(
    { zipFile: file },
    {
      onStats: (s) => {
        stats = s;
      }
    }
  );

  assert.equal(res.importedCount, 2);
  assert.equal(res.imageCount, 2);
  assert.equal(tracker.fullArrayBufferCalled, false);
  assert.ok(tracker.sliceCount >= 2);
  assert.ok(stats && stats.entriesCompleted === 3 && stats.decoderTerminations === 0);

  const stamps = await dbMod.getAllStamps();
  const s1 = stamps.find((s) => s.id === 'B0001');
  const s2 = stamps.find((s) => s.id === 'B0002');
  assert.equal(s1?.megnevezes, 'Árvíztűrő tükörfúrógép');
  assert.equal(s1?.megjegyzes, `${padChunk}—VÉGE`);
  assert.equal(s2?.megnevezes, 'Második ŰÁÉÓÖŐÚÜÍ bélyeg');

  const pair = await dbMod.getImagesForStamp('u-utf8-1', 'B0001');
  const frontActual = new Uint8Array(await pair.front.blob.arrayBuffer());
  const backActual = new Uint8Array(await pair.back.blob.arrayBuffer());
  assert.equal(pair.front.blob.type, 'image/jpeg');
  assert.equal(pair.back.blob.type, 'image/png');
  assert.deepEqual(frontActual, imgStored);
  assert.deepEqual(backActual, imgDeflated);
});

let passed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}:`, err);
    process.exitCode = 1;
  }
}

console.log(`\nSummary: ${passed}/${tests.length} SEC2-002 tests passed.`);
