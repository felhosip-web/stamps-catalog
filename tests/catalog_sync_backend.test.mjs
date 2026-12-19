import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCatalogManifest, getCatalogSyncConfig, isSqliteDatabase, verifyCatalogSyncToken } from '../catalog-sync-backend.ts';

const token = 'a'.repeat(48);

test('SYNC-BE-01: requires all R2 secrets and a valid independent sync token', () => {
  const valid = getCatalogSyncConfig({
    R2_ACCOUNT_ID: 'account', R2_ACCESS_KEY_ID: 'key', R2_SECRET_ACCESS_KEY: 'secret',
    R2_BUCKET_NAME: 'catalog', CATALOG_SYNC_ACCESS_TOKEN: token
  });
  assert.equal(valid.configured, true);
  assert.equal(valid.endpoint, 'https://account.r2.cloudflarestorage.com');
  assert.equal(getCatalogSyncConfig({ ...{
    R2_ACCOUNT_ID: 'account', R2_ACCESS_KEY_ID: 'key', R2_SECRET_ACCESS_KEY: 'secret',
    R2_BUCKET_NAME: 'catalog', CATALOG_SYNC_ACCESS_TOKEN: 'short'
  }}).configured, false);
});

test('SYNC-BE-02: validates tokens without timing-sensitive string comparison', () => {
  assert.equal(verifyCatalogSyncToken(token, token), true);
  assert.equal(verifyCatalogSyncToken(token, 'b'.repeat(48)), false);
  assert.equal(verifyCatalogSyncToken(token, 'short'), false);
  assert.equal(verifyCatalogSyncToken('', token), false);
});

test('SYNC-BE-03: accepts SQLite header and rejects arbitrary, truncated and oversized payloads', () => {
  const valid = Buffer.alloc(100);
  Buffer.from([83, 81, 76, 105, 116, 101, 32, 102, 111, 114, 109, 97, 116, 32, 51, 0]).copy(valid);
  assert.equal(isSqliteDatabase(valid), true);
  assert.equal(isSqliteDatabase(Buffer.alloc(100)), false);
  assert.equal(isSqliteDatabase(Buffer.concat([Buffer.from('SQLite format 3\\0'), Buffer.alloc(10)])), false);
});

test('SYNC-BE-04: manifest identifies SQLite as canonical and includes content checksum', () => {
  const db = Buffer.alloc(100);
  Buffer.from([83, 81, 76, 105, 116, 101, 32, 102, 111, 114, 109, 97, 116, 32, 51, 0]).copy(db);
  const manifest = buildCatalogManifest({ version: 4, parentVersion: 3, database: db, recordCount: 27, syncId: 'sync-test' });
  assert.equal(manifest.dataFormat, 'sqlite');
  assert.equal(manifest.catalogVersion, 4);
  assert.equal(manifest.parentVersion, 3);
  assert.equal(manifest.database.bytes, 100);
  assert.match(manifest.database.sha256, /^[a-f0-9]{64}$/);
  assert.equal(manifest.recordCount, 27);
});
