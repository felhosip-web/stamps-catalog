import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {
  buildColnectApiUrl,
  buildColnectFormPatch,
  buildColnectImageProxyUrl,
  buildColnectItemWebUrl,
  buildWnsItemWebUrl,
  getColnectConfigFromEnv,
  isValidColnectImageUrl,
  normalizeColnectAuthMode,
  normalizeColnectSearchResponse,
  sanitizeColnectErrorMessage,
  searchColnectStamps
} from '../colnect-client.js';
import {
  assessStampDuplicate,
  normalizeColnectNumberInput,
  normalizeWnsNumberInput,
  validateStampFormInput
} from '../stamp-validation.js';
import { createApp } from '../server.ts';

const rootDir = process.cwd();
const PLAYWRIGHT_CORE = '/usr/local/share/bun-global/node_modules/playwright-core/index.js';
const CHROMIUM_EXEC =
  '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell';

// Tiny valid 1x1 PNG bytes for image proxy & E2E thumbnail tests
const PNG_1X1_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

function createFullIdbHarness() {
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
          if (key === undefined || (rec && rec[this.indexDef.keyPath] === key)) {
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
          if (key === undefined || (rec && rec[this.indexDef.keyPath] === key)) {
            out.push(pk);
          }
        }
        return out;
      });
    }

    openCursor() {
      const entries = Array.from(this.store.records.values())
        .map((r) => ({ ...r }))
        .sort((a, b) => String(b[this.indexDef.keyPath] || '').localeCompare(String(a[this.indexDef.keyPath] || '')));
      let idx = 0;
      const req = { result: null, error: null, onsuccess: null, onerror: null };
      const step = () => {
        this.tx._pending += 1;
        queueMicrotask(() => {
          try {
            if (idx < entries.length) {
              const value = entries[idx++];
              req.result = {
                key: value[this.indexDef.keyPath],
                primaryKey: value[this.store.keyPath],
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

    count() {
      return this.tx._enqueue(() => this.store.records.size);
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
        return undefined;
      });
    }

    clear() {
      return this.tx._enqueue(() => {
        this.store.records.clear();
        return undefined;
      });
    }

    openCursor() {
      const entries = Array.from(this.store.records.values()).map((r) => ({ ...r }));
      let idx = 0;
      const req = { result: null, error: null, onsuccess: null, onerror: null };
      const step = () => {
        this.tx._pending += 1;
        queueMicrotask(() => {
          try {
            if (idx < entries.length) {
              const value = entries[idx++];
              req.result = {
                key: value[this.store.keyPath],
                primaryKey: value[this.store.keyPath],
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
      const req = { result: undefined, error: null, onsuccess: null, onerror: null };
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

function createMockColnectFetch() {
  return async (rawUrl) => {
    const url = String(rawUrl);
    if (url.includes('/countries/cat/stamps')) {
      return new Response(JSON.stringify(['Magyarország', 'Ausztria', 'Németország']), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.includes('/item/cat/stamps/id/456789')) {
      return new Response(
        JSON.stringify({
          id: 456789,
          name: 'Kossuth Lajos 1 Ft (Colnect)',
          series_name: 'Szabadságharc hősei',
          issued_on: '1952-03-15',
          country_name: 'Magyarország',
          catalog_codes: 'Mi: HU 1230, WNS: HU001.52',
          face_value: '1',
          currency: 'Ft',
          front_picture: 765432,
          description: 'Mélynyomásos emlékkiadás'
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/list/cat/stamps/') && url.includes('PaginationTest')) {
      const items = Array.from({ length: 12 }, (_, idx) => ({
        id: 5000 + idx + 1,
        name: `Paginált bélyeg #${idx + 1}`,
        country: 'Magyarország',
        year: '1970',
        image_url: 'https://i.colnect.net/t/765/432/kossuth.jpg'
      }));
      return new Response(JSON.stringify({ items }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.includes('/list/cat/stamps/')) {
      return new Response(
        JSON.stringify([
          ['id', 'series', 'name', 'front_picture', 'back_picture', 'issued_on', 'catalog_codes', 'wns'],
          [
            456789,
            'Szabadságharc hősei',
            'Kossuth Lajos 1 Ft',
            'https://i.colnect.net/t/765/432/kossuth.jpg',
            '',
            '1952-03-15',
            'Mi: HU 1230',
            'HU001.52'
          ],
          [
            991122,
            'Magyar várak',
            'Visegrád 2 Ft',
            'https://i.colnect.net/t/991/122/visegrad.jpg',
            '',
            '1960',
            'Mi: HU 1655',
            'HU010.60'
          ]
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.startsWith('https://i.colnect.net/')) {
      return new Response(PNG_1X1_BYTES, {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Content-Length': String(PNG_1X1_BYTES.byteLength)
        }
      });
    }
    return new Response(JSON.stringify({ error: 'Not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' }
    });
  };
}

test('WNS-COLNECT-01: Form validation, URL extraction, and WNS/Colnect duplicate detection', () => {
  assert.equal(
    normalizeColnectNumberInput('https://colnect.com/hu/stamps/stamp/456789-kossuth-lajos'),
    '456789'
  );
  assert.equal(normalizeColnectNumberInput('  https://www.colnect.com/stamps/stamp/98765  '), '98765');
  assert.equal(normalizeWnsNumberInput('  hu001.52  '), 'hu001.52');

  const valid = validateStampFormInput({
    megnevezes: 'Kossuth Lajos 1 Ft',
    ev: '1952',
    db: '1',
    tipus: 'egyedi',
    allapot: 'postatiszta',
    wnsSzam: '  HU001.52  ',
    colnectSzam: 'https://colnect.com/hu/stamps/stamp/456789-kossuth'
  });
  assert.equal(valid.valid, true);
  assert.equal(valid.normalized.wnsSzam, 'HU001.52');
  assert.equal(valid.normalized.colnectSzam, '456789');

  const invalid = validateStampFormInput({
    megnevezes: 'Teszt bélyeg',
    ev: '1952',
    db: '1',
    tipus: 'egyedi',
    allapot: 'postatiszta',
    wnsSzam: 'HU<script>',
    colnectSzam: 'https://evil.example/123'
  });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.wnsSzam);
  assert.ok(invalid.errors.colnectSzam);

  const existing = {
    id: 'B0001',
    megnevezes: 'Teljesen más cím',
    ev: '1952',
    tipus: 'egyedi',
    allapot: 'postatiszta',
    wnsSzam: 'HU001.52',
    colnectSzam: '456789'
  };

  const colnectDup = assessStampDuplicate(
    {
      megnevezes: 'Másik elnevezés',
      colnectSzam: 'https://colnect.com/en/stamps/stamp/456789-kossuth',
      tipus: 'egyedi',
      allapot: 'postatiszta'
    },
    existing
  );
  assert.equal(colnectDup?.matchKind, 'exact');
  assert.ok(colnectDup?.reasons.includes('Azonos Colnect szám'));

  const wnsExactDup = assessStampDuplicate(
    {
      megnevezes: 'Harmadik elnevezés',
      wnsSzam: 'hu001.52',
      tipus: 'egyedi',
      allapot: 'postatiszta'
    },
    existing
  );
  assert.equal(wnsExactDup?.matchKind, 'exact');
  assert.ok(wnsExactDup?.reasons.includes('Azonos WNS szám'));

  const wnsDiffCondDup = assessStampDuplicate(
    {
      megnevezes: 'Harmadik elnevezés',
      wnsSzam: 'hu001.52',
      tipus: 'egyedi',
      allapot: 'pecsétes'
    },
    existing
  );
  assert.equal(wnsDiffCondDup?.matchKind, 'similar');
  assert.ok(wnsDiffCondDup?.reasons.includes('Azonos WNS szám'));
  assert.ok(wnsDiffCondDup?.reasons.includes('Eltérő állapot'));
});

test('WNS-COLNECT-02: colnect-client normalization (object + tabular), SSRF checks, error sanitization, and form patching', () => {
  // Tabular CAPI payload normalization
  const tabular = normalizeColnectSearchResponse(
    [
      ['id', 'series', 'name', 'front_picture', 'back_picture', 'issued_on', 'catalog_codes', 'wns'],
      [123456, 'Űrkutatás', 'Holdrakéta', 42001, '', '1969-07-20', 'Mi 2500, WNS: HU005.69', '']
    ],
    'en'
  );
  assert.equal(tabular.total, 1);
  assert.equal(tabular.items[0].colnectId, '123456');
  assert.equal(tabular.items[0].wnsNumber, 'HU005.69');
  assert.equal(tabular.items[0].year, '1969');
  assert.equal(tabular.items[0].series, 'Űrkutatás');
  assert.equal(tabular.items[0].colnectUrl, 'https://colnect.com/en/stamps/stamp/123456');
  assert.match(tabular.items[0].rawImageUrl, /^https:\/\/i\.colnect\.net\/t\/42\/001\//);

  // Object payload normalization with Michel / Scott / Yvert / colnect_id / thumbnail aliases
  const objectResp = normalizeColnectSearchResponse({
    items: [
      {
        colnect_id: '777888',
        name: 'Szent István',
        Country: 'Magyarország',
        Year: '1938',
        thumbnail: 'https://i.colnect.net/f/123/456/istvan.jpg',
        catalog_michel: '580',
        Scott: '525',
        Yvert: '560',
        WNS: 'HU099.38'
      }
    ]
  });
  assert.equal(objectResp.total, 1);
  assert.equal(objectResp.items[0].colnectId, '777888');
  assert.equal(objectResp.items[0].wnsNumber, 'HU099.38');
  assert.equal(objectResp.items[0].catalogMichel, '580');
  assert.equal(objectResp.items[0].catalogScott, '525');
  assert.equal(objectResp.items[0].catalogYvert, '560');
  assert.equal(objectResp.items[0].catalogCodes, 'Mi 580, Sc 525, Yv 560');

  // CAPI error strings throw clean sanitized errors
  assert.throws(() => normalizeColnectSearchResponse('Incorrect key'), /Colnect API kulcs/);
  assert.equal(
    sanitizeColnectErrorMessage('Request failed at https://api.colnect.net/hu/api/SECRET-XYZ-999/list', 'SECRET-XYZ-999'),
    'Request failed at https://api.colnect.net/hu/api/[REDACTED]/list'
  );

  // SSRF image URL allowlist
  assert.equal(isValidColnectImageUrl('https://i.colnect.net/t/123/456/stamp.jpg'), true);
  assert.equal(isValidColnectImageUrl('http://i.colnect.net/t/123/456/stamp.jpg'), false);
  assert.equal(isValidColnectImageUrl('https://127.0.0.1/secret'), false);
  assert.equal(isValidColnectImageUrl('https://localhost:3000/api/health'), false);
  assert.equal(isValidColnectImageUrl('https://evil.example/x.png'), false);
  assert.equal(isValidColnectImageUrl('https://user:pass@i.colnect.net/a.png'), false);
  assert.equal(isValidColnectImageUrl('https://i.colnect.net:8443/a.png'), false);

  assert.equal(
    buildColnectImageProxyUrl('https://i.colnect.net/t/123/456/stamp.jpg'),
    '/api/colnect/image?url=https%3A%2F%2Fi.colnect.net%2Ft%2F123%2F456%2Fstamp.jpg'
  );
  assert.equal(buildColnectImageProxyUrl('https://evil.example/a.jpg'), '');
  assert.equal(buildColnectItemWebUrl('123456', 'hu'), 'https://colnect.com/hu/stamps/stamp/123456');
  assert.equal(buildWnsItemWebUrl('HU 001.52'), 'https://www.wnsstamps.post/en/stamps/HU001.52');

  // Form patch: empty-only vs overwrite + includeNotes toggle
  const sampleItem = objectResp.items[0];
  const emptyOnlyPatch = buildColnectFormPatch(
    sampleItem,
    { megnevezes: 'Meglévő név', ev: '', colnectSzam: '' },
    'empty-only'
  );
  assert.equal(emptyOnlyPatch.patch.megnevezes, undefined);
  assert.deepEqual(emptyOnlyPatch.skippedFields, ['megnevezes']);
  assert.equal(emptyOnlyPatch.patch.ev, '1938');
  assert.equal(emptyOnlyPatch.patch.colnectSzam, '777888');
  assert.equal(emptyOnlyPatch.patch.wnsSzam, 'HU099.38');
  assert.equal(emptyOnlyPatch.patch.katalogusszam, 'Mi 580, Sc 525, Yv 560');
  assert.match(emptyOnlyPatch.patch.megjegyzes, /Ország: Magyarország/);

  const noNotesPatch = buildColnectFormPatch(
    sampleItem,
    {},
    'empty-only',
    { includeNotes: false }
  );
  assert.equal(noNotesPatch.patch.megjegyzes, undefined);

  const overwritePatch = buildColnectFormPatch(
    sampleItem,
    { megnevezes: 'Meglévő név', ev: '1900' },
    'overwrite'
  );
  assert.equal(overwritePatch.patch.megnevezes, 'Szent István');
  assert.equal(overwritePatch.patch.ev, '1938');

  // Env config defaults, auth modes, fine-tuning bounds, and URL builder
  assert.equal(getColnectConfigFromEnv({}).configured, false);
  assert.equal(getColnectConfigFromEnv({ COLNECT_API_KEY: 'abc123' }).configured, true);
  const tunedCfg = getColnectConfigFromEnv({
    COLNECT_API_KEY: 'abc123',
    COLNECT_TIMEOUT_MS: '999999',
    COLNECT_IMAGE_CACHE_SECONDS: '120',
    COLNECT_MIN_REQUEST_INTERVAL_MS: '750'
  });
  assert.equal(tunedCfg.timeoutMs, 20000);
  assert.equal(tunedCfg.imageCacheSeconds, 120);
  assert.equal(tunedCfg.minRequestIntervalMs, 750);
  assert.equal(getColnectConfigFromEnv({ COLNECT_TIMEOUT_MS: '500' }).timeoutMs, 2000);
  assert.equal(getColnectConfigFromEnv({ COLNECT_IMAGE_CACHE_SECONDS: '0' }).imageCacheSeconds, 0);
  assert.equal(normalizeColnectAuthMode('QUERY'), 'query');
  assert.equal(normalizeColnectAuthMode('bearer'), 'bearer');
  assert.equal(normalizeColnectAuthMode('invalid'), 'path');
  assert.equal(
    buildColnectApiUrl({ apiKey: 'k123', lang: 'hu', authMode: 'query', endpointSegments: ['list', 'cat', 'stamps'] }),
    'https://api.colnect.net/hu/api/list/cat/stamps?api_key=k123'
  );
  assert.equal(
    buildColnectApiUrl({ apiKey: 'k123', lang: 'hu', authMode: 'bearer', endpointSegments: ['list', 'cat', 'stamps'] }),
    'https://api.colnect.net/hu/api/list/cat/stamps'
  );
});

test('WNS-COLNECT-03: IndexedDB settings, search filter, duplicate scan, and CSV 17-col + legacy 15-col round-trip', async () => {
  const idbHarness = createFullIdbHarness();
  const storageMap = new Map();
  globalThis.indexedDB = idbHarness.indexedDB;
  globalThis.localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
    clear: () => storageMap.clear()
  };

  const dbMod = await import('../db.js');
  const exportMod = await import('../export.js');
  await dbMod.openDB();
  idbHarness.resetAll();
  storageMap.clear();

  // Settings persistence for Colnect ecosystem & server fine-tuning options
  const savedSettings = dbMod.saveSettings({
    ...dbMod.getSettings(),
    colnectEnabled: false,
    colnectLang: 'de',
    colnectAutoFillMode: 'overwrite',
    colnectDefaultCountry: '  Magyarország  ',
    colnectPageSize: 30,
    colnectIncludeNotes: false,
    colnectTimeoutMs: 15000,
    colnectLoadThumbs: false
  });
  assert.equal(savedSettings.colnectEnabled, false);
  assert.equal(savedSettings.colnectLang, 'de');
  assert.equal(savedSettings.colnectAutoFillMode, 'overwrite');
  assert.equal(savedSettings.colnectDefaultCountry, 'Magyarország');
  assert.equal(savedSettings.colnectPageSize, 30);
  assert.equal(savedSettings.colnectIncludeNotes, false);
  assert.equal(savedSettings.colnectTimeoutMs, 15000);
  assert.equal(savedSettings.colnectLoadThumbs, false);
  assert.deepEqual(
    {
      colnectEnabled: dbMod.getSettings().colnectEnabled,
      colnectLang: dbMod.getSettings().colnectLang,
      colnectAutoFillMode: dbMod.getSettings().colnectAutoFillMode,
      colnectDefaultCountry: dbMod.getSettings().colnectDefaultCountry,
      colnectPageSize: dbMod.getSettings().colnectPageSize,
      colnectIncludeNotes: dbMod.getSettings().colnectIncludeNotes,
      colnectTimeoutMs: dbMod.getSettings().colnectTimeoutMs,
      colnectLoadThumbs: dbMod.getSettings().colnectLoadThumbs
    },
    {
      colnectEnabled: false,
      colnectLang: 'de',
      colnectAutoFillMode: 'overwrite',
      colnectDefaultCountry: 'Magyarország',
      colnectPageSize: 30,
      colnectIncludeNotes: false,
      colnectTimeoutMs: 15000,
      colnectLoadThumbs: false
    }
  );

  // Save stamp with WNS & Colnect URL -> normalized & searchable
  const created = await dbMod.saveStampWithImages({
    megnevezes: 'Kossuth Lajos 1 Ft',
    ev: '1952',
    tipus: 'egyedi',
    allapot: 'postatiszta',
    db: 1,
    wnsSzam: '  HU001.52  ',
    colnectSzam: 'https://colnect.com/hu/stamps/stamp/456789-kossuth'
  });
  assert.equal(created.wnsSzam, 'HU001.52');
  assert.equal(created.colnectSzam, '456789');

  const byWns = await dbMod.queryMatchedStampIds({ search: 'HU001.52' });
  assert.deepEqual(byWns.ids, [created.id]);

  const byColnect = await dbMod.queryMatchedStampIds({ search: '456789' });
  assert.deepEqual(byColnect.ids, [created.id]);

  const dupScan = await dbMod.findPotentialDuplicateStamps({
    megnevezes: 'Ismeretlen',
    colnectSzam: '456789',
    tipus: 'egyedi',
    allapot: 'postatiszta'
  });
  assert.equal(dupScan.hasExactMatch, true);
  assert.equal(dupScan.matches[0].stamp.id, created.id);

  // CSV export includes wnsSzám & colnectSzám at indices 15 & 16
  const exported = await exportMod.exportCsvBlob();
  const csvText = await exported.blob.text();
  const lines = csvText.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  assert.equal(
    lines[0],
    'id;uuid;év;megnevezés;sorozatNeve;típus;állapot;db;katalógusszám;blokkSorszám;hely;becsültÉrték;megjegyzés;létrehozva;módosítva;wnsSzám;colnectSzám'
  );
  assert.match(lines[1], /;HU001\.52;456789$/);

  // Backward-compatible legacy 15-column CSV import still succeeds cleanly
  idbHarness.resetAll();
  const legacyCsv =
    'id;uuid;év;megnevezés;sorozatNeve;típus;állapot;db;katalógusszám;blokkSorszám;hely;becsültÉrték;megjegyzés;létrehozva;módosítva\r\n' +
    'B0010;u-legacy-10;1960;Holdrakéta;Űrkutatás;sorozat;postatiszta;2;Mi-1680;;Album 1;1200;;2026-01-01T00:00:00.000Z;2026-01-01T00:00:00.000Z';
  const legacyImport = await exportMod.importCollection({
    csvFile: /** @type {any} */ ({
      name: 'legacy.csv',
      size: Buffer.byteLength(legacyCsv),
      async text() {
        return legacyCsv;
      }
    }),
    replaceAll: true
  });
  assert.equal(legacyImport.importedCount, 1);
  const importedStamp = await dbMod.getStampById('B0010');
  assert.equal(importedStamp?.wnsSzam, '');
  assert.equal(importedStamp?.colnectSzam, '');
});

test('WNS-COLNECT-04: Express API routes handle unconfigured keys, mocked search/item, SSRF image proxy, and secret redaction', async () => {
  // 1. Unconfigured environment -> clean status & 503 search
  const unconfiguredApp = await createApp({
    production: true,
    distDir: path.join(rootDir, 'dist'),
    env: {},
    fetchFn: createMockColnectFetch()
  });
  const unconfServer = http.createServer(unconfiguredApp);
  await new Promise((resolve) => unconfServer.listen(0, '127.0.0.1', resolve));
  const unconfPort = /** @type {import('node:net').AddressInfo} */ (unconfServer.address()).port;

  try {
    const healthResp = await fetch(`http://127.0.0.1:${unconfPort}/api/health`);
    assert.equal(healthResp.status, 200);
    assert.deepEqual(await healthResp.json(), { ok: true });

    const statusResp = await fetch(`http://127.0.0.1:${unconfPort}/api/colnect/status?probe=1`);
    assert.equal(statusResp.status, 200);
    const statusJson = await statusResp.json();
    assert.equal(statusJson.configured, false);
    assert.equal(statusJson.reachable, false);

    const searchResp = await fetch(`http://127.0.0.1:${unconfPort}/api/colnect/search?q=Kossuth`);
    assert.equal(searchResp.status, 503);
    const searchJson = await searchResp.json();
    assert.equal(searchJson.code, 'COLNECT_NOT_CONFIGURED');
  } finally {
    unconfServer.close();
  }

  // 2. Configured environment + secret leak prevention + image proxy security
  const secretKey = 'SUPER_SECRET_COLNECT_KEY_DO_NOT_LEAK';
  const configuredApp = await createApp({
    production: true,
    distDir: path.join(rootDir, 'dist'),
    env: { COLNECT_API_KEY: secretKey, COLNECT_USER_AGENT: 'BelyegtarTestSuite/1.0 (+https://example.org)' },
    fetchFn: async (rawUrl, init) => {
      const url = String(rawUrl);
      if (url.includes('/list/cat/stamps/description/leaktest')) {
        throw new Error(`Upstream failed calling ${url}`);
      }
      if (url === 'https://i.colnect.net/t/000/001/evil.svg') {
        return new Response('<svg></svg>', { status: 200, headers: { 'Content-Type': 'image/svg+xml' } });
      }
      return createMockColnectFetch()(rawUrl, init);
    }
  });
  const confServer = http.createServer(configuredApp);
  await new Promise((resolve) => confServer.listen(0, '127.0.0.1', resolve));
  const confPort = /** @type {import('node:net').AddressInfo} */ (confServer.address()).port;

  try {
    const probeResp = await fetch(`http://127.0.0.1:${confPort}/api/colnect/status?probe=1&lang=hu`);
    assert.equal(probeResp.status, 200);
    const probeText = await probeResp.text();
    assert.equal(probeText.includes(secretKey), false);
    const probeJson = JSON.parse(probeText);
    assert.equal(probeJson.provider, 'colnect');
    assert.equal(probeJson.authMode, 'path');
    assert.equal(probeJson.configured, true);
    assert.equal(probeJson.reachable, true);
    assert.equal(probeJson.countryCount, 3);

    const searchResp = await fetch(`http://127.0.0.1:${confPort}/api/colnect/search?q=Kossuth&lang=hu&page=1&limit=1`);
    assert.equal(searchResp.status, 200);
    const searchJson = await searchResp.json();
    assert.equal(searchJson.provider, 'colnect');
    assert.equal(searchJson.total, 2);
    assert.equal(searchJson.page, 1);
    assert.equal(searchJson.limit, 1);
    assert.equal(searchJson.hasMore, true);
    assert.equal(searchJson.items.length, 1);
    assert.equal(searchJson.items[0].colnectId, '456789');
    assert.equal(searchJson.items[0].wnsNumber, 'HU001.52');

    const page2Resp = await fetch(`http://127.0.0.1:${confPort}/api/colnect/search?q=Kossuth&lang=hu&page=2&limit=1`);
    assert.equal(page2Resp.status, 200);
    const page2Json = await page2Resp.json();
    assert.equal(page2Json.page, 2);
    assert.equal(page2Json.hasMore, false);
    assert.equal(page2Json.items.length, 1);
    assert.equal(page2Json.items[0].colnectId, '991122');

    // Bearer auth adapter end-to-end check
    let capturedAuthHeader = '';
    const bearerResult = await searchColnectStamps({
      query: 'Kossuth',
      env: { COLNECT_API_KEY: 'bearer-key-123', COLNECT_AUTH_MODE: 'bearer' },
      fetchFn: async (_url, init) => {
        capturedAuthHeader = String(/** @type {Record<string, string>} */ (init?.headers)?.Authorization || '');
        return new Response(JSON.stringify([{ id: 101, name: 'Bearer Teszt' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    });
    assert.equal(capturedAuthHeader, 'Bearer bearer-key-123');
    assert.equal(bearerResult.items[0].colnectId, '101');

    const itemResp = await fetch(`http://127.0.0.1:${confPort}/api/colnect/item/456789?lang=hu`);
    assert.equal(itemResp.status, 200);
    const itemJson = await itemResp.json();
    assert.equal(itemJson.item.colnectId, '456789');

    const badItemResp = await fetch(`http://127.0.0.1:${confPort}/api/colnect/item/not-a-number`);
    assert.equal(badItemResp.status, 400);

    // Upstream error redacts API key
    const leakResp = await fetch(`http://127.0.0.1:${confPort}/api/colnect/search?q=leaktest`);
    assert.equal(leakResp.status, 502);
    const leakText = await leakResp.text();
    assert.equal(leakText.includes(secretKey), false);
    assert.match(leakText, /\[REDACTED\]/);

    // Image proxy valid PNG
    const validImgResp = await fetch(
      `http://127.0.0.1:${confPort}/api/colnect/image?url=${encodeURIComponent('https://i.colnect.net/t/765/432/kossuth.jpg')}`
    );
    assert.equal(validImgResp.status, 200);
    assert.equal(validImgResp.headers.get('content-type'), 'image/png');
    assert.equal(validImgResp.headers.get('x-content-type-options'), 'nosniff');

    // SSRF rejection & unsupported SVG rejection
    const ssrfResp = await fetch(
      `http://127.0.0.1:${confPort}/api/colnect/image?url=${encodeURIComponent('http://127.0.0.1:3000/api/health')}`
    );
    assert.equal(ssrfResp.status, 400);

    const svgResp = await fetch(
      `http://127.0.0.1:${confPort}/api/colnect/image?url=${encodeURIComponent('https://i.colnect.net/t/000/001/evil.svg')}`
    );
    assert.equal(svgResp.status, 415);

    // Unknown /api/* returns JSON 404 (not SPA HTML)
    const missingApi = await fetch(`http://127.0.0.1:${confPort}/api/does-not-exist`);
    assert.equal(missingApi.status, 404);
  } finally {
    confServer.close();
  }

  // 3. Server fine-tuning: custom timeoutMs, custom Cache-Control, and rate limiting (429 + Retry-After)
  const tunedApp = await createApp({
    production: true,
    distDir: path.join(rootDir, 'dist'),
    env: {
      COLNECT_API_KEY: 'tuned-secret-key',
      COLNECT_TIMEOUT_MS: '15000',
      COLNECT_IMAGE_CACHE_SECONDS: '120',
      COLNECT_MIN_REQUEST_INTERVAL_MS: '2000'
    },
    fetchFn: createMockColnectFetch()
  });
  const tunedServer = http.createServer(tunedApp);
  await new Promise((resolve) => tunedServer.listen(0, '127.0.0.1', resolve));
  const tunedPort = /** @type {import('node:net').AddressInfo} */ (tunedServer.address()).port;

  try {
    const statusJson = await (await fetch(`http://127.0.0.1:${tunedPort}/api/colnect/status`)).json();
    assert.equal(statusJson.timeoutMs, 15000);
    assert.equal(statusJson.imageCacheSeconds, 120);
    assert.equal(statusJson.minRequestIntervalMs, 2000);

    const imgResp = await fetch(
      `http://127.0.0.1:${tunedPort}/api/colnect/image?url=${encodeURIComponent('https://i.colnect.net/t/765/432/kossuth.jpg')}`
    );
    assert.equal(imgResp.status, 200);
    assert.equal(imgResp.headers.get('cache-control'), 'public, max-age=120');

    const firstSearch = await fetch(`http://127.0.0.1:${tunedPort}/api/colnect/search?q=Kossuth&timeoutMs=5000`);
    assert.equal(firstSearch.status, 200);

    const rateLimitedSearch = await fetch(`http://127.0.0.1:${tunedPort}/api/colnect/search?q=Kossuth`);
    assert.equal(rateLimitedSearch.status, 429);
    assert.ok(Number(rateLimitedSearch.headers.get('retry-after')) >= 1);
    const rateJson = await rateLimitedSearch.json();
    assert.equal(rateJson.code, 'COLNECT_RATE_LIMITED');
  } finally {
    tunedServer.close();
  }
});

test('WNS-COLNECT-05: Node.js native TypeScript execution (npm start compatibility) loads server.ts cleanly', () => {
  const out = execFileSync(
    'node',
    [
      '--input-type=module',
      '-e',
      "import { createApp } from './server.ts'; const app = await createApp({ production: true }); console.log(typeof app);"
    ],
    { cwd: rootDir, encoding: 'utf8' }
  );
  assert.equal(out.trim(), 'function');
});

test('WNS-COLNECT-06: Playwright E2E full workflow (Settings, Colnect identify modal, form auto-fill, detail links, 320px responsiveness)', async (t) => {
  if (!fs.existsSync(PLAYWRIGHT_CORE) || !fs.existsSync(CHROMIUM_EXEC)) {
    t.skip('Playwright Chromium unavailable in this environment');
    return;
  }

  execFileSync('npx', ['vite', 'build'], { cwd: rootDir, stdio: 'pipe' });

  const pw = await import(PLAYWRIGHT_CORE);
  const chromium = pw.chromium || pw.default.chromium;

  const app = await createApp({
    production: true,
    distDir: path.join(rootDir, 'dist'),
    env: {
      COLNECT_API_KEY: 'playwright-secret-key-123456',
      COLNECT_USER_AGENT: 'BelyegtarPlaywrightE2E/1.0 (+https://example.org)'
    },
    fetchFn: createMockColnectFetch()
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const baseUrl = `http://127.0.0.1:${port}/`;

  const browser = await chromium.launch({
    executablePath: CHROMIUM_EXEC,
    args: ['--no-sandbox']
  });

  const runtimeErrors = [];

  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 }
    });
    const page = await context.newPage();
    page.on('pageerror', (err) => runtimeErrors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        runtimeErrors.push(`console.error: ${msg.text()}`);
      }
    });

    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // 1. Open Beállítások -> verify Colnect API card, NO API key input, probe connection, update language & autofill mode
    await page.click('.nav-btn[data-nav="settings"]');
    await page.waitForSelector('#view-settings:not([hidden])');

    const settingsAudit = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('#view-settings input'));
      const hasSecretInput = inputs.some(
        (el) => /api|key|kulcs|token|secret/i.test(el.id + ' ' + el.name + ' ' + el.placeholder) || el.type === 'password'
      );
      return {
        hasSecretInput,
        hasEnabledToggle: Boolean(document.getElementById('setting-colnect-enabled')),
        hasIncludeNotesToggle: Boolean(document.getElementById('setting-colnect-include-notes')),
        hasLoadThumbsToggle: Boolean(document.getElementById('setting-colnect-load-thumbs')),
        hasLangSelect: Boolean(document.getElementById('setting-colnect-lang')),
        hasAutofillSelect: Boolean(document.getElementById('setting-colnect-autofill')),
        hasCountryInput: Boolean(document.getElementById('setting-colnect-country')),
        hasPageSizeSelect: Boolean(document.getElementById('setting-colnect-page-size')),
        hasTimeoutSelect: Boolean(document.getElementById('setting-colnect-timeout')),
        hasEnvDetails: Boolean(document.querySelector('.colnect-env-details')),
        diagText: document.getElementById('colnect-server-diag')?.textContent || '',
        statusText: document.getElementById('colnect-server-status')?.textContent || ''
      };
    });
    assert.equal(settingsAudit.hasSecretInput, false);
    assert.equal(settingsAudit.hasEnabledToggle, true);
    assert.equal(settingsAudit.hasIncludeNotesToggle, true);
    assert.equal(settingsAudit.hasLoadThumbsToggle, true);
    assert.equal(settingsAudit.hasLangSelect, true);
    assert.equal(settingsAudit.hasAutofillSelect, true);
    assert.equal(settingsAudit.hasCountryInput, true);
    assert.equal(settingsAudit.hasPageSizeSelect, true);
    assert.equal(settingsAudit.hasTimeoutSelect, true);
    assert.equal(settingsAudit.hasEnvDetails, true);

    await page.click('#colnect-test-btn');
    await page.waitForFunction(() => {
      const txt = document.getElementById('colnect-server-status')?.textContent || '';
      return /Sikeres kapcsolat/.test(txt);
    });
    const diagTextAfterProbe = await page.locator('#colnect-server-diag').innerText();
    assert.match(diagTextAfterProbe, /Beállítva/);
    assert.match(diagTextAfterProbe, /10 mp/);

    await page.selectOption('#setting-colnect-lang', 'en');
    await page.selectOption('#setting-colnect-autofill', 'overwrite');
    await page.fill('#setting-colnect-country', 'Magyarország');
    await page.dispatchEvent('#setting-colnect-country', 'change');
    await page.selectOption('#setting-colnect-page-size', '10');
    await page.selectOption('#setting-colnect-timeout', '15000');
    await page.uncheck('#setting-colnect-include-notes');
    await page.uncheck('#setting-colnect-load-thumbs');
    const persisted = await page.evaluate(() => JSON.parse(localStorage.getItem('belyegtar_settings_v1') || '{}'));
    assert.equal(persisted.colnectLang, 'en');
    assert.equal(persisted.colnectAutoFillMode, 'overwrite');
    assert.equal(persisted.colnectDefaultCountry, 'Magyarország');
    assert.equal(persisted.colnectPageSize, 10);
    assert.equal(persisted.colnectTimeoutMs, 15000);
    assert.equal(persisted.colnectIncludeNotes, false);
    assert.equal(persisted.colnectLoadThumbs, false);

    // Reset back to hu / empty-only / includeNotes=true before search (keep loadThumbs=false briefly to verify placeholder)
    await page.selectOption('#setting-colnect-lang', 'hu');
    await page.selectOption('#setting-colnect-autofill', 'empty-only');
    await page.check('#setting-colnect-include-notes');

    // 2. Open Új bélyeg -> verify #field-wnsSzam & #field-colnectSzam, open Colnect modal & search
    await page.click('#top-new-btn');
    await page.waitForSelector('#view-form:not([hidden])');
    assert.equal(await page.isVisible('#field-wnsSzam'), true);
    assert.equal(await page.isVisible('#field-colnectSzam'), true);

    await page.fill('#field-megnevezes', 'Kossuth');
    await page.click('#form-colnect-identify-btn');
    await page.waitForSelector('#colnect-identify-modal:not([hidden])');

    // Prefilled query from #field-megnevezes and country from Settings
    assert.equal(await page.inputValue('#colnect-query-input'), 'Kossuth');
    assert.equal(await page.inputValue('#colnect-country-input'), 'Magyarország');

    // Verify loadThumbs=false disables <img> loading & renders "Előnézet kikapcsolva"
    await page.fill('#colnect-country-input', '');
    await page.click('#colnect-search-submit-btn');
    await page.waitForSelector('.colnect-result-card');
    assert.equal(await page.locator('.colnect-result-thumb').count(), 0);
    assert.match(await page.locator('.colnect-result-thumb-empty').first().innerText(), /Előnézet kikapcsolva/);

    // Re-enable loadThumbs in Settings & restore country filter before pagination + thumb image load check
    await page.click('#colnect-close-btn');
    await page.waitForSelector('#colnect-identify-modal', { state: 'hidden' });
    await page.click('.nav-btn[data-nav="settings"]');
    await page.waitForSelector('#view-settings:not([hidden])');
    await page.check('#setting-colnect-load-thumbs');
    await page.click('#top-new-btn');
    await page.waitForSelector('#view-form:not([hidden])');
    await page.fill('#field-megnevezes', 'Kossuth');
    await page.click('#form-colnect-identify-btn');
    await page.waitForSelector('#colnect-identify-modal:not([hidden])');

    // Verify pagination with pageSize=10: 12 items -> 10 shown + Load More loads remaining 2
    await page.fill('#colnect-query-input', 'PaginationTest');
    await page.click('#colnect-search-submit-btn');
    await page.waitForSelector('#colnect-pagination-bar:not([hidden])');
    assert.equal(await page.locator('.colnect-result-card').count(), 10);
    await page.click('#colnect-load-more-btn');
    await page.waitForSelector('#colnect-pagination-bar', { state: 'hidden' });
    assert.equal(await page.locator('.colnect-result-card').count(), 12);

    // Search Kossuth (no country filter) for form fill + detail links test
    await page.fill('#colnect-query-input', 'Kossuth');
    await page.fill('#colnect-country-input', '');
    await page.click('#colnect-search-submit-btn');

    await page.waitForSelector('.colnect-result-card');
    await page.waitForFunction(() => {
      const img = document.querySelector('.colnect-result-thumb');
      return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0;
    });
    const resultAudit = await page.evaluate(() => {
      const imgs = Array.from(document.querySelectorAll('.colnect-result-thumb'));
      return {
        cardCount: document.querySelectorAll('.colnect-result-card').length,
        firstImgSrc: imgs[0]?.getAttribute('src') || '',
        firstImgLoaded: imgs[0] instanceof HTMLImageElement && imgs[0].complete && imgs[0].naturalWidth > 0
      };
    });
    assert.equal(resultAudit.cardCount, 2);
    assert.match(resultAudit.firstImgSrc, /^\/api\/colnect\/image\?url=/);
    assert.equal(resultAudit.firstImgLoaded, true);

    // 3. Apply first result -> verify form fields auto-filled and modal closed
    await page.click('[data-colnect-apply="0"]');
    await page.waitForSelector('#colnect-identify-modal', { state: 'hidden' });

    const formAfterApply = await page.evaluate(() => ({
      megnevezes: document.getElementById('field-megnevezes')?.value,
      ev: document.getElementById('field-ev')?.value,
      sorozatNeve: document.getElementById('field-sorozatNeve')?.value,
      katalogusszam: document.getElementById('field-katalogusszam')?.value,
      wnsSzam: document.getElementById('field-wnsSzam')?.value,
      colnectSzam: document.getElementById('field-colnectSzam')?.value
    }));
    assert.equal(formAfterApply.megnevezes, 'Kossuth');
    assert.equal(formAfterApply.ev, '1952');
    assert.equal(formAfterApply.sorozatNeve, 'Szabadságharc hősei');
    assert.equal(formAfterApply.katalogusszam, 'Mi: HU 1230');
    assert.equal(formAfterApply.wnsSzam, 'HU001.52');
    assert.equal(formAfterApply.colnectSzam, '456789');

    // 4. Save stamp & open Detail modal -> check WNS/Colnect display + external links
    await page.click('#form-save-btn');
    await page.waitForSelector('#view-list:not([hidden])');
    await page.click('.stamp-card');
    await page.waitForSelector('#detail-modal:not([hidden])');

    const detailAudit = await page.evaluate(() => {
      const bodyText = document.getElementById('detail-body')?.textContent || '';
      const links = Array.from(document.querySelectorAll('#detail-body a.detail-ext-link')).map((a) => ({
        href: a.getAttribute('href') || '',
        rel: a.getAttribute('rel') || ''
      }));
      return { bodyText, links };
    });
    assert.match(detailAudit.bodyText, /HU001\.52/);
    assert.match(detailAudit.bodyText, /456789/);
    assert.ok(detailAudit.links.some((l) => l.href === 'https://www.wnsstamps.post/en/stamps/HU001.52' && l.rel.includes('noopener')));
    assert.ok(detailAudit.links.some((l) => l.href === 'https://colnect.com/hu/stamps/stamp/456789' && l.rel.includes('noopener')));

    await page.click('#detail-close-btn');
    await page.waitForSelector('#detail-modal', { state: 'hidden' });

    // 5. Verify 320px narrow mobile responsiveness across settings (with <details open>) & Colnect modal
    await page.setViewportSize({ width: 320, height: 640 });
    await page.click('.nav-btn[data-nav="settings"]');
    await page.waitForSelector('#view-settings:not([hidden])');
    await page.click('.colnect-env-summary');
    const settingsScrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(settingsScrollWidth <= 321, `Settings 320px overflow: ${settingsScrollWidth}`);

    await page.click('#top-new-btn');
    await page.waitForSelector('#view-form:not([hidden])');
    const formScrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(formScrollWidth <= 321, `Form 320px overflow: ${formScrollWidth}`);

    await page.click('#form-colnect-identify-btn');
    await page.waitForSelector('#colnect-identify-modal:not([hidden])');
    const modalScrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(modalScrollWidth <= 321, `Colnect modal 320px overflow: ${modalScrollWidth}`);

    assert.deepEqual(runtimeErrors, []);
  } finally {
    await browser.close();
    server.close();
  }
});
