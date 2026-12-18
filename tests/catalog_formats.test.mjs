import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {
  buildColnectCsvContent,
  buildJsonCatalogContent,
  buildXmlCatalogContent,
  detectCatalogFormat,
  normalizeCatalogCondition,
  normalizeCatalogYear,
  parseCatalogText,
  parseJsonCatalogRecords,
  parseXmlCatalogRecords
} from '../catalog-formats.js';
import {
  classifyAndValidateCatalogImportFiles,
  validateImportCatalogFile
} from '../dnd.js';
import { MAX_CSV_IMPORT_BYTES } from '../export.js';
import { createApp } from '../server.ts';

const rootDir = process.cwd();
const PLAYWRIGHT_CORE = '/usr/local/share/bun-global/node_modules/playwright-core/index.js';
const CHROMIUM_EXEC =
  '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell';

function makeFileLike(content, name, type = '') {
  const bytes = content instanceof Uint8Array ? content : new TextEncoder().encode(content);
  const blob = new Blob([bytes], { type });
  return Object.assign(blob, { name });
}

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
      const store = { name, keyPath: options.keyPath, indexes: new Map(), records: new Map() };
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
          if (key === undefined || (rec && rec[this.indexDef.keyPath] === key)) out.push({ ...rec });
        }
        return out;
      });
    }
    getAllKeys(key) {
      return this.tx._enqueue(() => {
        const out = [];
        for (const [pk, rec] of this.store.records.entries()) {
          if (key === undefined || (rec && rec[this.indexDef.keyPath] === key)) out.push(pk);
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
        const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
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
        for (const store of db.stores.values()) store.records.clear();
      }
    }
  };
}

const SAMPLE_STAMPS = [
  {
    id: 'B0001',
    uuid: 'uuid-alpha-0001',
    ev: '1952',
    megnevezes: 'Kossuth Lajos 1 Ft & emlék',
    sorozatNeve: 'Szabadságharc hősei',
    tipus: 'egyedi',
    allapot: 'postatiszta',
    db: 2,
    katalogusszam: 'Mi: HU 1230',
    wnsSzam: 'HU001.52',
    colnectSzam: '456789',
    blokkSorszam: '',
    hely: 'Album 1',
    becsultErtek: 2500.5,
    megjegyzes: 'Vízjeles <ritka> "példány"',
    letrehozva: '2026-01-01T10:00:00.000Z',
    modositva: '2026-01-02T12:00:00.000Z'
  },
  {
    id: 'B0002',
    uuid: 'uuid-beta-0002',
    ev: '1960',
    megnevezes: '=SUM(1+1) Formula Check',
    sorozatNeve: 'Magyar várak',
    tipus: 'sorozat',
    allapot: 'pecsétes',
    db: 1,
    katalogusszam: 'Mi 1655',
    wnsSzam: '',
    colnectSzam: '991122',
    blokkSorszam: 'Bl. 12',
    hely: 'Album 2',
    becsultErtek: null,
    megjegyzes: '',
    letrehozva: '2026-01-03T10:00:00.000Z',
    modositva: '2026-01-03T10:00:00.000Z'
  }
];

test('CAT-01: Colnect / International CSV export neutralizes formulas and imports aliases + philatelic codes', () => {
  const csv = buildColnectCsvContent(SAMPLE_STAMPS);
  assert.ok(csv.startsWith('\uFEFFID,UUID,Issued on,Name,Series,Type,Condition,Quantity,Catalog codes,WNS,Colnect ID'));
  // Formula trigger in name must be neutralized with leading single quote
  assert.ok(csv.includes('"\'=SUM(1+1) Formula Check"'));

  const detected = detectCatalogFormat(csv, 'colnect_export.csv');
  assert.equal(detected, 'colnect-csv');

  const roundTrip = parseCatalogText(csv, { filename: 'colnect_export.csv' });
  assert.equal(roundTrip.format, 'colnect-csv');
  assert.equal(roundTrip.records.length, 2);
  assert.equal(roundTrip.records[0].id, 'B0001');
  assert.equal(roundTrip.records[0].megnevezes, 'Kossuth Lajos 1 Ft & emlék');
  assert.equal(roundTrip.records[0].wnsSzam, 'HU001.52');
  assert.equal(roundTrip.records[0].colnectSzam, '456789');
  assert.equal(roundTrip.records[0].becsultErtek, '2500.5');

  // External international CSV with separate catalog columns, ISO date, MNH/CTO conditions, comma decimal
  const foreignCsv = [
    'Name,Country,Issued on,Michel,Scott,Yvert,SG,Condition,Quantity,Face value,Currency,Perforation,Estimated value,WNS,Colnect ID',
    'Szent István,Magyarország,1938-08-20,580,525,560,610,MNH,3,10,fillér,12:12.5,"1250,50",HU099.38,https://colnect.com/hu/stamps/stamp/777888-istvan',
    'Visegrád,Magyarország,1960,1655,,,,CTO,1,2,Ft,,,HU010.60,991122'
  ].join('\n');

  const foreign = parseCatalogText(foreignCsv, { filename: 'external.csv' });
  assert.equal(foreign.records.length, 2);
  assert.equal(foreign.records[0].ev, '1938');
  assert.equal(foreign.records[0].allapot, 'postatiszta');
  assert.equal(foreign.records[0].katalogusszam, 'Mi 580, Sc 525, Yv 560, SG 610');
  assert.equal(foreign.records[0].becsultErtek, '1250.50');
  assert.equal(foreign.records[0].colnectSzam, '777888');
  assert.match(foreign.records[0].megjegyzes, /Ország: Magyarország/);
  assert.match(foreign.records[0].megjegyzes, /Névérték: 10 fillér/);
  assert.match(foreign.records[0].megjegyzes, /Fogazat: 12:12\.5/);
  assert.equal(foreign.records[1].allapot, 'pecsétes');

  assert.equal(normalizeCatalogCondition('Mint Never Hinged'), 'postatiszta');
  assert.equal(normalizeCatalogCondition('MH'), 'falcos');
  assert.equal(normalizeCatalogCondition('Used'), 'pecsétes');
  assert.equal(normalizeCatalogCondition('Damaged'), 'hibás');
  assert.equal(normalizeCatalogYear('1952-03-15'), '1952');
  assert.equal(normalizeCatalogYear('1945 - 1946'), '1945-1946');
});

test('CAT-02: JSON catalog export/import round-trip, flexible structures, and prototype-pollution protection', () => {
  const jsonText = buildJsonCatalogContent(SAMPLE_STAMPS, { exportedAt: '2026-12-18T00:00:00.000Z' });
  const parsedEnvelope = JSON.parse(jsonText);
  assert.equal(parsedEnvelope.format, 'belyegtar-catalog');
  assert.equal(parsedEnvelope.schemaVersion, 1);
  assert.equal(parsedEnvelope.count, 2);

  const roundTrip = parseCatalogText(jsonText, { filename: 'backup.json' });
  assert.equal(roundTrip.format, 'json');
  assert.equal(roundTrip.records.length, 2);
  assert.equal(roundTrip.records[0].megjegyzes, 'Vízjeles <ritka> "példány"');
  assert.equal(roundTrip.records[0].colnectSzam, '456789');

  // Plain array + Colnect-style keys + prototype pollution attempt
  const hostileJson =
    '[{"__proto__":{"polluted":"yes"},"name":"Holdrakéta","issued_on":"1969-07-20","condition":"UM","michel":"2500","colnect_id":555}]';
  const records = parseJsonCatalogRecords(hostileJson);
  assert.equal(({}).polluted, undefined);
  assert.equal(records.length, 1);
  assert.equal(records[0].megnevezes, 'Holdrakéta');
  assert.equal(records[0].ev, '1969');
  assert.equal(records[0].allapot, 'postatiszta');
  assert.equal(records[0].katalogusszam, 'Mi 2500');
  assert.equal(records[0].colnectSzam, '555');

  assert.throws(() => parseJsonCatalogRecords('{broken json'), /Érvénytelen JSON/);
  assert.throws(() => parseJsonCatalogRecords('{"foo":"bar"}'), /Ismeretlen JSON/);
});

test('CAT-03: XML catalog export/import round-trip, entity escaping, and XXE rejection', () => {
  const xmlText = buildXmlCatalogContent(SAMPLE_STAMPS, { exportedAt: '2026-12-18T00:00:00.000Z' });
  assert.match(xmlText, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(xmlText, /Kossuth Lajos 1 Ft &amp; emlék/);
  assert.match(xmlText, /Vízjeles &lt;ritka&gt; &quot;példány&quot;/);

  const roundTrip = parseCatalogText(xmlText, { filename: 'catalog.xml' });
  assert.equal(roundTrip.format, 'xml');
  assert.equal(roundTrip.records.length, 2);
  assert.equal(roundTrip.records[0].id, 'B0001');
  assert.equal(roundTrip.records[0].megnevezes, 'Kossuth Lajos 1 Ft & emlék');
  assert.equal(roundTrip.records[0].megjegyzes, 'Vízjeles <ritka> "példány"');
  assert.equal(roundTrip.records[0].wnsSzam, 'HU001.52');

  // External XML with <collection><item .../> syntax
  const altXml =
    '<collection><item name="Repülőgép" year="1920" condition="MH" catalog="Mi 240" /></collection>';
  const altRecords = parseXmlCatalogRecords(altXml);
  assert.equal(altRecords.length, 1);
  assert.equal(altRecords[0].megnevezes, 'Repülőgép');
  assert.equal(altRecords[0].allapot, 'falcos');

  // Reject DOCTYPE / ENTITY (XXE defense)
  assert.throws(
    () =>
      parseXmlCatalogRecords(
        '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><stamps><stamp><name>&xxe;</name></stamp></stamps>'
      ),
    /DOCTYPE|ENTITY/
  );
  // Reject mismatched tags
  assert.throws(() => parseXmlCatalogRecords('<stamps><stamp><name>Test</year></stamp></stamps>'), /záró tag/);
});

test('CAT-04: TSV detection and import parsing', () => {
  const tsv = 'ID\tName\tYear\tCondition\tWNS\nB0005\tTisza\t1975\tMNH\tHU005.75';
  const parsed = parseCatalogText(tsv, { filename: 'export.tsv' });
  assert.equal(parsed.format, 'tsv');
  assert.equal(parsed.records.length, 1);
  assert.equal(parsed.records[0].id, 'B0005');
  assert.equal(parsed.records[0].allapot, 'postatiszta');
  assert.equal(parsed.records[0].wnsSzam, 'HU005.75');
});

test('CAT-05: dnd.js catalog validators accept CSV/TSV/JSON/XML and reject spoofed/oversized files', async () => {
  assert.equal(await validateImportCatalogFile(makeFileLike('{"stamps":[]}', 'cat.json', 'application/json')), 'json');
  assert.equal(await validateImportCatalogFile(makeFileLike('<stampCatalog/>', 'cat.xml', 'application/xml')), 'xml');
  assert.equal(
    await validateImportCatalogFile(makeFileLike('name\tyear\nTest\t1990', 'cat.tsv', 'text/tab-separated-values')),
    'tsv'
  );
  assert.equal(await validateImportCatalogFile(makeFileLike('id;megnevezes\nB0001;A', 'cat.csv', 'text/csv')), 'csv');

  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  await assert.rejects(
    () => validateImportCatalogFile(makeFileLike(pngBytes, 'spoof.json', 'application/json')),
    /bináris/i
  );
  await assert.rejects(
    () => validateImportCatalogFile(makeFileLike('hello', 'bad.txt', 'text/plain')),
    /\.csv, \.tsv, \.json vagy \.xml/i
  );
  await assert.rejects(
    () =>
      validateImportCatalogFile({
        name: 'huge.json',
        type: 'application/json',
        size: MAX_CSV_IMPORT_BYTES + 1,
        slice: () => new Blob(['{}']),
        arrayBuffer: async () => new TextEncoder().encode('{}').buffer
      }),
    /túl nagy/i
  );

  const jsonFile = makeFileLike('{"stamps":[]}', 'backup.json', 'application/json');
  const zipFile = makeFileLike(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]), 'images.zip', 'application/zip');
  const paired = await classifyAndValidateCatalogImportFiles([jsonFile, zipFile], 'package');
  assert.equal(paired.csvFile, jsonFile);
  assert.equal(paired.zipFile, zipFile);
});

test('CAT-06: IndexedDB exportCatalogBlob & importCollection round-trip for JSON, XML, and Colnect CSV', async () => {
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

  await dbMod.saveStampWithImages({
    megnevezes: 'Aranycsapat 1953',
    ev: '1953',
    sorozatNeve: 'Sport',
    tipus: 'egyedi',
    allapot: 'postatiszta',
    db: 2,
    katalogusszam: 'Mi 1340',
    wnsSzam: 'HU053.53',
    colnectSzam: '123456',
    becsultErtek: 4800,
    megjegyzes: 'Eredeti & szép'
  });

  for (const fmt of ['json', 'xml', 'colnect-csv']) {
    const exported = await exportMod.exportCatalogBlob(fmt);
    assert.equal(exported.count, 1);
    const text = await exported.blob.text();
    const fakeFile = makeFileLike(text, exported.filename, exported.blob.type);

    idbHarness.resetAll();
    const res = await exportMod.importCollection({ csvFile: /** @type {any} */ (fakeFile), replaceAll: true });
    assert.equal(res.importedCount, 1);
    assert.equal(res.detectedFormat, fmt);

    const stamps = await dbMod.getAllStamps();
    assert.equal(stamps.length, 1);
    assert.equal(stamps[0].megnevezes, 'Aranycsapat 1953');
    assert.equal(stamps[0].ev, '1953');
    assert.equal(stamps[0].wnsSzam, 'HU053.53');
    assert.equal(stamps[0].colnectSzam, '123456');
    assert.equal(stamps[0].megjegyzes, 'Eredeti & szép');
    assert.equal(stamps[0].becsultErtek, 4800);
  }
});

test('CAT-07: Playwright E2E verifies export format selector, JSON/XML import UI, and 320px responsiveness', async (t) => {
  if (!fs.existsSync(PLAYWRIGHT_CORE) || !fs.existsSync(CHROMIUM_EXEC)) {
    t.skip('Playwright Chromium unavailable in this environment');
    return;
  }

  execFileSync('npx', ['vite', 'build'], { cwd: rootDir, stdio: 'pipe' });

  const pw = await import(PLAYWRIGHT_CORE);
  const chromium = pw.chromium || pw.default.chromium;

  const app = await createApp({ production: true, distDir: path.join(rootDir, 'dist'), env: {} });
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
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.on('pageerror', (err) => runtimeErrors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') runtimeErrors.push(`console.error: ${msg.text()}`);
    });

    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.click('.nav-btn[data-nav="settings"]');
    await page.waitForSelector('#view-settings:not([hidden])');

    // Verify format selector options exist
    const options = await page.locator('#export-format-select option').allTextContents();
    assert.equal(options.length, 4);
    assert.ok(options.some((o) => /Colnect/i.test(o)));
    assert.ok(options.some((o) => /JSON/i.test(o)));
    assert.ok(options.some((o) => /XML/i.test(o)));

    // Import a JSON catalog file
    const jsonPayload = buildJsonCatalogContent([
      {
        id: 'B0001',
        uuid: 'json-uuid-1',
        ev: '1965',
        megnevezes: 'JSON Teszt Bélyeg',
        tipus: 'egyedi',
        allapot: 'postatiszta',
        db: 1,
        wnsSzam: 'HU065.01'
      }
    ]);
    await page.setInputFiles('#import-csv-input', {
      name: 'teszt.json',
      mimeType: 'application/json',
      buffer: Buffer.from(jsonPayload, 'utf8')
    });
    await page.waitForSelector('#import-selection-summary:not([hidden])');
    assert.match(await page.locator('#import-selection-text').innerText(), /JSON: teszt\.json/);

    await page.click('#import-run-btn');
    await page.waitForFunction(() => /Import kész \(JSON\): 1 tétel/.test(document.getElementById('toast')?.textContent || ''));

    // Import an XML catalog file (merge)
    const xmlPayload = buildXmlCatalogContent([
      {
        id: 'B0002',
        uuid: 'xml-uuid-2',
        ev: '1970',
        megnevezes: 'XML Teszt Bélyeg',
        tipus: 'sorozat',
        allapot: 'pecsétes',
        db: 2
      }
    ]);
    await page.setInputFiles('#import-csv-input', {
      name: 'teszt.xml',
      mimeType: 'application/xml',
      buffer: Buffer.from(xmlPayload, 'utf8')
    });
    await page.waitForFunction(() => /XML: teszt\.xml/.test(document.getElementById('import-selection-text')?.textContent || ''));
    await page.click('#import-run-btn');
    await page.waitForFunction(() => /Import kész \(XML\): 1 tétel/.test(document.getElementById('toast')?.textContent || ''));

    // Verify both records show in list
    await page.click('.nav-btn[data-nav="list"]');
    await page.waitForSelector('#view-list:not([hidden])');
    const listText = await page.locator('#stamp-list-container').innerText();
    assert.match(listText, /JSON Teszt Bélyeg/);
    assert.match(listText, /XML Teszt Bélyeg/);

    // Verify 320px narrow mobile responsiveness in Settings
    await page.setViewportSize({ width: 320, height: 640 });
    await page.click('.nav-btn[data-nav="settings"]');
    await page.waitForSelector('#view-settings:not([hidden])');
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(scrollWidth <= 321, `Settings 320px overflow: ${scrollWidth}`);

    assert.deepEqual(runtimeErrors, []);
  } finally {
    await browser.close();
    server.close();
  }
});
