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
  let readwriteTransactionsOpened = 0;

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
      if (mode === 'readwrite') {
        readwriteTransactionsOpened += 1;
      }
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
      readwriteTransactionsOpened = 0;
    },
    resetTxCounter() {
      readwriteTransactionsOpened = 0;
    },
    getReadwriteTxCount() {
      return readwriteTransactionsOpened;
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
const fflate = await exportMod.loadFflate();

const makeJpegPayload = (tail = [0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]) =>
  new Uint8Array([0xff, 0xd8, 0xff, ...tail]);

const makeCsvFile = (csvText, name = 'test.csv') => {
  const bytes = new TextEncoder().encode(csvText);
  return {
    name,
    size: bytes.byteLength,
    async text() {
      return csvText;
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

// --- PARSER POSITIVE CASES (1-10) ---

// 1. Normál pontosvesszős CSV
test('SEC2-005-01: Parses standard semicolon-delimited CSV cleanly through importCollection()', async () => {
  await clearDbState();
  const csv = [
    'id;uuid;év;megnevezes;sorozatNeve;db',
    'B0001;u-1;1956;Kossuth;Történelmi;2',
    'B0002;u-2;1960;Balaton;Tájak;1'
  ].join('\r\n');

  const res = await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(csv)) });
  assert.equal(res.importedCount, 2);
  const stamps = (await dbMod.getAllStamps()).sort((a, b) => a.id.localeCompare(b.id));
  assert.equal(stamps[0].megnevezes, 'Kossuth');
  assert.equal(stamps[0].db, 2);
  assert.equal(stamps[1].sorozatNeve, 'Tájak');
});

// 2. Magyar ékezetes szöveg
test('SEC2-005-02: Preserves Hungarian accented characters (áéíóöőúüű ÁÉÍÓÖŐÚÜŰ) with BOM', async () => {
  await clearDbState();
  const csv =
    '\uFEFFid;uuid;megnevezes;megjegyzés\r\n' +
    'B0001;u-hu;Árvíztűrő tükörfúrógép;Őszülő űrrepülőgép és főzőfülke';

  const res = await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(csv)) });
  assert.equal(res.importedCount, 1);
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps[0].megnevezes, 'Árvíztűrő tükörfúrógép');
  assert.equal(stamps[0].megjegyzes, 'Őszülő űrrepülőgép és főzőfülke');
});

// 3. Idézőjeles mező pontosvesszővel
test('SEC2-005-03: Preserves quoted fields containing embedded semicolons', async () => {
  await clearDbState();
  const csv = 'id;uuid;megnevezes;megjegyzés\r\nB0001;u-semi;"Első; második; harmadik";"Első kiadás; jó állapot"';

  await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(csv)) });
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].megnevezes, 'Első; második; harmadik');
  assert.equal(stamps[0].megjegyzes, 'Első kiadás; jó állapot');
});

// 4. Idézőjeles mező vesszővel
test('SEC2-005-04: Preserves quoted fields containing embedded commas in both semicolon and comma CSVs', async () => {
  await clearDbState();
  const csvSemi = 'id;uuid;megnevezes;megjegyzés\r\nB0001;u-c1;"Budapest, 1956";"Szép, tiszta"';
  await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(csvSemi)) });
  let stamps = await dbMod.getAllStamps();
  assert.equal(stamps[0].megnevezes, 'Budapest, 1956');
  assert.equal(stamps[0].megjegyzes, 'Szép, tiszta');

  await clearDbState();
  const csvComma = 'id,uuid,megnevezes,megjegyzés\r\nB0002,u-c2,"Debrecen, 1962","Ritka, fogazatlan"';
  await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(csvComma)) });
  stamps = await dbMod.getAllStamps();
  assert.equal(stamps[0].megnevezes, 'Debrecen, 1962');
  assert.equal(stamps[0].megjegyzes, 'Ritka, fogazatlan');
});

// 5. Duplázott idézőjel ("")
test('SEC2-005-05: Unescapes doubled quotes ("") inside quoted fields accurately', async () => {
  await clearDbState();
  const csv = 'id;uuid;megnevezes;megjegyzés\r\nB0001;u-dq;"A ""Arany"" sorozat";"""Különleges"" példány"';

  await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(csv)) });
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps[0].megnevezes, 'A "Arany" sorozat');
  assert.equal(stamps[0].megjegyzes, '"Különleges" példány');
});

// 6. CRLF sorvég
test('SEC2-005-06: Handles CRLF (\\r\\n) line endings accurately', async () => {
  await clearDbState();
  const csv = 'id;uuid;megnevezes\r\nB0001;u-crlf1;Első\r\nB0002;u-crlf2;Második\r\n';

  const res = await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(csv)) });
  assert.equal(res.importedCount, 2);
});

// 7. LF sorvég
test('SEC2-005-07: Handles LF (\\n) line endings accurately', async () => {
  await clearDbState();
  const csv = 'id;uuid;megnevezes\nB0001;u-lf1;Első LF\nB0002;u-lf2;Második LF\n';

  const res = await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(csv)) });
  assert.equal(res.importedCount, 2);
  const stamps = (await dbMod.getAllStamps()).sort((a, b) => a.id.localeCompare(b.id));
  assert.equal(stamps[0].megnevezes, 'Első LF');
  assert.equal(stamps[1].megnevezes, 'Második LF');
});

// 8. CR sorvég (including delimiter detection on header with CR-only line endings)
test('SEC2-005-08: Handles CR (\\r) line endings including header delimiter detection', async () => {
  await clearDbState();
  const csv =
    'id,uuid,megnevezes,megjegyzés\r' +
    'B0001,u-cr1,Első CR,"Leírás; pontosvesszővel; és; több; taggal"\r' +
    'B0002,u-cr2,Második CR,Rövid';

  const res = await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(csv)) });
  assert.equal(res.importedCount, 2);
  const stamps = (await dbMod.getAllStamps()).sort((a, b) => a.id.localeCompare(b.id));
  assert.equal(stamps[0].megnevezes, 'Első CR');
  assert.equal(stamps[0].megjegyzes, 'Leírás; pontosvesszővel; és; több; taggal');
  assert.equal(stamps[1].megnevezes, 'Második CR');
});

// 9. Üres mezők és üres utolsó mező
test('SEC2-005-09: Handles empty middle fields and empty trailing field (with and without trailing newline)', async () => {
  const rowsWithEofEmpty = exportMod.parseCsvRows('id;uuid;év;megnevezes;megjegyzés\r\nB0001;u-e1;;Teszt;');
  assert.equal(rowsWithEofEmpty.length, 2);
  assert.deepEqual(rowsWithEofEmpty[1], ['B0001', 'u-e1', '', 'Teszt', '']);

  await clearDbState();
  const csv = 'id;uuid;év;megnevezes;megjegyzés\r\nB0001;u-e1;;Üres végű;';
  await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(csv)) });
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps[0].ev, '');
  assert.equal(stamps[0].megjegyzes, '');
});

// 10. Legitim "'56-os emlékbélyeg" megőrzése
test('SEC2-005-10: Preserves legitimate leading apostrophe like "\'56-os emlékbélyeg" across import and export', async () => {
  await clearDbState();
  const csv = "id;uuid;megnevezes;megjegyzés\r\nB0001;u-56;'56-os emlékbélyeg;'89-es felülnyomás";

  await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(csv)) });
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps[0].megnevezes, "'56-os emlékbélyeg");
  assert.equal(stamps[0].megjegyzes, "'89-es felülnyomás");
});

// --- PARSER NEGATIVE CASES (11-16) ---

// 11. Lezáratlan idézőjeles mező
test('SEC2-005-11: Rejects unclosed quoted field at EOF with line-numbered Hungarian parser error', async () => {
  await clearDbState();
  const badCsv = 'id;uuid;megnevezes\r\nB0001;u-1;"Lezáratlan idézőjel';

  assert.throws(() => exportMod.parseCsvRows(badCsv), /Lezáratlan idézőjeles mező.*2\. sor/i);
  await assert.rejects(
    () => exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(badCsv)) }),
    /Lezáratlan idézőjeles mező.*2\. sor/i
  );
  assert.equal((await dbMod.getAllStamps()).length, 0);
});

// 12. Hibás belső idézőjel
test('SEC2-005-12: Rejects unescaped internal quote inside quoted field with line number', async () => {
  await clearDbState();
  const badCsv = 'id;uuid;megnevezes\r\nB0001;u-1;Normál\r\nB0002;u-2;"Hibás "belső" idézőjel"';

  assert.throws(() => exportMod.parseCsvRows(badCsv), /3\. sor/);
  await assert.rejects(
    () => exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(badCsv)) }),
    /3\. sor/
  );
  assert.equal((await dbMod.getAllStamps()).length, 0);
});

// 13. Záró idézőjel utáni tiltott karakter
test('SEC2-005-13: Rejects normal characters immediately following a closing quote', async () => {
  await clearDbState();
  const badCsv = 'id;uuid;megnevezes\r\nB0001;u-1;"Zárt"extra_karakter';

  assert.throws(() => exportMod.parseCsvRows(badCsv), /2\. sorban.*záró idézőjel után/i);
  await assert.rejects(
    () => exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(badCsv)) }),
    /2\. sorban.*záró idézőjel után/i
  );

  // Also reject trailing space after closing quote before delimiter
  const spaceAfterQuote = 'id;uuid;megnevezes\r\nB0001;u-1;"Zárt" ;1950';
  assert.throws(() => exportMod.parseCsvRows(spaceAfterQuote), /2\. sorban.*záró idézőjel után/i);
});

// 14. Idézőjel nem idézőjeles mező belsejében
test('SEC2-005-14: Rejects quote inside an unquoted field (including leading space before quote)', async () => {
  await clearDbState();
  const badCsv = 'id;uuid;megnevezes\r\nB0001;u-1;Középen"idézőjel';
  const spaceBeforeQuote = 'id;uuid;megnevezes\r\nB0001;u-1; "Szóköz előtte"';

  assert.throws(() => exportMod.parseCsvRows(badCsv), /2\. sorban.*nem idézőjeles mező/i);
  assert.throws(() => exportMod.parseCsvRows(spaceBeforeQuote), /2\. sorban.*nem idézőjeles mező/i);
  await assert.rejects(
    () => exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(badCsv)) }),
    /2\. sorban.*nem idézőjeles mező/i
  );
});

// 15. Hibás több soros idézőjeles mező
test('SEC2-005-15: Rejects malformed multi-line quoted field instead of misparsing later rows', async () => {
  await clearDbState();
  const badMultiLine = [
    'id;uuid;megnevezes',
    'B0001;u-1;"Első sor',
    'folytatás "hibás" idézőjellel',
    'lezárás"'
  ].join('\r\n');

  assert.throws(() => exportMod.parseCsvRows(badMultiLine), /3\. sor/);
  await assert.rejects(
    () => exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(badMultiLine)) }),
    /3\. sor/
  );
});

// 16. Hibás CSV esetén a parser nem olvaszthat össze rekordokat csendben
test('SEC2-005-16: Prevents silent multi-record merging on broken quotes spanning across multiple CSV rows', async () => {
  await clearDbState();
  // Two scenarios that previously merged 2+ rows silently into 1 corrupted record:
  const mergeCase1 = [
    'id;uuid;megnevezes',
    'B0001;u-1;"Lezáratlan mező',
    'B0002;u-2;"Második rekord"'
  ].join('\r\n');
  const mergeCase2 = [
    'id;uuid;megnevezes',
    'B0001;u-1;Hibás"mező',
    'B0002;u-2;Második"lezárva'
  ].join('\r\n');

  assert.throws(() => exportMod.parseCsvRows(mergeCase1), /sor/);
  assert.throws(() => exportMod.parseCsvRows(mergeCase2), /sor/);
  await assert.rejects(() => exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(mergeCase1)) }));
  await assert.rejects(() => exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(mergeCase2)) }));
  assert.equal((await dbMod.getAllStamps()).length, 0);
});

// --- FILE SIZE LIMIT CASES (17-20) ---

// 17. Pontosan 10 MiB méretű CSV elfogadása
test('SEC2-005-17: Accepts a valid CSV whose exact byte size equals MAX_CSV_IMPORT_BYTES (10 MiB)', async () => {
  await clearDbState();
  assert.equal(exportMod.MAX_CSV_IMPORT_BYTES, 10 * 1024 * 1024);

  const prefix = 'id;uuid;megnevezes;megjegyzés\r\nB0001;u-exact-10m;Nagy bélyeg;';
  const prefixBytes = new TextEncoder().encode(prefix).byteLength;
  const padLen = exportMod.MAX_CSV_IMPORT_BYTES - prefixBytes;
  const exactCsv = prefix + 'a'.repeat(padLen);

  const file = new File([exactCsv], 'exact10m.csv', { type: 'text/csv' });
  assert.equal(file.size, exportMod.MAX_CSV_IMPORT_BYTES);

  const res = await exportMod.importCollection({ csvFile: file });
  assert.equal(res.importedCount, 1);
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].megjegyzes.length, padLen);
});

// 18. 10 MiB + 1 bájtos CSV elutasítása
test('SEC2-005-18: Rejects CSV exceeding MAX_CSV_IMPORT_BYTES by even 1 byte (10 MiB + 1 byte)', async () => {
  await clearDbState();
  const overSize = exportMod.MAX_CSV_IMPORT_BYTES + 1;
  const oversizedFile = {
    name: 'too-big.csv',
    size: overSize,
    async text() {
      return 'id;uuid;megnevezes\r\nB0001;u-1;Teszt';
    },
    async arrayBuffer() {
      return new ArrayBuffer(0);
    }
  };

  await assert.rejects(
    () => exportMod.importCollection({ csvFile: /** @type {any} */ (oversizedFile) }),
    /túl nagy/i
  );

  // Also test direct parseCsvRows guard
  const overString = 'a'.repeat(exportMod.MAX_CSV_IMPORT_BYTES + 1);
  assert.throws(() => exportMod.parseCsvRows(overString), /túl nagy/i);
});

// 19. Nagy fájl elutasítása úgy, hogy a text() vagy arrayBuffer() nem hívódik meg
test('SEC2-005-19: Rejects oversized CSV strictly via File.size BEFORE text() or arrayBuffer() is called', async () => {
  await clearDbState();
  let textCalls = 0;
  let arrayBufferCalls = 0;

  const spiedHugeFile = {
    name: 'huge.csv',
    size: exportMod.MAX_CSV_IMPORT_BYTES + 1,
    async text() {
      textCalls += 1;
      throw new Error('BUG: text() must NOT be called for oversized CSV');
    },
    async arrayBuffer() {
      arrayBufferCalls += 1;
      throw new Error('BUG: arrayBuffer() must NOT be called for oversized CSV');
    }
  };

  await assert.rejects(
    () => exportMod.importCollection({ csvFile: /** @type {any} */ (spiedHugeFile) }),
    /10 MiB/i
  );
  assert.equal(textCalls, 0);
  assert.equal(arrayBufferCalls, 0);
  assert.equal(idbHarness.getReadwriteTxCount(), 0);
});

// 20. A magyar hibaüzenet tartalmazza a maximális méretet
test('SEC2-005-20: Hungarian error message for oversized CSV explicitly states the maximum allowed size', async () => {
  let caught = null;
  try {
    exportMod.validateCsvFileSize({ size: exportMod.MAX_CSV_IMPORT_BYTES + 512 });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error);
  assert.match(caught.message, /CSV fájl túl nagy/i);
  assert.match(caught.message, /10\s*MiB/i);
  assert.match(caught.message, /bájt/i);
});

// --- DATA INTEGRITY & REGRESSION CASES (21-25) ---

// 21. Hibás CSV import esetén nincs részleges IndexedDB-módosítás
test('SEC2-005-21: Malformed CSV rejects before opening IndexedDB readwrite transaction (zero partial mutations)', async () => {
  await clearDbState();
  await seedStamp(
    { id: 'B0001', uuid: 'u-orig', megnevezes: 'Eredeti bélyeg' },
    new Blob([makeJpegPayload()], { type: 'image/jpeg' }),
    null
  );

  idbHarness.resetTxCounter();

  // First row valid, second row malformed quote
  const partialBadCsv = [
    'id;uuid;megnevezes',
    'B0001;u-orig;Módosított első',
    'B0002;u-new;"Lezáratlan második'
  ].join('\r\n');

  await assert.rejects(
    () => exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(partialBadCsv)) }),
    /Lezáratlan/i
  );

  assert.equal(idbHarness.getReadwriteTxCount(), 0, 'No readwrite IDB transaction may open on invalid CSV');
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].megnevezes, 'Eredeti bélyeg');
  assert.equal((await dbMod.getAllImages()).length, 1);
});

// 22. "replaceAll" esetén hibás CSV nem töröl meglévő adatot
test('SEC2-005-22: Malformed CSV with replaceAll:true preserves all existing stamps and images intact', async () => {
  await clearDbState();
  const frontBytes = makeJpegPayload([0xe0, 0x11, 0x22, 0x33]);
  await seedStamp(
    { id: 'B0001', uuid: 'u-protected', megnevezes: 'Védett tétel' },
    new Blob([frontBytes], { type: 'image/jpeg' }),
    null
  );

  idbHarness.resetTxCounter();

  const badCsv = 'id;uuid;megnevezes\r\nB0002;u-2;"Hibás"karakter';
  await assert.rejects(
    () => exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(badCsv)), replaceAll: true }),
    /záró idézőjel után/i
  );

  assert.equal(idbHarness.getReadwriteTxCount(), 0);
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].uuid, 'u-protected');
  assert.equal(stamps[0].megnevezes, 'Védett tétel');
  const pair = await dbMod.getImagesForStamp('u-protected', 'B0001');
  assert.deepEqual(new Uint8Array(await pair.front.blob.arrayBuffer()), frontBytes);
});

// 23. Érvényes CSV + ZIP import továbbra is működik
test('SEC2-005-23: Valid CSV + ZIP import and ZIP-embedded CSV continue working with P0-1 UUID preservation', async () => {
  await clearDbState();
  await seedStamp(
    { id: 'B0001', uuid: 'u-keep-uuid', megnevezes: 'Régi név' },
    new Blob([makeJpegPayload([0xe0, 0x01])], { type: 'image/jpeg' }),
    null
  );

  const validCsv = 'id;uuid;megnevezes;megjegyzés\r\nB0001;other-uuid;"Új; név";"\'56-os megjegyzés"';
  const validZipBytes = fflate.zipSync({ 'B0001_h.jpg': makeJpegPayload([0xe0, 0x02]) }, { level: 0 });
  const zipBlob = new Blob([validZipBytes], { type: 'application/zip' });

  const res = await exportMod.importCollection({
    csvFile: /** @type {any} */ (makeCsvFile(validCsv)),
    zipFile: /** @type {any} */ (zipBlob)
  });
  assert.equal(res.importedCount, 1);
  assert.equal(res.imageCount, 1);

  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps[0].uuid, 'u-keep-uuid');
  assert.equal(stamps[0].megnevezes, 'Új; név');
  assert.equal(stamps[0].megjegyzes, "'56-os megjegyzés");
  const pair = await dbMod.getImagesForStamp('u-keep-uuid', 'B0001');
  assert.ok(pair.front);
  assert.ok(pair.back);
});

// 24. SEC2-001 ID-validálás regresszióteszt
test('SEC2-005-24: SEC2-001 invalid stamp ID rejection remains intact under hardened CSV parser', async () => {
  await clearDbState();
  const badIdCsv = 'id;uuid;megnevezes\r\n../evil;u-bad;Rossz ID';

  await assert.rejects(
    () => exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(badIdCsv)) }),
    /Érvénytelen bélyegazonosító/
  );
  assert.equal(idbHarness.getReadwriteTxCount(), 0);
  assert.equal((await dbMod.getAllStamps()).length, 0);
});

// 25. SEC2-003 aposztróf- és formula-injection kompatibilitási regresszióteszt
test('SEC2-005-25: SEC2-003 formula-injection export and apostrophe preservation remain compatible end-to-end', async () => {
  await clearDbState();
  await seedStamp({
    id: 'B0001',
    uuid: 'u-sec3',
    megnevezes: "'56-os emlékbélyeg",
    sorozatNeve: '=1+1',
    megjegyzes: '"Idézett"; pontosvesszős\r\nkétsoros'
  });

  const { blob } = await exportMod.exportCsvBlob();
  const exportedText = await blob.text();

  // Export must neutralize =1+1 with leading apostrophe, preserve '56-os, and keep valid RFC-4180 quoting
  const rows = exportMod.parseCsvRows(exportedText);
  assert.equal(rows.length, 2);
  assert.equal(rows[1][3], "'56-os emlékbélyeg");
  assert.equal(rows[1][4], "'=1+1");
  assert.equal(rows[1][12], '"Idézett"; pontosvesszős\r\nkétsoros');

  await clearDbState();
  const reimported = await exportMod.importCollection({
    csvFile: /** @type {any} */ (makeCsvFile(exportedText)),
    replaceAll: true
  });
  assert.equal(reimported.importedCount, 1);
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps[0].megnevezes, "'56-os emlékbélyeg");
  assert.equal(stamps[0].sorozatNeve, "'=1+1");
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

console.log(`\nSummary: ${passed}/${tests.length} SEC2-005 CSV import hardening tests passed.`);
if (passed !== tests.length) {
  process.exit(1);
}
