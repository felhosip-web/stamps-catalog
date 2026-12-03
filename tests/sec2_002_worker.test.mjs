import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { Worker as NodeWorker } from 'node:worker_threads';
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
const OriginalWorkerClass = installNodeWebWorker();

const dbMod = await import('../db.js');
const exportMod = await import('../export.js');
const workerMod = await import('../zip-worker.js');
const fflate = await exportMod.loadFflate();

const makeBlob = (text, type = 'image/jpeg') => new Blob([new TextEncoder().encode(text)], { type });
const readBlobText = async (blob) => (blob ? new TextDecoder().decode(await blob.arrayBuffer()) : null);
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

// W01: Architecture, CSP compliance, PWA/pages config, unchanged limits, zero main-thread sync decoding
test('W01: Main thread has zero sync ZIP decoding/fallback, static module Worker syntax, CSP compliance, and intact limits', async () => {
  const exportSrc = await fs.readFile(path.resolve(process.cwd(), 'export.js'), 'utf8');
  const workerSrc = await fs.readFile(path.resolve(process.cwd(), 'zip-worker.js'), 'utf8');
  const swSrc = await fs.readFile(path.resolve(process.cwd(), 'service-worker.js'), 'utf8');
  const pagesSrc = await fs.readFile(path.resolve(process.cwd(), '.github/workflows/pages.yml'), 'utf8');

  // Verify static Vite-compatible Worker instantiation in export.js
  assert.ok(exportSrc.includes("new Worker(new URL('./zip-worker.js', import.meta.url), { type: 'module' })"));
  // Verify NO main-thread sync unzipping / fallback remains in export.js
  assert.equal(/\bUnzip\b/.test(exportSrc), false);
  assert.equal(/UnzipInflate|UnzipPassThrough|unzipSync|extractZipSafely/.test(exportSrc), false);

  // Verify CSP safety: no blob: URLs, no eval(), no new Function() in zip-worker.js or export.js
  assert.equal(/\beval\s*\(/.test(workerSrc), false);
  assert.equal(/new\s+Function\s*\(/.test(workerSrc), false);
  assert.equal(/URL\.createObjectURL/.test(workerSrc), false);
  assert.equal(workerSrc.includes('cdn.jsdelivr.net'), false);
  assert.match(workerSrc, /import\s+\{[^}]*\bUnzip\b[^}]*\}\s+from\s+['"]fflate['"]/);

  // Verify PWA service worker & GitHub Pages workflow include zip-worker.js
  assert.equal(swSrc.includes("'./zip-worker.js'"), true);
  assert.equal(pagesSrc.includes('zip-worker.js'), true);

  // Verify exact unchanged limits
  assert.deepEqual(exportMod.ZIP_IMPORT_LIMITS, {
    MAX_COMPRESSED_BYTES: 100 * 1024 * 1024,
    MAX_ENTRY_COUNT: 5000,
    MAX_TOTAL_UNCOMPRESSED_BYTES: 150 * 1024 * 1024,
    MAX_ENTRY_BYTES: 20 * 1024 * 1024,
    MAX_IMAGE_ENTRY_BYTES: 10 * 1024 * 1024,
    UNZIP_CHUNK_BYTES: 8 * 1024
  });
  assert.equal(exportMod.ZIP_READ_WINDOW_BYTES, 256 * 1024);
  assert.deepEqual(workerMod.ZIP_WORKER_LIMITS, exportMod.ZIP_IMPORT_LIMITS);
  assert.equal(workerMod.ZIP_READ_WINDOW_BYTES, 256 * 1024);
});

// W02: STORE + DEFLATE multi-image + Hungarian UTF-8 CSV executed inside real Worker thread
test('W02: Real Worker thread handles mixed STORE/DEFLATE multi-image ZIP and Hungarian UTF-8 CSV cleanly', async () => {
  await clearDbState();
  const prevCount = spawnedNodeWorkers.length;

  const csv =
    'id;uuid;megnevezes;megjegyzes\r\n' +
    'B0001;u-w1;Árvíztűrő tükörfúrógép;őűÁÉŐŰ\r\n' +
    'B0002;u-w2;Második tétel;próba\r\n';
  const img1Front = new Uint8Array(64 * 1024).fill(0x11);
  img1Front.set([0xff, 0xd8, 0xff, 0xe0], 0);
  const img1Back = new Uint8Array(64 * 1024).fill(0x22);
  img1Back.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const img2Front = new Uint8Array(48 * 1024).fill(0x33);
  img2Front.set([0x52, 0x49, 0x46, 0x46, 0x00, 0xc0, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50], 0);

  const zipped = fflate.zipSync({
    'backup.csv': [new TextEncoder().encode(csv), { level: 6 }],
    'B0001.jpg': [img1Front, { level: 0 }],
    'B0001_h.png': [img1Back, { level: 6 }],
    'B0002.webp': [img2Front, { level: 6 }]
  });

  // Pass native Blob directly so Worker reads via zipFile.slice() without main-thread read-slice RPC
  const nativeZipBlob = new Blob([zipped], { type: 'application/zip' });
  let stats = null;

  const res = await exportMod.importCollection(
    { zipFile: /** @type {any} */ (nativeZipBlob) },
    {
      onStats: (s) => {
        stats = s;
      }
    }
  );

  assert.equal(res.importedCount, 2);
  assert.equal(res.imageCount, 3);
  assert.equal(spawnedNodeWorkers.length, prevCount + 1);
  const workerInst = spawnedNodeWorkers[spawnedNodeWorkers.length - 1];
  assert.equal(workerInst.scriptUrl.endsWith('/zip-worker.js'), true);
  assert.deepEqual(workerInst.postedMessages, ['start']); // Native Blob cloned directly; zero read-slice RPC!
  assert.equal(stats.workerExecuted, true);
  assert.equal(stats.workerTerminated, true);
  assert.equal(stats.entriesCompleted, 4);
  await workerInst.waitForExit();
  assert.equal(workerInst.terminated, true);

  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.find((s) => s.id === 'B0001')?.megnevezes, 'Árvíztűrő tükörfúrógép');
  assert.equal(stamps.find((s) => s.id === 'B0001')?.megjegyzes, 'őűÁÉŐŰ');
  const p1 = await dbMod.getImagesForStamp('u-w1', 'B0001');
  const p2 = await dbMod.getImagesForStamp('u-w2', 'B0002');
  assert.equal(p1.front.blob.type, 'image/jpeg');
  assert.equal(p1.back.blob.type, 'image/png');
  assert.equal(p2.front.blob.type, 'image/webp');
  assert.deepEqual(new Uint8Array(await p1.front.blob.arrayBuffer()), img1Front);
  assert.deepEqual(new Uint8Array(await p1.back.blob.arrayBuffer()), img1Back);
  assert.deepEqual(new Uint8Array(await p2.front.blob.arrayBuffer()), img2Front);
});

// W03: True OS-thread termination via worker.terminate() even while Worker thread is stuck in a blocking CPU loop
test('W03: User abort calls worker.terminate() and immediately kills a blocking Worker OS thread mid-computation', async () => {
  await clearDbState();
  await seedStamp({ id: 'B0001', uuid: 'u-safe', megnevezes: 'Védett' }, makeBlob('SAFE-F'));

  // SharedArrayBuffer incremented synchronously inside a blocking Worker CPU loop (simulating stuck Inflate.push)
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  let createdNodeWorker = null;

  const busyWorkerScript = `
    import { parentPort, workerData } from 'node:worker_threads';
    const arr = new Int32Array(workerData.sab);
    parentPort.on('message', (msg) => {
      if (msg && msg.type === 'start') {
        parentPort.postMessage({ type: 'ready', protocolVersion: '${exportMod.ZIP_WORKER_PROTOCOL_VERSION}' });
        // Intentionally synchronous infinite CPU loop (never returns to event loop on its own)
        while (true) {
          Atomics.add(arr, 0, 1);
        }
      }
    });
  `;

  class BlockingWorkerAdapter {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      this.onmessageerror = null;
      this.terminated = false;
      this._w = new NodeWorker(busyWorkerScript, {
        eval: true,
        workerData: { sab }
      });
      this._exitPromise = new Promise((res) => {
        this._w.on('exit', res);
      });
      this._w.on('message', (data) => {
        if (!this.terminated && typeof this.onmessage === 'function') this.onmessage({ data });
      });
      createdNodeWorker = this;
    }
    postMessage(msg) {
      if (!this.terminated) this._w.postMessage(msg);
    }
    terminate() {
      this.terminated = true;
      return this._w.terminate();
    }
    waitForExit() {
      return this._exitPromise;
    }
  }

  const controller = new AbortController();
  const fakeZip = new Blob([new Uint8Array(128)], { type: 'application/zip' });
  let stats = null;

  // Wait until Worker loop actually enters busy CPU execution (Atomics counter > 0), then abort!
  const abortTimer = setInterval(() => {
    if (Atomics.load(view, 0) > 0) {
      clearInterval(abortTimer);
      controller.abort();
    }
  }, 10);

  const startedAt = Date.now();
  await assert.rejects(
    () =>
      exportMod.importCollection(
        { zipFile: /** @type {any} */ (fakeZip), signal: controller.signal },
        {
          createWorker: () => /** @type {any} */ (new BlockingWorkerAdapter()),
          onStats: (s) => {
            stats = s;
          }
        }
      ),
    /meg lett szakítva/i
  );
  clearInterval(abortTimer);
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 2000, `Expected immediate abort, took ${elapsedMs}ms`);
  assert.ok(createdNodeWorker);
  assert.equal(createdNodeWorker.terminated, true);
  assert.equal(stats.aborted, true);
  assert.equal(stats.workerTerminated, true);

  const exitCode = await createdNodeWorker.waitForExit();
  assert.equal(exitCode, 1); // Node worker_threads forced termination code

  // Confirm SharedArrayBuffer counter stopped permanently after OS thread kill
  const countAtExit = Atomics.load(view, 0);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(Atomics.load(view, 0), countAtExit);

  // DB remained 100% untouched
  assert.equal((await dbMod.getAllStamps()).length, 1);
  assert.equal(await readBlobText(await dbMod.getThumbnailBlob('u-safe', 'B0001')), 'SAFE-F');
});

// W04: Real ZIP bomb terminates Worker thread cleanly and leaves zero trailing reads or DB writes
test('W04: Real zip-worker.js terminates on 120 MiB ZIP bomb and shuts down spawned Worker thread', async () => {
  await clearDbState();
  const prevCount = spawnedNodeWorkers.length;

  const bombPayload = new Uint8Array(120 * 1024 * 1024);
  bombPayload.set([0xff, 0xd8, 0xff, 0xe0], 0);
  const bomb = fflate.zipSync({ 'B0001.jpg': bombPayload }, { level: 9 });
  const bombBlob = new Blob([bomb], { type: 'application/zip' });
  let stats = null;

  await assert.rejects(
    () =>
      exportMod.importCollection(
        { zipFile: /** @type {any} */ (bombBlob) },
        {
          onStats: (s) => {
            stats = s;
          }
        }
      ),
    /10 MB korlátot/i
  );

  assert.equal(spawnedNodeWorkers.length, prevCount + 1);
  const w = spawnedNodeWorkers[spawnedNodeWorkers.length - 1];
  await w.waitForExit();
  assert.equal(w.terminated, true);
  assert.ok(w.terminateCallCount >= 1);
  assert.equal(stats.workerExecuted, true);
  assert.equal(stats.workerTerminated, true);
  assert.equal(stats.aborted, true);
  assert.equal((await dbMod.getAllImages()).length, 0);
});

// W05: Worker missing or startup failure fails safely with ZERO main-thread sync fallback
test('W05: Worker startup failure or missing Worker global fails cleanly with no main-thread fallback', async () => {
  await clearDbState();
  const validZip = fflate.zipSync({
    'data.csv': new TextEncoder().encode('id;uuid;megnevezes\r\nB0001;u-nofallback;Ne fusson'),
    'B0001.jpg': new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x49, 0x4d, 0x47])
  });
  const zipBlob = new Blob([validZip], { type: 'application/zip' });

  // Case A: Worker constructor missing (globalThis.Worker === undefined)
  /** @type {any} */ (globalThis).Worker = undefined;
  try {
    await assert.rejects(
      () => exportMod.importCollection({ zipFile: /** @type {any} */ (zipBlob) }),
      /Web Worker.*nem támogatja/i
    );
    assert.equal((await dbMod.getAllStamps()).length, 0);
  } finally {
    /** @type {any} */ (globalThis).Worker = OriginalWorkerClass;
  }

  // Case B: Worker instantiation throws (e.g. CSP worker-src error)
  await assert.rejects(
    () =>
      exportMod.importCollection(
        { zipFile: /** @type {any} */ (zipBlob) },
        {
          createWorker: () => {
            throw new Error('Refused to load worker script');
          }
        }
      ),
    /Web Worker.*indítása sikertelen/i
  );
  assert.equal((await dbMod.getAllStamps()).length, 0);
});

// W06: Worker runtime errors, messageerrors, and protocol version mismatch terminate Worker without hanging
test('W06: Worker runtime error, onmessageerror, and protocol version mismatch terminate Worker and reject cleanly', async () => {
  await clearDbState();
  const zipBlob = new Blob([new Uint8Array(32)], { type: 'application/zip' });

  const makeMockWorker = (behavior) => {
    const mw = {
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      terminated: false,
      postMessage() {
        queueMicrotask(() => behavior(mw));
      },
      terminate() {
        mw.terminated = true;
      }
    };
    return mw;
  };

  // Runtime error
  const errWorker = makeMockWorker((mw) => mw.onerror && mw.onerror({ message: 'Simulated OOM' }));
  await assert.rejects(
    () => exportMod.importCollection({ zipFile: /** @type {any} */ (zipBlob) }, { createWorker: () => /** @type {any} */ (errWorker) }),
    /futási hibával leállt/i
  );
  assert.equal(errWorker.terminated, true);
  assert.equal(errWorker.onmessage, null);
  assert.equal(errWorker.onerror, null);

  // Message deserialization error
  const msgErrWorker = makeMockWorker((mw) => mw.onmessageerror && mw.onmessageerror({}));
  await assert.rejects(
    () => exportMod.importCollection({ zipFile: /** @type {any} */ (zipBlob) }, { createWorker: () => /** @type {any} */ (msgErrWorker) }),
    /kommunikációja során/i
  );
  assert.equal(msgErrWorker.terminated, true);

  // Protocol mismatch (simulating stale SW Worker cache mismatch)
  const oldProtoWorker = makeMockWorker(
    (mw) => mw.onmessage && mw.onmessage({ data: { type: 'ready', protocolVersion: 'stale-v0' } })
  );
  await assert.rejects(
    () => exportMod.importCollection({ zipFile: /** @type {any} */ (zipBlob) }, { createWorker: () => /** @type {any} */ (oldProtoWorker) }),
    /Inkompatibilis ZIP-feldolgozó Worker verzió/i
  );
  assert.equal(oldProtoWorker.terminated, true);
});

// W07: Corrupt ZIP archive & corrupt DEFLATE image entry inside Worker leave existing DB 100% untouched
test('W07: Corrupt ZIP archive and corrupt DEFLATE image stream inside Worker fail cleanly with zero DB mutation', async () => {
  await clearDbState();
  await seedStamp({ id: 'B0001', uuid: 'u-protected', megnevezes: 'Védett bélyeg' }, makeBlob('KEEP-FRONT'));

  // Case A: Garbage bytes masquerading as a ZIP
  const corruptBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0xde, 0xad, 0xbe, 0xef]);
  await assert.rejects(
    () => exportMod.importCollection({ zipFile: /** @type {any} */ (new Blob([corruptBytes])) }),
    /feldolgozható|sérült|hibás/i
  );

  // Case B: Valid ZIP header around corrupted DEFLATE stream inside B0001.jpg
  const validZip = fflate.zipSync({ 'B0001.jpg': new Uint8Array(4096).fill(0x55) }, { level: 6 });
  const corruptedZip = new Uint8Array(validZip);
  // Corrupt compressed data byte right after local header ("B0001.jpg" -> 30 + 9 = offset 39)
  corruptedZip[42] ^= 0xff;
  corruptedZip[43] ^= 0xff;
  corruptedZip[44] ^= 0xff;

  await assert.rejects(
    () => exportMod.importCollection({ zipFile: /** @type {any} */ (new Blob([corruptedZip])) }),
    /sérült vagy hibásan tömörített/i
  );

  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].megnevezes, 'Védett bélyeg');
  assert.equal(await readBlobText(await dbMod.getThumbnailBlob('u-protected', 'B0001')), 'KEEP-FRONT');
});

// W08: Pre-aborted signal never spawns a Worker and preserves DB
test('W08: Pre-aborted AbortSignal rejects immediately without spawning Worker', async () => {
  await clearDbState();
  const prevCount = spawnedNodeWorkers.length;
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    () =>
      exportMod.importCollection({
        zipFile: /** @type {any} */ (new Blob([new Uint8Array(10)])),
        signal: controller.signal
      }),
    /meg lett szakítva/i
  );
  assert.equal(spawnedNodeWorkers.length, prevCount);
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

console.log(`\nSummary: ${passed}/${tests.length} SEC2-002-WORKER tests passed.`);
