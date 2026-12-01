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
  let readwriteTransactionsOpened = 0;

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
      if (mode === 'readwrite') {
        readwriteTransactionsOpened += 1;
      }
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
      readwriteTransactionsOpened = 0;
    },
    resetTxCounter() {
      readwriteTransactionsOpened = 0;
    },
    getReadwriteTxCount() {
      return readwriteTransactionsOpened;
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

const makeGif89aPayload = (tail = [0x01, 0x00, 0x01, 0x00, 0x00, 0x3b]) =>
  new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, ...tail]);

const makeWebpPayload = (tail = [0x56, 0x50, 0x38, 0x20, 0x04, 0x00, 0x00, 0x00]) =>
  new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, ...tail]);

const makeZipBlob = (entries, level = 6) => {
  const zipped = fflate.zipSync(entries, { level });
  return new Blob([zipped], { type: 'application/zip' });
};

const makeCsvFile = (csvText, name = 'test.csv') => ({
  name,
  size: new TextEncoder().encode(csvText).byteLength,
  async text() {
    return csvText;
  }
});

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
  assert.equal(spawnedNodeWorkers.length, beforeCount + 1, 'Validation must run inside real Worker');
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

// --- WINDOWS & UNIX PATHS (1-10) ---

// 1. Egyszerű "B0001.jpg" import
test('SEC2-006-01: Imports root-level "B0001.jpg" cleanly inside Worker', async () => {
  await clearDbState();
  const img = makeJpegPayload([0xe0, 0x01]);
  const zipBlob = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-1;Egyszerű'),
    'B0001.jpg': img
  });

  const { result } = await importViaWorkerAndTrack({ zipFile: /** @type {any} */ (zipBlob) });
  assert.equal(result.importedCount, 1);
  assert.equal(result.imageCount, 1);
  const pair = await dbMod.getImagesForStamp('u-1', 'B0001');
  assert.deepEqual(new Uint8Array(await pair.front.blob.arrayBuffer()), img);
});

// 2. "folder/B0001.jpg" kompatibilis kezelése
test('SEC2-006-02: Imports Unix subfolder "folder/B0001.jpg" compatibly inside Worker', async () => {
  await clearDbState();
  const img = makeJpegPayload([0xe0, 0x02]);
  const zipBlob = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-2;Unix mappa'),
    'folder/B0001.jpg': img
  });

  const { result } = await importViaWorkerAndTrack({ zipFile: /** @type {any} */ (zipBlob) });
  assert.equal(result.imageCount, 1);
  const pair = await dbMod.getImagesForStamp('u-2', 'B0001');
  assert.deepEqual(new Uint8Array(await pair.front.blob.arrayBuffer()), img);
});

// 3. Windows "folder\\B0001.jpg" kezelése
test('SEC2-006-03: Normalizes Windows backslash path "folder\\\\B0001.jpg" to stamp B0001 without leaking backslashes', async () => {
  await clearDbState();
  const parsed = workerMod.normalizeZipEntryPath('folder\\B0001.jpg');
  assert.equal(parsed.valid, true);
  if (parsed.valid) {
    assert.equal(parsed.normalizedPath, 'folder/B0001.jpg');
    assert.equal(parsed.baseName, 'B0001.jpg');
  }

  const img = makeJpegPayload([0xe0, 0x03]);
  const zipBlob = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-win;Windows útvonal'),
    'folder\\B0001.jpg': img
  });

  const { result } = await importViaWorkerAndTrack({ zipFile: /** @type {any} */ (zipBlob) });
  assert.equal(result.imageCount, 1);
  const pair = await dbMod.getImagesForStamp('u-win', 'B0001');
  assert.deepEqual(new Uint8Array(await pair.front.blob.arrayBuffer()), img);
});

// 4. Többszintű legitim útvonal
test('SEC2-006-04: Handles multi-level legitimate Unix and mixed-separator paths', async () => {
  await clearDbState();
  const front = makeJpegPayload([0xe0, 0x04]);
  const back = makePngPayload([0x04]);
  const zipBlob = makeZipBlob({
    'export/2026/backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-deep;Mély útvonal'),
    'export/2026/kepek/B0001.jpg': front,
    'export\\2026\\kepek\\B0001_h.png': back
  });

  const { result } = await importViaWorkerAndTrack({ zipFile: /** @type {any} */ (zipBlob) });
  assert.equal(result.importedCount, 1);
  assert.equal(result.imageCount, 2);
  const pair = await dbMod.getImagesForStamp('u-deep', 'B0001');
  assert.deepEqual(new Uint8Array(await pair.front.blob.arrayBuffer()), front);
  assert.deepEqual(new Uint8Array(await pair.back.blob.arrayBuffer()), back);
});

// 5. "../B0001.jpg" elutasítása
test('SEC2-006-05: Rejects leading traversal path "../B0001.jpg" in Worker without converting to B0001', async () => {
  await clearDbState();
  const zipBlob = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-5;Teszt'),
    '../B0001.jpg': makeJpegPayload()
  });

  await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zipBlob) }, /tiltott relatív útvonalkomponenst/i);
  assert.equal((await dbMod.getAllImages()).length, 0);
});

// 6. "folder/../B0001.jpg" elutasítása
test('SEC2-006-06: Rejects nested traversal path "folder/../B0001.jpg" and "folder\\\\..\\\\B0001.jpg"', async () => {
  await clearDbState();
  for (const evilPath of ['folder/../B0001.jpg', 'folder\\..\\B0001.jpg', '__MACOSX/../B0001.jpg']) {
    const zipBlob = makeZipBlob({
      [evilPath]: makeJpegPayload()
    });
    await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zipBlob) }, /tiltott relatív útvonalkomponenst/i);
  }
});

// 7. Abszolút "/B0001.jpg" elutasítása
test('SEC2-006-07: Rejects Unix and Windows root-anchored absolute paths ("/B0001.jpg", "\\B0001.jpg")', async () => {
  await clearDbState();
  for (const absPath of ['/B0001.jpg', '\\B0001.jpg']) {
    const zipBlob = makeZipBlob({
      [absPath]: makeJpegPayload()
    });
    await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zipBlob) }, /abszolút útvonalat/i);
  }
});

// 8. Meghajtóbetűs "C:\\B0001.jpg" elutasítása
test('SEC2-006-08: Rejects Windows drive-letter paths ("C:\\\\B0001.jpg", "D:/B0001.jpg")', async () => {
  await clearDbState();
  for (const drivePath of ['C:\\B0001.jpg', 'D:/folder/B0001.jpg', 'folder/C:\\B0001.jpg']) {
    const zipBlob = makeZipBlob({
      [drivePath]: makeJpegPayload()
    });
    await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zipBlob) }, /meghajtóbetűs útvonalat/i);
  }
});

// 9. UNC "\\\\server\\share\\B0001.jpg" elutasítása
test('SEC2-006-09: Rejects UNC network paths ("\\\\\\\\server\\\\share\\\\B0001.jpg", "//server/share/B0001.jpg")', async () => {
  await clearDbState();
  for (const uncPath of ['\\\\server\\share\\B0001.jpg', '//server/share/B0001.jpg']) {
    const zipBlob = makeZipBlob({
      [uncPath]: makeJpegPayload()
    });
    await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zipBlob) }, /UNC hálózati útvonalat/i);
  }
});

// 10. Üres útvonalkomponensek és "." szegmensek kezelése
test('SEC2-006-10: Rejects empty path components ("folder//B0001.jpg", "folder/\\\\B0001.jpg") and "." segments', async () => {
  await clearDbState();
  for (const emptyCompPath of ['folder//B0001.jpg', 'folder/\\B0001.jpg', 'folder\\\\B0001.jpg'.replace('\\\\', '//')]) {
    const zipBlob = makeZipBlob({
      [emptyCompPath]: makeJpegPayload()
    });
    await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zipBlob) }, /üres útvonalkomponenst/i);
  }

  for (const dotPath of ['./B0001.jpg', 'folder/./B0001.jpg']) {
    const zipBlob = makeZipBlob({
      [dotPath]: makeJpegPayload()
    });
    await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zipBlob) }, /tiltott relatív útvonalkomponenst/i);
  }
});

// --- FILENAME & SLOT COLLISIONS (11-19) ---

// 11. Azonos fájlnév két különböző könyvtárban
test('SEC2-006-11: Rejects identical filename across two folders ("folder/B0001.jpg" + "other/B0001.jpg")', async () => {
  await clearDbState();
  const zipBlob = makeZipBlob({
    'folder/B0001.jpg': makeJpegPayload([0xe0, 0x01]),
    'other/B0001.jpg': makeJpegPayload([0xe0, 0x02])
  });

  await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zipBlob) }, /ütközés/i);
});

// 12. Slash és backslash normalizálásból eredő ütközés
test('SEC2-006-12: Rejects collision produced by slash vs backslash normalization ("folder/B0001.jpg" + "folder\\\\B0001.jpg")', async () => {
  await clearDbState();
  const zipBlob = makeZipBlob({
    'folder/B0001.jpg': makeJpegPayload([0xe0, 0x11]),
    'folder\\B0001.jpg': makeJpegPayload([0xe0, 0x22])
  });

  await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zipBlob) }, /Duplikált normalizált fájlnév|ütközés/i);
});

// 13. "B0001.jpg" és "B0001.png" azonos front sloton
test('SEC2-006-13: Rejects "B0001.jpg" and "B0001.png" colliding on the same front slot', async () => {
  await clearDbState();
  const zipBlob = makeZipBlob({
    'B0001.jpg': makeJpegPayload(),
    'B0001.png': makePngPayload()
  });

  await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zipBlob) }, /ütközés.*előoldal/i);
});

// 14. "B0001_h.jpg" és "B0001_h.png" azonos back sloton
test('SEC2-006-14: Rejects "B0001_h.jpg" and "B0001_h.png" (or "_back.webp") colliding on the same back slot', async () => {
  await clearDbState();
  const zip1 = makeZipBlob({
    'B0001_h.jpg': makeJpegPayload(),
    'B0001_h.png': makePngPayload()
  });
  await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zip1) }, /ütközés.*hátoldal/i);

  const zip2 = makeZipBlob({
    'folder/B0001_h.jpg': makeJpegPayload(),
    'other\\B0001_back.webp': makeWebpPayload()
  });
  await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zip2) }, /ütközés.*hátoldal/i);
});

// 15. Front és back kép együttes importja
test('SEC2-006-15: Allows front and back images for the same stamp across nested folders/formats as separate slots', async () => {
  await clearDbState();
  const front = makeJpegPayload([0xe0, 0x15]);
  const back = makePngPayload([0x15]);
  const zipBlob = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-15;Elő és hát'),
    'front/B0001.jpg': front,
    'back\\B0001_h.png': back
  });

  const { result } = await importViaWorkerAndTrack({ zipFile: /** @type {any} */ (zipBlob) });
  assert.equal(result.imageCount, 2);
  const pair = await dbMod.getImagesForStamp('u-15', 'B0001');
  assert.deepEqual(new Uint8Array(await pair.front.blob.arrayBuffer()), front);
  assert.deepEqual(new Uint8Array(await pair.back.blob.arrayBuffer()), back);
});

// 16. Azonos slot többszörös előfordulása eltérő ZIP-entry sorrendben
test('SEC2-006-16: Rejects slot collision deterministically regardless of ZIP entry ordering (A->B and B->A)', async () => {
  await clearDbState();
  const zipOrderAB = makeZipBlob({
    'B0001.jpg': makeJpegPayload([0xe0, 0xaa]),
    'subfolder/B0001.png': makePngPayload([0xbb])
  });
  const zipOrderBA = makeZipBlob({
    'subfolder/B0001.png': makePngPayload([0xbb]),
    'B0001.jpg': makeJpegPayload([0xe0, 0xaa])
  });

  await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zipOrderAB) }, /ütközés/i);
  await expectWorkerImportFailure({ zipFile: /** @type {any} */ (zipOrderBA) }, /ütközés/i);
});

// 17. UUID és display ID alapú párosítás regresszióteszt
test('SEC2-006-17: Preserves UUID-priority and display-ID fallback pairing with normalized subfolder paths', async () => {
  await clearDbState();
  await seedStamp(
    { id: 'B0001', uuid: 'u-local-1', megnevezes: 'Eredeti' },
    new Blob([makeJpegPayload([0xe0, 0x00])], { type: 'image/jpeg' }),
    null
  );

  const incomingFrontByUuid = makePngPayload([0x77]);
  const incomingBackById = makeWebpPayload([0x56, 0x50, 0x38, 0x20, 0x04, 0x00, 0x00, 0x00, 0x88]);

  const csv = 'id;uuid;megnevezes\r\nB0001;u-foreign-1;Frissített';
  const zipBlob = makeZipBlob({
    'imgs/u-foreign-1.png': incomingFrontByUuid,
    'imgs\\B0001_h.webp': incomingBackById
  });

  const { result } = await importViaWorkerAndTrack({
    csvFile: /** @type {any} */ (makeCsvFile(csv)),
    zipFile: /** @type {any} */ (zipBlob)
  });
  assert.equal(result.importedCount, 1);

  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps[0].uuid, 'u-local-1');
  const pair = await dbMod.getImagesForStamp('u-local-1', 'B0001');
  assert.equal(pair.front?.blob.type, 'image/png');
  assert.equal(pair.back?.blob.type, 'image/webp');
  assert.deepEqual(new Uint8Array(await pair.front.blob.arrayBuffer()), incomingFrontByUuid);
  assert.deepEqual(new Uint8Array(await pair.back.blob.arrayBuffer()), incomingBackById);
});

// 18. Ütközés esetén nincs részleges IndexedDB-módosítás
test('SEC2-006-18: Aborts before IndexedDB readwrite transaction on collision (zero partial stamp/image writes)', async () => {
  await clearDbState();
  idbHarness.resetTxCounter();

  const collidingZip = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-1;Első\r\nB0002;u-2;Második'),
    'B0001.jpg': makeJpegPayload([0xe0, 0x01]),
    'folder/B0002.jpg': makeJpegPayload([0xe0, 0x02]),
    'other/B0002.png': makePngPayload([0x03])
  });

  await expectWorkerImportFailure({ zipFile: /** @type {any} */ (collidingZip) }, /ütközés/i);
  assert.equal(idbHarness.getReadwriteTxCount(), 0);
  assert.equal((await dbMod.getAllStamps()).length, 0);
  assert.equal((await dbMod.getAllImages()).length, 0);
});

// 19. "replaceAll" esetén ütközés nem töröl meglévő adatot
test('SEC2-006-19: Preserves existing stamps and images intact when collision occurs with replaceAll:true', async () => {
  await clearDbState();
  const existingFront = makeJpegPayload([0xe0, 0xaa, 0xbb]);
  await seedStamp(
    { id: 'B0001', uuid: 'u-protected', megnevezes: 'Megőrzendő bélyeg' },
    new Blob([existingFront], { type: 'image/jpeg' }),
    null
  );

  idbHarness.resetTxCounter();

  const collidingZip = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0099;u-new;Új'),
    'B0099.jpg': makeJpegPayload([0xe0, 0x11]),
    'B0099.webp': makeWebpPayload()
  });

  await expectWorkerImportFailure(
    { zipFile: /** @type {any} */ (collidingZip), replaceAll: true },
    /ütközés/i
  );

  assert.equal(idbHarness.getReadwriteTxCount(), 0);
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].uuid, 'u-protected');
  const pair = await dbMod.getImagesForStamp('u-protected', 'B0001');
  assert.deepEqual(new Uint8Array(await pair.front.blob.arrayBuffer()), existingFront);
});

// --- macOS METADATA FILES (20-25) ---

// 20. "__MACOSX/" könyvtár kihagyása
test('SEC2-006-20: Skips "__MACOSX/" directory and any entries inside "__MACOSX/" (even valid-named ones)', async () => {
  await clearDbState();
  const validFront = makeJpegPayload([0xe0, 0x20]);
  const zipBlob = makeZipBlob({
    '__MACOSX/': new Uint8Array(0),
    '__MACOSX/B0001.jpg': makeJpegPayload([0xe0, 0xff]), // Must NOT collide with real B0001.jpg or import!
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-mac;macOS teszt'),
    'B0001.jpg': validFront
  });

  const { result, stats } = await importViaWorkerAndTrack({ zipFile: /** @type {any} */ (zipBlob) });
  assert.equal(result.importedCount, 1);
  assert.equal(result.imageCount, 1);
  assert.ok(stats.metadataEntriesSkipped >= 2);
  const pair = await dbMod.getImagesForStamp('u-mac', 'B0001');
  assert.deepEqual(new Uint8Array(await pair.front.blob.arrayBuffer()), validFront);
});

// 21. "__MACOSX/._B0001.jpg" kihagyása
test('SEC2-006-21: Skips "__MACOSX/._B0001.jpg" AppleDouble entry cleanly without magic-byte error or import', async () => {
  await clearDbState();
  const appleDoubleBytes = new Uint8Array([0x00, 0x05, 0x16, 0x07, 0x00, 0x02, 0x00, 0x00, 0x4d, 0x61, 0x63]);
  const validFront = makeJpegPayload([0xe0, 0x21]);

  const zipBlob = makeZipBlob({
    '__MACOSX/._B0001.jpg': appleDoubleBytes,
    '__MACOSX/._backup.csv': appleDoubleBytes,
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-21;AppleDouble OK'),
    'B0001.jpg': validFront
  });

  const { result, stats } = await importViaWorkerAndTrack({ zipFile: /** @type {any} */ (zipBlob) });
  assert.equal(result.importedCount, 1);
  assert.equal(result.imageCount, 1);
  assert.equal(stats.metadataEntriesSkipped, 2);
  assert.equal((await dbMod.getAllImages()).length, 1);
});

// 22. Gyökérszintű "._B0001.jpg" kihagyása
test('SEC2-006-22: Skips root-level and subfolder "._B0001.jpg" AppleDouble entries cleanly', async () => {
  await clearDbState();
  const appleDoubleBytes = new Uint8Array([0x00, 0x05, 0x16, 0x07, 0x00, 0x02, 0x00, 0x00]);
  const validPng = makePngPayload([0x22]);

  const zipBlob = makeZipBlob({
    '._B0001.jpg': appleDoubleBytes,
    'folder\\._B0001_h.png': appleDoubleBytes,
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-22;Root AppleDouble'),
    'B0001.png': validPng
  });

  const { result, stats } = await importViaWorkerAndTrack({ zipFile: /** @type {any} */ (zipBlob) });
  assert.equal(result.imageCount, 1);
  assert.equal(stats.metadataEntriesSkipped, 2);
  const pair = await dbMod.getImagesForStamp('u-22', 'B0001');
  assert.equal(pair.front?.blob.type, 'image/png');
  assert.equal(pair.back, null);
});

// 23. ".DS_Store" kihagyása
test('SEC2-006-23: Skips ".DS_Store", "folder/.DS_Store", and "__MACOSX/.DS_Store" metadata entries', async () => {
  await clearDbState();
  const dsBytes = new TextEncoder().encode('\u0000\u0000\u0000\u0001Bud1');
  const validFront = makeJpegPayload([0xe0, 0x23]);

  const zipBlob = makeZipBlob({
    '.DS_Store': dsBytes,
    'folder/.DS_Store': dsBytes,
    '__MACOSX/.DS_Store': dsBytes,
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-23;DS Store teszt'),
    'B0001.jpg': validFront
  });

  const { result, stats } = await importViaWorkerAndTrack({ zipFile: /** @type {any} */ (zipBlob) });
  assert.equal(result.importedCount, 1);
  assert.equal(result.imageCount, 1);
  assert.equal(stats.metadataEntriesSkipped, 3);
});

// 24. AppleDouble fájl nem kerül az "imageMap"-be
test('SEC2-006-24: Guarantees AppleDouble / macOS metadata entries never enter imageMap (direct Worker runZipExtraction)', async () => {
  const appleDoubleBytes = new Uint8Array([0x00, 0x05, 0x16, 0x07, 0x00, 0x02, 0x00, 0x00]);
  const validFront = makeJpegPayload([0xe0, 0x24]);

  const extracted = await workerMod.runZipExtraction({
    zipFile: makeZipBlob({
      '__MACOSX/': new Uint8Array(0),
      '__MACOSX/._B0001.jpg': appleDoubleBytes,
      '._B0002.png': appleDoubleBytes,
      '.DS_Store': new TextEncoder().encode('Bud1'),
      'B0001.jpg': validFront
    }),
    hasExternalCsv: true
  });

  assert.equal(extracted.images.length, 1);
  assert.equal(extracted.images[0][0], 'B0001');
  assert.equal(extracted.images[0][1].frontBlob.type, 'image/jpeg');
  assert.equal(extracted.images[0][1].backBlob, undefined);

  // Archive containing ONLY metadata must produce an empty imageMap and fail importCollection cleanly
  const metadataOnlyZip = makeZipBlob({
    '__MACOSX/._B0001.jpg': appleDoubleBytes,
    '.DS_Store': new TextEncoder().encode('Bud1')
  });
  await clearDbState();
  await assert.rejects(
    () => exportMod.importCollection({ zipFile: /** @type {any} */ (metadataOnlyZip) }),
    /Nem található feldolgozható bélyegadat vagy kép/
  );
});

// 25. Legitim kép metaadat mellett továbbra is importálható
test('SEC2-006-25: Imports legitimate front/back images and CSV cleanly alongside realistic macOS metadata', async () => {
  await clearDbState();
  const front = makeJpegPayload([0xe0, 0x25]);
  const back = makeGif89aPayload([0x25]);
  const appleDouble = new Uint8Array(4096).fill(0x00);
  appleDouble.set([0x00, 0x05, 0x16, 0x07, 0x00, 0x02], 0);

  const zipBlob = makeZipBlob({
    '__MACOSX/': new Uint8Array(0),
    '__MACOSX/._backup.csv': appleDouble,
    '__MACOSX/._B0001.jpg': appleDouble,
    '__MACOSX/._B0001_h.gif': appleDouble,
    '.DS_Store': new TextEncoder().encode('Bud1-metadata'),
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-25;macOS Export'),
    'B0001.jpg': front,
    'B0001_h.gif': back
  });

  const { result } = await importViaWorkerAndTrack({ zipFile: /** @type {any} */ (zipBlob) });
  assert.equal(result.importedCount, 1);
  assert.equal(result.imageCount, 2);
  const pair = await dbMod.getImagesForStamp('u-25', 'B0001');
  assert.deepEqual(new Uint8Array(await pair.front.blob.arrayBuffer()), front);
  assert.deepEqual(new Uint8Array(await pair.back.blob.arrayBuffer()), back);
});

// --- LIMITS & REGRESSIONS (26-30) ---

// 26. Metaadat-bejegyzések beleszámítanak az entry count limitbe
test('SEC2-006-26: Metadata entries count toward MAX_ENTRY_COUNT (5000) so limit cannot be bypassed', async () => {
  await clearDbState();
  /** @type {Record<string, Uint8Array>} */
  const entries = {
    'B0001.jpg': makeJpegPayload()
  };
  for (let i = 1; i <= exportMod.ZIP_IMPORT_LIMITS.MAX_ENTRY_COUNT; i++) {
    entries[`__MACOSX/._item_${i}.jpg`] = new Uint8Array(0);
  }
  // 1 valid image + 5000 metadata entries = 5001 entries > MAX_ENTRY_COUNT (5000)
  const overLimitZip = makeZipBlob(entries, 0);
  await expectWorkerImportFailure({ zipFile: /** @type {any} */ (overLimitZip) }, /túl sok bejegyzést/i);
});

// 27. Metaadat-bejegyzések beleszámítanak a teljes kibontott méretbe
test('SEC2-006-27: Metadata entries are streamed and counted toward MAX_ENTRY_BYTES and MAX_TOTAL_UNCOMPRESSED_BYTES', async () => {
  await clearDbState();

  // Single oversized metadata entry (> 20 MiB MAX_ENTRY_BYTES)
  const overEntryMeta = new Uint8Array(exportMod.ZIP_IMPORT_LIMITS.MAX_ENTRY_BYTES + 4096);
  const singleMetaBomb = makeZipBlob({
    '__MACOSX/._B0001.jpg': overEntryMeta
  }, 9);
  await expectWorkerImportFailure({ zipFile: /** @type {any} */ (singleMetaBomb) }, /20 MB korlátot/i);

  // Multiple metadata entries <= 20 MiB each whose cumulative uncompressed size exceeds 150 MiB
  const chunk16M = new Uint8Array(16 * 1024 * 1024);
  /** @type {Record<string, Uint8Array>} */
  const manyMeta = {};
  for (let i = 0; i < 10; i++) {
    manyMeta[`__MACOSX/._pad_${i}.bin`] = chunk16M; // 10 * 16 MiB = 160 MiB > 150 MiB
  }
  const totalBombZip = makeZipBlob(manyMeta, 9);
  await expectWorkerImportFailure({ zipFile: /** @type {any} */ (totalBombZip) }, /150 MB összméretet/i);
});

// 28. SEC2-004 magic byte validálás továbbra is működik normalizált útvonalakon
test('SEC2-006-28: SEC2-004 magic byte validation still rejects spoofed images inside normalized subfolders', async () => {
  await clearDbState();
  const spoofedZip = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-bad;Hamis'),
    'folder\\B0001.png': makeJpegPayload() // JPEG bytes disguised as .png inside Windows path
  });

  await expectWorkerImportFailure({ zipFile: /** @type {any} */ (spoofedZip) }, /nem egyezik/i);
  assert.equal((await dbMod.getAllStamps()).length, 0);
  assert.equal((await dbMod.getAllImages()).length, 0);
});

// 29. ZIP export/import JPEG, PNG, GIF és WebP kompatibilitása megmarad
test('SEC2-006-29: Export -> Worker ZIP import round-trip remains intact across JPEG, PNG, GIF89a, and WebP', async () => {
  await clearDbState();
  const jpg = makeJpegPayload([0xe0, 0x29]);
  const png = makePngPayload([0x29]);
  const gif = makeGif89aPayload([0x29]);
  const webp = makeWebpPayload([0x56, 0x50, 0x38, 0x20, 0x04, 0x00, 0x00, 0x00, 0x29]);

  await seedStamp({ id: 'B0001', uuid: 'u-r1', megnevezes: 'JPG+PNG' }, new Blob([jpg], { type: 'image/jpeg' }), new Blob([png], { type: 'image/png' }));
  await seedStamp({ id: 'B0002', uuid: 'u-r2', megnevezes: 'GIF+WebP' }, new Blob([gif], { type: 'image/gif' }), new Blob([webp], { type: 'image/webp' }));

  const csvRes = await exportMod.exportCsvBlob();
  const zipRes = await exportMod.exportImagesZipBlob();
  assert.equal(zipRes.count, 4);

  const csvText = await csvRes.blob.text();
  await clearDbState();
  const { result } = await importViaWorkerAndTrack({
    csvFile: /** @type {any} */ (makeCsvFile(csvText)),
    zipFile: /** @type {any} */ (zipRes.blob),
    replaceAll: true
  });
  assert.equal(result.importedCount, 2);
  assert.equal(result.imageCount, 4);

  const p1 = await dbMod.getImagesForStamp('u-r1', 'B0001');
  const p2 = await dbMod.getImagesForStamp('u-r2', 'B0002');
  assert.deepEqual(new Uint8Array(await p1.front.blob.arrayBuffer()), jpg);
  assert.deepEqual(new Uint8Array(await p1.back.blob.arrayBuffer()), png);
  assert.deepEqual(new Uint8Array(await p2.front.blob.arrayBuffer()), gif);
  assert.deepEqual(new Uint8Array(await p2.back.blob.arrayBuffer()), webp);
});

// 30. Hibás ZIP esetén nincs részleges adatbázis-módosítás
test('SEC2-006-30: Dangerous path after valid entries still aborts before any IndexedDB readwrite transaction', async () => {
  await clearDbState();
  await seedStamp(
    { id: 'B0001', uuid: 'u-keep', megnevezes: 'Létező' },
    new Blob([makeJpegPayload([0xe0, 0xaa])], { type: 'image/jpeg' }),
    null
  );
  idbHarness.resetTxCounter();

  const badZip = makeZipBlob({
    'backup.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0002;u-2;Új'),
    'B0002.jpg': makeJpegPayload([0xe0, 0xbb]),
    '../escape.jpg': makeJpegPayload([0xe0, 0xcc])
  });

  await expectWorkerImportFailure(
    { zipFile: /** @type {any} */ (badZip), replaceAll: true },
    /tiltott relatív útvonalkomponenst/i
  );
  assert.equal(idbHarness.getReadwriteTxCount(), 0);
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].id, 'B0001');
});

function patchZipEntryDeclaredSizes(zipBytes, newUncompressedSize) {
  const out = new Uint8Array(zipBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (let i = 0; i <= out.length - 30; i++) {
    const sig = view.getUint32(i, true);
    if (sig === 0x04034b50) {
      view.setUint32(i + 22, newUncompressedSize >>> 0, true);
    } else if (sig === 0x02014b50 && i <= out.length - 46) {
      view.setUint32(i + 24, newUncompressedSize >>> 0, true);
    }
  }
  return out;
}

// --- DIRECTORY ENTRY STREAMING & SIZE CHECKS (31-35) ---

// 31. Üres könyvtárbejegyzések elfogadása (stored és deflated is)
test('SEC2-006-31: Accepts empty directory entries ("/", "\\", stored and deflated) without reserving slots or adding to imageMap', async () => {
  await clearDbState();
  const validFront = makeJpegPayload([0xe0, 0x31]);
  const zipped = fflate.zipSync({
    'empty_stored/': [new Uint8Array(0), { level: 0 }],
    'empty_deflated/': [new Uint8Array(0), { level: 6 }],
    'win_dir\\sub\\': [new Uint8Array(0), { level: 0 }],
    'B0001.jpg/': [new Uint8Array(0), { level: 0 }], // Directory named like image must NOT reserve B0001:front
    'backup.csv': [new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-dir;Üres mappák OK'), { level: 6 }],
    'empty_deflated/B0001.jpg': [validFront, { level: 6 }]
  });

  const direct = await workerMod.runZipExtraction({
    zipFile: new Blob([zipped], { type: 'application/zip' }),
    hasExternalCsv: false
  });
  assert.equal(direct.images.length, 1);
  assert.equal(direct.images[0][0], 'B0001');
  assert.equal(direct.stats.entriesCompleted, 6);

  const { result } = await importViaWorkerAndTrack({
    zipFile: /** @type {any} */ (new Blob([zipped], { type: 'application/zip' }))
  });
  assert.equal(result.importedCount, 1);
  assert.equal(result.imageCount, 1);
  const pair = await dbMod.getImagesForStamp('u-dir', 'B0001');
  assert.deepEqual(new Uint8Array(await pair.front.blob.arrayBuffer()), validFront);
});

// 32. Nem üres könyvtárbejegyzés biztonságos elutasítása (akár 0-ra hamisított deklarált mérettel is)
test('SEC2-006-32: Rejects non-empty directory entries via actual streamed bytes even when declared size is spoofed to 0', async () => {
  await clearDbState();
  await seedStamp(
    { id: 'B0001', uuid: 'u-keep-32', megnevezes: 'Védett 32' },
    new Blob([makeJpegPayload([0xe0, 0x32])], { type: 'image/jpeg' }),
    null
  );

  for (const dirName of ['folder/', 'win_folder\\', '__MACOSX/', 'B0001.jpg/']) {
    idbHarness.resetTxCounter();
    const rawZip = fflate.zipSync(
      {
        [dirName]: new TextEncoder().encode('hidden-payload-inside-directory')
      },
      { level: 6 }
    );
    const spoofedHeaderZip = patchZipEntryDeclaredSizes(rawZip, 0);
    await expectWorkerImportFailure(
      { zipFile: /** @type {any} */ (new Blob([spoofedHeaderZip], { type: 'application/zip' })), replaceAll: true },
      /könyvtárbejegyzés.*nem üres adatot tartalmaz/i
    );
    assert.equal(idbHarness.getReadwriteTxCount(), 0);
  }

  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].uuid, 'u-keep-32');
});

// 33. Könyvtárbejegyzés tartalma nem kerül az imageMap-be és nem kerül az IndexedDB-be
test('SEC2-006-33: Directory entry payload never enters imageMap or IndexedDB', async () => {
  await clearDbState();
  idbHarness.resetTxCounter();

  // Archive containing ONLY empty directory entries produces an empty imageMap & zero DB transactions
  const dirsOnlyZip = makeZipBlob({
    'images/': new Uint8Array(0),
    'B0001.jpg/': new Uint8Array(0),
    'nested\\sub\\': new Uint8Array(0)
  });
  const direct = await workerMod.runZipExtraction({ zipFile: dirsOnlyZip, hasExternalCsv: true });
  assert.equal(direct.images.length, 0);
  assert.equal(direct.csvFromZip, '');

  await expectWorkerImportFailure(
    {
      zipFile: /** @type {any} */ (
        makeZipBlob({
          'B0001.jpg/': makeJpegPayload([0xe0, 0x33]) // Real JPEG header hidden in directory entry
        })
      )
    },
    /könyvtárbejegyzés.*nem üres/i
  );
  assert.equal(idbHarness.getReadwriteTxCount(), 0);
  assert.equal((await dbMod.getAllStamps()).length, 0);
  assert.equal((await dbMod.getAllImages()).length, 0);
});

// 34. Túlméretes könyvtárbejegyzés (25 MiB) nem kerülheti meg a 20 MiB-os bejegyzéskorlátot
test('SEC2-006-34: Oversized 25 MiB directory bomb (even with declared size spoofed to 0) aborts early in file.ondata', async () => {
  await clearDbState();
  idbHarness.resetTxCounter();

  const bombDirPayload = new Uint8Array(25 * 1024 * 1024);
  const rawBomb = fflate.zipSync(
    {
      'bomb_dir/': bombDirPayload,
      'B0001.jpg': makeJpegPayload([0xe0, 0x34])
    },
    { level: 9 }
  );
  const spoofedBomb = patchZipEntryDeclaredSizes(rawBomb, 0);

  const { stats } = await expectWorkerImportFailure(
    { zipFile: /** @type {any} */ (new Blob([spoofedBomb], { type: 'application/zip' })) },
    /könyvtárbejegyzés.*(nem üres|20 MB korlátot)/i
  );

  assert.equal(idbHarness.getReadwriteTxCount(), 0);
  assert.equal(stats.entriesSeen, 1); // Aborted during bomb_dir/ before B0001.jpg was even reached
  assert.equal(stats.entriesCompleted, 0);
  assert.ok(stats.decoderTerminations >= 1);
  assert.ok(stats.uncompressedBytesObserved < 10 * 1024 * 1024); // Stopped on first chunk far below 25 MiB!
  assert.equal((await dbMod.getAllImages()).length, 0);
});

// 35. Könyvtárbejegyzések nem kerülhetik meg a 150 MiB-os teljes kibontott méretkorlátot
test('SEC2-006-35: Directory entries cannot bypass the 150 MiB total uncompressed size limit', async () => {
  await clearDbState();
  idbHarness.resetTxCounter();

  // Case A: 10 x 16 MiB directory entries (160 MiB) stopped immediately on entry #1
  const dirChunk16M = new Uint8Array(16 * 1024 * 1024);
  /** @type {Record<string, Uint8Array>} */
  const multiBombDirs = {};
  for (let i = 0; i < 10; i++) {
    multiBombDirs[`dir_bomb_${i}/`] = dirChunk16M;
  }
  const zipDirsBomb = makeZipBlob(multiBombDirs, 9);
  const { stats: statsA } = await expectWorkerImportFailure(
    { zipFile: /** @type {any} */ (zipDirsBomb) },
    /könyvtárbejegyzés.*(nem üres|20 MB korlátot|150 MB összméretet)/i
  );
  assert.equal(statsA.entriesSeen, 1);
  assert.ok(statsA.uncompressedBytesObserved < 10 * 1024 * 1024);

  // Case B: 15 valid 9.9 MiB images (148.5 MiB) + 10 MiB directory entry cannot bypass 150 MiB cumulative limit
  const img99 = new Uint8Array(Math.floor(9.9 * 1024 * 1024));
  img99.set(makeJpegPayload([0xe0, 0x35]), 0);
  /** @type {Record<string, Uint8Array>} */
  const entriesB = {};
  for (let i = 1; i <= 15; i++) {
    entriesB[`B${String(i).padStart(4, '0')}.jpg`] = img99;
  }
  entriesB['overflow_dir/'] = new Uint8Array(10 * 1024 * 1024);
  const zipOverflowDir = makeZipBlob(entriesB, 9);

  const { stats: statsB } = await expectWorkerImportFailure(
    { zipFile: /** @type {any} */ (zipOverflowDir) },
    /150 MB összméretet|könyvtárbejegyzés.*nem üres/i
  );
  assert.equal(statsB.entriesCompleted, 15);
  assert.equal(statsB.entriesSeen, 16);
  assert.ok(statsB.decoderTerminations >= 1);
  assert.ok(statsB.uncompressedBytesProcessed <= exportMod.ZIP_IMPORT_LIMITS.MAX_TOTAL_UNCOMPRESSED_BYTES);
  assert.equal(idbHarness.getReadwriteTxCount(), 0);
  assert.equal((await dbMod.getAllImages()).length, 0);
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

console.log(`\nSummary: ${passed}/${tests.length} SEC2-006 ZIP path & collision tests passed.`);
if (passed !== tests.length) {
  process.exit(1);
}
