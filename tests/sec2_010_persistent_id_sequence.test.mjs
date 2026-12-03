import assert from 'node:assert/strict';
import { installNodeWebWorker } from './helpers/node-web-worker.mjs';

/**
 * Spec-compliant transactional IndexedDB mock supporting:
 * - true readwrite transaction serialization across overlapping store scopes
 * - versionchange upgrade transactions completing before open.onsuccess
 * - snapshot/rollback on abort() or request error
 * - direct pre-seeding of legacy DB_VERSION=1 / DB_VERSION=2 databases
 * - versionchange / blocked multi-connection simulation
 */
function createSpecIdbHarness() {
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
      this._connections = new Set();
      this._activeRwTx = null;
      this._rwQueue = [];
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

    transaction(storeNames, mode = 'readonly') {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      const tx = new MockTransaction(this, names, mode);
      if (mode === 'readwrite') {
        this._scheduleRwTx(tx);
      } else {
        // readonly reads wait only if a readwrite tx currently holds lock, or run immediately
        if (this._activeRwTx) {
          this._rwQueue.push(tx);
        } else {
          tx._activate();
        }
      }
      return tx;
    }

    _scheduleRwTx(tx) {
      if (!this._activeRwTx) {
        this._activeRwTx = tx;
        tx._activate();
      } else {
        this._rwQueue.push(tx);
      }
    }

    _releaseTx(tx) {
      if (this._activeRwTx === tx) {
        this._activeRwTx = null;
        while (this._rwQueue.length > 0 && !this._activeRwTx) {
          const next = this._rwQueue.shift();
          if (next.mode === 'readwrite') {
            this._activeRwTx = next;
            next._activate();
          } else {
            next._activate();
          }
        }
      }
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

  class MockConnectionHandle {
    constructor(db) {
      this._db = db;
      this.closed = false;
      this.onversionchange = null;
      this.onclose = null;
      db._connections.add(this);
    }

    get name() {
      return this._db.name;
    }

    get version() {
      return this._db.version;
    }

    get objectStoreNames() {
      return this._db.objectStoreNames;
    }

    createObjectStore(name, options) {
      return this._db.createObjectStore(name, options);
    }

    transaction(storeNames, mode) {
      if (this.closed) {
        throw new DOMException('Database connection is closing', 'InvalidStateError');
      }
      return this._db.transaction(storeNames, mode);
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      this._db._connections.delete(this);
      if (typeof this.onclose === 'function') {
        this.onclose();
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
      this.active = mode === 'versionchange';
      this.aborted = false;
      this.finished = false;
      this.error = null;
      this.oncomplete = null;
      this.onerror = null;
      this.onabort = null;
      this._pending = 0;
      this._queuedFns = [];
      this._snapshot = mode === 'readwrite' || mode === 'versionchange' ? db.snapshot() : null;
      this._scheduledFinish = false;
    }

    _activate() {
      if (this.active) return;
      this.active = true;
      if (this.mode === 'readwrite') {
        this._snapshot = this.db.snapshot();
      }
      const queued = this._queuedFns.splice(0);
      for (const item of queued) {
        this._scheduleTask(item.req, item.fn);
      }
      this._maybeComplete();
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
      this._queuedFns.length = 0;
      if (this._snapshot) {
        this.db.restore(this._snapshot);
      }
      this.db._releaseTx(this);
      queueMicrotask(() => {
        if (typeof this.onabort === 'function') this.onabort();
      });
    }

    _maybeComplete() {
      if (!this.active || this.aborted || this.finished || this._pending > 0 || this._scheduledFinish) return;
      this._scheduledFinish = true;
      queueMicrotask(() => {
        this._scheduledFinish = false;
        if (this.active && !this.aborted && !this.finished && this._pending === 0) {
          this.finished = true;
          this.db._releaseTx(this);
          if (typeof this.oncomplete === 'function') this.oncomplete();
        }
      });
    }

    _scheduleTask(req, fn) {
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
            this._queuedFns.length = 0;
            if (this._snapshot) {
              this.db.restore(this._snapshot);
            }
            this.db._releaseTx(this);
            if (typeof this.onerror === 'function') this.onerror();
          }
        } finally {
          this._pending -= 1;
          this._maybeComplete();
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
      if (!this.active) {
        this._queuedFns.push({ req, fn });
      } else {
        this._scheduleTask(req, fn);
      }
      return req;
    }
  }

  return {
    indexedDB: {
      open(name, version = 1) {
        const req = {
          result: null,
          error: null,
          transaction: null,
          onsuccess: null,
          onerror: null,
          onupgradeneeded: null,
          onblocked: null
        };
        queueMicrotask(() => {
          let db = databases.get(name);
          const oldVersion = db ? db.version : 0;
          if (!db) {
            db = new MockDatabase(name, version);
            databases.set(name, db);
          }

          const finishOpen = () => {
            const conn = new MockConnectionHandle(db);
            req.result = conn;
            if (oldVersion < version && typeof req.onupgradeneeded === 'function') {
              db.version = version;
              const upgradeTx = new MockTransaction(db, [], 'versionchange');
              req.transaction = upgradeTx;
              const prevComplete = upgradeTx.oncomplete;
              upgradeTx.oncomplete = () => {
                if (typeof prevComplete === 'function') prevComplete();
                req.transaction = null;
                if (typeof req.onsuccess === 'function') {
                  req.onsuccess({ target: req });
                }
              };
              upgradeTx.onabort = () => {
                req.error = upgradeTx.error || new DOMException('Upgrade aborted', 'AbortError');
                req.transaction = null;
                if (typeof req.onerror === 'function') {
                  req.onerror({ target: req });
                }
              };
              upgradeTx.onerror = () => {
                req.error = upgradeTx.error || new DOMException('Upgrade failed', 'UnknownError');
                req.transaction = null;
                if (typeof req.onerror === 'function') {
                  req.onerror({ target: req });
                }
              };
              req.onupgradeneeded({ target: req, oldVersion, newVersion: version });
              upgradeTx._maybeComplete();
            } else if (typeof req.onsuccess === 'function') {
              req.onsuccess({ target: req });
            }
          };

          if (oldVersion < version && db._connections.size > 0) {
            const conns = Array.from(db._connections);
            for (const c of conns) {
              if (typeof c.onversionchange === 'function') {
                c.onversionchange({ oldVersion, newVersion: version });
              }
            }
            if (db._connections.size > 0 && typeof req.onblocked === 'function') {
              req.onblocked({ oldVersion, newVersion: version });
            }
            const waitForClose = () => {
              if (db._connections.size === 0) {
                finishOpen();
              } else {
                setTimeout(waitForClose, 2);
              }
            };
            waitForClose();
          } else {
            finishOpen();
          }
        });
        return req;
      }
    },
    seedLegacyDatabase(name, version, seedFn) {
      const db = new MockDatabase(name, version);
      databases.set(name, db);
      seedFn(db);
      return db;
    },
    getRawDatabase(name = 'BelyegtarDB') {
      return databases.get(name);
    },
    deleteDatabase(name = 'BelyegtarDB') {
      const db = databases.get(name);
      if (db) {
        for (const c of Array.from(db._connections)) {
          c.close();
        }
      }
      databases.delete(name);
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
    rawSet(k, v) {
      map.set(k, String(v));
    },
    rawGet(k) {
      return map.has(k) ? map.get(k) : null;
    }
  };
}

const idbHarness = createSpecIdbHarness();
const storageCtrl = createFaultyStorageController();
globalThis.indexedDB = idbHarness.indexedDB;
installNodeWebWorker();

const originalWarn = console.warn;
const capturedWarnings = [];
console.warn = (...args) => {
  capturedWarnings.push(args.map((a) => String(a)).join(' '));
};

const dbMod = await import('../db.js');
const exportMod = await import('../export.js');

const JPEG_MAGIC = [0xff, 0xd8, 0xff, 0xe0];
const makeJpegBytes = (label) => {
  const payload = new TextEncoder().encode(String(label));
  const out = new Uint8Array(JPEG_MAGIC.length + payload.length);
  out.set(JPEG_MAGIC, 0);
  out.set(payload, JPEG_MAGIC.length);
  return out;
};
const makeJpegBlob = (label) => new Blob([makeJpegBytes(label)], { type: 'image/jpeg' });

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

const makeZipFile = async (entries, name = 'import.zip') => {
  const fflate = await exportMod.loadFflate();
  /** @type {Record<string, Uint8Array>} */
  const files = {};
  for (const [entryName, content] of Object.entries(entries)) {
    files[entryName] = content instanceof Uint8Array ? content : new TextEncoder().encode(String(content));
  }
  const zipped = fflate.zipSync(files, { level: 0 });
  return {
    name,
    size: zipped.byteLength,
    async arrayBuffer() {
      return zipped.buffer.slice(zipped.byteOffset, zipped.byteOffset + zipped.byteLength);
    }
  };
};

async function resetFreshDatabase() {
  await dbMod.closeDB();
  idbHarness.deleteDatabase('BelyegtarDB');
  storageCtrl.clearAllFaults();
  storageCtrl.clearData();
  dbMod.resetStorageDiagnosticsForTests();
  capturedWarnings.length = 0;
  await dbMod.openDB();
}

async function simulateAppRestart({ clearStorage = true } = {}) {
  await dbMod.closeDB();
  dbMod.resetStorageDiagnosticsForTests();
  if (clearStorage) {
    storageCtrl.clearData();
  }
  await dbMod.openDB();
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// 1. Exact required scenario: B0001 -> B0002 -> block localStorage -> delete B0002 -> full restart -> next is B0003
test('1. Exact scenario: B0001 & B0002 created, localStorage blocked, B0002 deleted, full restart -> next created is B0003', async () => {
  await resetFreshDatabase();

  const b1 = await dbMod.saveStampWithImages({ megnevezes: 'Első bélyeg' });
  assert.equal(b1.id, 'B0001');

  const b2 = await dbMod.saveStampWithImages({ megnevezes: 'Második bélyeg' });
  assert.equal(b2.id, 'B0002');

  // Block localStorage writes & reads
  storageCtrl.setSetError(new DOMException('Quota exceeded', 'QuotaExceededError'));
  storageCtrl.setGetError(new DOMException('Access denied', 'SecurityError'));

  // Delete B0002 while localStorage is blocked
  await dbMod.deleteStampWithImages(b2.id, b2.uuid);
  assert.equal((await dbMod.getAllStamps()).map((s) => s.id).join(','), 'B0001');

  // Full restart of app & in-memory state (do NOT create B0003 before restart)
  await simulateAppRestart({ clearStorage: true });

  // Verify preview and next created stamp are B0003 (NEVER reusing B0002)
  assert.equal(await dbMod.previewNextId(), 'B0003');
  const next = await dbMod.saveStampWithImages({ megnevezes: 'Újraindítás utáni első' });
  assert.equal(next.id, 'B0003');
  assert.equal(await dbMod.getSequenceWatermark(), 3);
});

// 2. Persistent sequence works cleanly even when globalThis.localStorage getter completely throws
test('2. Sequence persistence works end-to-end when globalThis.localStorage is completely blocked via throwing getter', async () => {
  await resetFreshDatabase();
  storageCtrl.setGetterError(new DOMException('localStorage blocked in private mode', 'SecurityError'));

  const s1 = await dbMod.saveStampWithImages({ megnevezes: 'Privát 1' });
  const s2 = await dbMod.saveStampWithImages({ megnevezes: 'Privát 2' });
  assert.equal(s1.id, 'B0001');
  assert.equal(s2.id, 'B0002');

  await dbMod.deleteStampWithImages(s2.id, s2.uuid);
  await simulateAppRestart({ clearStorage: false });

  assert.equal(await dbMod.previewNextId(), 'B0003');
  const s3 = await dbMod.saveStampWithImages({ megnevezes: 'Privát 3' });
  assert.equal(s3.id, 'B0003');
  assert.equal(await dbMod.getSequenceWatermark(), 3);
});

// 3. After deleting B0002 and restarting, neither saveStampWithImages nor auto-ID import can reuse B0002
test('3. B0002 cannot be reused after deletion and restart across preview, save, or blank-ID import', async () => {
  await resetFreshDatabase();
  await dbMod.saveStampWithImages({ megnevezes: 'Egy' });
  const b2 = await dbMod.saveStampWithImages({ megnevezes: 'Kettő' });
  await dbMod.deleteStampWithImages(b2.id, b2.uuid);

  await simulateAppRestart({ clearStorage: true });

  const csv = 'id,megnevezes\n,Importált Új Bélyeg';
  await exportMod.importCollection({ csvFile: makeCsvFile(csv), replaceAll: false });

  const ids = (await dbMod.getAllStamps()).map((s) => s.id).sort();
  assert.deepEqual(ids, ['B0001', 'B0003']);
  assert.ok(!ids.includes('B0002'));
  assert.equal(await dbMod.previewNextId(), 'B0004');
});

// 4. Two parallel saveStampWithImages() calls get two distinct sequential IDs
test('4. Two parallel saveStampWithImages() calls receive distinct sequential IDs (B0001, B0002)', async () => {
  await resetFreshDatabase();

  const [r1, r2] = await Promise.all([
    dbMod.saveStampWithImages({ megnevezes: 'Párhuzamos A' }, { frontAction: 'set', frontBlob: makeJpegBlob('p1') }),
    dbMod.saveStampWithImages({ megnevezes: 'Párhuzamos B' }, { frontAction: 'set', frontBlob: makeJpegBlob('p2') })
  ]);

  assert.notEqual(r1.id, r2.id);
  assert.deepEqual([r1.id, r2.id].sort(), ['B0001', 'B0002']);
  assert.equal(await dbMod.getSequenceWatermark(), 2);
  assert.equal((await dbMod.getAllStamps()).length, 2);
});

// 5. Many parallel saves (10 concurrent) produce zero duplicate IDs and contiguous watermark
test('5. Ten parallel saveStampWithImages() calls yield zero duplicate IDs and consistent maxSeq=10', async () => {
  await resetFreshDatabase();

  const promises = Array.from({ length: 10 }, (_, idx) =>
    dbMod.saveStampWithImages({ megnevezes: `Párhuzamos tétel ${idx + 1}` })
  );
  const results = await Promise.all(promises);
  const ids = results.map((r) => r.id).sort();

  assert.equal(new Set(ids).size, 10);
  assert.deepEqual(ids, [
    'B0001', 'B0002', 'B0003', 'B0004', 'B0005',
    'B0006', 'B0007', 'B0008', 'B0009', 'B0010'
  ]);
  assert.equal(await dbMod.getSequenceWatermark(), 10);
  assert.equal(await dbMod.previewNextId(), 'B0011');
});

// 6. replaceAll import must NEVER decrease or reset stored maxSeq
test('6. replaceAll import preserves prior maxSeq watermark and never resets to lower IDs', async () => {
  await resetFreshDatabase();
  for (let i = 1; i <= 5; i += 1) {
    await dbMod.saveStampWithImages({ megnevezes: `Eredeti ${i}` });
  }
  await dbMod.deleteStampWithImages('B0005');
  assert.equal(await dbMod.getSequenceWatermark(), 5);

  // Case A: replaceAll with only B0001 -> watermark stays 5
  const csvWithLowId = 'id,megnevezes\nB0001,Csere Egy';
  await exportMod.importCollection({ csvFile: makeCsvFile(csvWithLowId), replaceAll: true });
  assert.equal(await dbMod.getSequenceWatermark(), 5);
  assert.equal(await dbMod.previewNextId(), 'B0006');

  // Case B: replaceAll with blank-ID row -> allocated ID must be B0006 (not B0001!)
  const csvBlank = 'id,megnevezes\n,Csere Automatikus ID';
  await exportMod.importCollection({ csvFile: makeCsvFile(csvBlank), replaceAll: true });
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].id, 'B0006');
  assert.equal(await dbMod.getSequenceWatermark(), 6);
});

// 7. CSV import increases watermark based on highest imported ID
test('7. CSV import advances persistent maxSeq to the highest imported valid stamp ID', async () => {
  await resetFreshDatabase();
  await dbMod.saveStampWithImages({ megnevezes: 'Kezdeti' }); // B0001

  const csv = [
    'id,megnevezes',
    'B0025,Magas Sorszámú CSV',
    ',Automatikus CSV Bélyeg'
  ].join('\n');
  await exportMod.importCollection({ csvFile: makeCsvFile(csv), replaceAll: false });

  assert.equal(await dbMod.getSequenceWatermark(), 26);
  const allIds = (await dbMod.getAllStamps()).map((s) => s.id).sort();
  assert.deepEqual(allIds, ['B0001', 'B0025', 'B0026']);

  await dbMod.deleteStampWithImages('B0026');
  await simulateAppRestart({ clearStorage: true });
  assert.equal(await dbMod.previewNextId(), 'B0027');
});

// 8. ZIP import (with embedded CSV & images via Worker) increases watermark based on highest imported ID
test('8. ZIP import via Worker advances persistent maxSeq to highest imported ID', async () => {
  await resetFreshDatabase();
  const csvInsideZip = [
    'id;uuid;megnevezes',
    'B0040;u-zip-40;ZIP Magas Rekord',
    'B0012;u-zip-12;ZIP Kisebb Rekord'
  ].join('\r\n');
  const zipFile = await makeZipFile({
    'catalog.csv': csvInsideZip,
    'B0040.jpg': makeJpegBytes('img-40'),
    'B0012.jpg': makeJpegBytes('img-12')
  });

  const res = await exportMod.importCollection({ zipFile, replaceAll: false });
  assert.equal(res.importedCount, 2);
  assert.equal(res.imageCount, 2);
  assert.equal(await dbMod.getSequenceWatermark(), 40);

  await simulateAppRestart({ clearStorage: true });
  const next = await dbMod.saveStampWithImages({ megnevezes: 'ZIP Utáni Mentés' });
  assert.equal(next.id, 'B0041');
});

// 9. Failed import leaves both stamp records and maxSeq watermark untouched
test('9. Failed import leaves records and persistent maxSeq watermark completely unchanged', async () => {
  await resetFreshDatabase();
  await dbMod.saveStampWithImages({ megnevezes: 'Védett 1' });
  await dbMod.saveStampWithImages({ megnevezes: 'Védett 2' });
  assert.equal(await dbMod.getSequenceWatermark(), 2);

  // Case A: Invalid stamp ID in CSV after a high valid ID B0099
  const badCsv = [
    'id,megnevezes',
    'B0099,Érvényes Magas',
    'INVALID-ID,Rossz Sor'
  ].join('\n');
  await assert.rejects(
    exportMod.importCollection({ csvFile: makeCsvFile(badCsv), replaceAll: true }),
    /Érvénytelen bélyegazonosító/
  );
  assert.equal(await dbMod.getSequenceWatermark(), 2);
  assert.equal((await dbMod.getAllStamps()).length, 2);

  // Case B: Cross-record conflict inside importBatchInTransaction after B0050
  const existing = await dbMod.getAllStamps();
  await assert.rejects(
    dbMod.importBatchInTransaction([
      { record: { id: 'B0050', megnevezes: 'Nem Commitálódhat' } },
      { record: { id: existing[0].id, uuid: existing[1].uuid, megnevezes: 'Ütköző' } }
    ]),
    /Ütköző rekordazonosítók/
  );
  assert.equal(await dbMod.getSequenceWatermark(), 2);
  assert.equal((await dbMod.getAllStamps()).length, 2);
});

// 10. Deleting stamps (even ALL stamps) never lowers maxSeq
test('10. Deleting records (including deleting the entire collection) never decreases maxSeq', async () => {
  await resetFreshDatabase();
  const s1 = await dbMod.saveStampWithImages({ megnevezes: 'A' });
  const s2 = await dbMod.saveStampWithImages({ megnevezes: 'B' });
  const s3 = await dbMod.saveStampWithImages({ megnevezes: 'C' });

  await dbMod.deleteStampWithImages(s3.id, s3.uuid);
  await dbMod.deleteStampWithImages(s2.id, s2.uuid);
  await dbMod.deleteStampWithImages(s1.id, s1.uuid);

  assert.equal((await dbMod.getAllStamps()).length, 0);
  assert.equal(await dbMod.getSequenceWatermark(), 3);

  await simulateAppRestart({ clearStorage: true });
  assert.equal(await dbMod.previewNextId(), 'B0004');
  const s4 = await dbMod.saveStampWithImages({ megnevezes: 'Üres gyűjtemény utáni új' });
  assert.equal(s4.id, 'B0004');
});

// 11. Migration from DB_VERSION=2 (including invalid / leading-zero IDs) seeds maxSeq accurately
test('11. Migration from legacy DB_VERSION=2 creates meta store and computes maxSeq safely across valid, leading-zero, and malformed IDs', async () => {
  await dbMod.closeDB();
  idbHarness.deleteDatabase('BelyegtarDB');
  storageCtrl.clearAllFaults();
  storageCtrl.clearData();
  dbMod.resetStorageDiagnosticsForTests();

  idbHarness.seedLegacyDatabase('BelyegtarDB', 2, (db) => {
    const stamps = db.createObjectStore('stamps', { keyPath: 'id' });
    stamps.createIndex('uuid', 'uuid', { unique: true });
    db.createObjectStore('images', { keyPath: 'id' });

    const sStore = db.stores.get('stamps').records;
    sStore.set('B0003', { id: 'B0003', uuid: 'u-3', megnevezes: 'Normál 3' });
    sStore.set('B00009', { id: 'B00009', uuid: 'u-9', megnevezes: 'Vezető nullás 9' });
    sStore.set('LEGACY-ABC', { id: 'LEGACY-ABC', uuid: 'u-bad', megnevezes: 'Nem numerikus örökölt' });
  });

  await dbMod.openDB();

  assert.equal(await dbMod.getSequenceWatermark(), 9);
  assert.equal(await dbMod.previewNextId(), 'B0010');
  const next = await dbMod.saveStampWithImages({ megnevezes: 'Migráció utáni' });
  assert.equal(next.id, 'B0010');
});

// 12. Migration preserves all existing stamps, images, UUIDs, and handles versionchange / blocked cleanly
test('12. Migration from DB_VERSION=2 preserves all stamps/images and handles versionchange/blocked connections cleanly', async () => {
  await dbMod.closeDB();
  idbHarness.deleteDatabase('BelyegtarDB');
  storageCtrl.clearAllFaults();
  storageCtrl.clearData();
  dbMod.resetStorageDiagnosticsForTests();

  const imgBlob = makeJpegBlob('legacy-img-v2');
  const seededDb = idbHarness.seedLegacyDatabase('BelyegtarDB', 2, (db) => {
    const stamps = db.createObjectStore('stamps', { keyPath: 'id' });
    stamps.createIndex('uuid', 'uuid', { unique: true });
    const images = db.createObjectStore('images', { keyPath: 'id' });
    images.createIndex('stampId', 'stampId', { unique: false });
    images.createIndex('stampUuid', 'stampUuid', { unique: false });

    db.stores.get('stamps').records.set('B0007', {
      id: 'B0007',
      uuid: 'u-keep-v2',
      megnevezes: 'Régi v2 Bélyeg',
      ev: '1945'
    });
    db.stores.get('stamps').records.set('BAD-ID', {
      id: 'BAD-ID',
      uuid: 'u-bad-v2',
      megnevezes: 'Hibás ID rekord megőrizve'
    });
    db.stores.get('images').records.set('u-keep-v2_front', {
      id: 'u-keep-v2_front',
      stampUuid: 'u-keep-v2',
      stampId: 'B0007',
      side: 'front',
      blob: imgBlob,
      mimeType: 'image/jpeg'
    });
  });

  // Simulate another open v2 connection that temporarily delays closing (triggers onblocked + onversionchange)
  let otherConnVersionChangeFired = false;
  const openOldReq = idbHarness.indexedDB.open('BelyegtarDB', 2);
  const oldConn = await new Promise((resolve, reject) => {
    openOldReq.onsuccess = (e) => resolve(e.target.result);
    openOldReq.onerror = () => reject(openOldReq.error);
  });
  oldConn.onversionchange = () => {
    otherConnVersionChangeFired = true;
    // Delay close slightly so onblocked fires first, then closes cleanly
    setTimeout(() => oldConn.close(), 15);
  };

  assert.equal(seededDb.version, 2);
  const upgradedConn = await dbMod.openDB();
  assert.equal(upgradedConn.version, 3);
  assert.equal(otherConnVersionChangeFired, true);
  assert.ok(capturedWarnings.some((w) => w.includes('VersionChangeBlocked')));

  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 2);
  assert.equal((await dbMod.getStampById('B0007'))?.megnevezes, 'Régi v2 Bélyeg');
  assert.equal((await dbMod.getStampById('BAD-ID'))?.megnevezes, 'Hibás ID rekord megőrizve');
  const imgs = await dbMod.getImagesForStamp('u-keep-v2', 'B0007');
  assert.ok(imgs.front?.blob);
  assert.equal(await dbMod.getSequenceWatermark(), 7);

  // Also verify DB_VERSION=1 -> DB_VERSION=3 migration (UUID generation + image re-key + maxSeq)
  await dbMod.closeDB();
  idbHarness.deleteDatabase('BelyegtarDB');
  idbHarness.seedLegacyDatabase('BelyegtarDB', 1, (db) => {
    db.createObjectStore('stamps', { keyPath: 'id' });
    const images = db.createObjectStore('images', { keyPath: 'id' });
    images.createIndex('stampId', 'stampId', { unique: false });
    db.stores.get('stamps').records.set('B0004', { id: 'B0004', megnevezes: 'Régi v1 Bélyeg' });
    db.stores.get('images').records.set('B0004_front', {
      id: 'B0004_front',
      stampId: 'B0004',
      side: 'front',
      blob: makeJpegBlob('legacy-img-v1')
    });
  });

  const v3FromV1 = await dbMod.openDB();
  assert.equal(v3FromV1.version, 3);
  const v1Stamp = await dbMod.getStampById('B0004');
  assert.ok(v1Stamp?.uuid);
  const v1Imgs = await dbMod.getImagesForStamp(v1Stamp.uuid, 'B0004');
  assert.ok(v1Imgs.front?.blob);
  assert.equal(await dbMod.getSequenceWatermark(), 4);
  assert.equal(await dbMod.previewNextId(), 'B0005');
});

// 13. IndexedDB transaction abort / write error leaves no partial sequence increment
test('13. IndexedDB tx.abort() and tx.onerror roll back maxSeq increment atomically with zero sequence gap', async () => {
  await resetFreshDatabase();
  await dbMod.saveStampWithImages({ megnevezes: 'Kezdő' }); // B0001
  assert.equal(await dbMod.getSequenceWatermark(), 1);

  // Case A: tx.abort() midway through saveStampWithImages
  idbHarness.setAbortOnNextReadWriteOp(true);
  await assert.rejects(
    dbMod.saveStampWithImages({ megnevezes: 'Abortált Mentés' }),
    /megszakadt|AbortError/i
  );
  assert.equal(await dbMod.getSequenceWatermark(), 1);
  assert.equal((await dbMod.getAllStamps()).length, 1);

  // Case B: Image write error (tx.onerror) midway through saveStampWithImages
  idbHarness.setFailOnImagePutAt(1);
  await assert.rejects(
    dbMod.saveStampWithImages(
      { megnevezes: 'Képhibás Mentés' },
      { frontAction: 'set', frontBlob: makeJpegBlob('fail-img') }
    ),
    /Injected IndexedDB write error|Sikertelen mentés/
  );
  assert.equal(await dbMod.getSequenceWatermark(), 1);
  assert.equal((await dbMod.getAllStamps()).length, 1);

  // Next successful save must still get B0002 (no leaked/partial watermark increment)
  const b2 = await dbMod.saveStampWithImages({ megnevezes: 'Sikeres Második' });
  assert.equal(b2.id, 'B0002');
  assert.equal(await dbMod.getSequenceWatermark(), 2);
});

// 14. Next sequence ignores misleading/broken/missing localStorage and uses IndexedDB exclusively
test('14. Next ID preview and allocation ignore misleading or broken localStorage values and rely strictly on IndexedDB', async () => {
  await resetFreshDatabase();
  await dbMod.saveStampWithImages({ megnevezes: 'Egy' }); // B0001
  await dbMod.saveStampWithImages({ megnevezes: 'Kettő' }); // B0002
  await dbMod.deleteStampWithImages('B0002');

  // Inject poisoned/stale localStorage maxSeq (0 and 999) + restart
  storageCtrl.rawSet('belyegtar_meta_v1', JSON.stringify({ maxSeq: 0, hasChangesSinceExport: false }));
  await simulateAppRestart({ clearStorage: false });
  assert.equal(await dbMod.previewNextId(), 'B0003');

  storageCtrl.rawSet('belyegtar_meta_v1', JSON.stringify({ maxSeq: 999, hasChangesSinceExport: false }));
  await simulateAppRestart({ clearStorage: false });
  assert.equal(await dbMod.previewNextId(), 'B0003');

  const b3 = await dbMod.saveStampWithImages({ megnevezes: 'Valódi Három' });
  assert.equal(b3.id, 'B0003');
  assert.equal(await dbMod.getSequenceWatermark(), 3);
});

// 15. Maximum safe JavaScript integer boundary handling (Number.MAX_SAFE_INTEGER)
test('15. Enforces Number.MAX_SAFE_INTEGER boundary cleanly without overflow or duplicate ID collision', async () => {
  await dbMod.closeDB();
  idbHarness.deleteDatabase('BelyegtarDB');
  storageCtrl.clearAllFaults();
  storageCtrl.clearData();
  dbMod.resetStorageDiagnosticsForTests();

  const maxSafe = Number.MAX_SAFE_INTEGER; // 9007199254740991
  const nearMaxId = `B${maxSafe - 1}`;     // B9007199254740990
  const exactMaxId = `B${maxSafe}`;        // B9007199254740991

  idbHarness.seedLegacyDatabase('BelyegtarDB', 3, (db) => {
    const stamps = db.createObjectStore('stamps', { keyPath: 'id' });
    stamps.createIndex('uuid', 'uuid', { unique: true });
    db.createObjectStore('images', { keyPath: 'id' });
    const meta = db.createObjectStore('meta', { keyPath: 'key' });
    meta.records = db.stores.get('meta').records;

    db.stores.get('stamps').records.set(nearMaxId, {
      id: nearMaxId,
      uuid: 'u-near-max',
      megnevezes: 'Határ előtti'
    });
    db.stores.get('meta').records.set('sequence', {
      key: 'sequence',
      maxSeq: maxSafe - 1,
      updatedAt: new Date().toISOString()
    });
  });

  await dbMod.openDB();

  // Advancing from MAX_SAFE_INTEGER - 1 to exact MAX_SAFE_INTEGER succeeds
  assert.equal(await dbMod.previewNextId(), exactMaxId);
  const maxRecord = await dbMod.saveStampWithImages({ megnevezes: 'Max Safe Bélyeg' });
  assert.equal(maxRecord.id, exactMaxId);
  assert.equal(await dbMod.getSequenceWatermark(), maxSafe);

  // Attempting to allocate beyond MAX_SAFE_INTEGER rejects cleanly (never wraps or collides)
  await assert.rejects(dbMod.previewNextId(), /biztonságos sorszámhatárt/);
  await assert.rejects(
    dbMod.saveStampWithImages({ megnevezes: 'Túlcsorduló Bélyeg' }),
    /biztonságos sorszámhatárt/
  );
  await assert.rejects(
    dbMod.importBatchInTransaction([{ record: { megnevezes: 'Import Túlcsordulás' } }]),
    /biztonságos sorszámhatárt/
  );
  assert.equal(await dbMod.getSequenceWatermark(), maxSafe);

  // Updating an existing record at exact MAX_SAFE_INTEGER still succeeds cleanly
  const updatedMax = await dbMod.saveStampWithImages({
    id: exactMaxId,
    megnevezes: 'Frissített Max Safe Bélyeg'
  });
  assert.equal(updatedMax.id, exactMaxId);
  assert.equal(updatedMax.megnevezes, 'Frissített Max Safe Bélyeg');

  // Beyond-MAX_SAFE_INTEGER explicit ID is rejected by validation & parsing
  assert.equal(dbMod.isValidStampId('B9007199254740992'), false);
  assert.equal(dbMod.isValidStampId('B99999999999999999999'), false);
  assert.equal(dbMod.parseIdSequence('B9007199254740992'), 0);
  assert.throws(() => dbMod.formatIdFromSequence(maxSafe + 1), /biztonságos határon kívüli/);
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
}

console.log(`\nSEC2-010 Results: ${tests.length - failed} passed, ${failed} failed (total ${tests.length})`);
if (failed > 0) process.exit(1);
