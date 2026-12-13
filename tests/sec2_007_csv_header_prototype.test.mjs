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

const makeCsvFile = (csvText, name = 'test.csv') => ({
  name,
  size: new TextEncoder().encode(csvText).byteLength,
  async text() {
    return csvText;
  }
});

const seedStamp = (stampData) =>
  dbMod.saveStampWithImages(stampData, {
    frontAction: 'keep',
    frontBlob: null,
    backAction: 'keep',
    backBlob: null
  });

async function clearDbState() {
  await dbMod.openDB();
  idbHarness.resetAll();
  localStorageMock.clear();
}

const EXPECTED_DB_STAMP_KEYS = [
  'allapot',
  'becsultErtek',
  'blokkSorszam',
  'colnectSzam',
  'db',
  'ev',
  'hely',
  'id',
  'katalogusszam',
  'letrehozva',
  'megjegyzes',
  'megnevezes',
  'modositva',
  'sorozatNeve',
  'tipus',
  'uuid',
  'wnsSzam'
];

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// 1. "constructor" header must NOT become a valid field (historically resolved to Object function key!)
test('SEC2-007-01: "constructor" CSV header does not resolve to Object constructor or pollute parsed/DB records', async () => {
  await clearDbState();

  const records = exportMod.csvToStampRecords(
    'constructor;id;megnevezes\r\npayloadConstructor;B0001;Konstruktor teszt'
  );
  assert.equal(records.length, 1);
  assert.deepEqual(Object.keys(records[0]).sort(), ['id', 'megnevezes']);
  assert.equal(records[0].constructor, Object);
  assert.equal(Object.hasOwn(records[0], 'constructor'), false);
  assert.equal(Object.hasOwn(records[0], String(Object)), false);

  await exportMod.importCollection({
    csvFile: /** @type {any} */ (
      makeCsvFile('constructor;id;megnevezes\r\npayloadConstructor;B0001;Konstruktor teszt')
    )
  });

  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.deepEqual(Object.keys(stamps[0]).sort(), EXPECTED_DB_STAMP_KEYS);
  assert.equal(Object.hasOwn(stamps[0], 'constructor'), false);
  assert.equal(Object.hasOwn(stamps[0], String(Object)), false);
  assert.equal(stamps[0].megnevezes, 'Konstruktor teszt');
});

// 2. "toString" header must NOT become a valid field
test('SEC2-007-02: "toString" CSV header does not become a valid field or override toString', async () => {
  await clearDbState();

  const csv = 'toString;id;megnevezes\r\nevilToString;B0002;toString teszt';
  const records = exportMod.csvToStampRecords(csv);
  assert.equal(records.length, 1);
  assert.deepEqual(Object.keys(records[0]).sort(), ['id', 'megnevezes']);
  assert.equal(records[0].toString, Object.prototype.toString);
  assert.equal(Object.hasOwn(records[0], 'toString'), false);
  assert.equal(Object.hasOwn(records[0], 'tostring'), false);

  await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(csv)) });
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.deepEqual(Object.keys(stamps[0]).sort(), EXPECTED_DB_STAMP_KEYS);
  assert.equal(stamps[0].toString, Object.prototype.toString);
});

// 3. "valueOf" header must NOT become a valid field
test('SEC2-007-03: "valueOf" CSV header does not become a valid field or override valueOf', async () => {
  await clearDbState();

  const csv = 'valueOf;id;megnevezes\r\nevilValueOf;B0003;valueOf teszt';
  const records = exportMod.csvToStampRecords(csv);
  assert.equal(records.length, 1);
  assert.deepEqual(Object.keys(records[0]).sort(), ['id', 'megnevezes']);
  assert.equal(records[0].valueOf, Object.prototype.valueOf);
  assert.equal(Object.hasOwn(records[0], 'valueOf'), false);
  assert.equal(Object.hasOwn(records[0], 'valueof'), false);

  await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(csv)) });
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.deepEqual(Object.keys(stamps[0]).sort(), EXPECTED_DB_STAMP_KEYS);
  assert.equal(stamps[0].valueOf, Object.prototype.valueOf);
});

// 4. "hasOwnProperty" header must NOT become a valid field
test('SEC2-007-04: "hasOwnProperty" CSV header does not become a valid field or override hasOwnProperty', async () => {
  await clearDbState();

  const csv = 'hasOwnProperty;id;megnevezes\r\nevilHasOwn;B0004;hasOwnProperty teszt';
  const records = exportMod.csvToStampRecords(csv);
  assert.equal(records.length, 1);
  assert.deepEqual(Object.keys(records[0]).sort(), ['id', 'megnevezes']);
  assert.equal(records[0].hasOwnProperty, Object.prototype.hasOwnProperty);
  assert.equal(Object.hasOwn(records[0], 'hasOwnProperty'), false);
  assert.equal(Object.hasOwn(records[0], 'hasownproperty'), false);

  await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(csv)) });
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.deepEqual(Object.keys(stamps[0]).sort(), EXPECTED_DB_STAMP_KEYS);
  assert.equal(stamps[0].hasOwnProperty, Object.prototype.hasOwnProperty);
});

// 5. "__proto__" header must NOT alter record prototype or Object.prototype
test('SEC2-007-05: "__proto__" CSV header does not modify record prototype or pollute Object.prototype', async () => {
  await clearDbState();

  const csv = '__proto__;proto;id;megnevezes\r\n"{""polluted"":true}";badProto;B0005;Proto teszt';
  const records = exportMod.csvToStampRecords(csv);
  assert.equal(records.length, 1);
  assert.equal(Object.getPrototypeOf(records[0]), Object.prototype);
  assert.deepEqual(Object.keys(records[0]).sort(), ['id', 'megnevezes']);
  assert.equal(/** @type {any} */ ({}).polluted, undefined);

  await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(csv)) });
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(Object.getPrototypeOf(stamps[0]), Object.prototype);
  assert.deepEqual(Object.keys(stamps[0]).sort(), EXPECTED_DB_STAMP_KEYS);
  assert.equal(/** @type {any} */ (stamps[0]).polluted, undefined);
});

// 6. "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__" headers must NOT become valid fields
test('SEC2-007-06: Legacy prototype accessor headers (__defineGetter__, __defineSetter__, __lookupGetter__, __lookupSetter__) are ignored', async () => {
  await clearDbState();

  const csv =
    '__defineGetter__;__defineSetter__;__lookupGetter__;__lookupSetter__;id;megnevezes\r\n' +
    'g;s;lg;ls;B0006;Getter/Setter teszt';

  const records = exportMod.csvToStampRecords(csv);
  assert.equal(records.length, 1);
  assert.deepEqual(Object.keys(records[0]).sort(), ['id', 'megnevezes']);
  for (const key of ['__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__']) {
    assert.equal(Object.hasOwn(records[0], key), false);
    assert.equal(Object.hasOwn(records[0], key.toLowerCase().replace(/[^a-z0-9]/g, '')), false);
  }

  await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(csv)) });
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.deepEqual(Object.keys(stamps[0]).sort(), EXPECTED_DB_STAMP_KEYS);
});

// 7. Prototype-colliding headers alone cause no exception during parsing, no unwanted DB mutation, and resist inherited Object.prototype keys
test('SEC2-007-07: Prototype-only CSV produces zero records / zero DB mutations and resists polluted Object.prototype lookups', async () => {
  await clearDbState();
  await seedStamp({ id: 'B0001', uuid: 'u-keep-7', megnevezes: 'Védett bélyeg' });
  idbHarness.resetTxCounter();

  const protoOnlyCsv =
    'constructor;toString;valueOf;hasOwnProperty;__proto__;__defineGetter__;__defineSetter__;__lookupGetter__;__lookupSetter__\r\n' +
    'evil1;evil2;evil3;evil4;evil5;evil6;evil7;evil8;evil9';

  const parsed = exportMod.csvToStampRecords(protoOnlyCsv);
  assert.deepEqual(parsed, []);

  // Importing a CSV containing ONLY prototype-colliding headers must reject cleanly before any readwrite TX
  await assert.rejects(
    () => exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(protoOnlyCsv)), replaceAll: true }),
    /Nem található feldolgozható bélyegadat/
  );
  assert.equal(idbHarness.getReadwriteTxCount(), 0);

  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].uuid, 'u-keep-7');

  // Even if Object.prototype temporarily had properties matching normalized header names (e.g. tostring, proto),
  // HEADER_TO_FIELD's null-prototype + Object.hasOwn lookup must still reject them completely.
  const proto = /** @type {any} */ (Object.prototype);
  proto.tostring = 'injectedField';
  proto.proto = 'injectedProtoField';
  try {
    const resUnderPollution = exportMod.csvToStampRecords(
      'toString;__proto__;id;megnevezes\r\nevilStr;evilProto;B0009;Biztonságos'
    );
    assert.equal(resUnderPollution.length, 1);
    assert.deepEqual(Object.keys(resUnderPollution[0]).sort(), ['id', 'megnevezes']);
    assert.equal(Object.hasOwn(resUnderPollution[0], 'injectedField'), false);
    assert.equal(Object.hasOwn(resUnderPollution[0], 'injectedProtoField'), false);
  } finally {
    delete proto.tostring;
    delete proto.proto;
  }
});

// 8. Valid columns in the same CSV (and via ZIP-embedded CSV in Worker) continue importing accurately
test('SEC2-007-08: Valid columns alongside prototype-colliding and unknown columns import cleanly (CSV and ZIP Worker)', async () => {
  await clearDbState();

  const csv =
    'constructor;toString;id;uuid;ismeretlenOszlop;megnevezes;év;__proto__;hely\r\n' +
    'evilC;evilS;B0010;u-10;ignoralando;Kossuth 1952;1952;evilP;Album 3';

  await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(csv)) });
  let stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].id, 'B0010');
  assert.equal(stamps[0].uuid, 'u-10');
  assert.equal(stamps[0].megnevezes, 'Kossuth 1952');
  assert.equal(stamps[0].ev, '1952');
  assert.equal(stamps[0].hely, 'Album 3');
  assert.deepEqual(Object.keys(stamps[0]).sort(), EXPECTED_DB_STAMP_KEYS);

  // Also test ZIP-embedded CSV decoded inside zip-worker.js -> csvToStampRecords
  await clearDbState();
  const zipBytes = fflate.zipSync({
    'backup.csv': new TextEncoder().encode(csv)
  });
  await exportMod.importCollection({
    zipFile: /** @type {any} */ (new Blob([zipBytes], { type: 'application/zip' }))
  });
  stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].id, 'B0010');
  assert.equal(stamps[0].megnevezes, 'Kossuth 1952');
  assert.equal(Object.getPrototypeOf(stamps[0]), Object.prototype);
  assert.deepEqual(Object.keys(stamps[0]).sort(), EXPECTED_DB_STAMP_KEYS);
});

// 9. All currently supported Hungarian & English headers and aliases remain fully functional
test('SEC2-007-09: All allowed Hungarian/English headers and aliases map to the exact expected fields', async () => {
  await clearDbState();

  // Primary Hungarian/standard headers
  const primaryCsv =
    'id;uuid;év;megnevezés;sorozatNeve;típus;állapot;db;katalógusszám;blokkSorszám;hely;becsültÉrték;megjegyzés;létrehozva;módosítva\r\n' +
    'B0100;u-100;1960;Holdrakéta;Űrkutatás;sorozat;postatiszta;4;Mi-1680;2;Album A;2500;Szép állapot;2026-01-01T00:00:00.000Z;2026-01-02T00:00:00.000Z';

  const primaryRecs = exportMod.csvToStampRecords(primaryCsv);
  assert.equal(primaryRecs.length, 1);
  assert.deepEqual(primaryRecs[0], {
    id: 'B0100',
    uuid: 'u-100',
    ev: '1960',
    megnevezes: 'Holdrakéta',
    sorozatNeve: 'Űrkutatás',
    tipus: 'sorozat',
    allapot: 'postatiszta',
    db: '4',
    katalogusszam: 'Mi-1680',
    blokkSorszam: '2',
    hely: 'Album A',
    becsultErtek: '2500',
    megjegyzes: 'Szép állapot',
    letrehozva: '2026-01-01T00:00:00.000Z',
    modositva: '2026-01-02T00:00:00.000Z'
  });

  // All supported English & short aliases: year, név, sorozat, darab, katalógus, érték
  const aliasCsv =
    'id;uuid;year;név;sorozat;tipus;allapot;darab;katalógus;blokksorszam;hely;érték;megjegyzes;letrehozva;modositva\r\n' +
    'B0101;u-101;1971;Vadászati világkiállítás;Vadászat;blokk;pecsétes;1;Mi-2700;5;Album B;4200;Jó;2026-02-01T00:00:00.000Z;2026-02-02T00:00:00.000Z';

  const aliasRecs = exportMod.csvToStampRecords(aliasCsv);
  assert.equal(aliasRecs.length, 1);
  assert.deepEqual(aliasRecs[0], {
    id: 'B0101',
    uuid: 'u-101',
    ev: '1971',
    megnevezes: 'Vadászati világkiállítás',
    sorozatNeve: 'Vadászat',
    tipus: 'blokk',
    allapot: 'pecsétes',
    db: '1',
    katalogusszam: 'Mi-2700',
    blokkSorszam: '5',
    hely: 'Album B',
    becsultErtek: '4200',
    megjegyzes: 'Jó',
    letrehozva: '2026-02-01T00:00:00.000Z',
    modositva: '2026-02-02T00:00:00.000Z'
  });

  await exportMod.importCollection({ csvFile: /** @type {any} */ (makeCsvFile(aliasCsv)) });
  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].ev, '1971');
  assert.equal(stamps[0].megnevezes, 'Vadászati világkiállítás');
  assert.equal(stamps[0].sorozatNeve, 'Vadászat');
  assert.equal(stamps[0].db, 1);
  assert.equal(stamps[0].katalogusszam, 'Mi-2700');
  assert.equal(stamps[0].becsultErtek, 4200);
});

// 10. Standard exported CSV round-trips unchanged and intact
test('SEC2-007-10: Standard exported CSV preserves header format and re-imports identically', async () => {
  await clearDbState();

  const original = await seedStamp({
    id: 'B0200',
    uuid: 'u-200',
    ev: '1988',
    megnevezes: 'Szöul Olimpia',
    sorozatNeve: 'Olimpia 1988',
    tipus: 'egyedi',
    allapot: 'postatiszta',
    db: 2,
    katalogusszam: 'Mi-3910',
    blokkSorszam: '1',
    wnsSzam: 'KR042.88',
    colnectSzam: '123456',
    hely: 'Olimpiai album',
    becsultErtek: 1850,
    megjegyzes: 'Hibátlan ívszéli',
    letrehozva: '2026-03-01T10:00:00.000Z'
  });

  const exported = await exportMod.exportCsvBlob();
  assert.equal(exported.count, 1);
  const exportedRawBytes = new Uint8Array(await exported.blob.arrayBuffer());
  assert.deepEqual(Array.from(exportedRawBytes.subarray(0, 3)), [0xef, 0xbb, 0xbf]);
  const exportedText = await exported.blob.text();
  assert.ok(
    exportedText.startsWith(
      'id;uuid;év;megnevezés;sorozatNeve;típus;állapot;db;katalógusszám;blokkSorszám;hely;becsültÉrték;megjegyzés;létrehozva;módosítva;wnsSzám;colnectSzám\r\n'
    )
  );

  await clearDbState();
  const reimported = await exportMod.importCollection({
    csvFile: /** @type {any} */ (makeCsvFile(exportedText, 'export.csv')),
    replaceAll: true
  });
  assert.equal(reimported.importedCount, 1);

  const stamps = await dbMod.getAllStamps();
  assert.equal(stamps.length, 1);
  assert.equal(Object.getPrototypeOf(stamps[0]), Object.prototype);
  assert.deepEqual(Object.keys(stamps[0]).sort(), EXPECTED_DB_STAMP_KEYS);
  assert.equal(stamps[0].id, original.id);
  assert.equal(stamps[0].uuid, original.uuid);
  assert.equal(stamps[0].ev, original.ev);
  assert.equal(stamps[0].megnevezes, original.megnevezes);
  assert.equal(stamps[0].sorozatNeve, original.sorozatNeve);
  assert.equal(stamps[0].tipus, original.tipus);
  assert.equal(stamps[0].allapot, original.allapot);
  assert.equal(stamps[0].db, original.db);
  assert.equal(stamps[0].katalogusszam, original.katalogusszam);
  assert.equal(stamps[0].blokkSorszam, original.blokkSorszam);
  assert.equal(stamps[0].wnsSzam, original.wnsSzam);
  assert.equal(stamps[0].colnectSzam, original.colnectSzam);
  assert.equal(stamps[0].hely, original.hely);
  assert.equal(stamps[0].becsultErtek, original.becsultErtek);
  assert.equal(stamps[0].megjegyzes, original.megjegyzes);
  assert.equal(stamps[0].letrehozva, original.letrehozva);
  assert.equal(stamps[0].modositva, original.modositva);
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

console.log(`\nSummary: ${passed}/${tests.length} SEC2-007 CSV header prototype tests passed.`);
if (passed !== tests.length) {
  process.exit(1);
}
