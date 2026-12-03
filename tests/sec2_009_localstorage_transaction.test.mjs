import assert from 'node:assert/strict';
import { installNodeWebWorker } from './helpers/node-web-worker.mjs';

function createIdbHarness() {
  const databases = new Map();
  let failOnImagePutAt = 0;
  let imagePutCounter = 0;
  let abortOnNextReadWriteOp = false;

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
        if (store) {
          store.records = recSnap;
        }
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
          if (rec && rec[this.indexDef.keyPath] === key) {
            return { ...rec };
          }
        }
        return undefined;
      });
    }

    getAll(key) {
      return this.tx._enqueue(() => {
        const out = [];
        for (const rec of this.store.records.values()) {
          if (rec && rec[this.indexDef.keyPath] === key) {
            out.push({ ...rec });
          }
        }
        return out;
      });
    }

    getAllKeys(key) {
      return this.tx._enqueue(() => {
        const out = [];
        for (const [pk, rec] of this.store.records.entries()) {
          if (rec && rec[this.indexDef.keyPath] === key) {
            out.push(pk);
          }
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
        if (this.tx.mode === 'readwrite' && abortOnNextReadWriteOp) {
          abortOnNextReadWriteOp = false;
          this.tx.error = new DOMException('Transaction aborted by browser', 'AbortError');
          this.tx.abort();
          return undefined;
        }
        if (this.store.name === 'images' && failOnImagePutAt > 0) {
          imagePutCounter += 1;
          if (imagePutCounter >= failOnImagePutAt) {
            throw new DOMException('Injected IndexedDB write error', 'UnknownError');
          }
        }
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
        if (this.tx.mode === 'readwrite' && abortOnNextReadWriteOp) {
          abortOnNextReadWriteOp = false;
          this.tx.error = new DOMException('Transaction aborted during delete', 'AbortError');
          this.tx.abort();
          return undefined;
        }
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
      if (this._snapshot) {
        this.db.restore(this._snapshot);
      }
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
          if (this.aborted || this.finished) {
            return;
          }
          if (typeof req.onsuccess === 'function') {
            req.onsuccess({ target: req });
          }
        } catch (err) {
          req.error = err;
          this.error = err;
          if (typeof req.onerror === 'function') {
            req.onerror({ target: req });
          }
          if (!this.aborted) {
            this.aborted = true;
            this.finished = true;
            if (this._snapshot) {
              this.db.restore(this._snapshot);
            }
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
          if (typeof req.onsuccess === 'function') {
            req.onsuccess({ target: req });
          }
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
      failOnImagePutAt = 0;
      imagePutCounter = 0;
      abortOnNextReadWriteOp = false;
    },
    setFailOnImagePutAt(n) {
      failOnImagePutAt = n;
      imagePutCounter = 0;
    },
    setAbortOnNextReadWriteOp(flag) {
      abortOnNextReadWriteOp = Boolean(flag);
    }
  };
}

function createFaultyStorageController() {
  const map = new Map();
  let setError = null;
  let getError = null;
  let getterError = null;

  const storageObj = {
    getItem(k) {
      if (getError) throw getError;
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      if (setError) throw setError;
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    clear() {
      map.clear();
    }
  };

  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    enumerable: true,
    get() {
      if (getterError) throw getterError;
      return storageObj;
    }
  });

  return {
    storageObj,
    setSetError(err) {
      setError = err;
    },
    setGetError(err) {
      getError = err;
    },
    setGetterError(err) {
      getterError = err;
    },
    clearAllFaults() {
      setError = null;
      getError = null;
      getterError = null;
    },
    clearData() {
      map.clear();
    },
    rawGet(k) {
      return map.has(k) ? map.get(k) : null;
    },
    rawSet(k, v) {
      map.set(k, String(v));
    }
  };
}

const idbHarness = createIdbHarness();
const storageCtrl = createFaultyStorageController();
globalThis.indexedDB = idbHarness.indexedDB;
installNodeWebWorker();

// Minimal DOM download stubs for exportCollection()
if (typeof globalThis.URL.createObjectURL !== 'function') {
  globalThis.URL.createObjectURL = () => 'blob:mock-url';
}
if (typeof globalThis.URL.revokeObjectURL !== 'function') {
  globalThis.URL.revokeObjectURL = () => {};
}
globalThis.document = {
  body: {
    appendChild() {},
    removeChild() {}
  },
  createElement() {
    return {
      href: '',
      download: '',
      style: {},
      click() {}
    };
  }
};

// Track uncaught exceptions and unhandled rejections across all async tests
const uncaughtErrors = [];
const unhandledRejections = [];
const onUncaught = (err) => uncaughtErrors.push(err);
const onUnhandled = (reason) => unhandledRejections.push(reason);
process.on('uncaughtException', onUncaught);
process.on('unhandledRejection', onUnhandled);

// Spy console.warn to verify zero sensitive data leakage and safe handling if console throws
const originalWarn = console.warn;
const warnLogs = [];
let throwInConsoleWarn = false;
console.warn = (...args) => {
  if (throwInConsoleWarn) {
    throw new Error('Restricted console.warn');
  }
  warnLogs.push(args.map((a) => String(a)).join(' '));
};

const dbMod = await import('../db.js');
const exportMod = await import('../export.js');

const JPEG_MAGIC = [0xff, 0xd8, 0xff, 0xe0];
const makeJpegBlob = (label) => {
  const payload = new TextEncoder().encode(String(label));
  const bytes = new Uint8Array(JPEG_MAGIC.length + payload.length);
  bytes.set(JPEG_MAGIC, 0);
  bytes.set(payload, JPEG_MAGIC.length);
  return new Blob([bytes], { type: 'image/jpeg' });
};

const makeCsvFile = (text, name = 'import.csv') => {
  const bytes = new TextEncoder().encode(text);
  return {
    name,
    size: bytes.byteLength,
    async text() {
      return text;
    }
  };
};

async function resetEnvironment() {
  await dbMod.openDB();
  idbHarness.resetAll();
  storageCtrl.clearAllFaults();
  storageCtrl.clearData();
  dbMod.resetStorageDiagnosticsForTests();
  warnLogs.length = 0;
  throwInConsoleWarn = false;
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// 1. Normál localStorage.setItem() működésnél a mentés sikeres és a metaadat frissül
test('1. Normal localStorage save succeeds, updates metadata, and persists stamp + image in IndexedDB', async () => {
  await resetEnvironment();
  const frontBlob = makeJpegBlob('normal-front');
  const saved = await dbMod.saveStampWithImages(
    { megnevezes: 'Normál Bélyeg', ev: '1950', becsultErtek: 2500 },
    { frontAction: 'set', frontBlob }
  );

  assert.equal(saved.id, 'B0001');
  const meta = dbMod.getMeta();
  assert.equal(meta.maxSeq, 1);
  assert.equal(meta.hasChangesSinceExport, true);
  assert.ok(storageCtrl.rawGet('belyegtar_meta_v1'));

  const stored = await dbMod.getStampById('B0001');
  assert.equal(stored?.megnevezes, 'Normál Bélyeg');
  const imgs = await dbMod.getImagesForStamp(saved.uuid, saved.id);
  assert.ok(imgs.front?.blob);
  assert.equal(dbMod.getStorageDiagnostics().hasError, false);
});

// 2. QuotaExceededError esetén a saveStampWithImages() Promise tisztán teljesül
test('2. QuotaExceededError (DOMException and legacy code 22) does not fail or hang saveStampWithImages()', async () => {
  await resetEnvironment();
  storageCtrl.setSetError(new DOMException('Storage quota exceeded', 'QuotaExceededError'));

  const saved1 = await dbMod.saveStampWithImages(
    { megnevezes: 'Kvóta Teszt 1', megjegyzes: 'Szupertitkos Megjegyzés 123' },
    { frontAction: 'set', frontBlob: makeJpegBlob('quota-front-1') }
  );
  assert.equal(saved1.id, 'B0001');

  storageCtrl.setSetError({ name: 'QuotaExceededError', code: 22, message: 'QUOTA_EXCEEDED_ERR' });
  const saved2 = await dbMod.saveStampWithImages({ megnevezes: 'Kvóta Teszt 2' });
  assert.equal(saved2.id, 'B0002');

  const diag = dbMod.getStorageDiagnostics();
  assert.equal(diag.metaWriteFailed, true);
  assert.equal(diag.lastMetaError?.errorName, 'QuotaExceededError');
});

// 3. SecurityError és dobó localStorage getter esetén a saveStampWithImages() Promise tisztán teljesül
test('3. SecurityError on setItem and throwing localStorage getter resolve saveStampWithImages() cleanly', async () => {
  await resetEnvironment();
  storageCtrl.setSetError(new DOMException('Access denied for localStorage', 'SecurityError'));

  const saved1 = await dbMod.saveStampWithImages({ megnevezes: 'Security Teszt 1' });
  assert.equal(saved1.id, 'B0001');
  assert.equal(dbMod.getStorageDiagnostics().lastMetaError?.errorName, 'SecurityError');

  storageCtrl.clearAllFaults();
  storageCtrl.setGetterError(new DOMException('localStorage getter blocked', 'SecurityError'));

  const saved2 = await dbMod.saveStampWithImages({ megnevezes: 'Blocked Getter Teszt 2' });
  assert.equal(saved2.id, 'B0002');
  assert.equal(dbMod.getStorageDiagnostics().lastMetaError?.errorName, 'SecurityError');
});

// 4. A mentett rekord és kép ténylegesen bent van az IndexedDB-ben localStorage hiba után is
test('4. Saved stamp record and image Blob are genuinely persisted in IndexedDB when localStorage throws', async () => {
  await resetEnvironment();
  storageCtrl.setSetError(new DOMException('Quota exceeded', 'QuotaExceededError'));

  const saved = await dbMod.saveStampWithImages(
    { megnevezes: 'IDB Perzisztencia Teszt', katalogusszam: 'HU-999' },
    { frontAction: 'set', frontBlob: makeJpegBlob('persisted-front'), backAction: 'set', backBlob: makeJpegBlob('persisted-back') }
  );

  const all = await dbMod.getAllStamps();
  assert.equal(all.length, 1);
  assert.equal(all[0].id, saved.id);
  assert.equal(all[0].katalogusszam, 'HU-999');

  const imgs = await dbMod.getImagesForStamp(saved.uuid, saved.id);
  assert.ok(imgs.front?.blob);
  assert.ok(imgs.back?.blob);
  const frontBytes = new Uint8Array(await imgs.front.blob.arrayBuffer());
  assert.ok(new TextDecoder().decode(frontBytes.subarray(4)) === 'persisted-front');
});

// 5. deleteStampWithImages() tisztán teljesül, ha localStorage kivételt dob, és a rekord valóban törlődik
test('5. deleteStampWithImages() resolves cleanly on localStorage failure and actually deletes record + images from IndexedDB', async () => {
  await resetEnvironment();
  const saved = await dbMod.saveStampWithImages(
    { megnevezes: 'Törlendő Tétel' },
    { frontAction: 'set', frontBlob: makeJpegBlob('delete-me') }
  );
  assert.equal((await dbMod.getAllStamps()).length, 1);

  storageCtrl.setSetError(new DOMException('Security denied', 'SecurityError'));
  await dbMod.deleteStampWithImages(saved.id, saved.uuid);

  assert.equal(await dbMod.getStampById(saved.id), null);
  assert.equal((await dbMod.getAllStamps()).length, 0);
  assert.equal((await dbMod.getAllImages()).length, 0);
  assert.equal(dbMod.getStorageDiagnostics().metaWriteFailed, true);
});

// 6. importBatchInTransaction() és importCollection() tisztán teljesülnek, ha localStorage kivételt dob
test('6. importBatchInTransaction() and CSV importCollection() resolve on localStorage failure and persist items + images', async () => {
  await resetEnvironment();
  storageCtrl.setSetError(new DOMException('QuotaExceededError', 'QuotaExceededError'));

  const batchResult = await dbMod.importBatchInTransaction([
    {
      record: { megnevezes: 'Batch Import 1', ev: '1960' },
      frontBlob: makeJpegBlob('batch-img-1')
    }
  ]);
  assert.equal(batchResult.importedCount, 1);
  assert.equal(batchResult.imageCount, 1);

  const csvText = [
    'id,év,megnevezés,sorozatNeve,típus,állapot,db',
    ',1975,CSV Import Tétel,Teszt Sorozat,egyedi,postatiszta,2'
  ].join('\n');
  const csvResult = await exportMod.importCollection({
    csvFile: makeCsvFile(csvText),
    zipFile: null,
    replaceAll: false
  });
  assert.equal(csvResult.importedCount, 1);

  const all = await dbMod.getAllStamps();
  assert.equal(all.length, 2);
  assert.deepEqual(
    all.map((s) => s.id).sort(),
    ['B0001', 'B0002']
  );
});

// 7. replaceAll: true import sikeresen lefut és lecseréli az IDB tartalmát localStorage hiba esetén is
test('7. replaceAll: true import succeeds atomically and updates session meta even when localStorage throws', async () => {
  await resetEnvironment();
  await dbMod.saveStampWithImages({ megnevezes: 'Régi B0001' });
  await dbMod.saveStampWithImages({ megnevezes: 'Régi B0002' });
  await dbMod.saveStampWithImages({ megnevezes: 'Régi B0003' });
  dbMod.recordExportSuccess();

  const beforeMeta = JSON.parse(storageCtrl.rawGet('belyegtar_meta_v1'));
  assert.equal(beforeMeta.maxSeq, 3);
  assert.equal(beforeMeta.hasChangesSinceExport, false);

  storageCtrl.setSetError(new DOMException('Quota exceeded', 'QuotaExceededError'));

  const res = await dbMod.importBatchInTransaction(
    [
      { record: { id: 'B0001', megnevezes: 'Új Csere Bélyeg' }, frontBlob: makeJpegBlob('replaced-img') }
    ],
    { replaceAll: true }
  );
  assert.equal(res.importedCount, 1);

  const all = await dbMod.getAllStamps();
  assert.equal(all.length, 1);
  assert.equal(all[0].megnevezes, 'Új Csere Bélyeg');

  // Monotonic watermark (SEC2-010) keeps maxSeq >= 3 even on replaceAll, while sessionMeta must NOT read stale hasChangesSinceExport=false from localStorage
  const sessionMeta = dbMod.getMeta();
  assert.equal(sessionMeta.maxSeq, 3);
  assert.equal(sessionMeta.hasChangesSinceExport, true);
  assert.equal(await dbMod.previewNextId(), 'B0004');
});

// 8. Valódi IndexedDB tx.abort() továbbra is elutasítja a Promise-t és visszagörgeti az adatbázist
test('8. Real IndexedDB tx.abort() still rejects the Promise and rolls back database mutations', async () => {
  await resetEnvironment();
  const initial = await dbMod.saveStampWithImages({ megnevezes: 'Alap Rekord' });

  // Case A: Forced browser tx.abort() during saveStampWithImages
  idbHarness.setAbortOnNextReadWriteOp(true);
  await assert.rejects(
    dbMod.saveStampWithImages({ megnevezes: 'Megszakított Rekord' }),
    /megszakadt|AbortError/i
  );

  let all = await dbMod.getAllStamps();
  assert.equal(all.length, 1);
  assert.equal(all[0].id, initial.id);

  // Case B: Logical transaction abort via conflicting id + uuid in importBatchInTransaction
  const second = await dbMod.saveStampWithImages({ megnevezes: 'Második Rekord' });
  await assert.rejects(
    dbMod.importBatchInTransaction([
      { record: { id: initial.id, uuid: second.uuid, megnevezes: 'Ütköző' } }
    ]),
    /Ütköző rekordazonosítók/
  );
  all = await dbMod.getAllStamps();
  assert.equal(all.length, 2);
});

// 9. Valódi IndexedDB request hiba továbbra is elutasítja a Promise-t
test('9. Real IndexedDB request error (tx.onerror) still rejects the Promise and rolls back', async () => {
  await resetEnvironment();
  await dbMod.saveStampWithImages({ megnevezes: 'Stabil Tétel' });

  idbHarness.setFailOnImagePutAt(1);
  await assert.rejects(
    dbMod.saveStampWithImages(
      { megnevezes: 'Hibás Képmentés' },
      { frontAction: 'set', frontBlob: makeJpegBlob('will-fail') }
    ),
    /Injected IndexedDB write error|Sikertelen mentés/
  );

  const all = await dbMod.getAllStamps();
  assert.equal(all.length, 1);
  assert.equal(all[0].megnevezes, 'Stabil Tétel');
});

// 10. Sem uncaughtException, sem unhandledRejection nem keletkezik localStorage hiba közben
test('10. Zero uncaughtException or unhandledRejection events occur during localStorage or console.warn failures', async () => {
  await resetEnvironment();
  const baseUncaught = uncaughtErrors.length;
  const baseUnhandled = unhandledRejections.length;

  storageCtrl.setSetError(new DOMException('QuotaExceededError', 'QuotaExceededError'));
  throwInConsoleWarn = true;

  await dbMod.saveStampWithImages({ megnevezes: 'Async Biztonság 1' });
  await dbMod.importBatchInTransaction([{ record: { megnevezes: 'Async Biztonság 2' } }]);
  await dbMod.deleteStampWithImages('B0001');
  dbMod.recordExportSuccess();
  dbMod.saveSettings({ reminderDays: 14 });

  // Wait extra microtask/macrotask ticks to catch delayed uncaught/unhandled events
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(uncaughtErrors.length, baseUncaught, 'Expected zero uncaughtException');
  assert.equal(unhandledRejections.length, baseUnhandled, 'Expected zero unhandledRejection');
});

// 11. Sikertelen localStorage művelet után a következő mentések, törlések, importok tovább működnek és helyreállnak
test('11. Subsequent saves, deletes, and imports continue working after storage error and recover when storage becomes writable again', async () => {
  await resetEnvironment();
  storageCtrl.setSetError(new DOMException('Quota exceeded', 'QuotaExceededError'));

  const s1 = await dbMod.saveStampWithImages({ megnevezes: 'Hiba Alatt 1' });
  const s2 = await dbMod.saveStampWithImages({ megnevezes: 'Hiba Alatt 2' });
  await dbMod.deleteStampWithImages(s1.id, s1.uuid);
  await dbMod.importBatchInTransaction([{ record: { megnevezes: 'Hiba Alatt Import' } }]);

  assert.equal(dbMod.getStorageDiagnostics().metaWriteFailed, true);

  // Storage becomes writable again
  storageCtrl.clearAllFaults();
  const s4 = await dbMod.saveStampWithImages({ megnevezes: 'Helyreállt Mentés' });
  assert.equal(s4.id, 'B0004');
  assert.equal(dbMod.getStorageDiagnostics().metaWriteFailed, false);

  const persistedMeta = JSON.parse(storageCtrl.rawGet('belyegtar_meta_v1'));
  assert.equal(persistedMeta.maxSeq, 4);
  const ids = (await dbMod.getAllStamps()).map((s) => s.id).sort();
  assert.deepEqual(ids, [s2.id, 'B0003', 'B0004']);
});

// 12. maxSeq és következő azonosító kiosztása konzisztens marad törlés és szimulált újratöltés után is
test('12. maxSeq and next ID assignment avoid collisions both in-session after deletion and after simulated reload with blocked/empty localStorage', async () => {
  await resetEnvironment();
  storageCtrl.setSetError(new DOMException('QuotaExceededError', 'QuotaExceededError'));

  const s1 = await dbMod.saveStampWithImages({ megnevezes: 'Első' });
  const s2 = await dbMod.saveStampWithImages({ megnevezes: 'Második' });
  assert.equal(s1.id, 'B0001');
  assert.equal(s2.id, 'B0002');

  // Delete highest ID while localStorage fails -> in-session maxSeq must still remain 2
  await dbMod.deleteStampWithImages(s2.id, s2.uuid);
  assert.equal(await dbMod.previewNextId(), 'B0003');
  const s3 = await dbMod.saveStampWithImages({ megnevezes: 'Harmadik' });
  assert.equal(s3.id, 'B0003');

  // Simulate full browser page reload: clear in-memory caches and keep localStorage unreadable/empty
  dbMod.resetStorageDiagnosticsForTests();
  storageCtrl.clearData();
  storageCtrl.setGetError(new DOMException('SecurityError on reload', 'SecurityError'));

  // IndexedDB holds B0001 and B0003 -> next ID must be reconstructed as B0004
  assert.equal(await dbMod.previewNextId(), 'B0004');
  const s4 = await dbMod.saveStampWithImages({ megnevezes: 'Újratöltés Után' });
  assert.equal(s4.id, 'B0004');
});

// 13. Backup reminder és exportállapot nem mutat hamis sikert vagy hamis hibát + zero sensitive data leak in logs
test('13. Backup reminder and export status never report false success/failure on storage errors, and diagnostic warnings leak no PII', async () => {
  await resetEnvironment();

  // Baseline export succeeds and sets stale "naprakész" record in localStorage
  await dbMod.saveStampWithImages({ megnevezes: 'Kezdeti Bélyeg' });
  const okExport = dbMod.recordExportSuccess();
  assert.equal(okExport.ok, true);
  assert.equal(dbMod.getMeta().hasChangesSinceExport, false);

  // Now localStorage starts throwing QuotaExceededError, and user adds a sensitive stamp
  storageCtrl.setSetError(new DOMException('QuotaExceededError', 'QuotaExceededError'));
  await dbMod.saveStampWithImages({
    megnevezes: 'SzigorúanTitkosBélyegNeve',
    megjegyzes: 'TitkosMegjegyzes987',
    becsultErtek: 999999
  });

  // Must NOT falsely say hasChangesSinceExport === false ("naprakész")!
  const afterModifyMeta = dbMod.getMeta();
  assert.equal(afterModifyMeta.hasChangesSinceExport, true);

  // If reminderDays threshold passed (simulate older firstChangeSinceExportAt / export), reminder shows accurately
  storageCtrl.clearAllFaults();
  const pastTs = Date.now() - 10 * 24 * 60 * 60 * 1000;
  storageCtrl.rawSet(
    'belyegtar_meta_v1',
    JSON.stringify({
      maxSeq: 2,
      lastExportAt: pastTs,
      lastModifiedAt: pastTs,
      firstChangeSinceExportAt: pastTs,
      hasChangesSinceExport: true
    })
  );
  dbMod.resetStorageDiagnosticsForTests();
  assert.equal(dbMod.shouldShowBackupReminder(2), true);

  // Export runs while localStorage throws -> exportCollection() must succeed cleanly and session meta must clear reminder
  storageCtrl.setSetError(new DOMException('QuotaExceededError', 'QuotaExceededError'));
  const exportRes = await exportMod.exportCollection({ includeCsv: true, includeZip: false });
  assert.equal(exportRes.csvCount, 2);
  assert.equal(dbMod.getMeta().hasChangesSinceExport, false);
  assert.ok(dbMod.getMeta().lastExportAt);
  assert.equal(dbMod.shouldShowBackupReminder(2), false);

  // Verify zero sensitive stamp data in captured console.warn diagnostics
  assert.ok(warnLogs.length > 0);
  const joinedLogs = warnLogs.join('\n');
  assert.ok(!joinedLogs.includes('SzigorúanTitkosBélyegNeve'));
  assert.ok(!joinedLogs.includes('TitkosMegjegyzes987'));
  assert.ok(!joinedLogs.includes('999999'));
  assert.match(joinedLogs, /QuotaExceededError/);
});

// 14. saveSettings() és recordExportSuccess() normál és hibás esetben is tisztán működik
test('14. saveSettings() and recordExportSuccess() handle both normal and failing localStorage cleanly without throwing', async () => {
  await resetEnvironment();

  // Normal path
  const normalSettings = dbMod.saveSettings({ types: ['egyedi', 'blokk'], reminderDays: 14 });
  assert.deepEqual(normalSettings.types, ['egyedi', 'blokk']);
  assert.equal(normalSettings.reminderDays, 14);
  assert.equal(dbMod.getSettings().reminderDays, 14);

  // Failing localStorage path (SecurityError)
  storageCtrl.setSetError(new DOMException('Blocked', 'SecurityError'));
  const fallbackSettings = dbMod.saveSettings({
    types: ['egyedi', 'kisív', 'légi'],
    conditions: ['postatiszta'],
    reminderDays: 30
  });
  assert.equal(fallbackSettings.reminderDays, 30);
  assert.deepEqual(dbMod.getSettings().types, ['egyedi', 'kisív', 'légi']);
  assert.equal(dbMod.getSettings().reminderDays, 30);
  assert.equal(dbMod.getStorageDiagnostics().settingsWriteFailed, true);
  assert.equal(dbMod.getStorageDiagnostics().lastSettingsError?.errorName, 'SecurityError');

  const exportRes = dbMod.recordExportSuccess();
  assert.equal(exportRes.ok, false);
  assert.equal(exportRes.errorName, 'SecurityError');
  assert.equal(exportRes.meta.hasChangesSinceExport, false);
  assert.ok(exportRes.meta.lastExportAt);
});

let failed = 0;
try {
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`PASS: ${name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL: ${name}`);
      console.error(err);
    }
  }
} finally {
  console.warn = originalWarn;
  process.off('uncaughtException', onUncaught);
  process.off('unhandledRejection', onUnhandled);
}

console.log(`\nSEC2-009 Results: ${tests.length - failed} passed, ${failed} failed (total ${tests.length})`);
if (failed > 0) process.exit(1);
