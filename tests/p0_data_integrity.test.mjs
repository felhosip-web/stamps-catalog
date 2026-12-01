import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installNodeWebWorker } from './helpers/node-web-worker.mjs';

// Map external CDN fflate import to locally installed fflate ESM module for offline verification
const localFflateUrl = pathToFileURL(path.resolve(process.cwd(), 'node_modules/fflate/esm/browser.js')).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/browser.js') {
      return { url: localFflateUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  }
});

// Minimal transactional IndexedDB + localStorage harness for Node testing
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
  let failOnImagePutAt = 0;
  let imagePutCounter = 0;

  class MockDOMStringList extends Array {
    contains(name) {
      return this.includes(name);
    }
  }

  class MockDatabase {
    constructor(name, version) {
      this.name = name;
      this.version = version;
      this.stores = new Map(); // name -> { keyPath, indexes: Map<name, {keyPath, unique}>, records: Map<any, any> }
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
        if (this.store.name === 'images' && failOnImagePutAt > 0) {
          imagePutCounter += 1;
          if (imagePutCounter >= failOnImagePutAt) {
            throw new Error('Injected IndexedDB write failure');
          }
        }
        // Enforce unique indexes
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
      failOnImagePutAt = 0;
      imagePutCounter = 0;
    },
    setFailOnImagePutAt(n) {
      failOnImagePutAt = n;
      imagePutCounter = 0;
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

async function clearDbState() {
  await dbMod.openDB();
  idbHarness.resetAll();
  localStorageMock.clear();
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const seedStamp = (stampData, frontBlob = null, backBlob = null) =>
  dbMod.saveStampWithImages(stampData, {
    frontAction: frontBlob ? 'set' : 'keep',
    frontBlob,
    backAction: backBlob ? 'set' : 'keep',
    backBlob
  });

// T01: CSV-merge by displayed ID with different incoming UUID preserves local UUID and front/back images
test('T01: CSV merge with matching ID and different UUID preserves local UUID & front/back images', async () => {
  await clearDbState();
  const localUuid = 'local-uuid-1111';
  const saved = await seedStamp(
    { id: 'B0001', uuid: localUuid, megnevezes: 'Eredeti név', ev: '1950', db: 1 },
    makeBlob('FRONT-OLD'),
    makeBlob('BACK-OLD')
  );
  assert.equal(saved.uuid, localUuid);

  const csv = [
    'id;uuid;év;megnevezes;db',
    'B0001;incoming-uuid-9999;1951;Frissített név;3'
  ].join('\r\n');

  const res = await exportMod.importCollection({ csvFile: makeCsvFile(csv) });
  assert.equal(res.importedCount, 1);

  const stamps = await dbMod.getAllStamps();
  const images = await dbMod.getAllImages();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].id, 'B0001');
  assert.equal(stamps[0].uuid, localUuid);
  assert.equal(stamps[0].megnevezes, 'Frissített név');
  assert.equal(stamps[0].db, 3);

  assert.equal(images.length, 2);
  const pair = await dbMod.getImagesForStamp(localUuid, 'B0001');
  assert.equal(await readBlobText(pair.front?.blob), 'FRONT-OLD');
  assert.equal(await readBlobText(pair.back?.blob), 'BACK-OLD');
  assert.equal(await readBlobText(await dbMod.getThumbnailBlob(localUuid, 'B0001')), 'FRONT-OLD');
});

// T02: CSV+ZIP merge with different UUID and front-only ZIP updates front, preserves back & local UUID
test('T02: CSV+ZIP merge updates only front side by ID and preserves back side & local UUID', async () => {
  await clearDbState();
  const localUuid = 'local-uuid-2222';
  await seedStamp(
    { id: 'B0001', uuid: localUuid, megnevezes: 'Képes bélyeg' },
    makeBlob('FRONT-1'),
    makeBlob('BACK-1')
  );

  const csv = 'id;uuid;megnevezes\r\nB0001;other-uuid-2222;Képes bélyeg módosítva';
  const zip = await makeZipFile({ 'B0001.jpg': makeJpegBytes('FRONT-2') });

  await exportMod.importCollection({ csvFile: makeCsvFile(csv), zipFile: zip });

  const stamps = await dbMod.getAllStamps();
  const images = await dbMod.getAllImages();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].uuid, localUuid);
  assert.equal(images.length, 2);
  assert.equal(images.filter((i) => i.stampUuid === localUuid).length, 2);

  const pair = await dbMod.getImagesForStamp(localUuid, 'B0001');
  assert.equal(await readBlobText(pair.front?.blob), 'FRONT-2');
  assert.equal(await readBlobText(pair.back?.blob), 'BACK-1');
});

// T03: CSV+ZIP where image in ZIP is named after foreign incoming UUID re-keys safely to preserved local UUID
test('T03: CSV+ZIP with image named by incoming foreign UUID attaches cleanly to preserved local UUID without orphans', async () => {
  await clearDbState();
  const localUuid = 'local-uuid-3333';
  const foreignUuid = 'foreign-uuid-3333';
  await seedStamp(
    { id: 'B0001', uuid: localUuid, megnevezes: 'Teszt' },
    makeBlob('OLD-FRONT'),
    makeBlob('OLD-BACK')
  );

  const csv = `id;uuid;megnevezes\r\nB0001;${foreignUuid};Teszt 2`;
  const zip = await makeZipFile({ [`${foreignUuid}.jpg`]: makeJpegBytes('NEW-FRONT-FROM-FOREIGN-UUID') });

  await exportMod.importCollection({ csvFile: makeCsvFile(csv), zipFile: zip });

  const images = await dbMod.getAllImages();
  assert.equal(images.length, 2);
  assert.ok(images.every((img) => img.stampUuid === localUuid && img.stampId === 'B0001'));
  assert.equal(images.find((img) => img.id === `${foreignUuid}_front`), undefined);

  const pair = await dbMod.getImagesForStamp(localUuid, 'B0001');
  assert.equal(await readBlobText(pair.front?.blob), 'NEW-FRONT-FROM-FOREIGN-UUID');
  assert.equal(await readBlobText(pair.back?.blob), 'OLD-BACK');
});

// T04: ZIP-only import attaches front/back independently to matching ID and skips unknown image keys
test('T04: ZIP-only import attaches back image without wiping front and skips unmatched images', async () => {
  await clearDbState();
  const localUuid = 'local-uuid-4444';
  await seedStamp(
    { id: 'B0001', uuid: localUuid, megnevezes: 'ZIP-csak' },
    makeBlob('FRONT-KEEP'),
    null
  );

  const zip = await makeZipFile({
    'B0001_h.jpg': makeJpegBytes('BACK-ADDED'),
    'B9999.jpg': makeJpegBytes('UNMATCHED-ORPHAN')
  });

  const res = await exportMod.importCollection({ zipFile: zip });
  assert.equal(res.imageCount, 1);

  const images = await dbMod.getAllImages();
  assert.equal(images.length, 2);
  const pair = await dbMod.getImagesForStamp(localUuid, 'B0001');
  assert.equal(await readBlobText(pair.front?.blob), 'FRONT-KEEP');
  assert.equal(await readBlobText(pair.back?.blob), 'BACK-ADDED');
});

// T05: Asymmetric attachment in CSV+ZIP (front named by UUID, back named by ID) + UUID wins over duplicate ID filename
test('T05: CSV+ZIP attaches UUID front + ID back independently and prioritizes UUID over duplicate ID filename', async () => {
  await clearDbState();
  const u1 = 'uuid-5555';
  const csv = `id;uuid;megnevezes\r\nB0001;${u1};Aszimmetrikus`;
  const zip = await makeZipFile({
    [`${u1}.jpg`]: makeJpegBytes('UUID-FRONT-WINNER'),
    'B0001.jpg': makeJpegBytes('ID-FRONT-SHOULD-NOT-WIN'),
    'B0001_h.jpg': makeJpegBytes('ID-BACK-SHOULD-ATTACH')
  });

  const res = await exportMod.importCollection({ csvFile: makeCsvFile(csv), zipFile: zip });
  assert.equal(res.importedCount, 1);
  assert.equal(res.imageCount, 2);

  const images = await dbMod.getAllImages();
  assert.equal(images.length, 2);
  const pair = await dbMod.getImagesForStamp(u1, 'B0001');
  assert.equal(await readBlobText(pair.front?.blob), 'UUID-FRONT-WINNER');
  assert.equal(await readBlobText(pair.back?.blob), 'ID-BACK-SHOULD-ATTACH');
});

// T06: Cross-record ID/UUID collision aborts transaction completely without partial DB mutation
test('T06: Cross-record ID vs UUID conflict aborts merge transaction with full rollback', async () => {
  await clearDbState();
  await seedStamp({ id: 'B0001', uuid: 'u1', megnevezes: 'Alfa' }, makeBlob('IMG-1'), null);
  await seedStamp({ id: 'B0002', uuid: 'u2', megnevezes: 'Béta' }, makeBlob('IMG-2'), null);

  // Batch attempts valid edit to B0001 first, then conflicting row combining B0001 id with B0002 uuid
  const csv = [
    'id;uuid;megnevezes',
    'B0001;u1;Alfa Módosítva',
    'B0001;u2;Ütköző Rekord'
  ].join('\r\n');

  const zipFile = await makeZipFile({ 'B0001.jpg': makeJpegBytes('NEW-IMG-1') });
  await assert.rejects(
    () => exportMod.importCollection({ csvFile: makeCsvFile(csv), zipFile }),
    /Ütköző rekordazonosítók/
  );

  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 2);
  assert.equal(stamps.find((s) => s.id === 'B0001')?.megnevezes, 'Alfa');
  assert.equal(stamps.find((s) => s.id === 'B0001')?.uuid, 'u1');
  assert.equal(stamps.find((s) => s.id === 'B0002')?.megnevezes, 'Béta');
  assert.equal(await readBlobText((await dbMod.getImagesForStamp('u1', 'B0001')).front?.blob), 'IMG-1');
  assert.equal(await readBlobText((await dbMod.getImagesForStamp('u2', 'B0002')).front?.blob), 'IMG-2');
});

// T07: Even with replaceAll=true, a self-contradictory batch aborts and rolls back clear()
test('T07: replaceAll with internal cross-record conflict rolls back store clear() cleanly', async () => {
  await clearDbState();
  await seedStamp({ id: 'B0001', uuid: 'u1', megnevezes: 'Megőrzendő' }, makeBlob('KEEP'), null);

  const badCsv = [
    'id;uuid;megnevezes',
    'B0001;u-a;Első',
    'B0002;u-b;Második',
    'B0001;u-b;Ütközés'
  ].join('\r\n');

  await assert.rejects(
    () => exportMod.importCollection({ csvFile: makeCsvFile(badCsv), replaceAll: true }),
    /Ütköző rekordazonosítók/
  );

  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].megnevezes, 'Megőrzendő');
  assert.equal(await readBlobText((await dbMod.getImagesForStamp('u1', 'B0001')).front?.blob), 'KEEP');
});

// T08: replaceAll happy path replaces records & images completely
test('T08: replaceAll true replaces collection atomically and sets clean ID->UUID mapping', async () => {
  await clearDbState();
  await seedStamp({ id: 'B0001', uuid: 'old-u', megnevezes: 'Régi' }, makeBlob('OLD'), null);

  const csv = 'id;uuid;megnevezes\r\nB0010;new-u;Új bélyeg';
  const zip = await makeZipFile({ 'B0010.jpg': makeJpegBytes('NEW-F'), 'B0010_h.jpg': makeJpegBytes('NEW-B') });

  const res = await exportMod.importCollection({ csvFile: makeCsvFile(csv), zipFile: zip, replaceAll: true });
  assert.equal(res.importedCount, 1);
  assert.equal(res.imageCount, 2);

  const stamps = await dbMod.getAllStamps();
  const images = await dbMod.getAllImages();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].id, 'B0010');
  assert.equal(stamps[0].uuid, 'new-u');
  assert.equal(images.length, 2);
  assert.equal(await readBlobText(await dbMod.getThumbnailBlob('new-u', 'B0010')), 'NEW-F');
});

// T09: Sequential byUuid map consistency inside one batch (STAMP-P0-003)
test('T09: In-transaction byUuid map updates immediately after legacy UUID assignment and duplicate ID rows', async () => {
  await clearDbState();
  // Seed legacy record without uuid directly into IndexedDB
  const rawDb = idbHarness.getRawDatabase();
  rawDb.stores.get('stamps').records.set('B0001', { id: 'B0001', uuid: '', megnevezes: 'Legacy v1' });

  // Batch assigns uuid 'u-assigned' to B0001, updates B0001 again with a different incoming uuid,
  // then attaches an image using imageKey: 'u-assigned'
  const res = await dbMod.importBatchInTransaction([
    { record: { id: 'B0001', uuid: 'u-assigned', megnevezes: 'Migrált' } },
    { record: { id: 'B0001', uuid: 'u-transient-2', megnevezes: 'Második sor ugyanarra' } },
    { imageKey: 'u-assigned', frontBlob: makeBlob('LINKED-BY-UPDATED-BYUUID') }
  ]);

  assert.equal(res.importedCount, 2);
  assert.equal(res.imageCount, 1);

  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].uuid, 'u-assigned');
  assert.equal(stamps[0].megnevezes, 'Második sor ugyanarra');

  const pair = await dbMod.getImagesForStamp('u-assigned', 'B0001');
  assert.equal(await readBlobText(pair.front?.blob), 'LINKED-BY-UPDATED-BYUUID');
});

// T10: Legacy/orphaned image stored under old key is rescued to preserved UUID on merge
test('T10: Orphaned/legacy image with matching stampId and dead stampUuid is migrated cleanly on merge', async () => {
  await clearDbState();
  await seedStamp({ id: 'B0001', uuid: 'u-live', megnevezes: 'Élő' }, null, null);
  const rawDb = idbHarness.getRawDatabase();
  rawDb.stores.get('images').records.set('B0001_front', {
    id: 'B0001_front',
    stampUuid: 'dead-orphan-uuid',
    stampId: 'B0001',
    side: 'front',
    blob: makeBlob('RESCUED-LEGACY'),
    mimeType: 'image/jpeg',
    updatedAt: '2025-01-01T00:00:00.000Z'
  });

  await dbMod.importBatchInTransaction([
    { record: { id: 'B0001', uuid: 'foreign-incoming-uuid', megnevezes: 'Frissített' } }
  ]);

  const images = await dbMod.getAllImages();
  assert.equal(images.length, 1);
  assert.equal(images[0].id, 'u-live_front');
  assert.equal(images[0].stampUuid, 'u-live');
  assert.equal(images[0].stampId, 'B0001');
  assert.equal(await readBlobText(images[0].blob), 'RESCUED-LEGACY');
});

// T11: getThumbnailBlob prefers front, falls back to back, uses safe stampId fallback, isolates cross-stamp images
test('T11: getThumbnailBlob fallback works safely and never leaks another active stamp image', async () => {
  await clearDbState();
  await seedStamp({ id: 'B0001', uuid: 'u1', megnevezes: 'B1' }, null, null);
  await seedStamp({ id: 'B0002', uuid: 'u2', megnevezes: 'B2' }, null, makeBlob('B2-BACK-ONLY'));

  // Missing image -> null
  assert.equal(await dbMod.getThumbnailBlob('u1', 'B0001'), null);

  // Back-only stamp -> returns back
  assert.equal(await readBlobText(await dbMod.getThumbnailBlob('u2', 'B0002')), 'B2-BACK-ONLY');

  // Inject image actively owned by u2 (B0002) that also carries stale stampId 'B0001'
  const rawDb = idbHarness.getRawDatabase();
  rawDb.stores.get('images').records.set('u2_front', {
    id: 'u2_front',
    stampUuid: 'u2',
    stampId: 'B0001',
    side: 'front',
    blob: makeBlob('BELONGS-TO-B2'),
    mimeType: 'image/jpeg'
  });

  // B0001 MUST NOT receive B0002's image via stampId fallback
  assert.equal(await dbMod.getThumbnailBlob('u1', 'B0001'), null);

  // Inject truly orphaned legacy image for B0001 (stampUuid not owned by any active stamp)
  rawDb.stores.get('images').records.set('B0001_front', {
    id: 'B0001_front',
    stampUuid: 'unowned-legacy-uuid',
    stampId: 'B0001',
    side: 'front',
    blob: makeBlob('ORPHAN-FOR-B1'),
    mimeType: 'image/jpeg'
  });

  assert.equal(await readBlobText(await dbMod.getThumbnailBlob('u1', 'B0001')), 'ORPHAN-FOR-B1');
  // Even without 2nd arg stampId, resolves via stampsStore uuid->id safely
  assert.equal(await readBlobText(await dbMod.getThumbnailBlob('u1')), 'ORPHAN-FOR-B1');
});

// T12: Atomic rollback on mid-transaction storage write failure
test('T12: Mid-transaction IndexedDB error rolls back all stamps and images atomically', async () => {
  await clearDbState();
  await seedStamp({ id: 'B0001', uuid: 'u1', megnevezes: 'Stabil' }, makeBlob('STABLE-IMG'), null);

  idbHarness.setFailOnImagePutAt(2); // Succeed on 1st image put, throw on 2nd image put
  await assert.rejects(
    () =>
      dbMod.importBatchInTransaction([
        { record: { id: 'B0001', uuid: 'u1', megnevezes: 'Nem szabad mentődnie' }, frontBlob: makeBlob('NEW-1') },
        { record: { id: 'B0002', uuid: 'u2', megnevezes: 'Új sem mentődhet' }, frontBlob: makeBlob('NEW-2') }
      ]),
    /Injected IndexedDB write failure/
  );
  idbHarness.setFailOnImagePutAt(0);

  const stamps = await dbMod.getAllStamps();
  const images = await dbMod.getAllImages();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].megnevezes, 'Stabil');
  assert.equal(images.length, 1);
  assert.equal(await readBlobText(images[0].blob), 'STABLE-IMG');
});

// T13: exportImagesZipBlob names files {id}.jpg / {id}_h.jpg and prevents orphan overwrite
test('T13: exportImagesZipBlob uses {id}.jpg naming and blocks stale orphan images from overwriting active UUID photos', async () => {
  await clearDbState();
  await seedStamp(
    { id: 'B0001', uuid: 'u-active', megnevezes: 'Aktív' },
    makeBlob('ACTIVE-FRONT'),
    makeBlob('ACTIVE-BACK')
  );

  // Add orphan image AFTER active image in map iteration order, plus an unowned B9999 orphan
  const rawDb = idbHarness.getRawDatabase();
  rawDb.stores.get('images').records.set('dead-uuid_front', {
    id: 'dead-uuid_front',
    stampUuid: 'dead-uuid',
    stampId: 'B0001',
    side: 'front',
    blob: makeBlob('STALE-ORPHAN-OVERWRITE'),
    mimeType: 'image/jpeg'
  });
  rawDb.stores.get('images').records.set('ghost_front', {
    id: 'ghost_front',
    stampUuid: 'ghost-uuid',
    stampId: 'B9999',
    side: 'front',
    blob: makeBlob('GHOST'),
    mimeType: 'image/jpeg'
  });

  const { blob, count } = await exportMod.exportImagesZipBlob();
  assert.equal(count, 2);
  assert.ok(blob);

  const fflate = await exportMod.loadFflate();
  const unzipped = fflate.unzipSync(new Uint8Array(await blob.arrayBuffer()));
  assert.deepEqual(Object.keys(unzipped).sort(), ['B0001.jpg', 'B0001_h.jpg']);
  assert.equal(decodeJpegLabel(unzipped['B0001.jpg']), 'ACTIVE-FRONT');
  assert.equal(decodeJpegLabel(unzipped['B0001_h.jpg']), 'ACTIVE-BACK');
});

// T14: Full round-trip Export -> Clear -> Restore -> Merge with new CSV UUIDs -> Re-export
test('T14: Full export -> restore -> merge round-trip preserves UUIDs, filenames, and image bytes', async () => {
  await clearDbState();
  await seedStamp(
    { id: 'B0001', uuid: 'orig-uuid-1', megnevezes: 'Kossuth', ev: '1945' },
    makeBlob('K-FRONT'),
    makeBlob('K-BACK')
  );
  await seedStamp(
    { id: 'B0002', uuid: 'orig-uuid-2', megnevezes: 'Petőfi', ev: '1948' },
    makeBlob('P-FRONT'),
    null
  );

  const csvOut = await exportMod.exportCsvBlob();
  const zipOut = await exportMod.exportImagesZipBlob();
  assert.equal(csvOut.count, 2);
  assert.equal(zipOut.count, 3);

  const csvText = await csvOut.blob.text();
  const zipFile = {
    name: 'backup.zip',
    async arrayBuffer() {
      return zipOut.blob.arrayBuffer();
    }
  };

  // Clear and restore via replaceAll
  await clearDbState();
  await exportMod.importCollection({ csvFile: makeCsvFile(csvText), zipFile, replaceAll: true });

  // Merge edited CSV with completely replaced foreign UUIDs and no ZIP
  const editedCsv = [
    'id;uuid;év;megnevezes',
    'B0001;reimported-uuid-1;1945;Kossuth (ellenőrzött)',
    'B0002;reimported-uuid-2;1948;Petőfi (ellenőrzött)'
  ].join('\r\n');
  await exportMod.importCollection({ csvFile: makeCsvFile(editedCsv), replaceAll: false });

  const stamps = (await dbMod.getAllStamps()).sort((a, b) => a.id.localeCompare(b.id));
  assert.equal(stamps.length, 2);
  assert.equal(stamps[0].uuid, 'orig-uuid-1');
  assert.equal(stamps[0].megnevezes, 'Kossuth (ellenőrzött)');
  assert.equal(stamps[1].uuid, 'orig-uuid-2');
  assert.equal(stamps[1].megnevezes, 'Petőfi (ellenőrzött)');

  const zip2 = await exportMod.exportImagesZipBlob();
  const fflate = await exportMod.loadFflate();
  const entries2 = fflate.unzipSync(new Uint8Array(await zip2.blob.arrayBuffer()));
  assert.deepEqual(Object.keys(entries2).sort(), ['B0001.jpg', 'B0001_h.jpg', 'B0002.jpg']);
  assert.equal(decodeJpegLabel(entries2['B0001.jpg']), 'K-FRONT');
  assert.equal(decodeJpegLabel(entries2['B0001_h.jpg']), 'K-BACK');
  assert.equal(decodeJpegLabel(entries2['B0002.jpg']), 'P-FRONT');
});

// T15: End-to-end saveStampWithImages -> importCollection merge -> getThumbnailBlob + getImagesForStamp + ZIP export
test('T15: saveStampWithImages + importCollection merge keeps getThumbnailBlob, getImagesForStamp, and ZIP export aligned', async () => {
  await clearDbState();
  const saved = await seedStamp(
    { megnevezes: 'Első felvétel', ev: '1970' },
    makeBlob('S-FRONT'),
    makeBlob('S-BACK')
  );
  assert.equal(saved.id, 'B0001');
  assert.ok(saved.uuid);

  const mergeCsv = `id;uuid;megnevezes;megjegyzés\r\nB0001;other-device-uuid;Frissített felvétel;Megjegyzés OK`;
  await exportMod.importCollection({ csvFile: makeCsvFile(mergeCsv) });

  const all = await dbMod.getAllStamps();
  assert.equal(all.length, 1);
  assert.equal(all[0].uuid, saved.uuid);
  assert.equal(all[0].megjegyzes, 'Megjegyzés OK');

  const thumb = await dbMod.getThumbnailBlob(all[0].uuid, all[0].id);
  assert.equal(await readBlobText(thumb), 'S-FRONT');

  const pair = await dbMod.getImagesForStamp(all[0].uuid, all[0].id);
  assert.equal(await readBlobText(pair.front?.blob), 'S-FRONT');
  assert.equal(await readBlobText(pair.back?.blob), 'S-BACK');

  const zipRes = await exportMod.exportImagesZipBlob();
  assert.equal(zipRes.count, 2);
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

console.log(`\nSummary: ${passed}/${tests.length} P0 data integrity tests passed.`);
