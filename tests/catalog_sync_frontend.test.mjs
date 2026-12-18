import assert from 'node:assert/strict';
import test from 'node:test';
import { createCatalogSyncClient, isValidCatalogSyncToken } from '../catalog-sync-client.js';

const VALID_TOKEN = 'a'.repeat(48);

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
      return { ok: true, status: 200, json: async () => ({ ok: true, message: 'Elérhető' }) };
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
