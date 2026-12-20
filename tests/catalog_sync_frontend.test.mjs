import assert from 'node:assert/strict';
import test from 'node:test';
import { createCatalogSyncClient, isValidCatalogSyncToken } from '../catalog-sync-client.js';

const VALID_TOKEN = 'a'.repeat(48);

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => name.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null },
    json: async () => payload
  };
}

test('SYNC-FE-01: accepts only URL-safe tokens between 32 and 256 characters', () => {
  assert.equal(isValidCatalogSyncToken(VALID_TOKEN), true);
  assert.equal(isValidCatalogSyncToken('a'.repeat(32)), true);
  assert.equal(isValidCatalogSyncToken('a'.repeat(256)), true);
  for (const invalid of ['', 'short', 'a'.repeat(257), 'has space'.repeat(5), 'token\n' + 'a'.repeat(40), 'á'.repeat(40)]) {
    assert.equal(isValidCatalogSyncToken(invalid), false);
  }
});

test('SYNC-FE-02: keeps the access token in memory and sends it only as a Bearer header', async () => {
  let request;
  const client = createCatalogSyncClient({
    fetchImpl: async (url, options) => {
      request = { url, options };
      return jsonResponse({ ok: true, message: 'Elérhető' });
    }
  });
  client.setAccessToken(VALID_TOKEN);
  assert.equal(client.hasAccessToken(), true);
  const result = await client.checkStatus();
  assert.equal(result.ok, true);
  assert.equal(request.url, '/api/catalog-sync/status');
  assert.equal(request.options.method, 'GET');
  assert.equal(request.options.headers.Authorization, `Bearer ${VALID_TOKEN}`);
  assert.equal(request.options.cache, 'no-store');
  assert.equal(request.options.credentials, 'same-origin');
  client.clearAccessToken();
  assert.equal(client.hasAccessToken(), false);
});

test('SYNC-FE-03: sends sync as POST and reports a missing backend without false success', async () => {
  const client = createCatalogSyncClient({
    fetchImpl: async (url, options) => {
      assert.equal(url, '/api/catalog-sync/run');
      assert.equal(options.method, 'POST');
      return { ok: false, status: 404, json: async () => ({}) };
    }
  });
  client.setAccessToken(VALID_TOKEN);
  assert.deepEqual(await client.sync(), { ok: false, code: 'CATALOG_SYNC_NOT_AVAILABLE' });
});

test('SYNC-FE-04: clears an unauthorized token so it cannot be reused', async () => {
  const client = createCatalogSyncClient({
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) })
  });
  client.setAccessToken(VALID_TOKEN);
  assert.equal((await client.sync()).code, 'CATALOG_SYNC_UNAUTHORIZED');
  assert.equal(client.hasAccessToken(), false);
});

test('SYNC-FE-05: reports network failures without throwing or changing local data', async () => {
  const client = createCatalogSyncClient({ fetchImpl: async () => { throw new Error('offline'); } });
  client.setAccessToken(VALID_TOKEN);
  assert.equal((await client.sync()).code, 'CATALOG_SYNC_NETWORK_UNAVAILABLE');
  assert.equal(client.hasAccessToken(), true);
});

test('SYNC-FE-06: rejects malformed JSON from a successful HTTP response', async () => {
  const client = createCatalogSyncClient({
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('invalid JSON'); } })
  });
  client.setAccessToken(VALID_TOKEN);
  assert.deepEqual(await client.sync(), { ok: false, code: 'CATALOG_SYNC_INVALID_RESPONSE' });
});

test('SYNC-FE-07: probes static hosting without sending an Authorization header', async () => {
  let request;
  const client = createCatalogSyncClient({
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: false, status: 404, headers: { get: () => 'text/html' } };
    }
  });
  client.setAccessToken(VALID_TOKEN);
  assert.deepEqual(await client.probeAvailability(), { ok: false, code: 'CATALOG_SYNC_NOT_AVAILABLE' });
  assert.equal(request.url, '/api/catalog-sync/status');
  assert.equal(request.options.headers.Authorization, undefined);
});

test('SYNC-FE-08: recognizes an API endpoint that requires authentication', async () => {
  const client = createCatalogSyncClient({
    fetchImpl: async () => ({ ok: false, status: 401 })
  });
  assert.deepEqual(await client.probeAvailability(), { ok: true, authRequired: true });
});

test('SYNC-FE-09: rejects a non-JSON static-host fallback response', async () => {
  const client = createCatalogSyncClient({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'text/html' },
      json: async () => ({})
    })
  });
  assert.deepEqual(await client.probeAvailability(), { ok: false, code: 'CATALOG_SYNC_NOT_AVAILABLE' });
});

test('SYNC-FE-10: a replacement token supersedes the previously cached token', async () => {
  let authorization;
  const client = createCatalogSyncClient({
    fetchImpl: async (url, options) => {
      authorization = options.headers.Authorization;
      return jsonResponse({ ok: true });
    }
  });
  client.setAccessToken(VALID_TOKEN);
  const replacement = 'b'.repeat(48);
  client.setAccessToken(replacement);
  assert.equal((await client.sync()).ok, true);
  assert.equal(authorization, `Bearer ${replacement}`);
});


test('SYNC-FE-11: reports cancellation when an authenticated fetch rejects', async () => {
  const controller = new AbortController();
  const client = createCatalogSyncClient({
    fetchImpl: async () => {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    }
  });
  client.setAccessToken(VALID_TOKEN);
  const result = await client.uploadImageAssets({ imageRecords: [], imageIndex: {} }, { signal: controller.signal });
  assert.deepEqual(result, { ok: false, code: 'CATALOG_SYNC_ABORTED' });
});

test('SYNC-FE-12: reports cancellation when response JSON parsing is interrupted', async () => {
  const controller = new AbortController();
  const client = createCatalogSyncClient({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        controller.abort();
        throw new DOMException('Aborted', 'AbortError');
      }
    })
  });
  client.setAccessToken(VALID_TOKEN);
  const result = await client.uploadImageAssets({ imageRecords: [], imageIndex: {} }, { signal: controller.signal });
  assert.deepEqual(result, { ok: false, code: 'CATALOG_SYNC_ABORTED' });
});

test('SYNC-FE-13: reports probe network failures without referencing request-only options', async () => {
  const client = createCatalogSyncClient({
    fetchImpl: async () => { throw new Error('offline'); }
  });
  assert.deepEqual(await client.probeAvailability(), {
    ok: false,
    code: 'CATALOG_SYNC_NETWORK_UNAVAILABLE'
  });
});


test('SYNC-FE-14: exports SQLite, stages the image index, then activates with the same syncId', async (t) => {
  const previousWorker = globalThis.Worker;
  const calls = [];
  globalThis.Worker = class {
    postMessage() {
      queueMicrotask(() => this.onmessage?.({
        data: {
          type: 'result',
          result: {
            database: new Blob([Uint8Array.from([83, 81, 76, 105, 116, 101, 32, 102, 111, 114, 109, 97, 116, 32, 51, 0, ...new Array(100).fill(0)])], { type: 'application/vnd.sqlite3' }),
            imageRecords: [],
            imageIndex: {},
            recordCount: 0,
            imageCount: 0
          }
        }
      }));
    }
    terminate() {}
  };
  t.after(() => {
    if (previousWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = previousWorker;
  });

  let syncId = '';
  const client = createCatalogSyncClient({
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url === '/api/catalog-sync/status') return jsonResponse({ activeVersion: null, etag: null });
      if (url.startsWith('/api/catalog-sync/image-index/')) {
        syncId = url.split('/').at(-1);
        return jsonResponse({ ok: true, syncId, version: 1, imageCount: 0 });
      }
      if (url === '/api/catalog-sync/run') {
        return jsonResponse({ ok: true, syncId, version: 1, recordCount: 0 });
      }
      throw new Error('Unexpected endpoint: ' + url);
    }
  });
  client.setAccessToken(VALID_TOKEN);
  const result = await client.syncSnapshot();
  assert.equal(result.ok, true);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].url, `/api/catalog-sync/image-index/${syncId}`);
  assert.equal(calls[2].url, '/api/catalog-sync/run');
  assert.equal(calls[2].options.headers['x-catalog-sync-id'], syncId);
  assert.equal(calls[2].options.headers['x-catalog-record-count'], '0');
  assert.ok(calls[2].options.body instanceof Blob);
});
