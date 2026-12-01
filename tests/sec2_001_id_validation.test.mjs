import assert from 'node:assert/strict';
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
    getRawDatabase(name = 'BelyegtarDB') {
      return databases.get(name);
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

const makeZipFile = async (entries, name = 'test.zip') => {
  const fflate = await exportMod.loadFflate();
  /** @type {Record<string, Uint8Array>} */
  const files = {};
  for (const [fileName, content] of Object.entries(entries)) {
    files[fileName] = content instanceof Uint8Array ? content : new TextEncoder().encode(String(content));
  }
  const zipped = fflate.zipSync(files, { level: 0 });
  return {
    name,
    async arrayBuffer() {
      return zipped.buffer.slice(zipped.byteOffset, zipped.byteOffset + zipped.byteLength);
    }
  };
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

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// 1. "B123" – accepted ID
test('SEC2-01: Accepts valid unpadded stamp ID "B123"', async () => {
  await clearDbState();
  assert.equal(dbMod.isValidStampId('B123'), true);

  const csv = 'id;uuid;megnevezes\r\nB123;u-123;Százhuszonhárom';
  const res = await exportMod.importCollection({ csvFile: makeCsvFile(csv) });
  assert.equal(res.importedCount, 1);

  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].id, 'B123');
  assert.equal(stamps[0].uuid, 'u-123');
});

// 2. "B0001" – accepted ID
test('SEC2-02: Accepts valid zero-padded stamp ID "B0001"', async () => {
  await clearDbState();
  assert.equal(dbMod.isValidStampId('B0001'), true);

  const csv = 'id;uuid;megnevezes\r\nB0001;u-0001;Első bélyeg';
  const res = await exportMod.importCollection({ csvFile: makeCsvFile(csv) });
  assert.equal(res.importedCount, 1);

  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].id, 'B0001');
});

// 3. Empty ID – safe collision-free Bxxxx generation (or preserves matched UUID ID)
test('SEC2-03: Empty ID generates collision-free Bxxxx ID or preserves existing matched UUID ID', async () => {
  await clearDbState();
  await seedStamp({ id: 'B0001', uuid: 'u-existing', megnevezes: 'Meglévő' }, makeBlob('KEEP'), null);

  const csv = [
    'id;uuid;megnevezes',
    ';u-existing;Frissített üres ID-val',
    ';u-brand-new;Új tétel üres ID-val'
  ].join('\r\n');

  const res = await exportMod.importCollection({ csvFile: makeCsvFile(csv) });
  assert.equal(res.importedCount, 2);

  const stamps = (await dbMod.getAllStamps()).sort((a, b) => a.id.localeCompare(b.id));
  assert.equal(stamps.length, 2);
  assert.equal(stamps[0].id, 'B0001');
  assert.equal(stamps[0].uuid, 'u-existing');
  assert.equal(stamps[0].megnevezes, 'Frissített üres ID-val');
  assert.equal(stamps[1].id, 'B0002');
  assert.ok(dbMod.isValidStampId(stamps[1].id));
  assert.equal(await readBlobText(await dbMod.getThumbnailBlob('u-existing', 'B0001')), 'KEEP');
});

// 4. "../../evil" – rejected without partial DB changes
test('SEC2-04: Rejects path traversal ID "../../evil" in CSV import and transaction layer with zero DB mutation', async () => {
  await clearDbState();
  await seedStamp({ id: 'B0001', uuid: 'u-safe', megnevezes: 'Biztonságos' }, makeBlob('SAFE'), null);

  const badCsv = [
    'id;uuid;megnevezes',
    'B0001;u-safe;Nem szabad módosulnia',
    '../../evil;u-evil;Ártalmas sor'
  ].join('\r\n');

  await assert.rejects(() => exportMod.importCollection({ csvFile: makeCsvFile(badCsv) }), /Érvénytelen bélyegazonosító/);
  await assert.rejects(
    () => dbMod.importBatchInTransaction([{ record: { id: '../../evil', uuid: 'u-evil', megnevezes: 'Evil' } }]),
    /Érvénytelen bélyegazonosító/
  );

  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].id, 'B0001');
  assert.equal(stamps[0].megnevezes, 'Biztonságos');
});

// 5. "..\\evil" – rejected
test('SEC2-05: Rejects backslash traversal ID "..\\evil"', async () => {
  await clearDbState();
  const badCsv = 'id;uuid;megnevezes\r\n..\\evil;u-bs;Backslash';
  await assert.rejects(() => exportMod.importCollection({ csvFile: makeCsvFile(badCsv) }), /Érvénytelen bélyegazonosító/);
  await assert.rejects(
    () => dbMod.importBatchInTransaction([{ record: { id: '..\\evil', uuid: 'u-bs', megnevezes: 'Backslash' } }]),
    /Érvénytelen bélyegazonosító/
  );
  assert.equal((await dbMod.getAllStamps()).length, 0);
});

// 6. "B123/evil" – rejected
test('SEC2-06: Rejects slash-injected ID "B123/evil"', async () => {
  await clearDbState();
  const badCsv = 'id;uuid;megnevezes\r\nB123/evil;u-sl;Slash';
  await assert.rejects(() => exportMod.importCollection({ csvFile: makeCsvFile(badCsv) }), /Érvénytelen bélyegazonosító/);
  await assert.rejects(
    () => dbMod.importBatchInTransaction([{ record: { id: 'B123/evil', uuid: 'u-sl', megnevezes: 'Slash' } }]),
    /Érvénytelen bélyegazonosító/
  );
  assert.equal((await dbMod.getAllStamps()).length, 0);
});

// 7. Arbitrary HTML/JavaScript-like string – rejected
test('SEC2-07: Rejects HTML/JavaScript payload IDs such as "<script>alert(1)</script>"', async () => {
  await clearDbState();
  for (const payload of ['<script>alert(1)</script>', 'javascript:alert(1)', 'B0001" onclick="alert(1)', 'b0001']) {
    const badCsv = `id;uuid;megnevezes\r\n${exportMod.escapeCsvCell(payload)};u-xss;XSS próba`;
    await assert.rejects(() => exportMod.importCollection({ csvFile: makeCsvFile(badCsv) }), /Érvénytelen bélyegazonosító/);
    await assert.rejects(
      () => dbMod.importBatchInTransaction([{ record: { id: payload, uuid: 'u-xss', megnevezes: 'XSS próba' } }]),
      /Érvénytelen bélyegazonosító/
    );
  }
  assert.equal((await dbMod.getAllStamps()).length, 0);
});

// 8. ZIP export never creates path-containing or unsafe entry names from corrupt DB records
test('SEC2-08: ZIP export never emits path traversal or invalid entry names from unsafe DB IDs', async () => {
  await clearDbState();
  await seedStamp({ id: 'B0001', uuid: 'u-good', megnevezes: 'Jó' }, makeBlob('GOOD-F'), makeBlob('GOOD-B'));

  // Simulate pre-existing / injected unsafe records in IndexedDB
  const rawDb = idbHarness.getRawDatabase();
  const unsafeRecords = [
    { id: '../../evil', uuid: 'u-bad-1', megnevezes: 'Evil1' },
    { id: '..\\evil', uuid: 'u-bad-2', megnevezes: 'Evil2' },
    { id: 'B123/evil', uuid: 'u-bad-3', megnevezes: 'Evil3' },
    { id: '<script>alert(1)</script>', uuid: 'u-bad-4', megnevezes: 'Evil4' }
  ];
  for (const rec of unsafeRecords) {
    rawDb.stores.get('stamps').records.set(rec.id, rec);
    rawDb.stores.get('images').records.set(`${rec.uuid}_front`, {
      id: `${rec.uuid}_front`,
      stampUuid: rec.uuid,
      stampId: rec.id,
      side: 'front',
      blob: makeBlob(`BAD-${rec.id}`),
      mimeType: 'image/jpeg'
    });
    rawDb.stores.get('images').records.set(`${rec.uuid}_back`, {
      id: `${rec.uuid}_back`,
      stampUuid: rec.uuid,
      stampId: rec.id,
      side: 'back',
      blob: makeBlob(`BAD-BACK-${rec.id}`),
      mimeType: 'image/jpeg'
    });
  }

  const { blob, count } = await exportMod.exportImagesZipBlob();
  assert.equal(count, 2);
  assert.ok(blob);

  const fflate = await exportMod.loadFflate();
  const entries = fflate.unzipSync(new Uint8Array(await blob.arrayBuffer()));
  const names = Object.keys(entries).sort();
  assert.deepEqual(names, ['B0001.jpg', 'B0001_h.jpg']);
  for (const entryName of names) {
    assert.ok(!entryName.includes('/'));
    assert.ok(!entryName.includes('\\'));
    assert.ok(!entryName.includes('..'));
    assert.match(entryName, /^B\d+(?:_h)?\.jpg$/);
  }
});

// 9. Valid IDs keep exact {id}.jpg / {id}_h.jpg export naming convention
test('SEC2-09: Valid IDs ("B123" and "B0001") preserve exact front/back ZIP filenames', async () => {
  await clearDbState();
  const csv = [
    'id;uuid;megnevezes',
    'B123;u-123;Rövid ID',
    'B0001;u-0001;Négyjegyű ID'
  ].join('\r\n');
  const zip = await makeZipFile({
    'B123.jpg': makeJpegBytes('F123'),
    'B123_h.jpg': makeJpegBytes('B123H'),
    'B0001.jpg': makeJpegBytes('F0001'),
    'B0001_h.jpg': makeJpegBytes('B0001H')
  });

  await exportMod.importCollection({ csvFile: makeCsvFile(csv), zipFile: zip, replaceAll: true });
  const exported = await exportMod.exportImagesZipBlob();
  assert.equal(exported.count, 4);

  const fflate = await exportMod.loadFflate();
  const entries = fflate.unzipSync(new Uint8Array(await exported.blob.arrayBuffer()));
  assert.deepEqual(Object.keys(entries).sort(), ['B0001.jpg', 'B0001_h.jpg', 'B123.jpg', 'B123_h.jpg']);
  assert.equal(decodeJpegLabel(entries['B123.jpg']), 'F123');
  assert.equal(decodeJpegLabel(entries['B123_h.jpg']), 'B123H');
  assert.equal(decodeJpegLabel(entries['B0001.jpg']), 'F0001');
  assert.equal(decodeJpegLabel(entries['B0001_h.jpg']), 'B0001H');
});

// 10. P0-1 UUID-based image pairing & local UUID preservation stays intact with SEC2-001 validation
test('SEC2-10: P0-1 UUID preservation and UUID/ID image pairing continue working with SEC2-001 validation active', async () => {
  await clearDbState();
  await seedStamp({ id: 'B0001', uuid: 'local-u1', megnevezes: 'Eredeti' }, makeBlob('LOCAL-F'), makeBlob('LOCAL-B'));

  const csv = 'id;uuid;megnevezes\r\nB0001;foreign-u1;Frissített';
  const zip = await makeZipFile({ 'foreign-u1.jpg': makeJpegBytes('UPDATED-F') });

  await exportMod.importCollection({ csvFile: makeCsvFile(csv), zipFile: zip });

  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].id, 'B0001');
  assert.equal(stamps[0].uuid, 'local-u1');

  const pair = await dbMod.getImagesForStamp('local-u1', 'B0001');
  assert.equal(await readBlobText(pair.front?.blob), 'UPDATED-F');
  assert.equal(await readBlobText(pair.back?.blob), 'LOCAL-B');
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

console.log(`\nSummary: ${passed}/${tests.length} SEC2-001 tests passed.`);
