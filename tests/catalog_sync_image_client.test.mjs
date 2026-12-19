import assert from 'node:assert/strict';
import test from 'node:test';
import { createCatalogSyncClient } from '../catalog-sync-client.js';

const token = 'z'.repeat(48);
const digest = 'a'.repeat(64);
const syncId = '123e4567-e89b-42d3-a456-426614174000';

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => name.toLowerCase() === 'content-type' ? 'application/json' : null },
    json: async () => data
  };
}

test('SYNC-FE-IMG-01: uploads image Blobs sequentially, then uploads an index using server object keys', async () => {
  const calls = [];
  let activeUploads = 0;
  let maxActiveUploads = 0;
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/status')) {
      return jsonResponse({ ok: true, activeVersion: 4, etag: 'etag-current' });
    }
    if (url.includes('/images/')) {
      activeUploads += 1;
      maxActiveUploads = Math.max(maxActiveUploads, activeUploads);
      await new Promise((resolve) => setTimeout(resolve, 2));
      activeUploads -= 1;
      return jsonResponse({
        ok: true,
        version: 5,
        objectKey: `catalog/versions/5/${syncId}/images/${digest}.png`,
        sha256: digest,
        bytes: 4,
        mimeType: 'image/png'
      });
    }
    if (url.includes('/image-index/')) {
      const payload = JSON.parse(options.body);
      assert.equal(payload.images.length, 2);
      assert.equal(payload.images[0].objectKey, `catalog/versions/5/${syncId}/images/${digest}.png`);
      return jsonResponse({
        ok: true,
        version: 5,
        objectKey: `catalog/versions/5/${syncId}/image-index.json`,
        sha256: 'b'.repeat(64),
        bytes: 512,
        imageCount: 2,
        totalBytes: 8
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  const client = createCatalogSyncClient({ fetchImpl });
  client.setAccessToken(token);
  const progress = [];
  const snapshot = {
    imageIndex: new Blob(['{}'], { type: 'application/json' }),
    imageRecords: [1, 2].map((n) => ({
      id: `B000${n}_front`,
      stampUuid: `stamp-uuid-${n}`,
      stampId: `B000${n}`,
      side: 'front',
      mimeType: 'image/png',
      size: 4,
      sha256: digest,
      blob: new Blob([new Uint8Array([n, 2, 3, 4])], { type: 'image/png' })
    }))
  };
  const result = await client.uploadImageAssets(snapshot, { onProgress: (item) => progress.push(item) });
  assert.equal(result.ok, true);
  assert.equal(result.data.version, 5);
  assert.equal(result.data.uploadedImages, 2);
  assert.equal(maxActiveUploads, 1);
  assert.equal(progress.length, 2);
  assert.equal(calls[0].url, '/api/catalog-sync/status');
  assert.equal(calls.at(-1).url, `/api/catalog-sync/image-index/${syncId}`);
  for (const call of calls.slice(1)) {
    assert.equal(call.options.headers.Authorization, `Bearer ${token}`);
    assert.equal(call.url.includes(token), false);
    assert.equal(call.options.headers['x-catalog-parent-version'], '4');
    assert.equal(call.options.headers['x-catalog-parent-etag'], 'etag-current');
  }
});

test('SYNC-FE-IMG-02: refuses malformed snapshots before issuing asset requests', async () => {
  let calls = 0;
  const client = createCatalogSyncClient({
    fetchImpl: async () => { calls += 1; return jsonResponse({ ok: true, activeVersion: 0, etag: null }); }
  });
  client.setAccessToken(token);
  const result = await client.uploadImageAssets({ imageRecords: [{}], imageIndex: new Blob(['{}']) });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CATALOG_SYNC_IMAGE_SNAPSHOT_INVALID');
  assert.equal(calls, 1);
});
