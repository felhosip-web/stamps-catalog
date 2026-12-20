import assert from 'node:assert/strict';
import test from 'node:test';
import initSqlJs from 'sql.js';
import { createCatalogSqliteWriter, CATALOG_SQLITE_SCHEMA_VERSION } from '../catalog-sqlite-schema.js';

let SQL;
test('SYNC-SQL-01: creates a genuine SQLite database with the canonical catalog schema', async () => {
  SQL = await initSqlJs();
  const writer = createCatalogSqliteWriter(SQL);
  try {
    writer.insertStamp({
      id: 'B0001',
      uuid: 'uuid-b0001',
      ev: '1950',
      megnevezes: 'Próba bélyeg',
      katalogusszam: 'HU-123',
      megjegyzes: 'Unicode: árvíztűrő tükörfúrógép',
      customField: { preserved: true }
    });
    writer.setMetadata('sequence', { maxSeq: 1 });
    writer.setMetadata('snapshot', { recordCount: 1, imageCount: 0 });
    const bytes = writer.finalize();
    assert.equal(Buffer.from(bytes.subarray(0, 16)).toString('binary'), 'SQLite format 3\0');
    const restored = new SQL.Database(bytes);
    try {
      assert.equal(restored.exec('PRAGMA user_version')[0].values[0][0], CATALOG_SQLITE_SCHEMA_VERSION);
      assert.equal(restored.exec('SELECT COUNT(*) FROM catalog_stamps')[0].values[0][0], 1);
      const row = restored.exec('SELECT id, uuid, payload_json FROM catalog_stamps')[0].values[0];
      assert.deepEqual(JSON.parse(row[2]), {
        id: 'B0001',
        uuid: 'uuid-b0001',
        ev: '1950',
        megnevezes: 'Próba bélyeg',
        katalogusszam: 'HU-123',
        megjegyzes: 'Unicode: árvíztűrő tükörfúrógép',
        customField: { preserved: true }
      });
      const metadata = restored.exec("SELECT value_json FROM catalog_metadata WHERE key = 'sequence'")[0].values[0][0];
      assert.deepEqual(JSON.parse(metadata), { maxSeq: 1 });
    } finally {
      restored.close();
    }
  } finally {
    writer.close();
  }
});

test('SYNC-SQL-02: preserves 20,000 records without flattening their supported fields', async () => {
  SQL ||= await initSqlJs();
  const writer = createCatalogSqliteWriter(SQL);
  const expectedMax = 20000;
  try {
    for (let index = 1; index <= expectedMax; index += 1) {
      const id = `B${String(index).padStart(5, '0')}`;
      writer.insertStamp({
        id,
        uuid: `uuid-${index}`,
        ev: String(1900 + (index % 125)),
        megnevezes: `Bélyeg ${index}`,
        sorozatNeve: index % 4 === 0 ? 'Sorozat A' : '',
        tipus: index % 2 ? 'egyedi' : 'blokk',
        allapot: 'postatiszta',
        db: 1 + (index % 3),
        katalogusszam: `CAT-${index}`,
        blokkSorszam: '',
        wnsSzam: '',
        colnectSzam: '',
        hely: '',
        becsultErtek: null,
        megjegyzes: '',
        letrehozva: '2026-01-01T00:00:00.000Z',
        modositva: '2026-12-19T00:00:00.000Z'
      });
    }
    writer.setMetadata('sequence', { maxSeq: expectedMax });
    writer.setMetadata('snapshot', { recordCount: expectedMax, imageCount: 0 });
    const bytes = writer.finalize();
    const restored = new SQL.Database(bytes);
    try {
      assert.equal(restored.exec('SELECT COUNT(*) FROM catalog_stamps')[0].values[0][0], expectedMax);
      assert.equal(
        restored.exec("SELECT id FROM catalog_stamps WHERE id = 'B20000'")[0].values[0][0],
        'B20000'
      );
      assert.equal(
        restored.exec("SELECT uuid FROM catalog_stamps WHERE id = 'B00001'")[0].values[0][0],
        'uuid-1'
      );
      assert.deepEqual(
        JSON.parse(restored.exec("SELECT value_json FROM catalog_metadata WHERE key = 'sequence'")[0].values[0][0]),
        { maxSeq: expectedMax }
      );
    } finally {
      restored.close();
    }
  } finally {
    writer.close();
  }
});

test('SYNC-SQL-03: rejects missing identifiers and duplicate UUIDs rather than dropping records', async () => {
  SQL ||= await initSqlJs();
  const writer = createCatalogSqliteWriter(SQL);
  try {
    assert.throws(() => writer.insertStamp({ id: 'B0001', megnevezes: 'UUID nélkül' }), /ID és UUID/);
    writer.insertStamp({ id: 'B0001', uuid: 'same-uuid', megnevezes: 'Első' });
    assert.throws(
      () => writer.insertStamp({ id: 'B0002', uuid: 'same-uuid', megnevezes: 'Második' })
    );
  } finally {
    writer.abort();
  }
});

import { hasMatchingStampIdentity } from '../catalog-image-relations.js';

test('SYNC-SQL-04: rejects an image whose stamp ID and UUID belong to different records', () => {
  const identities = new Map([
    ['B0001', '123e4567-e89b-42d3-a456-426614174001'],
    ['B0002', '123e4567-e89b-42d3-a456-426614174002']
  ]);
  assert.equal(hasMatchingStampIdentity('B0001', '123e4567-e89b-42d3-a456-426614174001', identities), true);
  assert.equal(hasMatchingStampIdentity('B0001', '123e4567-e89b-42d3-a456-426614174002', identities), false);
  assert.equal(hasMatchingStampIdentity('B0003', '123e4567-e89b-42d3-a456-426614174001', identities), false);
  assert.equal(hasMatchingStampIdentity('B0001', '', identities), false);
});
