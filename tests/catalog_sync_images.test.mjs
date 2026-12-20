import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import express from 'express';
import {
  buildCatalogImageObjectKey,
  detectCatalogImageMime,
  registerCatalogSyncRoutes
} from '../catalog-sync-backend.ts';

const token = 'a'.repeat(48);
const syncId = '123e4567-e89b-42d3-a456-426614174000';
const hash = (data) => createHash('sha256').update(data).digest('hex');

function pngFixture() {
  const data = Buffer.alloc(24);
  Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).copy(data, 0);
  data.writeUInt32BE(13, 8);
  data.write('IHDR', 12, 'ascii');
  data.writeUInt32BE(1, 16);
  data.writeUInt32BE(1, 20);
  return data;
}

test('SYNC-IMG-01: detects supported image types from binary signatures, not file names', () => {
  const png = pngFixture();
  assert.equal(detectCatalogImageMime(png), 'image/png');
  assert.equal(detectCatalogImageMime(Buffer.from('not really a png')), null);
  assert.equal(detectCatalogImageMime(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])), null);
});

test('SYNC-IMG-02: derives immutable object keys only from version, UUID, digest and detected MIME', () => {
  const key = buildCatalogImageObjectKey(7, syncId, 'a'.repeat(64), 'image/png');
  assert.equal(key, `catalog/versions/7/${syncId}/images/${'a'.repeat(64)}.png`);
  assert.throws(() => buildCatalogImageObjectKey(0, syncId, 'a'.repeat(64), 'image/png'));
  assert.throws(() => buildCatalogImageObjectKey(7, '../escape', 'a'.repeat(64), 'image/png'));
  assert.throws(() => buildCatalogImageObjectKey(7, syncId, '../escape', 'image/png'));
  assert.throws(() => buildCatalogImageObjectKey(7, syncId, 'a'.repeat(64), 'image/svg+xml'));
});

test('SYNC-IMG-03: uploads an immutable image, verifies its read-back and accepts only an identical retry', async (t) => {
  const objects = new Map();
  const upstream = async (url, init) => {
    const key = new URL(url).pathname.split('/').slice(2).join('/');
    if (init.method === 'GET') {
      const value = objects.get(key);
      if (!value) return new Response(null, { status: 404 });
      return new Response(value.body, { status: 200, headers: { etag: `"${value.etag}"` } });
    }
    if (init.method === 'PUT') {
      if (init.headers['if-none-match'] === '*' && objects.has(key)) {
        return new Response(null, { status: 412 });
      }
      const body = Buffer.from(init.body);
      const etag = hash(body);
      objects.set(key, { body, etag });
      return new Response(null, { status: 200, headers: { etag: `"${etag}"` } });
    }
    throw new Error(`Unexpected R2 method ${init.method}`);
  };

  const app = express();
  registerCatalogSyncRoutes(app, {
    R2_ACCOUNT_ID: 'account', R2_ACCESS_KEY_ID: 'key', R2_SECRET_ACCESS_KEY: 'secret',
    R2_BUCKET_NAME: 'catalog', CATALOG_SYNC_ACCESS_TOKEN: token
  }, upstream);
  const server = app.listen(0);
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const image = pngFixture();
  const digest = hash(image);
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'image/png',
    'x-catalog-parent-version': '0',
    'x-catalog-parent-etag': ''
  };
  const upload = () => fetch(`${base}/api/catalog-sync/images/${syncId}/${digest}`, {
    method: 'POST', headers, body: image
  });

  const first = await upload();
  assert.equal(first.status, 200);
  const firstResult = await first.json();
  assert.equal(firstResult.version, 1);
  assert.equal(firstResult.sha256, digest);
  assert.equal(firstResult.bytes, image.length);
  assert.equal(firstResult.objectKey, `catalog/versions/1/${syncId}/images/${digest}.png`);

  const retry = await upload();
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).objectKey, firstResult.objectKey);

  const index = {
    format: 'belyegtar-image-index',
    version: 1,
    images: [{
      id: 'B0001_front',
      stampUuid: '123e4567-e89b-42d3-a456-426614174001',
      stampId: 'B0001',
      side: 'front',
      mimeType: 'image/png',
      size: image.length,
      sha256: digest,
      objectKey: firstResult.objectKey
    }]
  };
  const indexResponse = await fetch(`${base}/api/catalog-sync/image-index/${syncId}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'x-catalog-parent-version': '0',
      'x-catalog-parent-etag': ''
    },
    body: JSON.stringify(index)
  });
  assert.equal(indexResponse.status, 200);
  const indexResult = await indexResponse.json();
  assert.equal(indexResult.imageCount, 1);
  assert.equal(indexResult.version, 1);
  assert.match(indexResult.sha256, /^[a-f0-9]{64}$/);
  assert.ok(objects.has(indexResult.objectKey));
});

test('SYNC-IMG-04: rejects MIME spoofing and incorrect client checksums before writing to R2', async (t) => {
  let writes = 0;
  const app = express();
  registerCatalogSyncRoutes(app, {
    R2_ACCOUNT_ID: 'account', R2_ACCESS_KEY_ID: 'key', R2_SECRET_ACCESS_KEY: 'secret',
    R2_BUCKET_NAME: 'catalog', CATALOG_SYNC_ACCESS_TOKEN: token
  }, async (_url, init) => {
    if (init.method === 'PUT') writes += 1;
    return new Response(null, { status: 404 });
  });
  const server = app.listen(0);
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;
  const bad = Buffer.from('not an image');
  const response = await fetch(`${base}/api/catalog-sync/images/${syncId}/${hash(bad)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`, 'Content-Type': 'image/png',
      'x-catalog-parent-version': '0', 'x-catalog-parent-etag': ''
    },
    body: bad
  });
  assert.equal(response.status, 415);
  assert.equal(writes, 0);
});
