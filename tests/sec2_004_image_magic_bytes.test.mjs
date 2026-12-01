import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installNodeWebWorker, spawnedNodeWorkers } from './helpers/node-web-worker.mjs';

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

const makeJpegPayload = (tail = [0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]) =>
  new Uint8Array([0xff, 0xd8, 0xff, ...tail]);

const makePngPayload = (tail = [0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]) =>
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...tail]);

const makeGif87aPayload = (tail = [0x01, 0x00, 0x01, 0x00, 0x00, 0x3b]) =>
  new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61, ...tail]);

const makeGif89aPayload = (tail = [0x01, 0x00, 0x01, 0x00, 0x00, 0x3b]) =>
  new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, ...tail]);

const makeWebpPayload = (tail = [0x56, 0x50, 0x38, 0x20, 0x04, 0x00, 0x00, 0x00]) =>
  new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, ...tail]);

const makeCsvFile = (csvText, name = 'test.csv') => ({
  name,
  async text() {
    return csvText;
  }
});

const makeZipBlob = (entries) => {
  const zipped = fflate.zipSync(entries, { level: 6 });
  return new Blob([zipped], { type: 'application/zip' });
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

async function importViaWorkerAndTrack(params) {
  const beforeCount = spawnedNodeWorkers.length;
  let stats = null;
  const result = await exportMod.importCollection(params, {
    onStats: (s) => {
      stats = s;
    }
  });
  assert.equal(spawnedNodeWorkers.length, beforeCount + 1, 'Expected real Worker thread to be spawned');
  const workerInst = spawnedNodeWorkers[spawnedNodeWorkers.length - 1];
  await workerInst.waitForExit();
  assert.equal(workerInst.terminated, true);
  assert.equal(stats.workerExecuted, true);
  assert.equal(stats.workerTerminated, true);
  return { result, stats, workerInst };
}

async function expectWorkerImportFailure(params, pattern) {
  const beforeCount = spawnedNodeWorkers.length;
  let stats = null;
  await assert.rejects(
    () =>
      exportMod.importCollection(params, {
        onStats: (s) => {
          stats = s;
        }
      }),
    pattern
  );
  assert.equal(spawnedNodeWorkers.length, beforeCount + 1, 'Validation must execute inside spawned Worker');
  const workerInst = spawnedNodeWorkers[spawnedNodeWorkers.length - 1];
  await workerInst.waitForExit();
  assert.equal(workerInst.terminated, true);
  assert.equal(stats.workerExecuted, true);
  assert.equal(stats.workerTerminated, true);
  assert.equal(stats.aborted, true);
  return { stats, workerInst };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// 1. Valid JPEG with .jpg / .jpeg extension and image/jpeg MIME
test('SEC2-004-01: Accepts valid JPEG (FF D8 FF) with .jpg/.jpeg extension and image/jpeg MIME in Worker', async () => {
  await clearDbState();
  const frontJpg = makeJpegPayload([0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
  const backJpeg = makeJpegPayload([0xe1, 0x00, 0x08, 0x45, 0x78, 0x69, 0x66]);

  assert.deepEqual(
    workerMod.validateImageMagicBytes(frontJpg, { expectedExtension: 'jpg', expectedMimeType: 'image/jpeg' }),
    { valid: true, format: 'jpeg', variant: 'JPEG', mime: 'image/jpeg' }
  );
  assert.deepEqual(
    workerMod.validateImageMagicBytes(backJpeg, { expectedExtension: 'jpeg', expectedMimeType: 'image/jpeg' }),
    { valid: true, format: 'jpeg', variant: 'JPEG', mime: 'image/jpeg' }
  );

  const zipBlob = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-jpg;JPEG bélyeg'),
    'B0001.jpg': frontJpg,
    'B0001_h.jpeg': backJpeg
  });
  const { result } = await importViaWorkerAndTrack({ zipFile: /** @type {any} */ (zipBlob) });
  assert.equal(result.importedCount, 1);
  assert.equal(result.imageCount, 2);

  const pair = await dbMod.getImagesForStamp('u-jpg', 'B0001');
  assert.equal(pair.front?.blob.type, 'image/jpeg');
  assert.equal(pair.back?.blob.type, 'image/jpeg');
  assert.deepEqual(new Uint8Array(await pair.front.blob.arrayBuffer()), frontJpg);
  assert.deepEqual(new Uint8Array(await pair.back.blob.arrayBuffer()), backJpeg);
});

// 2. Valid PNG with .png extension and image/png MIME
test('SEC2-004-02: Accepts valid PNG (89 50 4E 47 0D 0A 1A 0A) with .png and image/png MIME in Worker', async () => {
  await clearDbState();
  const pngBytes = makePngPayload();
  assert.deepEqual(
    workerMod.validateImageMagicBytes(pngBytes, { expectedExtension: 'png', expectedMimeType: 'image/png' }),
    { valid: true, format: 'png', variant: 'PNG', mime: 'image/png' }
  );

  const zipBlob = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-png;PNG bélyeg'),
    'B0001.png': pngBytes
  });
  const { result } = await importViaWorkerAndTrack({ zipFile: /** @type {any} */ (zipBlob) });
  assert.equal(result.imageCount, 1);

  const pair = await dbMod.getImagesForStamp('u-png', 'B0001');
  assert.equal(pair.front?.blob.type, 'image/png');
  assert.deepEqual(new Uint8Array(await pair.front.blob.arrayBuffer()), pngBytes);
});

// 3. Valid GIF87a
test('SEC2-004-03: Accepts valid GIF87a (47 49 46 38 37 61) with .gif and image/gif MIME in Worker', async () => {
  await clearDbState();
  const gif87a = makeGif87aPayload();
  assert.deepEqual(
    workerMod.validateImageMagicBytes(gif87a, { expectedExtension: 'gif', expectedMimeType: 'image/gif' }),
    { valid: true, format: 'gif', variant: 'GIF87a', mime: 'image/gif' }
  );

  const zipBlob = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-gif87;GIF87a bélyeg'),
    'B0001.gif': gif87a
  });
  const { result } = await importViaWorkerAndTrack({ zipFile: /** @type {any} */ (zipBlob) });
  assert.equal(result.imageCount, 1);

  const pair = await dbMod.getImagesForStamp('u-gif87', 'B0001');
  assert.equal(pair.front?.blob.type, 'image/gif');
  assert.deepEqual(new Uint8Array(await pair.front.blob.arrayBuffer()), gif87a);
});

// 4. Valid GIF89a
test('SEC2-004-04: Accepts valid GIF89a (47 49 46 38 39 61) with .gif and image/gif MIME in Worker', async () => {
  await clearDbState();
  const gif89a = makeGif89aPayload();
  assert.deepEqual(
    workerMod.validateImageMagicBytes(gif89a, { expectedExtension: 'gif', expectedMimeType: 'image/gif' }),
    { valid: true, format: 'gif', variant: 'GIF89a', mime: 'image/gif' }
  );

  const zipBlob = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-gif89;GIF89a bélyeg'),
    'B0001.gif': gif89a
  });
  const { result } = await importViaWorkerAndTrack({ zipFile: /** @type {any} */ (zipBlob) });
  assert.equal(result.imageCount, 1);

  const pair = await dbMod.getImagesForStamp('u-gif89', 'B0001');
  assert.equal(pair.front?.blob.type, 'image/gif');
  assert.deepEqual(new Uint8Array(await pair.front.blob.arrayBuffer()), gif89a);
});

// 5. Valid WebP
test('SEC2-004-05: Accepts valid WebP (RIFF....WEBP) with .webp and image/webp MIME in Worker', async () => {
  await clearDbState();
  const webpBytes = makeWebpPayload();
  assert.deepEqual(
    workerMod.validateImageMagicBytes(webpBytes, { expectedExtension: 'webp', expectedMimeType: 'image/webp' }),
    { valid: true, format: 'webp', variant: 'WEBP', mime: 'image/webp' }
  );

  const zipBlob = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-webp;WebP bélyeg'),
    'B0001.webp': webpBytes
  });
  const { result } = await importViaWorkerAndTrack({ zipFile: /** @type {any} */ (zipBlob) });
  assert.equal(result.imageCount, 1);

  const pair = await dbMod.getImagesForStamp('u-webp', 'B0001');
  assert.equal(pair.front?.blob.type, 'image/webp');
  assert.deepEqual(new Uint8Array(await pair.front.blob.arrayBuffer()), webpBytes);
});

// 6. JPEG payload disguised with ".png" extension
test('SEC2-004-06: Rejects JPEG binary payload disguised with ".png" extension in Worker', async () => {
  await clearDbState();
  const jpegBytes = makeJpegPayload();

  const direct = workerMod.validateImageMagicBytes(jpegBytes, {
    expectedExtension: 'png',
    expectedMimeType: 'image/png',
    fileName: 'B0001.png'
  });
  assert.equal(direct.valid, false);
  assert.match(direct.error, /nem egyezik/i);

  const zipBlob = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-bad1;Hamisított'),
    'B0001.png': jpegBytes
  });
  await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zipBlob) }, /nem egyezik/i);
  assert.equal((await dbMod.getAllImages()).length, 0);
});

// 7. PNG payload with JPEG MIME type (both direct MIME mismatch and .jpg-extension ZIP import)
test('SEC2-004-07: Rejects PNG payload paired with JPEG MIME type or ".jpg" extension', async () => {
  await clearDbState();
  const pngBytes = makePngPayload();

  // Direct helper check: PNG extension + PNG content, but caller declares image/jpeg MIME
  const mimeMismatch = workerMod.validateImageMagicBytes(pngBytes, {
    expectedExtension: 'png',
    expectedMimeType: 'image/jpeg',
    fileName: 'B0001.png'
  });
  assert.equal(mimeMismatch.valid, false);
  assert.match(mimeMismatch.error, /MIME-típusa.*nem egyezik/i);

  // Full ZIP import check: PNG payload inside B0001.jpg (assigned image/jpeg MIME by ZIP worker)
  const zipBlob = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-bad2;PNG mint JPG'),
    'B0001.jpg': pngBytes
  });
  await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zipBlob) }, /nem egyezik/i);
  assert.equal((await dbMod.getAllImages()).length, 0);
});

// 8. Arbitrary text with ".jpg" extension
test('SEC2-004-08: Rejects arbitrary text disguised as ".jpg" inside Worker', async () => {
  await clearDbState();
  const textBytes = new TextEncoder().encode('<script>alert("xss")</script> Nem kép!');

  const direct = workerMod.validateImageMagicBytes(textBytes, {
    expectedExtension: 'jpg',
    expectedMimeType: 'image/jpeg'
  });
  assert.equal(direct.valid, false);

  const zipBlob = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-txt;Szöveg'),
    'B0001.jpg': textBytes
  });
  await expectWorkerImportFailure(
    { zipFile: /** @type {any} */ (zipBlob) },
    /nem érvényes|nem támogatott|magic byte/i
  );
  assert.equal((await dbMod.getAllImages()).length, 0);
});

// 9. Empty image file (0 bytes)
test('SEC2-004-09: Rejects empty (0-byte) image files instead of silently ignoring them', async () => {
  await clearDbState();
  const emptyCheck = workerMod.validateImageMagicBytes(new Uint8Array(0), {
    expectedExtension: 'jpg',
    expectedMimeType: 'image/jpeg'
  });
  assert.equal(emptyCheck.valid, false);
  assert.match(emptyCheck.error, /üres/i);

  for (const ext of ['jpg', 'png', 'gif', 'webp']) {
    const zipBlob = makeZipBlob({
      'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-empty;Üres kép'),
      [`B0001.${ext}`]: new Uint8Array(0)
    });
    await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zipBlob) }, /üres/i);
    assert.equal((await dbMod.getAllImages()).length, 0);
  }
});

// 10. Truncated / too short magic byte headers
test('SEC2-004-10: Rejects truncated and incomplete magic byte headers for all formats', async () => {
  await clearDbState();

  const truncatedCases = [
    { ext: 'jpg', mime: 'image/jpeg', bytes: new Uint8Array([0xff, 0xd8]) }, // 2 bytes (< 3)
    { ext: 'png', mime: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a]) }, // 7 bytes (< 8)
    { ext: 'gif', mime: 'image/gif', bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39]) }, // 5 bytes (< 6)
    {
      ext: 'webp',
      mime: 'image/webp',
      bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42]) // 11 bytes (< 12)
    }
  ];

  for (const tc of truncatedCases) {
    const res = workerMod.validateImageMagicBytes(tc.bytes, {
      expectedExtension: tc.ext,
      expectedMimeType: tc.mime
    });
    assert.equal(res.valid, false);
    assert.match(res.error, /túl rövid|hiányos/i);

    const zipBlob = makeZipBlob({
      'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-short;Rövid fejléc'),
      [`B0001.${tc.ext}`]: tc.bytes
    });
    await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zipBlob) }, /túl rövid|hiányos/i);
  }
});

// 11. Unknown file format (both unknown binary inside .jpg and unsupported image extension like .bmp/.svg)
test('SEC2-004-11: Rejects unknown binary formats and unsupported image extensions', async () => {
  await clearDbState();

  const pdfBytes = new TextEncoder().encode('%PDF-1.7\n%FakeImagePayload');
  const bmpBytes = new Uint8Array([0x42, 0x4d, 0x46, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00]);
  const elfBytes = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);

  assert.equal(workerMod.detectImageFormatFromMagicBytes(pdfBytes), null);
  assert.equal(workerMod.detectImageFormatFromMagicBytes(bmpBytes), null);
  assert.equal(workerMod.detectImageFormatFromMagicBytes(elfBytes), null);
  assert.equal(
    workerMod.validateImageMagicBytes(bmpBytes, { expectedExtension: 'bmp', expectedMimeType: 'image/bmp' }).valid,
    false
  );

  // Unknown binary masquerading as .jpg
  const pdfAsJpgZip = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-pdf;PDF'),
    'B0001.jpg': pdfBytes
  });
  await expectWorkerImportFailure(
    { zipFile: /** @type {any} */ (pdfAsJpgZip) },
    /nem érvényes|nem támogatott|magic byte/i
  );

  // Unsupported image extension (.svg / .bmp) in ZIP
  const svgZip = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-svg;SVG'),
    'B0001.svg': new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  });
  await expectWorkerImportFailure({ zipFile: /** @type {any} */ (svgZip) }, /nem támogatott formátumú/i);
});

// 12. Invalid RIFF / WebP header
test('SEC2-004-12: Rejects invalid RIFF container headers masquerading as WebP', async () => {
  await clearDbState();

  // Valid RIFF prefix, wrong subtype ("AVI " and "WAVE")
  const riffAvi = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x41, 0x56, 0x49, 0x20, 0x00]);
  const riffWave = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45, 0x00]);
  // Wrong prefix ("XXXX"), valid WEBP at bytes 8..11
  const fakePrefixWebp = new Uint8Array([0x58, 0x58, 0x58, 0x58, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x00]);

  for (const badWebp of [riffAvi, riffWave, fakePrefixWebp]) {
    const direct = workerMod.validateImageMagicBytes(badWebp, {
      expectedExtension: 'webp',
      expectedMimeType: 'image/webp'
    });
    assert.equal(direct.valid, false);

    const zipBlob = makeZipBlob({
      'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-badwebp;Hibás WebP'),
      'B0001.webp': badWebp
    });
    await expectWorkerImportFailure(
      { zipFile: /** @type {any} */ (zipBlob) },
      /nem érvényes|nem támogatott|magic byte/i
    );
  }
});

// 13. Multiple images in one ZIP with one invalid -> Worker rejects the entire archive
test('SEC2-004-13: Rejects multi-image ZIP in Worker when any single image has invalid magic bytes', async () => {
  await clearDbState();

  const mixedZip = makeZipBlob({
    'B0001.jpg': makeJpegPayload(),
    'B0002.png': makePngPayload(),
    'B0003.webp': new TextEncoder().encode('NOT-A-WEBP-IMAGE-PAYLOAD')
  });

  await expectWorkerImportFailure(
    { zipFile: /** @type {any} */ (mixedZip) },
    /nem érvényes|magic byte/i
  );
});

// 14. Failed image magic-byte check causes ZERO partial IndexedDB mutations (stamps + valid earlier images rolled back)
test('SEC2-004-14: Aborts before IndexedDB transaction so neither CSV records nor earlier valid images are persisted', async () => {
  await clearDbState();

  const csv = [
    'id;uuid;megnevezes',
    'B0001;u-1;Első érvényes JPEG',
    'B0002;u-2;Második érvényes PNG',
    'B0003;u-3;Harmadik hibás WebP'
  ].join('\r\n');

  const mixedZip = makeZipBlob({
    'backup.csv': new TextEncoder().encode(csv),
    'B0001.jpg': makeJpegPayload(),
    'B0002.png': makePngPayload(),
    'B0003.webp': new TextEncoder().encode('NOT-A-WEBP-IMAGE-PAYLOAD')
  });

  await expectWorkerImportFailure(
    { zipFile: /** @type {any} */ (mixedZip), replaceAll: true },
    /nem érvényes|magic byte/i
  );

  // Neither the CSV stamps nor the earlier valid images B0001.jpg / B0002.png may exist in IndexedDB
  assert.equal((await dbMod.getAllStamps()).length, 0);
  assert.equal((await dbMod.getAllImages()).length, 0);
});

// 15. Existing stamps and images are preserved intact when an import fails due to invalid magic bytes
test('SEC2-004-15: Preserves existing stamps and images intact on failed import (even with replaceAll:true and external CSV)', async () => {
  await clearDbState();

  const existingFront = makeJpegPayload([0xe0, 0xaa, 0xbb, 0xcc]);
  const existingBack = makePngPayload([0x11, 0x22, 0x33, 0x44]);
  const existingSecond = makeGif89aPayload([0x55, 0x66, 0x77, 0x88]);

  await seedStamp(
    { id: 'B0001', uuid: 'u-existing-1', megnevezes: 'Védett első bélyeg' },
    new Blob([existingFront], { type: 'image/jpeg' }),
    new Blob([existingBack], { type: 'image/png' })
  );
  await seedStamp(
    { id: 'B0002', uuid: 'u-existing-2', megnevezes: 'Védett második bélyeg' },
    new Blob([existingSecond], { type: 'image/gif' }),
    null
  );

  const externalCsv = makeCsvFile(
    'id;uuid;megnevezes\r\nB0001;u-new-1;Felülírt\r\nB0099;u-new-99;Új bélyeg'
  );
  const badZip = makeZipBlob({
    'B0001.jpg': makeJpegPayload([0xe0, 0x99, 0x99]),
    'B0099.png': makeJpegPayload([0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]) // Disguised JPEG inside .png!
  });

  // Merge mode failure
  await expectWorkerImportFailure(
    { csvFile: externalCsv, zipFile: /** @type {any} */ (badZip), replaceAll: false },
    /nem egyezik/i
  );

  // Replace-all mode failure
  await expectWorkerImportFailure(
    { csvFile: externalCsv, zipFile: /** @type {any} */ (badZip), replaceAll: true },
    /nem egyezik/i
  );

  const stamps = (await dbMod.getAllStamps()).sort((a, b) => a.id.localeCompare(b.id));
  assert.equal(stamps.length, 2);
  assert.equal(stamps[0].id, 'B0001');
  assert.equal(stamps[0].uuid, 'u-existing-1');
  assert.equal(stamps[0].megnevezes, 'Védett első bélyeg');
  assert.equal(stamps[1].id, 'B0002');
  assert.equal(stamps[1].uuid, 'u-existing-2');
  assert.equal(stamps[1].megnevezes, 'Védett második bélyeg');

  const images = await dbMod.getAllImages();
  assert.equal(images.length, 3);

  const p1 = await dbMod.getImagesForStamp('u-existing-1', 'B0001');
  const p2 = await dbMod.getImagesForStamp('u-existing-2', 'B0002');
  assert.deepEqual(new Uint8Array(await p1.front.blob.arrayBuffer()), existingFront);
  assert.deepEqual(new Uint8Array(await p1.back.blob.arrayBuffer()), existingBack);
  assert.deepEqual(new Uint8Array(await p2.front.blob.arrayBuffer()), existingSecond);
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

console.log(`\nSummary: ${passed}/${tests.length} SEC2-004 image magic byte tests passed.`);
if (passed !== tests.length) {
  process.exit(1);
}
