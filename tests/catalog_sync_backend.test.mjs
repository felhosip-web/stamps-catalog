import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCatalogManifest, getCatalogSyncConfig, isSqliteDatabase, R2StorageProvider, validateCatalogSnapshotDatabase, verifyCatalogSyncToken } from '../catalog-sync-backend.ts';
import initSqlJs from 'sql.js';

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

test('SYNC-BE-03: accepts SQLite header and rejects arbitrary and truncated payloads', () => {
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

import express from 'express';
import { registerCatalogSyncRoutes } from '../catalog-sync-backend.ts';

test('SYNC-BE-05: status endpoint rejects unauthenticated requests without contacting R2', async (t) => {
  const app = express();
  let upstreamCalls = 0;
  registerCatalogSyncRoutes(app, {
    R2_ACCOUNT_ID: 'account', R2_ACCESS_KEY_ID: 'key', R2_SECRET_ACCESS_KEY: 'secret',
    R2_BUCKET_NAME: 'catalog', CATALOG_SYNC_ACCESS_TOKEN: token
  }, async () => { upstreamCalls += 1; throw new Error('must not reach R2'); });
  const server = app.listen(0);
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const response = await fetch(`http://127.0.0.1:${address.port}/api/catalog-sync/status`);
  assert.equal(response.status, 401);
  assert.equal((await response.json()).code, 'CATALOG_SYNC_UNAUTHORIZED');
  assert.equal(upstreamCalls, 0);
});

test('SYNC-BE-06: empty sync request is rejected and cannot be reported as success', async (t) => {
  const app = express();
  registerCatalogSyncRoutes(app, {
    R2_ACCOUNT_ID: 'account', R2_ACCESS_KEY_ID: 'key', R2_SECRET_ACCESS_KEY: 'secret',
    R2_BUCKET_NAME: 'catalog', CATALOG_SYNC_ACCESS_TOKEN: token
  }, async () => { throw new Error('empty export must not contact R2'); });
  const server = app.listen(0);
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const response = await fetch(`http://127.0.0.1:${address.port}/api/catalog-sync/run`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/vnd.sqlite3',
      'x-catalog-sync-id': '123e4567-e89b-42d3-a456-426614174000'
    }
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, 'CATALOG_SYNC_EXPORT_REQUIRED');
});

test('SYNC-BE-07: signs R2 writes server-side and includes conditional headers', async () => {
  let captured;
  const config = getCatalogSyncConfig({
    R2_ACCOUNT_ID: 'account', R2_ACCESS_KEY_ID: 'access-key', R2_SECRET_ACCESS_KEY: 'secret-key',
    R2_BUCKET_NAME: 'catalog', CATALOG_SYNC_ACCESS_TOKEN: token
  });
  const provider = new R2StorageProvider(config, async (url, init) => {
    captured = { url: String(url), init };
    return new Response(null, { status: 200, headers: { etag: '"etag-value"' } });
  });
  const etag = await provider.put('catalog/test.sqlite', Buffer.from('sqlite bytes'), 'application/vnd.sqlite3', { ifNoneMatch: true });
  assert.equal(etag, 'etag-value');
  assert.match(captured.url, /^https:\/\/account\.r2\.cloudflarestorage\.com\/catalog\/catalog\/test\.sqlite$/);
  assert.match(captured.init.headers.Authorization, /^AWS4-HMAC-SHA256 Credential=access-key\//);
  assert.equal(captured.init.headers['if-none-match'], '*');
  assert.equal(captured.init.redirect, 'error');
});


test('SYNC-BE-08: every R2 request carries an abort deadline', async () => {
  let captured;
  const config = getCatalogSyncConfig({
    R2_ACCOUNT_ID: 'account', R2_ACCESS_KEY_ID: 'access-key', R2_SECRET_ACCESS_KEY: 'secret-key',
    R2_BUCKET_NAME: 'catalog', CATALOG_SYNC_ACCESS_TOKEN: token
  });
  const provider = new R2StorageProvider(config, async (_url, init) => {
    captured = init;
    return new Response(null, { status: 200, headers: { etag: '"bounded"' } });
  });
  await provider.get('catalog/manifest.json');
  assert.ok(captured.signal instanceof AbortSignal);
  assert.equal(captured.signal.aborted, false);
});

test('SYNC-BE-09: upload slot is reserved before request-body buffering', async (t) => {
  const app = express();
  registerCatalogSyncRoutes(app, {
    R2_ACCOUNT_ID: 'account', R2_ACCESS_KEY_ID: 'key', R2_SECRET_ACCESS_KEY: 'secret',
    R2_BUCKET_NAME: 'catalog', CATALOG_SYNC_ACCESS_TOKEN: token
  }, async () => { throw new Error('R2 must not be contacted by incomplete uploads'); });
  const server = app.listen(0);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const controller = new AbortController();
  const stream = new ReadableStream({
    start(streamController) {
      streamController.enqueue(Uint8Array.from([83, 81, 76, 105, 116, 101, 32, 102, 111, 114, 109, 97, 116, 32, 51, 0]));
    }
  });
  const firstRequestArrived = new Promise((resolve) => server.once('request', resolve));
  const first = fetch(`http://127.0.0.1:${address.port}/api/catalog-sync/run`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/vnd.sqlite3' },
    body: stream,
    duplex: 'half',
    signal: controller.signal
  }).catch(() => undefined);

  await firstRequestArrived;
  const second = await fetch(`http://127.0.0.1:${address.port}/api/catalog-sync/run`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/vnd.sqlite3' },
    body: Buffer.alloc(0)
  });
  assert.equal(second.status, 409);
  assert.equal((await second.json()).code, 'CATALOG_SYNC_BUSY');
  controller.abort();
  await first;
});


test('SYNC-BE-10: image body buffering shares the single admission slot with SQLite uploads', async (t) => {
  const app = express();
  registerCatalogSyncRoutes(app, {
    R2_ACCOUNT_ID: 'account', R2_ACCESS_KEY_ID: 'key', R2_SECRET_ACCESS_KEY: 'secret',
    R2_BUCKET_NAME: 'catalog', CATALOG_SYNC_ACCESS_TOKEN: token
  }, async () => { throw new Error('incomplete image upload must not contact R2'); });
  const server = app.listen(0);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const controller = new AbortController();
  const stream = new ReadableStream({
    start(streamController) {
      streamController.enqueue(Uint8Array.from([0xff, 0xd8, 0xff]));
    }
  });
  const firstRequestArrived = new Promise((resolve) => server.once('request', resolve));
  const first = fetch(`http://127.0.0.1:${address.port}/api/catalog-sync/images/123e4567-e89b-42d3-a456-426614174000/${'a'.repeat(64)}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/jpeg' },
    body: stream,
    duplex: 'half',
    signal: controller.signal
  }).catch(() => undefined);

  await firstRequestArrived;
  const second = await fetch(`http://127.0.0.1:${address.port}/api/catalog-sync/run`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/vnd.sqlite3' },
    body: Buffer.alloc(0)
  });
  assert.equal(second.status, 409);
  assert.equal((await second.json()).code, 'CATALOG_SYNC_BUSY');
  controller.abort();
  await first;
});


test('SYNC-BE-11: refuses SQLite activation until the matching versioned image index exists', async (t) => {
  const app = express();
  registerCatalogSyncRoutes(app, {
    R2_ACCOUNT_ID: 'account', R2_ACCESS_KEY_ID: 'key', R2_SECRET_ACCESS_KEY: 'secret',
    R2_BUCKET_NAME: 'catalog', CATALOG_SYNC_ACCESS_TOKEN: token
  }, async () => new Response(null, { status: 404 }));
  const server = app.listen(0);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const database = Buffer.alloc(100);
  Buffer.from([83, 81, 76, 105, 116, 101, 32, 102, 111, 114, 109, 97, 116, 32, 51, 0]).copy(database);
  const response = await fetch(`http://127.0.0.1:${address.port}/api/catalog-sync/run`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/vnd.sqlite3',
      'x-catalog-sync-id': '123e4567-e89b-42d3-a456-426614174000',
      'x-catalog-record-count': '0'
    },
    body: database
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'CATALOG_SYNC_IMAGE_INDEX_REQUIRED');
});


test('SYNC-BE-12: validates SQLite record count and exact image stamp ID/UUID relations', async () => {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run(`
    CREATE TABLE catalog_stamps (id TEXT PRIMARY KEY NOT NULL, uuid TEXT NOT NULL UNIQUE, payload_json TEXT NOT NULL);
    CREATE TABLE catalog_metadata (key TEXT PRIMARY KEY NOT NULL, value_json TEXT NOT NULL);
    INSERT INTO catalog_stamps (id, uuid, payload_json) VALUES ('B0001', '123e4567-e89b-42d3-a456-426614174000', '{}');
    INSERT INTO catalog_metadata (key, value_json) VALUES ('imageIndex', '{"formatVersion":1,"count":1}');
  `);
  const database = Buffer.from(db.export());
  db.close();

  const matchingIndex = {
    images: [{ stampId: 'B0001', stampUuid: '123e4567-e89b-42d3-a456-426614174000' }]
  };
  await assert.doesNotReject(() => validateCatalogSnapshotDatabase(database, 1, matchingIndex));
  await assert.rejects(
    () => validateCatalogSnapshotDatabase(database, 1, {
      images: [{ stampId: 'B0001', stampUuid: '223e4567-e89b-42d3-a456-426614174000' }]
    }),
    /CATALOG_SYNC_IMAGE_STAMP_RELATION_MISMATCH/
  );
  await assert.rejects(
    () => validateCatalogSnapshotDatabase(database, 2, matchingIndex),
    /CATALOG_SYNC_SQLITE_RECORD_COUNT_MISMATCH/
  );
});
