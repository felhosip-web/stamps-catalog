import assert from 'node:assert/strict';
import { installNodeWebWorker } from './helpers/node-web-worker.mjs';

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
    }

    index(name) {
      const def = this.store.indexes.get(name);
      if (!def) throw new Error(`Index not found: ${name}`);
      return new MockIndexHandle(this.store, def, this.tx);
    }

    get(key) {
      return this.tx._enqueue(() => {
        const rec = this.store.records.get(key);
        return rec ? { ...rec } : undefined;
      });
    }

    getAll() {
      return this.tx._enqueue(() => Array.from(this.store.records.values(), (r) => ({ ...r })));
    }

    put(value) {
      return this.tx._enqueue(() => {
        const key = value[this.store.keyPath];
        this.store.records.set(key, { ...value });
        return key;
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
      this._snap = mode === 'readwrite' ? db.snapshot() : null;
      this._pending = 0;
      this._aborted = false;
      this._finished = false;
      this.error = null;
      this.oncomplete = null;
      this.onerror = null;
      this.onabort = null;
    }

    objectStore(name) {
      const store = this.db.stores.get(name);
      if (!store) throw new Error(`ObjectStore not found: ${name}`);
      return new MockObjectStoreHandle(store, this);
    }

    _enqueue(fn) {
      const req = { result: undefined, error: null, onsuccess: null, onerror: null };
      this._pending += 1;
      queueMicrotask(() => {
        if (this._aborted) {
          this._pending -= 1;
          this._maybeComplete();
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
          this.abort();
        }
        this._pending -= 1;
        this._maybeComplete();
      });
      return req;
    }

    _maybeComplete() {
      if (this._finished || this._aborted || this._pending > 0) return;
      this._finished = true;
      if (typeof this.oncomplete === 'function') {
        this.oncomplete({ target: this });
      }
    }

    abort() {
      if (this._aborted || this._finished) return;
      this._aborted = true;
      this._finished = true;
      if (this._snap) {
        this.db.restore(this._snap);
      }
      queueMicrotask(() => {
        if (typeof this.onabort === 'function') {
          this.onabort({ target: this });
        }
      });
    }
  }

  return {
    indexedDB: {
      open(name, version) {
        const req = {
          result: null,
          error: null,
          transaction: null,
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

const makeCsvFile = (csvText, name = 'test.csv') => ({
  name,
  async text() {
    return csvText;
  }
});

async function clearDbState() {
  await dbMod.openDB();
  idbHarness.resetAll();
  localStorageMock.clear();
}

function makeBaseStamp(overrides = {}) {
  return {
    id: 'B0001',
    uuid: 'uuid-sec2-003-1',
    ev: '1945',
    megnevezes: 'Kossuth emlékbélyeg',
    sorozatNeve: 'Történelmi sorozat',
    tipus: 'egyedi',
    allapot: 'postatiszta',
    db: 1,
    katalogusszam: 'Mi-100',
    blokkSorszam: '1',
    hely: 'Album 1',
    becsultErtek: 2500,
    megjegyzes: 'Szép példány',
    letrehozva: '2026-01-01T00:00:00.000Z',
    modositva: '2026-01-01T00:00:00.000Z',
    ...overrides
  };
}

function assertCellNeutralized(csvOutput) {
  const rows = exportMod.parseCsvRows(csvOutput);
  assert.ok(rows.length >= 2);
  return rows;
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// 1. "=1+1"
test('SEC2-003-01: Neutralizes "=" formula prefix ("=1+1") safely', async () => {
  assert.equal(exportMod.escapeCsvCell('=1+1'), '"\'=1+1"');

  const csv = exportMod.buildCsvContent([makeBaseStamp({ megnevezes: '=1+1' })]);
  assert.ok(csv.includes(';"\'=1+1";'));
  const rows = assertCellNeutralized(csv);
  assert.equal(rows[1][3], "'=1+1");
});

// 2. "+SUM(A1:A2)"
test('SEC2-003-02: Neutralizes "+" formula prefix ("+SUM(A1:A2)") safely', async () => {
  assert.equal(exportMod.escapeCsvCell('+SUM(A1:A2)'), '"\'+SUM(A1:A2)"');

  const csv = exportMod.buildCsvContent([makeBaseStamp({ sorozatNeve: '+SUM(A1:A2)' })]);
  assert.ok(csv.includes(';"\'+SUM(A1:A2)";'));
  const rows = assertCellNeutralized(csv);
  assert.equal(rows[1][4], "'+SUM(A1:A2)");
});

// 3. "-1+2"
test('SEC2-003-03: Neutralizes "-" formula prefix ("-1+2") safely', async () => {
  assert.equal(exportMod.escapeCsvCell('-1+2'), '"\'-1+2"');

  const csv = exportMod.buildCsvContent([makeBaseStamp({ megjegyzes: '-1+2' })]);
  assert.ok(csv.includes(';"\'-1+2";'));
  const rows = assertCellNeutralized(csv);
  assert.equal(rows[1][12], "'-1+2");
});

// 4. "@SUM(A1:A2)"
test('SEC2-003-04: Neutralizes "@" formula prefix ("@SUM(A1:A2)") safely', async () => {
  assert.equal(exportMod.escapeCsvCell('@SUM(A1:A2)'), '"\'@SUM(A1:A2)"');

  const csv = exportMod.buildCsvContent([makeBaseStamp({ hely: '@SUM(A1:A2)' })]);
  assert.ok(csv.includes(';"\'@SUM(A1:A2)";'));
  const rows = assertCellNeutralized(csv);
  assert.equal(rows[1][10], "'@SUM(A1:A2)");
});

// 5. Value starting with tab ("\t")
test('SEC2-003-05: Neutralizes value starting with tab ("\\t") and quotes it to prevent column split', async () => {
  assert.equal(exportMod.escapeCsvCell('\térték'), '"\'\térték"');
  assert.equal(exportMod.escapeCsvCell('\t'), '"\'\t"');

  const csv = exportMod.buildCsvContent([makeBaseStamp({ megjegyzes: '\térték' })]);
  const rows = assertCellNeutralized(csv);
  assert.equal(rows[1][12], "'\térték");
});

// 6. Value starting with CR ("\r")
test('SEC2-003-06: Neutralizes value starting with carriage return ("\\r") safely', async () => {
  assert.equal(exportMod.escapeCsvCell('\rérték'), '"\'\rérték"');
  assert.equal(exportMod.escapeCsvCell('\r=1+1'), '"\'\r=1+1"');

  const csv = exportMod.buildCsvContent([makeBaseStamp({ megjegyzes: '\r=1+1' })]);
  const rows = assertCellNeutralized(csv);
  assert.equal(rows[1][12], "'\r=1+1");
});

// 7. Leading space + "=1+1"
test('SEC2-003-07: Neutralizes leading space before dangerous char (" =1+1")', async () => {
  assert.equal(exportMod.escapeCsvCell(' =1+1'), '"\' =1+1"');

  const csv = exportMod.buildCsvContent([makeBaseStamp({ megnevezes: ' =1+1' })]);
  const rows = assertCellNeutralized(csv);
  assert.equal(rows[1][3], "' =1+1");
});

// 8. Tab + "=1+1"
test('SEC2-003-08: Neutralizes tab followed by dangerous char ("\\t=1+1")', async () => {
  assert.equal(exportMod.escapeCsvCell('\t=1+1'), '"\'\t=1+1"');

  const csv = exportMod.buildCsvContent([makeBaseStamp({ katalogusszam: '\t=1+1' })]);
  const rows = assertCellNeutralized(csv);
  assert.equal(rows[1][8], "'\t=1+1");
});

// 9. Multiple leading whitespace & control chars before "@SUM(...)"
test('SEC2-003-09: Neutralizes multiple leading whitespace and control characters before "@SUM(...)"', async () => {
  const payload = '   \n\t\u00A0\u0001\u200B @SUM(A1:A2)';
  assert.equal(exportMod.escapeCsvCell(payload), `"'${payload}"`);

  const csv = exportMod.buildCsvContent([makeBaseStamp({ megjegyzes: payload })]);
  const rows = assertCellNeutralized(csv);
  assert.equal(rows[1][12], `'${payload}`);
});

// 10. Harmless Hungarian text and normal values remain unchanged
test('SEC2-003-10: Preserves harmless Hungarian text, normal numbers, and non-leading operators unchanged', async () => {
  assert.equal(exportMod.escapeCsvCell('Árvíztűrő tükörfúrógép'), 'Árvíztűrő tükörfúrógép');
  assert.equal(exportMod.escapeCsvCell("'56-os emlékbélyeg"), "'56-os emlékbélyeg");
  assert.equal(exportMod.escapeCsvCell('   Normál bevezető szóköz'), '   Normál bevezető szóköz');
  assert.equal(exportMod.escapeCsvCell('A + B = C - D @ 1945'), 'A + B = C - D @ 1945');
  assert.equal(exportMod.escapeCsvCell(1945), '1945');
  assert.equal(exportMod.escapeCsvCell(null), '');
  assert.equal(exportMod.escapeCsvCell(undefined), '');

  await clearDbState();
  await dbMod.saveStampWithImages(
    makeBaseStamp({
      id: 'B0001',
      uuid: 'u-normal-hu',
      megnevezes: 'Árvíztűrő tükörfúrógép',
      sorozatNeve: "'56-os emlékbélyeg",
      megjegyzes: 'Magyar Kir. Posta = 10 fillér'
    }),
    { frontAction: 'keep', backAction: 'keep' }
  );

  const { blob } = await exportMod.exportCsvBlob();
  const rawBytes = new Uint8Array(await blob.arrayBuffer());
  assert.deepEqual(Array.from(rawBytes.slice(0, 3)), [0xef, 0xbb, 0xbf]);
  const csvText = await blob.text();
  assert.ok(csvText.startsWith('id;uuid;év;'));
  assert.ok(!csvText.includes("'Árvíztűrő"));
  assert.ok(!csvText.includes("'Magyar"));

  // Round-trip CSV import compatibility for harmless Hungarian data
  await clearDbState();
  await exportMod.importCollection({ csvFile: makeCsvFile(csvText) });
  const imported = await dbMod.getAllStamps();
  assert.equal(imported.length, 1);
  assert.equal(imported[0].megnevezes, 'Árvíztűrő tükörfúrógép');
  assert.equal(imported[0].sorozatNeve, "'56-os emlékbélyeg");
  assert.equal(imported[0].megjegyzes, 'Magyar Kir. Posta = 10 fillér');
});

// 11. Normal cell with quotes, commas, semicolons is properly CSV-escaped without apostrophe prefix
test('SEC2-003-11: Escapes normal cells containing quotes, commas, and semicolons cleanly without altering text', async () => {
  assert.equal(exportMod.escapeCsvCell('Kossuth, Petőfi'), '"Kossuth, Petőfi"');
  assert.equal(exportMod.escapeCsvCell('Szöveg "idézőjellel"'), '"Szöveg ""idézőjellel"""');
  assert.equal(
    exportMod.escapeCsvCell('Magyar, "különleges"; bélyeg'),
    '"Magyar, ""különleges""; bélyeg"'
  );

  // Dangerous cell that ALSO contains quotes and commas is neutralized AND RFC-escaped
  assert.equal(
    exportMod.escapeCsvCell('=HYPERLINK("http://x.test","katt")'),
    '"\'=HYPERLINK(""http://x.test"",""katt"")"'
  );

  await clearDbState();
  await dbMod.saveStampWithImages(
    makeBaseStamp({
      id: 'B0002',
      uuid: 'u-quotes-comma',
      megnevezes: 'Magyar, "különleges"; bélyeg',
      megjegyzes: 'Árvíz, "tűz"; sor'
    }),
    { frontAction: 'keep', backAction: 'keep' }
  );

  const { blob } = await exportMod.exportCsvBlob();
  const csvText = await blob.text();
  assert.ok(csvText.includes('"Magyar, ""különleges""; bélyeg"'));

  await clearDbState();
  await exportMod.importCollection({ csvFile: makeCsvFile(csvText) });
  const imported = await dbMod.getAllStamps();
  assert.equal(imported.length, 1);
  assert.equal(imported[0].megnevezes, 'Magyar, "különleges"; bélyeg');
  assert.equal(imported[0].megjegyzes, 'Árvíz, "tűz"; sor');
});

// 12. Multiple dangerous cells together across ALL exported fields & exportCollection pipeline
test('SEC2-003-12: Protects every exported field type simultaneously and stays deterministic across exportCollection()', async () => {
  await clearDbState();

  const dangerousStamp = makeBaseStamp({
    id: 'B0007',
    uuid: 'uuid-7',
    ev: '=1900+45',
    megnevezes: '=cmd|"/C calc"!A0',
    sorozatNeve: '+SUM(B1:B9)',
    tipus: '-egyedi',
    allapot: '@postatiszta',
    katalogusszam: '\tMi-42',
    blokkSorszam: ' =7',
    hely: '\rAlbum',
    becsultErtek: -500,
    megjegyzes: ' \n\t@HYPERLINK("https://evil.invalid","open")',
    letrehozva: '+2026-01-01',
    modositva: '-2026-01-02'
  });

  const csvA = exportMod.buildCsvContent([dangerousStamp]);
  const csvB = exportMod.buildCsvContent([dangerousStamp]);
  assert.equal(csvA, csvB, 'CSV export must be deterministic');

  const rows = assertCellNeutralized(csvA);
  const exportedRow = rows[1];
  // Check all user/metadata columns except valid ID/UUID/positive db
  const checkedIndices = [2, 3, 4, 5, 6, 8, 9, 10, 11, 12, 13, 14];
  for (const idx of checkedIndices) {
    assert.ok(
      exportedRow[idx].startsWith("'"),
      `Column index ${idx} (${exportedRow[idx]}) must start with neutralizing apostrophe`
    );
  }
  assert.equal(exportedRow[0], 'B0007');
  assert.equal(exportedRow[1], 'uuid-7');
  assert.equal(exportedRow[7], '1');

  // Verify full exportCollection({ includeCsv: true, includeZip: false }) pipeline
  const rawDb = {
    id: 'B0007',
    uuid: 'uuid-7',
    ev: '=1900+45',
    megnevezes: '=1+1',
    sorozatNeve: '+SUM(1,2)',
    tipus: '-tipus',
    allapot: '@allapot',
    db: 1,
    katalogusszam: '\tK1',
    blokkSorszam: ' =2',
    hely: '\rH1',
    becsultErtek: -10,
    megjegyzes: ' \t @SUM(A1)',
    letrehozva: '2026-01-01T00:00:00.000Z',
    modositva: '2026-01-01T00:00:00.000Z'
  };
  const db = await dbMod.openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(['stamps'], 'readwrite');
    tx.objectStore('stamps').clear();
    tx.objectStore('stamps').put(rawDb);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });

  const prevDoc = globalThis.document;
  const prevCreateObjectURL = URL.createObjectURL;
  const prevRevokeObjectURL = URL.revokeObjectURL;
  /** @type {any[]} */
  const appended = [];

  let removedCount = 0;
  let revokedCount = 0;

  globalThis.document = /** @type {any} */ ({
    createElement() {
      return {
        href: '',
        download: '',
        style: {},
        click() {}
      };
    },
    body: {
      appendChild(el) {
        appended.push(el);
      },
      removeChild() {
        removedCount += 1;
      }
    }
  });
  URL.createObjectURL = () => 'blob:mock-csv';
  URL.revokeObjectURL = () => {
    revokedCount += 1;
  };

  try {
    const res = await exportMod.exportCollection({ includeCsv: true, includeZip: false });
    assert.equal(res.csvCount, 1);
    assert.ok(res.csvBlob);
    const exportedText = await res.csvBlob.text();
    const pipeRows = exportMod.parseCsvRows(exportedText);
    assert.equal(pipeRows[1][2], "'=1900+45");
    assert.equal(pipeRows[1][3], "'=1+1");
    assert.equal(pipeRows[1][4], "'+SUM(1,2)");
    assert.equal(pipeRows[1][5], "'-tipus");
    assert.equal(pipeRows[1][6], "'@allapot");
    assert.equal(pipeRows[1][8], "'\tK1");
    assert.equal(pipeRows[1][9], "' =2");
    assert.equal(pipeRows[1][10], "'\rH1");
    assert.equal(pipeRows[1][11], "'-10");
    assert.equal(pipeRows[1][12], "' \t @SUM(A1)");
    assert.equal(appended.length, 1);
    await new Promise((r) => setTimeout(r, 1600));
    assert.equal(removedCount, 1);
    assert.equal(revokedCount, 1);
  } finally {
    globalThis.document = prevDoc;
    URL.createObjectURL = prevCreateObjectURL;
    URL.revokeObjectURL = prevRevokeObjectURL;
  }
});

let passed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

console.log(`Summary: ${passed}/${tests.length} SEC2-003 CSV formula injection tests passed.`);
if (passed !== tests.length) {
  process.exit(1);
}
