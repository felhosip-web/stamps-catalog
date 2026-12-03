import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { build as viteBuild } from 'vite';
import { installNodeWebWorker, spawnedNodeWorkers } from './helpers/node-web-worker.mjs';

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

function parseCspDirectives(html) {
  const match = /<meta\s+[^>]*http-equiv=["']Content-Security-Policy["'][^>]*content="([^"]+)"[^>]*>/i.exec(html);
  assert.ok(match, 'Expected <meta http-equiv="Content-Security-Policy"> tag in HTML');
  const raw = match[1].trim();
  const map = new Map();
  for (const part of raw.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const tokens = trimmed.split(/\s+/);
    const name = tokens[0].toLowerCase();
    const values = tokens.slice(1);
    map.set(name, values);
  }
  return { raw, map };
}

const idbHarness = createIdbHarness();
const localStorageMock = createStorageMock();
globalThis.indexedDB = idbHarness.indexedDB;
globalThis.localStorage = localStorageMock;
installNodeWebWorker();

const dbMod = await import('../db.js');
const exportMod = await import('../export.js');
const fflate = await exportMod.loadFflate();

async function clearDbState() {
  await dbMod.openDB();
  idbHarness.resetAll();
  localStorageMock.clear();
}

const rootDir = process.cwd();
let distBuildPromise = null;
function ensureDistBuild() {
  if (!distBuildPromise) {
    distBuildPromise = viteBuild({ root: rootDir, logLevel: 'silent' });
  }
  return distBuildPromise;
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// S01: package.json exact fflate version pin matching node_modules/fflate
test('SEC2-008-01: package.json pins exact fflate version matching installed node_modules/fflate', async () => {
  const rootPkg = JSON.parse(await fs.readFile(path.resolve(rootDir, 'package.json'), 'utf8'));
  const fflatePkg = JSON.parse(await fs.readFile(path.resolve(rootDir, 'node_modules/fflate/package.json'), 'utf8'));

  const spec = rootPkg?.dependencies?.fflate;
  assert.ok(spec, 'fflate must be listed under dependencies');
  assert.match(spec, /^\d+\.\d+\.\d+$/, `Expected exact semver without ^ or ~, got: ${spec}`);
  assert.equal(spec, fflatePkg.version);
});

// S02: bun.lock records exact fflate pin matching package.json and includes integrity hash
test('SEC2-008-02: bun.lock keeps exact fflate pin matching package.json with integrity hash', async () => {
  const rootPkg = JSON.parse(await fs.readFile(path.resolve(rootDir, 'package.json'), 'utf8'));
  const lockText = await fs.readFile(path.resolve(rootDir, 'bun.lock'), 'utf8');
  const pinnedVersion = rootPkg.dependencies.fflate;

  assert.match(lockText, new RegExp(`"fflate":\\s*"${pinnedVersion.replace(/\./g, '\\.')}"`));
  assert.match(lockText, new RegExp(`"fflate@${pinnedVersion.replace(/\./g, '\\.')}"[\\s\\S]*?"sha512-`));
});

// S03: zip-worker.js and export.js load fflate locally via static ESM imports with zero CDN URLs
test('SEC2-008-03: zip-worker.js and export.js import fflate locally with zero external CDN URLs', async () => {
  const workerSrc = await fs.readFile(path.resolve(rootDir, 'zip-worker.js'), 'utf8');
  const exportSrc = await fs.readFile(path.resolve(rootDir, 'export.js'), 'utf8');

  for (const [label, src] of [
    ['zip-worker.js', workerSrc],
    ['export.js', exportSrc]
  ]) {
    assert.equal(src.includes('cdn.jsdelivr.net'), false, `${label} must not reference cdn.jsdelivr.net`);
    assert.equal(src.includes('unpkg.com'), false, `${label} must not reference unpkg.com`);
    assert.equal(/https?:\/\/[^'"`\s]*fflate/i.test(src), false, `${label} must not fetch fflate from HTTP(S)`);
  }

  assert.match(workerSrc, /import\s+\{[^}]*\bUnzip\b[^}]*\bUnzipPassThrough\b[^}]*\bUnzipInflate\b[^}]*\}\s+from\s+['"]fflate['"]/);
  assert.match(exportSrc, /import\s+\{\s*zipSync\s*\}\s+from\s+['"]fflate['"]/);
  assert.equal(/\bUnzip\b/.test(exportSrc), false);
  assert.equal(/UnzipInflate|UnzipPassThrough|unzipSync/.test(exportSrc), false);
  assert.ok(exportSrc.includes("new Worker(new URL('./zip-worker.js', import.meta.url), { type: 'module' })"));
});

// S04: Production Vite dist/ bundle contains local fflate inside Worker bundle with zero external CDN references
test('SEC2-008-04: Production Vite dist/ build bundles fflate locally in zip-worker asset with zero CDN URLs', async () => {
  await ensureDistBuild();
  const distDir = path.resolve(rootDir, 'dist');
  const assetsDir = path.resolve(distDir, 'assets');
  const assetFiles = await fs.readdir(assetsDir);

  const workerAssets = assetFiles.filter((f) => /^zip-worker-.*\.js$/.test(f));
  const indexAssets = assetFiles.filter((f) => /^index-.*\.js$/.test(f));
  assert.equal(workerAssets.length >= 1, true, 'Expected built dist/assets/zip-worker-*.js');
  assert.equal(indexAssets.length >= 1, true, 'Expected built dist/assets/index-*.js');

  const workerBundle = await fs.readFile(path.resolve(assetsDir, workerAssets[0]), 'utf8');
  const indexBundle = await fs.readFile(path.resolve(assetsDir, indexAssets[0]), 'utf8');
  const distHtml = await fs.readFile(path.resolve(distDir, 'index.html'), 'utf8');

  for (const [label, content] of [
    [workerAssets[0], workerBundle],
    [indexAssets[0], indexBundle],
    ['dist/index.html', distHtml]
  ]) {
    assert.equal(content.includes('cdn.jsdelivr.net'), false, `${label} must not reference cdn.jsdelivr.net`);
    assert.equal(content.includes('unpkg.com'), false, `${label} must not reference unpkg.com`);
    assert.equal(/https?:\/\/[^'"`\s]*fflate/i.test(content), false, `${label} must not reference external fflate`);
  }

  // Verify bundled Worker actually contains compiled fflate Unzip/Inflate implementation (not bare specifier or stub)
  assert.equal(/from\s*["']fflate["']/.test(workerBundle), false, 'Built Worker must bundle fflate rather than leaving bare specifier');
  assert.ok(workerBundle.includes('Bélyeg') || workerBundle.includes('belyegtar-zip-worker-v1'));
  assert.equal(/\beval\s*\(/.test(workerBundle), false);
  assert.equal(/new\s+Function\s*\(/.test(workerBundle), false);
  assert.equal(/createObjectURL\s*\(\s*new\s+Blob/.test(workerBundle), false);
  assert.equal(/createObjectURL\s*\(\s*new\s+Blob/.test(indexBundle), false);
});

// S05: index.html and dist/index.html enforce strict Content Security Policy without unsafe-inline, unsafe-eval, wildcards, or JS CDNs
test('SEC2-008-05: index.html and dist/index.html declare strict CSP compatible with app runtime', async () => {
  await ensureDistBuild();
  const srcHtml = await fs.readFile(path.resolve(rootDir, 'index.html'), 'utf8');
  const distHtml = await fs.readFile(path.resolve(rootDir, 'dist/index.html'), 'utf8');

  for (const [label, html] of [
    ['index.html', srcHtml],
    ['dist/index.html', distHtml]
  ]) {
    const { raw, map } = parseCspDirectives(html);
    assert.equal(raw.includes('*'), false, `${label} CSP must not contain wildcard *`);
    assert.equal(raw.includes("'unsafe-inline'"), false, `${label} CSP must not permit 'unsafe-inline'`);
    assert.equal(raw.includes("'unsafe-eval'"), false, `${label} CSP must not permit 'unsafe-eval'`);
    assert.equal(raw.includes('cdn.jsdelivr.net'), false, `${label} CSP must not permit cdn.jsdelivr.net`);
    assert.equal(/(?:^|\s)https:(?:\s|;|$)/.test(raw), false, `${label} CSP must not permit generic https: wildcard`);

    assert.deepEqual(map.get('default-src'), ["'self'"]);
    assert.deepEqual(map.get('script-src'), ["'self'"]);
    assert.deepEqual(map.get('worker-src'), ["'self'"]);
    assert.deepEqual(map.get('style-src'), ["'self'", 'https://fonts.googleapis.com']);
    assert.deepEqual(map.get('font-src'), ["'self'", 'https://fonts.gstatic.com']);
    assert.deepEqual(map.get('img-src'), ["'self'", 'data:', 'blob:']);
    assert.deepEqual(map.get('connect-src'), ["'self'"]);
    assert.deepEqual(map.get('manifest-src'), ["'self'"]);
    assert.deepEqual(map.get('object-src'), ["'none'"]);
    assert.deepEqual(map.get('base-uri'), ["'self'"]);
    assert.deepEqual(map.get('form-action'), ["'self'"]);
  }
});

// S06: Source and built HTML/JS contain zero inline scripts, zero inline <style>, zero style="" attributes, and zero data: URIs
test('SEC2-008-06: Source and built HTML/JS avoid inline scripts, inline styles, and data: image URIs', async () => {
  await ensureDistBuild();
  const srcHtml = await fs.readFile(path.resolve(rootDir, 'index.html'), 'utf8');
  const distHtml = await fs.readFile(path.resolve(rootDir, 'dist/index.html'), 'utf8');
  const appSrc = await fs.readFile(path.resolve(rootDir, 'app.js'), 'utf8');

  for (const html of [srcHtml, distHtml]) {
    assert.equal(/<style\b/i.test(html), false, 'HTML must not contain <style> tags');
    assert.equal(/\sstyle\s*=/i.test(html), false, 'HTML must not contain style= attributes');
    assert.equal(/data:image\//i.test(html), false, 'HTML must not embed data:image/ URIs');
    const scriptTags = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
    assert.equal(scriptTags.length, 1, 'Expected exactly 1 external module <script> tag');
    assert.match(scriptTags[0], /^<script\b[^>]*\bsrc=/i);
  }

  assert.equal(/\sstyle\s*=\s*["'`]/i.test(appSrc), false, 'app.js HTML templates must not emit inline style= attributes');
});

// S07: service-worker.js and dist/service-worker.js remove jsDelivr and precache built Worker bundle
test('SEC2-008-07: Service Worker removes jsDelivr and dist/service-worker.js precaches built Worker and app assets', async () => {
  await ensureDistBuild();
  const rootSw = await fs.readFile(path.resolve(rootDir, 'service-worker.js'), 'utf8');
  const distSw = await fs.readFile(path.resolve(rootDir, 'dist/service-worker.js'), 'utf8');
  const assetFiles = await fs.readdir(path.resolve(rootDir, 'dist/assets'));
  const workerFile = assetFiles.find((f) => /^zip-worker-.*\.js$/.test(f));
  const indexFile = assetFiles.find((f) => /^index-.*\.js$/.test(f));
  const cssFile = assetFiles.find((f) => /^index-.*\.css$/.test(f));

  assert.equal(rootSw.includes('cdn.jsdelivr.net'), false);
  assert.equal(distSw.includes('cdn.jsdelivr.net'), false);
  assert.ok(workerFile && distSw.includes(`./assets/${workerFile}`), 'dist/service-worker.js must precache built zip-worker bundle');
  assert.ok(indexFile && distSw.includes(`./assets/${indexFile}`), 'dist/service-worker.js must precache built index bundle');
  assert.ok(cssFile && distSw.includes(`./assets/${cssFile}`), 'dist/service-worker.js must precache built CSS bundle');
  assert.equal(distSw.includes("'./zip-worker.js'") || distSw.includes('"./zip-worker.js"'), false);
});

// S08: GitHub Pages workflow runs locked dependency install, Vite build, and verifies bundled Worker output
test('SEC2-008-08: .github/workflows/pages.yml builds Vite bundle and verifies Worker output with zero CDN references', async () => {
  const pagesYml = await fs.readFile(path.resolve(rootDir, '.github/workflows/pages.yml'), 'utf8');

  assert.match(pagesYml, /bun install --frozen-lockfile/);
  assert.match(pagesYml, /npm run build/);
  assert.match(pagesYml, /zip-worker-\*\.js/);
  assert.match(pagesYml, /cdn\\?\.jsdelivr\\?\.net/);
  assert.equal(pagesYml.includes('cp -r dist _site'), true);
});

// S09: Live local-fflate Worker ZIP export & import round-trip (JPEG + PNG + WebP + UTF-8 CSV)
test('SEC2-008-09: ZIP export and Worker-based ZIP import round-trip cleanly using local fflate without CDN', async () => {
  await clearDbState();

  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
  const webpBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x12, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);

  await dbMod.saveStampWithImages(
    { id: 'B0001', uuid: 'u-s09-1', megnevezes: 'Teszt Bélyeg PNG', ev: '1965' },
    {
      frontAction: 'set',
      frontBlob: new Blob([jpegBytes], { type: 'image/jpeg' }),
      backAction: 'set',
      backBlob: new Blob([pngBytes], { type: 'image/png' })
    }
  );
  await dbMod.saveStampWithImages(
    { id: 'B0002', uuid: 'u-s09-2', megnevezes: 'Teszt Bélyeg WebP', ev: '1970' },
    {
      frontAction: 'set',
      frontBlob: new Blob([webpBytes], { type: 'image/webp' }),
      backAction: 'keep',
      backBlob: null
    }
  );

  const csvRes = await exportMod.exportCsvBlob();
  const zipRes = await exportMod.exportImagesZipBlob();
  assert.equal(csvRes.count, 2);
  assert.equal(zipRes.count, 3);
  assert.ok(zipRes.blob);

  const exportedEntries = fflate.unzipSync(new Uint8Array(await zipRes.blob.arrayBuffer()));
  assert.deepEqual(Object.keys(exportedEntries).sort(), ['B0001.jpg', 'B0001_h.png', 'B0002.webp']);

  await clearDbState();
  assert.equal((await dbMod.getAllStamps()).length, 0);

  const prevWorkers = spawnedNodeWorkers.length;
  const csvFile = /** @type {any} */ (new Blob([await csvRes.blob.arrayBuffer()], { type: 'text/csv' }));
  const zipFile = /** @type {any} */ (new Blob([await zipRes.blob.arrayBuffer()], { type: 'application/zip' }));

  const imported = await exportMod.importCollection({ csvFile, zipFile, replaceAll: true });
  assert.equal(imported.importedCount, 2);
  assert.equal(imported.imageCount, 3);
  assert.equal(spawnedNodeWorkers.length, prevWorkers + 1);

  const workerInst = spawnedNodeWorkers[spawnedNodeWorkers.length - 1];
  await workerInst.waitForExit();
  assert.equal(workerInst.terminated, true);

  const imgs1 = await dbMod.getImagesForStamp('u-s09-1', 'B0001');
  const imgs2 = await dbMod.getImagesForStamp('u-s09-2', 'B0002');
  assert.equal(imgs1.front.blob.type, 'image/jpeg');
  assert.equal(imgs1.back.blob.type, 'image/png');
  assert.equal(imgs2.front.blob.type, 'image/webp');
  assert.deepEqual(new Uint8Array(await imgs1.front.blob.arrayBuffer()), jpegBytes);
  assert.deepEqual(new Uint8Array(await imgs1.back.blob.arrayBuffer()), pngBytes);
  assert.deepEqual(new Uint8Array(await imgs2.front.blob.arrayBuffer()), webpBytes);
});

// S10: Existing Worker ZIP security invariants remain enforced with local fflate
test('SEC2-008-10: Local-fflate Worker still enforces magic bytes, path traversal rejection, and atomic DB preservation', async () => {
  await clearDbState();
  const safeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0xaa, 0xbb]);
  await dbMod.saveStampWithImages(
    { id: 'B0001', uuid: 'u-safe-1', megnevezes: 'Védett Bélyeg' },
    { frontAction: 'set', frontBlob: new Blob([safeJpeg], { type: 'image/jpeg' }), backAction: 'keep', backBlob: null }
  );

  // Magic byte mismatch
  const spoofedZip = fflate.zipSync({
    'B0002.jpg': new Uint8Array([0x3c, 0x73, 0x76, 0x67, 0x3e])
  });
  await assert.rejects(
    () => exportMod.importCollection({ zipFile: /** @type {any} */ (new Blob([spoofedZip])) }),
    /magic byte|nem érvényes/i
  );

  // Path traversal
  const traversalZip = fflate.zipSync({
    '../B0002.jpg': new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22])
  });
  await assert.rejects(
    () => exportMod.importCollection({ zipFile: /** @type {any} */ (new Blob([traversalZip])) }),
    /tiltott relatív útvonalkomponenst/i
  );

  // DB remained intact
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].megnevezes, 'Védett Bélyeg');
  const preserved = await dbMod.getImagesForStamp('u-safe-1', 'B0001');
  assert.deepEqual(new Uint8Array(await preserved.front.blob.arrayBuffer()), safeJpeg);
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

console.log(`\nSummary: ${passed}/${tests.length} SEC2-008 tests passed.`);
