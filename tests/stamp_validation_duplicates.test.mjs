import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {
  assessStampDuplicate,
  validateStampFormInput,
  validateStampYear
} from '../stamp-validation.js';

const rootDir = process.cwd();
const PLAYWRIGHT_CORE = '/usr/local/share/bun-global/node_modules/playwright-core/index.js';
const CHROMIUM_EXEC =
  '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell';

function createCursorIdbHarness() {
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

    put(record) {
      return this.tx._enqueue(() => {
        const pk = record[this.store.keyPath];
        this.store.records.set(pk, { ...record });
        return pk;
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

test('VAL-01: validateStampYear accepts empty, 4-digit years, and valid ranges; rejects invalid strings and out-of-range years', () => {
  assert.deepEqual(validateStampYear('', 2026), { valid: true, normalized: '', error: null });
  assert.deepEqual(validateStampYear(' 1956 ', 2026), { valid: true, normalized: '1956', error: null });
  assert.deepEqual(validateStampYear('1945 - 1946', 2026), {
    valid: true,
    normalized: '1945–1946',
    error: null
  });

  assert.equal(validateStampYear('abc', 2026).valid, false);
  assert.equal(validateStampYear('1750', 2026).valid, false);
  assert.equal(validateStampYear('2099', 2026).valid, false);
  assert.equal(validateStampYear('1960-1950', 2026).valid, false);
  assert.equal(validateStampYear('56', 2026).valid, false);
});

test('VAL-02: validateStampFormInput validates required fields, numeric constraints, badInput, and normalizes clean values', () => {
  const invalid = validateStampFormInput(
    {
      megnevezes: ' ',
      ev: 'nem-ev',
      db: '0',
      tipus: 'egyedi',
      allapot: 'postatiszta',
      becsultErtek: '-250'
    },
    { currentYear: 2026 }
  );
  assert.equal(invalid.valid, false);
  assert.equal(invalid.firstErrorField, 'megnevezes');
  assert.ok(invalid.errors.megnevezes);
  assert.ok(invalid.errors.ev);
  assert.ok(invalid.errors.db);
  assert.ok(invalid.errors.becsultErtek);

  const badInputs = validateStampFormInput(
    {
      megnevezes: 'Kossuth Lajos 1 Ft',
      ev: '1956',
      db: '',
      tipus: 'egyedi',
      allapot: 'postatiszta',
      becsultErtek: ''
    },
    { badInputs: { db: true, becsultErtek: true } }
  );
  assert.equal(badInputs.valid, false);
  assert.equal(badInputs.firstErrorField, 'db');
  assert.ok(badInputs.errors.db);
  assert.ok(badInputs.errors.becsultErtek);

  const valid = validateStampFormInput(
    {
      megnevezes: '  Kossuth   Lajos 1 Ft ',
      ev: '1956',
      db: '3',
      sorozatNeve: '  Nagy magyarok ',
      tipus: 'egyedi',
      allapot: 'postatiszta',
      katalogusszam: ' Mi 1420 ',
      blokkSorszam: '',
      hely: ' 2. album ',
      becsultErtek: '2500,5',
      megjegyzes: ' Szép fogazat '
    },
    { currentYear: 2026 }
  );
  assert.equal(valid.valid, true);
  assert.equal(valid.firstErrorField, null);
  assert.equal(valid.normalized.megnevezes, 'Kossuth Lajos 1 Ft');
  assert.equal(valid.normalized.db, 3);
  assert.equal(valid.normalized.becsultErtek, 2500.5);
});

test('DUP-01: assessStampDuplicate identifies exact duplicates, similar records, catalog/block collisions, and excludes self', () => {
  const existing = {
    id: 'B0001',
    megnevezes: 'Kossuth Lajos 1 Ft',
    ev: '1956',
    sorozatNeve: 'Nagy magyarok',
    tipus: 'egyedi',
    allapot: 'postatiszta',
    katalogusszam: 'Mi 1420',
    blokkSorszam: '004281'
  };

  // Exact match
  const exact = assessStampDuplicate(
    {
      megnevezes: 'kossuth lajos 1 ft',
      ev: '1956',
      sorozatNeve: 'Nagy magyarok',
      tipus: 'egyedi',
      allapot: 'postatiszta',
      katalogusszam: 'mi-1420'
    },
    existing
  );
  assert.equal(exact?.matchKind, 'exact');
  assert.ok((exact?.score || 0) >= 95);

  // Same stamp in different condition -> similar
  const diffCond = assessStampDuplicate(
    {
      megnevezes: 'Kossuth Lajos 1 Ft',
      ev: '1956',
      tipus: 'egyedi',
      allapot: 'pecsétes'
    },
    existing
  );
  assert.equal(diffCond?.matchKind, 'similar');
  assert.ok(diffCond?.reasons.some((r) => /megnevezés/i.test(r)));

  // Accentless typo -> similar
  const fuzzy = assessStampDuplicate(
    {
      megnevezes: 'Kosuth Lajos 1 Ft',
      ev: '1956',
      tipus: 'egyedi',
      allapot: 'postatiszta'
    },
    existing
  );
  assert.equal(fuzzy?.matchKind, 'similar');

  // Same block serial number -> exact
  const sameBlock = assessStampDuplicate(
    {
      megnevezes: 'Kossuth emléklap',
      ev: '1956',
      blokkSorszam: '004281',
      tipus: 'blokk',
      allapot: 'postatiszta'
    },
    existing
  );
  assert.equal(sameBlock?.matchKind, 'exact');
  assert.ok(sameBlock?.reasons.includes('Azonos blokk sorszám'));

  // Self excluded when editing
  const selfExcluded = assessStampDuplicate({ ...existing }, existing);
  assert.equal(selfExcluded, null);

  // Unrelated stamp -> null
  const unrelated = assessStampDuplicate(
    {
      megnevezes: 'Holdraszállás Apollo 11',
      ev: '1969',
      sorozatNeve: 'Űrkutatás',
      tipus: 'sorozat',
      allapot: 'pecsétes',
      katalogusszam: 'Mi 2500'
    },
    existing
  );
  assert.equal(unrelated, null);
});

test('DUP-02: db.findPotentialDuplicateStamps scans IndexedDB via cursor, excludes self, and ranks exact before similar', async () => {
  const idbHarness = createCursorIdbHarness();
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

  await dbMod.saveStampWithImages({
    id: 'B0001',
    megnevezes: 'Szent István 50 fillér',
    ev: '1938',
    tipus: 'egyedi',
    allapot: 'pecsétes',
    katalogusszam: 'Mi 580'
  });
  await dbMod.saveStampWithImages({
    id: 'B0002',
    megnevezes: 'Szent István 50 fillér',
    ev: '1938',
    tipus: 'egyedi',
    allapot: 'postatiszta',
    katalogusszam: 'Mi 580'
  });
  await dbMod.saveStampWithImages({
    id: 'B0003',
    megnevezes: 'Repülőgép posta 10 Ft',
    ev: '1960',
    tipus: 'egyedi',
    allapot: 'postatiszta',
    katalogusszam: 'Mi 1650'
  });

  const res = await dbMod.findPotentialDuplicateStamps({
    megnevezes: 'Szent István 50 fillér',
    ev: '1938',
    tipus: 'egyedi',
    allapot: 'postatiszta',
    katalogusszam: 'Mi-580'
  });

  assert.equal(res.totalMatches, 2);
  assert.equal(res.hasExactMatch, true);
  assert.equal(res.matches[0].stamp.id, 'B0002');
  assert.equal(res.matches[0].matchKind, 'exact');
  assert.equal(res.matches[1].stamp.id, 'B0001');
  assert.equal(res.matches[1].matchKind, 'similar');

  // Exclude self when editing B0002
  const editRes = await dbMod.findPotentialDuplicateStamps(
    {
      id: 'B0002',
      megnevezes: 'Szent István 50 fillér',
      ev: '1938',
      tipus: 'egyedi',
      allapot: 'postatiszta',
      katalogusszam: 'Mi-580'
    },
    { excludeId: 'B0002' }
  );
  assert.equal(editRes.totalMatches, 1);
  assert.equal(editRes.matches[0].stamp.id, 'B0001');
});

test('DUP-03: Browser E2E verifies inline validation, duplicate warning modal options, and 320px responsiveness', async (t) => {
  if (!fs.existsSync(PLAYWRIGHT_CORE) || !fs.existsSync(CHROMIUM_EXEC)) {
    t.skip('Playwright Chromium unavailable in this environment');
    return;
  }

  execFileSync('npx', ['vite', 'build'], { cwd: rootDir, stdio: 'pipe' });

  const pw = await import(PLAYWRIGHT_CORE);
  const chromium = pw.chromium || pw.default.chromium;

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

    // 1. Open new form & submit invalid fields -> check inline validation
    await page.click('#top-new-btn');
    await page.fill('#field-ev', 'hibas-ev');
    await page.fill('#field-db', '0');
    await page.fill('#field-becsultErtek', '-50');
    await page.click('#form-save-btn');

    const validationCheck = await page.evaluate(() => ({
      nameInvalid: document.getElementById('field-megnevezes')?.getAttribute('aria-invalid'),
      nameErr: document.getElementById('error-field-megnevezes')?.textContent,
      evInvalid: document.getElementById('field-ev')?.getAttribute('aria-invalid'),
      evErr: document.getElementById('error-field-ev')?.textContent,
      dbErr: document.getElementById('error-field-db')?.textContent,
      valErr: document.getElementById('error-field-becsultErtek')?.textContent,
      activeId: document.activeElement?.id
    }));
    assert.equal(validationCheck.nameInvalid, 'true');
    assert.equal(validationCheck.evInvalid, 'true');
    assert.match(validationCheck.nameErr || '', /kötelező/i);
    assert.match(validationCheck.evErr || '', /évszám/i);
    assert.match(validationCheck.dbErr || '', /legalább 1/i);
    assert.match(validationCheck.valErr || '', /negatív/i);
    assert.equal(validationCheck.activeId, 'field-megnevezes');

    // Fix fields -> errors clear on input and first stamp B0001 saves without warning modal
    await page.fill('#field-megnevezes', 'Kossuth Lajos 1 Ft');
    await page.fill('#field-ev', '1956');
    await page.fill('#field-db', '2');
    await page.fill('#field-katalogusszam', 'Mi 1420');
    await page.fill('#field-becsultErtek', '1500');
    await page.click('#form-save-btn');

    await page.waitForSelector('#view-list:not([hidden])');
    const firstListText = await page.locator('#stamp-list-container').textContent();
    assert.match(firstListText || '', /B0001/);
    assert.match(firstListText || '', /2 db/);

    // 2. Attempt exact duplicate -> duplicate warning modal opens with options
    await page.click('#top-new-btn');
    await page.fill('#field-megnevezes', 'kossuth lajos 1 ft');
    await page.fill('#field-ev', '1956');
    await page.fill('#field-db', '1');
    await page.fill('#field-katalogusszam', 'Mi-1420');
    await page.click('#form-save-btn');

    await page.waitForSelector('#duplicate-modal:not([hidden])');
    const modalText = await page.locator('#duplicate-modal').textContent();
    assert.match(modalText || '', /Lehetséges duplikátum/);
    assert.match(modalText || '', /Pontos egyezés/);
    assert.match(modalText || '', /Darabszám növelése \(2 → 3 db\)/);
    assert.match(modalText || '', /Meglévő szerkesztése/);
    assert.match(modalText || '', /Vissza a szerkesztéshez/);
    assert.match(modalText || '', /Mentés külön tételként/);

    // 3. Escape closes modal and returns to form
    await page.keyboard.press('Escape');
    await page.waitForSelector('#duplicate-modal', { state: 'hidden' });
    const formStillOpen = await page.evaluate(() => !document.getElementById('view-form')?.hidden);
    assert.equal(formStillOpen, true);

    // 4. Re-trigger exact duplicate & choose "Darabszám növelése (2 → 3 db)"
    await page.click('#form-save-btn');
    await page.waitForSelector('#duplicate-modal:not([hidden])');
    await page.click('[data-dup-action="increment-existing"]');

    await page.waitForSelector('#duplicate-modal', { state: 'hidden' });
    await page.waitForSelector('#view-list:not([hidden])');
    const updatedListText = await page.locator('#stamp-list-container').textContent();
    assert.match(updatedListText || '', /3 db/);
    assert.equal((updatedListText || '').includes('B0002'), false);

    // 5. Enter similar stamp on 320px narrow mobile viewport -> verify no horizontal overflow -> Save as separate item (B0002)
    await page.setViewportSize({ width: 320, height: 640 });
    await page.click('#top-new-btn');
    await page.waitForSelector('#view-form:not([hidden])');
    await page.fill('#field-megnevezes', 'Kosuth Lajos 1 Ft');
    await page.fill('#field-ev', '1956');
    await page.selectOption('#field-allapot', 'pecsétes');
    await page.click('#form-save-btn');

    await page.waitForSelector('#duplicate-modal:not([hidden])');
    const overflowOn320 = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      cardRect: document.querySelector('#duplicate-modal .duplicate-dialog-card')?.getBoundingClientRect().width || 0
    }));
    assert.ok(
      overflowOn320.scrollWidth <= overflowOn320.innerWidth + 1,
      `Expected no horizontal overflow at 320px, got ${overflowOn320.scrollWidth} > ${overflowOn320.innerWidth}`
    );

    await page.click('#duplicate-save-anyway-btn');
    await page.waitForSelector('#duplicate-modal', { state: 'hidden' });
    await page.waitForSelector('#view-list:not([hidden])');
    const afterSeparateSave = await page.locator('#stamp-list-container').textContent();
    assert.match(afterSeparateSave || '', /B0002/);

    // 6. Test "Meglévő szerkesztése" switches to editing existing B0001, and re-saving B0001 without changing name doesn't self-flag
    await page.click('#top-new-btn');
    await page.waitForSelector('#view-form:not([hidden])');
    await page.fill('#field-megnevezes', 'Kossuth Lajos 1 Ft');
    await page.fill('#field-ev', '1956');
    await page.fill('#field-katalogusszam', 'Mi 1420');
    await page.click('#form-save-btn');

    await page.waitForSelector('#duplicate-modal:not([hidden])');
    await page.click('[data-dup-action="open-existing"][data-dup-index="0"]');
    await page.waitForSelector('#duplicate-modal', { state: 'hidden' });
    const editingId = await page.locator('#form-id-display').textContent();
    assert.equal(editingId?.trim(), 'B0001');

    // Editing B0001 with B0002 present must exclude B0001 itself from matches and show only B0002
    await page.click('#form-save-btn');
    await page.waitForSelector('#duplicate-modal:not([hidden])');
    const editDupCheck = await page.evaluate(() => ({
      matchIds: Array.from(document.querySelectorAll('#duplicate-match-list .mono-id')).map((el) =>
        el.textContent?.trim()
      ),
      saveBtnText: document.getElementById('duplicate-save-anyway-btn')?.textContent?.trim()
    }));
    assert.deepEqual(editDupCheck.matchIds, ['B0002']);
    assert.equal(editDupCheck.saveBtnText, 'Módosítások mentése mégis');

    await page.click('#duplicate-save-anyway-btn');
    await page.waitForSelector('#duplicate-modal', { state: 'hidden' });
    await page.waitForSelector('#view-list:not([hidden])');
  } finally {
    await browser.close();
    server.close();
  }
});
