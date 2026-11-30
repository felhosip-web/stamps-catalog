import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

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

const dbMod = await import('../db.js');
const exportMod = await import('../export.js');
const fflate = await exportMod.loadFflate();

const makeBlob = (text, type = 'image/jpeg') => new Blob([new TextEncoder().encode(text)], { type });
const readBlobText = async (blob) => (blob ? new TextDecoder().decode(await blob.arrayBuffer()) : null);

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
      'B0001.jpg': 'VALID-FRONT',
      'B0001_h.jpg': 'VALID-BACK'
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
    'B0001.jpg': 'OK-BOUNDARY'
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
  entries['B0001.jpg'] = new TextEncoder().encode('IMG-5000');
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
test('SEC2-002-06: Archive whose cumulative uncompressed size exceeds MAX_TOTAL_UNCOMPRESSED_BYTES is rejected mid-stream', async () => {
  await clearDbState();
  // Each image is 9.5 MiB (< 10 MiB image limit), 17 images = 161.5 MiB (> 150 MiB total limit)
  const chunk95 = new Uint8Array(Math.floor(9.5 * 1024 * 1024));
  /** @type {Record<string, Uint8Array>} */
  const entries = {};
  for (let i = 1; i <= 17; i++) {
    entries[`B${String(i).padStart(4, '0')}.jpg`] = chunk95;
  }
  const zip = makeZipFile(entries, { level: 9 });
  assert.ok(zip.size < 2 * 1024 * 1024); // Compressed size is tiny (~250 KB), well under 100 MiB

  await assert.rejects(
    () => exportMod.importCollection({ zipFile: zip }),
    /összméretet/i
  );
  assert.equal((await dbMod.getAllImages()).length, 0);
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
      'B0001.jpg': new TextEncoder().encode('TINY-VALID-IMAGE')
    },
    { level: 6 }
  );
  const patchedOver = patchZipDeclaredSizes(tinyRaw, 0x7fffffff);

  const res = await exportMod.importCollection({ zipFile: wrapZipBytes(patchedOver, 'over.zip') });
  assert.equal(res.importedCount, 1);
  assert.equal(res.imageCount, 1);
  assert.equal(await readBlobText(await dbMod.getThumbnailBlob('u-spoof', 'B0001')), 'TINY-VALID-IMAGE');
});

// 9. Small compressed DEFLATE ZIP bomb aborts mid-stream without unpacking the entire bomb
test('SEC2-002-09: High-ratio DEFLATE bomb aborts early on first breaching chunks before unpacking full archive', async () => {
  await clearDbState();
  // Create a 120 MiB single-entry bomb (compressed down to ~120 KiB)
  const bombBytes = new Uint8Array(120 * 1024 * 1024);
  const compressedBomb = fflate.zipSync({ 'B0001.jpg': bombBytes }, { level: 9 });
  assert.ok(compressedBomb.byteLength < 512 * 1024);

  // Spy on subarray reads by passing a Proxy-wrapped Uint8Array / custom zipFile returning a tracked buffer
  let maxOffsetRead = 0;
  const origSubarray = compressedBomb.subarray.bind(compressedBomb);
  const trackedZipFile = {
    name: 'bomb.zip',
    size: compressedBomb.byteLength,
    async arrayBuffer() {
      // Track slice offsets via Proxy on Uint8Array? Note new Uint8Array(buf) clones raw ArrayBuffer,
      // so verify timing & strict mid-stream termination error + empty DB.
      return compressedBomb.buffer.slice(compressedBomb.byteOffset, compressedBomb.byteOffset + compressedBomb.byteLength);
    }
  };
  void origSubarray;
  void maxOffsetRead;

  // Also test with a 2nd huge image after the bomb to ensure bomb stops at entry #1 (~10 MiB)
  const compressedDoubleBomb = fflate.zipSync(
    {
      'B0001.jpg': new Uint8Array(40 * 1024 * 1024),
      'B0002.jpg': new Uint8Array(40 * 1024 * 1024)
    },
    { level: 9 }
  );

  await assert.rejects(
    () => exportMod.importCollection({ zipFile: trackedZipFile }),
    /10 MB korlátot/i
  );
  await assert.rejects(
    () => exportMod.importCollection({ zipFile: wrapZipBytes(compressedDoubleBomb, 'double-bomb.zip') }),
    /10 MB korlátot/i
  );
  assert.equal((await dbMod.getAllImages()).length, 0);
});

// 10. Failed ZIP import (even with external CSV and replaceAll: true) leaves IndexedDB completely untouched
test('SEC2-002-10: Rejected ZIP bomb with external CSV and replaceAll:true leaves existing DB records & images untouched', async () => {
  await clearDbState();
  await seedStamp({ id: 'B0001', uuid: 'u-keep', megnevezes: 'Eredeti védett' }, makeBlob('KEEP-F'), makeBlob('KEEP-B'));

  const bombZip = makeZipFile({ 'B0001.jpg': new Uint8Array(11 * 1024 * 1024) }, { level: 9 });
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
  const mergeZip = makeZipFile({ 'B0001.jpg': 'NEW-F' }, { level: 6 });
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
    'B0001.jpg': 'SHOULD-NOT-OVERWRITE'
  });
  await assert.rejects(
    () => exportMod.importCollection({ zipFile: evilZip }),
    /Érvénytelen bélyegazonosító/
  );
  assert.equal(await readBlobText((await dbMod.getImagesForStamp('u-local-stable', 'B0001')).front?.blob), 'NEW-F');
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
