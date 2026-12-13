import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  assessImageSimilarity,
  computeSha256Hex,
  computeVisualHashesFromRgba,
  formatShortHash
} from '../image-similarity.js';

const rootDir = process.cwd();
const PLAYWRIGHT_CORE = '/usr/local/share/bun-global/node_modules/playwright-core/index.js';
const CHROMIUM_EXEC =
  '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell';

/**
 * Generates an RGBA pixel buffer (width x height) for deterministic synthetic test images.
 * @param {number} width
 * @param {number} height
 * @param {(x: number, y: number, w: number, h: number) => [number, number, number]} pixelFn
 */
function makeRgbaPattern(width, height, pixelFn) {
  const buf = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = pixelFn(x, y, width, height);
      const idx = (y * width + x) * 4;
      buf[idx] = Math.max(0, Math.min(255, Math.round(r)));
      buf[idx + 1] = Math.max(0, Math.min(255, Math.round(g)));
      buf[idx + 2] = Math.max(0, Math.min(255, Math.round(b)));
      buf[idx + 3] = 255;
    }
  }
  return buf;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaToPng(width, height, rgba) {
  const rawRows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 4 + 1);
    rawRows[rowStart] = 0; // filter none
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(
      rawRows,
      rowStart + 1
    );
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(rawRows);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function createExtendedIdbHarness() {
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
  }

  class MockIndexHandle {
    constructor(store, indexDef, tx) {
      this.store = store;
      this.indexDef = indexDef;
      this.tx = tx;
    }

    getAllKeys(query) {
      return this.tx._enqueue(() => {
        const keys = [];
        for (const [pk, rec] of this.store.records.entries()) {
          if (rec && rec[this.indexDef.keyPath] === query) {
            keys.push(pk);
          }
        }
        return keys;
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

    getAllKeys() {
      return this.tx._enqueue(() => Array.from(this.store.records.keys()));
    }

    put(record) {
      return this.tx._enqueue(() => {
        const pk = record[this.store.keyPath];
        this.store.records.set(pk, { ...record });
        return pk;
      });
    }

    delete(key) {
      return this.tx._enqueue(() => {
        this.store.records.delete(key);
      });
    }

    openCursor() {
      const entries = Array.from(this.store.records.values()).map((r) => ({ ...r }));
      let idx = 0;
      const req = {
        result: null,
        error: null,
        onsuccess: null,
        onerror: null
      };

      const step = () => {
        this.tx._pending += 1;
        queueMicrotask(() => {
          try {
            if (idx < entries.length) {
              const value = entries[idx];
              idx += 1;
              req.result = {
                key: value[this.store.keyPath],
                value,
                continue() {
                  step();
                }
              };
            } else {
              req.result = null;
            }
            if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
          } catch (err) {
            req.error = err;
            if (typeof req.onerror === 'function') req.onerror({ target: req });
          } finally {
            this.tx._pending -= 1;
            this.tx._maybeComplete();
          }
        });
      };

      step();
      return req;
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
      this._scheduledFinish = false;
    }

    objectStore(name) {
      const store = this.db.stores.get(name);
      if (!store) throw new Error(`ObjectStore not found: ${name}`);
      return new MockObjectStoreHandle(store, this);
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
        try {
          req.result = fn();
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
        } catch (err) {
          req.error = err;
          this.error = err;
          if (typeof req.onerror === 'function') req.onerror({ target: req });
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
            req.transaction = new MockTransaction(db, [], 'versionchange');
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

test('IMG-01: computeSha256Hex & formatShortHash produce deterministic lowercase digests', async () => {
  const bytesA = new Uint8Array([1, 2, 3, 4, 5]);
  const bytesB = new Uint8Array([1, 2, 3, 4, 6]);
  const shaA1 = await computeSha256Hex(bytesA);
  const shaA2 = await computeSha256Hex(new Blob([bytesA]));
  const shaB = await computeSha256Hex(bytesB);

  assert.equal(shaA1.length, 64);
  assert.equal(shaA1, shaA2);
  assert.notEqual(shaA1, shaB);
  assert.equal(formatShortHash(shaA1, 10), `${shaA1.slice(0, 10)}…`);
  assert.equal(formatShortHash('', 10), '—');
});

test('IMG-02: computeVisualHashesFromRgba & assessImageSimilarity distinguish exact, brightness-shifted similar, unrelated, and flat images', () => {
  // Pattern A: Stamp frame + central oval emblem + diagonal ribbon + top denomination box
  const rgbaA = makeRgbaPattern(64, 64, (x, y) => {
    const border = x < 6 || x >= 58 || y < 6 || y >= 58;
    if (border) return [236, 230, 214];
    if (x < 22 && y < 22) return [32, 64, 128];
    const dx = x - 34;
    const dy = y - 34;
    if (dx * dx + dy * dy < 14 * 14) return [184, 46, 42];
    return y > 48 ? [90, 70, 50] : [215, 190, 125];
  });
  const visA = computeVisualHashesFromRgba(rgbaA, 64, 64);

  // Pattern A-shifted: slightly warmer/brighter exposure + minor JPEG-like perturbation
  const rgbaAShifted = makeRgbaPattern(64, 64, (x, y) => {
    const border = x < 6 || x >= 58 || y < 6 || y >= 58;
    if (border) return [242, 236, 222];
    if (x < 22 && y < 22) return [40, 74, 138];
    const dx = x - 34;
    const dy = y - 34;
    if (dx * dx + dy * dy < 14 * 14) return [196, 56, 50];
    return y > 48 ? [100, 80, 58] : [222, 198, 135];
  });
  const visAShifted = computeVisualHashesFromRgba(rgbaAShifted, 64, 64);

  // Pattern B: Completely different bright green/gold gradient checkerboard
  const rgbaB = makeRgbaPattern(64, 64, (x, y) => {
    const cell = (Math.floor(x / 16) + Math.floor(y / 16)) % 2 === 0;
    return cell ? [30, 165, 70] : [240, 210, 45];
  });
  const visB = computeVisualHashesFromRgba(rgbaB, 64, 64);

  // Exact SHA-256 match
  const exactShaMatch = assessImageSimilarity(
    { sha256: 'a'.repeat(64), rawSha256: 'a'.repeat(64), ...visA },
    { sha256: 'a'.repeat(64), rawSha256: 'a'.repeat(64), ...visA }
  );
  assert.equal(exactShaMatch?.matchKind, 'exact');
  assert.equal(exactShaMatch?.similarity, 100);

  // Different SHA-256, nearly identical visual layout
  const visualMatch = assessImageSimilarity(
    { sha256: '1'.repeat(64), rawSha256: '1'.repeat(64), ...visA },
    { sha256: '2'.repeat(64), rawSha256: '2'.repeat(64), ...visAShifted }
  );
  assert.ok(visualMatch, 'Expected visual similarity match for brightness-shifted copy');
  assert.ok(visualMatch.similarity >= 85);

  // Unrelated pattern B must NOT match pattern A
  const unrelatedMatch = assessImageSimilarity(
    { sha256: '1'.repeat(64), rawSha256: '1'.repeat(64), ...visA },
    { sha256: '3'.repeat(64), rawSha256: '3'.repeat(64), ...visB }
  );
  assert.equal(unrelatedMatch, null);

  // Two distinct solid colors guarded by flat check + colorSig
  const flatRed = computeVisualHashesFromRgba(
    makeRgbaPattern(16, 16, () => [200, 30, 30]),
    16,
    16
  );
  const flatBlue = computeVisualHashesFromRgba(
    makeRgbaPattern(16, 16, () => [30, 60, 210]),
    16,
    16
  );
  assert.equal(flatRed.isFlat, true);
  assert.equal(flatBlue.isFlat, true);
  assert.equal(
    assessImageSimilarity(
      { sha256: '4'.repeat(64), rawSha256: '4'.repeat(64), ...flatRed },
      { sha256: '5'.repeat(64), rawSha256: '5'.repeat(64), ...flatBlue }
    ),
    null
  );
});

test('IMG-03: db image hash index persists, backfills legacy images, detects duplicates, and prunes on delete', async () => {
  const idbHarness = createExtendedIdbHarness();
  const storageMap = new Map();
  globalThis.indexedDB = idbHarness.indexedDB;
  globalThis.localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
    clear: () => storageMap.clear()
  };

  const dbMod = await import('../db.js');
  await dbMod.openDB();
  idbHarness.resetAll();

  const rgba1 = makeRgbaPattern(32, 32, (x, y) => ((x + y) % 8 < 4 ? [180, 40, 40] : [245, 240, 225]));
  const vis1 = computeVisualHashesFromRgba(rgba1, 32, 32);
  const blob1 = new Blob([new Uint8Array([10, 20, 30, 40])], { type: 'image/jpeg' });
  const sha1 = await computeSha256Hex(blob1);

  const saved = await dbMod.saveStampWithImages(
    {
      megnevezes: 'Teszt Bélyeg 1',
      ev: '1956',
      tipus: 'egyedi',
      allapot: 'postatiszta',
      db: 2
    },
    {
      frontAction: 'set',
      frontBlob: blob1,
      frontHashes: { sha256: sha1, rawSha256: sha1, ...vis1, width: 32, height: 32 },
      backAction: 'delete'
    }
  );

  const dupExact = await dbMod.findPotentialDuplicateImages({
    sha256: sha1,
    rawSha256: sha1,
    ...vis1
  });
  assert.equal(dupExact.totalMatches, 1);
  assert.equal(dupExact.hasExactMatch, true);
  assert.equal(dupExact.matches[0].stampId, saved.id);
  assert.equal(dupExact.matches[0].hashes.dhash, vis1.dhash);

  // Self exclusion when editing
  const selfSkip = await dbMod.findPotentialDuplicateImages(
    { sha256: sha1, rawSha256: sha1, ...vis1 },
    { excludeStampId: saved.id }
  );
  assert.equal(selfSkip.totalMatches, 0);

  // Backfill test for legacy image without hashes
  const legacyBlob = new Blob([new Uint8Array([99, 88, 77, 66])], { type: 'image/jpeg' });
  const legacySaved = await dbMod.saveStampWithImages(
    {
      megnevezes: 'Legacy Bélyeg',
      ev: '1960',
      tipus: 'egyedi',
      allapot: 'pecsétes'
    },
    {
      frontAction: 'set',
      frontBlob: legacyBlob,
      backAction: 'delete'
    }
  );

  const backfilled = await dbMod.backfillMissingImageHashes(async (b) => ({
    sha256: await computeSha256Hex(b),
    rawSha256: await computeSha256Hex(b),
    dhash: '0f0f0f0f0f0f0f0f',
    ahash: 'f0f0f0f0f0f0f0f0',
    colorSig: '646464646464',
    isFlat: false,
    width: 100,
    height: 100
  }));
  assert.equal(backfilled, 1);

  const legacySha = await computeSha256Hex(legacyBlob);
  const foundLegacy = await dbMod.findPotentialDuplicateImages({
    sha256: legacySha,
    rawSha256: legacySha,
    dhash: '0f0f0f0f0f0f0f0f',
    ahash: 'f0f0f0f0f0f0f0f0',
    colorSig: '646464646464'
  });
  assert.equal(foundLegacy.totalMatches, 1);
  assert.equal(foundLegacy.matches[0].stampId, legacySaved.id);

  // Delete stamp must prune hash index entries
  await dbMod.deleteStampWithImages(saved.id, saved.uuid);
  const afterDelete = await dbMod.findPotentialDuplicateImages({
    sha256: sha1,
    rawSha256: sha1,
    ...vis1
  });
  assert.equal(afterDelete.totalMatches, 0);
});

test('IMG-04: Browser E2E verifies image hash index badges, image duplicate modal options, and 320px responsiveness', async (t) => {
  if (!fs.existsSync(PLAYWRIGHT_CORE) || !fs.existsSync(CHROMIUM_EXEC)) {
    t.skip('Playwright Chromium unavailable in this environment');
    return;
  }

  execFileSync('npx', ['vite', 'build'], { cwd: rootDir, stdio: 'pipe' });

  const pw = await import(PLAYWRIGHT_CORE);
  const chromium = pw.chromium || pw.default.chromium;

  // Build crisp test PNGs in memory
  const rgbaStampA = makeRgbaPattern(96, 96, (x, y) => {
    const border = x < 10 || x >= 86 || y < 10 || y >= 86;
    if (border) return [245, 240, 228];
    const stripe = Math.floor((x + y) / 12) % 2 === 0;
    const centerEmblem = x >= 34 && x < 62 && y >= 28 && y < 68;
    if (centerEmblem) return [190, 44, 42];
    return stripe ? [34, 68, 128] : [220, 195, 130];
  });
  const rgbaStampASimilar = makeRgbaPattern(96, 96, (x, y) => {
    const border = x < 10 || x >= 86 || y < 10 || y >= 86;
    if (border) return [248, 244, 232];
    const stripe = Math.floor((x + y) / 12) % 2 === 0;
    const centerEmblem = x >= 34 && x < 62 && y >= 28 && y < 68;
    if (centerEmblem) return [205, 58, 54]; // Slightly brighter crimson
    return stripe ? [44, 78, 138] : [228, 204, 142];
  });
  const rgbaStampDifferent = makeRgbaPattern(96, 96, (x, y) => {
    const quadrant = (x < 48 ? 1 : 0) + (y < 48 ? 2 : 0);
    if (quadrant === 0) return [30, 150, 75];
    if (quadrant === 1) return [230, 195, 45];
    if (quadrant === 2) return [60, 180, 160];
    return [40, 90, 60];
  });

  const pngStampA = encodeRgbaToPng(96, 96, rgbaStampA);
  const pngStampASimilar = encodeRgbaToPng(96, 96, rgbaStampASimilar);
  const pngStampDifferent = encodeRgbaToPng(96, 96, rgbaStampDifferent);

  const tmpDir = fs.mkdtempSync(path.join('/tmp', 'belyegtar-img-e2e-'));
  const fileA = path.join(tmpDir, 'stamp_a.png');
  const fileASimilar = path.join(tmpDir, 'stamp_a_similar.png');
  const fileDifferent = path.join(tmpDir, 'stamp_diff.png');
  fs.writeFileSync(fileA, pngStampA);
  fs.writeFileSync(fileASimilar, pngStampASimilar);
  fs.writeFileSync(fileDifferent, pngStampDifferent);

  const mimeMap = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml'
  };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    let pathname = reqUrl.pathname;
    if (pathname === '/') pathname = '/index.html';
    const filePath = path.join(rootDir, 'dist', pathname);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const baseUrl = `http://127.0.0.1:${port}/`;

  const browser = await chromium.launch({
    executablePath: CHROMIUM_EXEC,
    args: ['--no-sandbox']
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 }
    });
    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // 1. Create B0001 with Stamp A image -> verify hash index badges appear next to image
    await page.click('#top-new-btn');
    await page.waitForSelector('#view-form:not([hidden])');
    await page.setInputFiles('#front-file-input', fileA);
    await page.waitForSelector('#front-photo-hash-index:not([hidden])');

    const slotHashes = await page.evaluate(() => ({
      text: document.getElementById('front-photo-hash-index')?.textContent || '',
      chips: document.querySelectorAll('#front-photo-hash-index .hash-chip').length
    }));
    assert.equal(slotHashes.chips, 2);
    assert.match(slotHashes.text, /SHA-256/);
    assert.match(slotHashes.text, /Vizuális/);

    await page.fill('#field-megnevezes', 'Kossuth Eredeti Bélyeg');
    await page.fill('#field-ev', '1956');
    await page.fill('#field-db', '2');
    await page.click('#form-save-btn');
    await page.waitForSelector('#view-list:not([hidden])');

    // 2. Open B0001 detail modal -> verify hash index badges render next to saved photo
    await page.click('.stamp-card[data-open-id="B0001"]');
    await page.waitForSelector('#detail-modal:not([hidden])');
    await page.waitForSelector('#detail-modal [data-detail-hash-side="front"]:not([hidden])');
    const detailHashText = await page
      .locator('#detail-modal [data-detail-hash-side="front"]')
      .textContent();
    assert.match(detailHashText || '', /SHA-256/);
    assert.match(detailHashText || '', /Vizuális/);
    await page.click('#detail-close-btn');
    await page.waitForSelector('#detail-modal', { state: 'hidden' });

    // 3. Create B0002 & upload exact duplicate Stamp A -> #image-duplicate-modal opens
    await page.click('#top-new-btn');
    await page.waitForSelector('#view-form:not([hidden])');
    await page.setInputFiles('#front-file-input', fileA);
    await page.waitForSelector('#image-duplicate-modal:not([hidden])');

    const exactModalText = await page.locator('#image-duplicate-modal').textContent();
    assert.match(exactModalText || '', /Azonos kép található/);
    assert.match(exactModalText || '', /B0001/);
    assert.match(exactModalText || '', /100% egyezés/);
    assert.match(exactModalText || '', /SHA-256/);
    assert.match(exactModalText || '', /Darabszám növelése \(2 → 3 db\)/);
    assert.match(exactModalText || '', /Meglévő szerkesztése/);

    // Test "Másik kép választása" discards the duplicate photo
    await page.click('#image-duplicate-discard-btn');
    await page.waitForSelector('#image-duplicate-modal', { state: 'hidden' });
    const afterDiscard = await page.evaluate(() => ({
      imgHidden: document.getElementById('front-preview-img')?.hidden,
      hashHidden: document.getElementById('front-photo-hash-index')?.hidden
    }));
    assert.equal(afterDiscard.imgHidden, true);
    assert.equal(afterDiscard.hashHidden, true);

    // 4. Upload visually similar Stamp A variant -> modal opens -> keep image!
    await page.setInputFiles('#front-file-input', fileASimilar);
    await page.waitForSelector('#image-duplicate-modal:not([hidden])');
    const similarModalText = await page.locator('#image-duplicate-modal').textContent();
    assert.match(similarModalText || '', /B0001/);
    assert.match(similarModalText || '', /egyezés/);

    await page.click('#image-duplicate-keep-btn');
    await page.waitForSelector('#image-duplicate-modal', { state: 'hidden' });
    assert.equal(
      await page.evaluate(() => document.getElementById('front-photo-hash-index')?.hidden),
      false
    );

    // 5. Upload matching Stamp A image to BACK slot -> self front-vs-back warning triggers!
    await page.setInputFiles('#back-file-input', fileA);
    await page.waitForSelector('#image-duplicate-modal:not([hidden])');
    const selfSlotModalText = await page.locator('#image-duplicate-modal').textContent();
    assert.match(selfSlotModalText || '', /Jelenlegi űrlap/);
    await page.click('#image-duplicate-discard-btn');
    await page.waitForSelector('#image-duplicate-modal', { state: 'hidden' });

    // Upload completely different image to back slot -> NO warning modal -> save B0002 cleanly
    await page.setInputFiles('#back-file-input', fileDifferent);
    await page.waitForSelector('#back-photo-hash-index:not([hidden])');
    await page.fill('#field-megnevezes', 'Eltérő színárnyalatú példány');
    await page.fill('#field-ev', '1957');
    await page.click('#form-save-btn');
    await page.waitForSelector('#view-list:not([hidden])');

    const listAfterTwo = await page.locator('#stamp-list-container').textContent();
    assert.match(listAfterTwo || '', /B0002/);

    // 6. On 320px narrow viewport, upload duplicate Stamp A -> verify 0 overflow -> increment existing B0001!
    await page.setViewportSize({ width: 320, height: 640 });
    await page.click('#top-new-btn');
    await page.waitForSelector('#view-form:not([hidden])');
    await page.setInputFiles('#front-file-input', fileA);
    await page.waitForSelector('#image-duplicate-modal:not([hidden])');

    const overflowCheck = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth
    }));
    assert.ok(
      overflowCheck.scrollWidth <= overflowCheck.innerWidth + 1,
      `Expected no horizontal overflow at 320px, got ${overflowCheck.scrollWidth} > ${overflowCheck.innerWidth}`
    );

    await page.click('[data-img-dup-action="increment-existing"][data-img-dup-index="0"]');
    await page.waitForSelector('#image-duplicate-modal', { state: 'hidden' });
    await page.waitForSelector('#view-list:not([hidden])');

    const listAfterInc = await page.locator('#stamp-list-container').textContent();
    assert.match(listAfterInc || '', /3 db/);

    // 7. Upload Stamp A again -> test "Meglévő szerkesztése" opens B0001 editor with hash badges loaded
    await page.click('#top-new-btn');
    await page.waitForSelector('#view-form:not([hidden])');
    await page.setInputFiles('#front-file-input', fileA);
    await page.waitForSelector('#image-duplicate-modal:not([hidden])');
    await page.click('[data-img-dup-action="open-existing"][data-img-dup-index="0"]');
    await page.waitForSelector('#image-duplicate-modal', { state: 'hidden' });

    const editId = await page.locator('#form-id-display').textContent();
    assert.equal(editId?.trim(), 'B0001');
    await page.waitForSelector('#front-photo-hash-index:not([hidden])');
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
