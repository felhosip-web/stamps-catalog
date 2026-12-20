import { exportCatalogSqliteSnapshot } from './catalog-sqlite-export.js';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;
const STATUS_ENDPOINT = '/api/catalog-sync/status';
const SYNC_ENDPOINT = '/api/catalog-sync/run';

export function isValidCatalogSyncToken(value) {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

export function createCatalogSyncClient({ fetchImpl = globalThis.fetch } = {}) {
  let accessToken = '';

  function setAccessToken(value) {
    if (!isValidCatalogSyncToken(value)) throw new TypeError('Érvénytelen szinkronizációs token formátum.');
    accessToken = value;
  }
  function clearAccessToken() { accessToken = ''; }

  async function probeAvailability() {
    if (typeof fetchImpl !== 'function') return { ok: false, code: 'CATALOG_SYNC_NETWORK_UNAVAILABLE' };

    let response;
    try {
      // Deliberately unauthenticated: static hosting must never receive a sync credential.
      response = await fetchImpl(STATUS_ENDPOINT, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' }
      });
    } catch {
      return { ok: false, code: 'CATALOG_SYNC_NETWORK_UNAVAILABLE' };
    }

    if (response.status === 401 || response.status === 403) {
      return { ok: true, authRequired: true };
    }
    if (response.status === 404) return { ok: false, code: 'CATALOG_SYNC_NOT_AVAILABLE' };
    if (!response.ok) return { ok: false, code: 'CATALOG_SYNC_SERVICE_UNAVAILABLE' };

    const contentType = response.headers?.get?.('content-type') || '';
    if (!contentType.toLowerCase().includes('application/json')) {
      return { ok: false, code: 'CATALOG_SYNC_NOT_AVAILABLE' };
    }
    try {
      const payload = await response.json();
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { ok: false, code: 'CATALOG_SYNC_INVALID_RESPONSE' };
      }
      return { ok: true, data: payload };
    } catch {
      return { ok: false, code: 'CATALOG_SYNC_INVALID_RESPONSE' };
    }
  }

  async function request(url, options = {}) {
    if (!accessToken) return { ok: false, code: 'CATALOG_SYNC_AUTH_REQUIRED' };
    if (typeof fetchImpl !== 'function') return { ok: false, code: 'CATALOG_SYNC_NETWORK_UNAVAILABLE' };

    let response;
    try {
      response = await fetchImpl(url, {
        ...options,
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { Accept: 'application/json', Authorization: `Bearer ${accessToken}`, ...(options.headers || {}) }
      });
    } catch (error) {
      if (options.signal?.aborted || error?.name === 'AbortError') {
        return { ok: false, code: 'CATALOG_SYNC_ABORTED' };
      }
      return { ok: false, code: 'CATALOG_SYNC_NETWORK_UNAVAILABLE' };
    }

    if (response.status === 401 || response.status === 403) {
      clearAccessToken();
      return { ok: false, code: 'CATALOG_SYNC_UNAUTHORIZED' };
    }
    if (response.status === 404) return { ok: false, code: 'CATALOG_SYNC_NOT_AVAILABLE' };

    let payload = null;
    try {
      payload = await response.json();
    } catch (error) {
      if (options.signal?.aborted || error?.name === 'AbortError') {
        return { ok: false, code: 'CATALOG_SYNC_ABORTED' };
      }
      if (response.ok) return { ok: false, code: 'CATALOG_SYNC_INVALID_RESPONSE' };
    }
    if (!response.ok) {
      return {
        ok: false,
        code: typeof payload?.code === 'string' ? payload.code : 'CATALOG_SYNC_REQUEST_FAILED',
        message: typeof payload?.message === 'string' ? payload.message : ''
      };
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, code: 'CATALOG_SYNC_INVALID_RESPONSE' };
    }
    return { ok: true, data: payload };
  }

  async function uploadImageAssets(snapshot, { onProgress = null, signal = null } = {}) {
    if (!snapshot || !Array.isArray(snapshot.imageRecords) || !snapshot.imageIndex) {
      return { ok: false, code: 'CATALOG_SYNC_IMAGE_SNAPSHOT_INVALID' };
    }
    if (!globalThis.crypto?.randomUUID) {
      return { ok: false, code: 'CATALOG_SYNC_CRYPTO_UNAVAILABLE' };
    }
    const status = await request(STATUS_ENDPOINT, { method: 'GET', signal });
    if (!status.ok) return status;
    const parentVersion = Number(status.data.activeVersion || 0);
    const parentEtag = typeof status.data.etag === 'string' ? status.data.etag : '';
    if (!Number.isSafeInteger(parentVersion) || parentVersion < 0) {
      return { ok: false, code: 'CATALOG_SYNC_STATUS_INVALID' };
    }

    const syncId = globalThis.crypto.randomUUID();
    const images = [];
    let uploadedBytes = 0;
    const totalBytes = snapshot.imageRecords.reduce((sum, item) => sum + (Number(item.size) || item.blob?.size || 0), 0);
    for (let index = 0; index < snapshot.imageRecords.length; index += 1) {
      if (signal?.aborted) return { ok: false, code: 'CATALOG_SYNC_ABORTED', syncId };
      const image = snapshot.imageRecords[index];
      if (!(image?.blob instanceof Blob) || !/^[a-f0-9]{64}$/.test(String(image.sha256 || ''))) {
        return { ok: false, code: 'CATALOG_SYNC_IMAGE_SNAPSHOT_INVALID', syncId };
      }
      const result = await request(`/api/catalog-sync/images/${syncId}/${image.sha256}`, {
        method: 'POST',
        body: image.blob,
        signal,
        headers: {
          'Content-Type': image.mimeType || image.blob.type || 'application/octet-stream',
          'x-catalog-parent-version': String(parentVersion),
          'x-catalog-parent-etag': parentEtag
        }
      });
      if (!result.ok) return { ...result, syncId, uploadedImages: images.length, uploadedBytes };
      images.push({
        id: image.id,
        stampUuid: image.stampUuid,
        stampId: image.stampId,
        side: image.side,
        mimeType: result.data.mimeType,
        size: result.data.bytes,
        sha256: result.data.sha256,
        objectKey: result.data.objectKey
      });
      uploadedBytes += result.data.bytes;
      try {
        onProgress?.({
          stage: 'images-upload',
          completed: index + 1,
          total: snapshot.imageRecords.length,
          uploadedBytes,
          totalBytes
        });
      } catch {}
    }

    const indexPayload = {
      format: 'belyegtar-image-index',
      version: 1,
      images
    };
    const indexResult = await request(`/api/catalog-sync/image-index/${syncId}`, {
      method: 'POST',
      body: JSON.stringify(indexPayload),
      signal,
      headers: {
        'Content-Type': 'application/json',
        'x-catalog-parent-version': String(parentVersion),
        'x-catalog-parent-etag': parentEtag
      }
    });
    if (!indexResult.ok) return { ...indexResult, syncId, uploadedImages: images.length, uploadedBytes };
    return {
      ok: true,
      data: {
        ...indexResult.data,
        parentVersion,
        parentEtag,
        uploadedImages: images.length,
        uploadedBytes
      }
    };
  }

  async function syncSnapshot({ onProgress = null, signal = null } = {}) {
    let snapshot;
    try {
      snapshot = await exportCatalogSqliteSnapshot({
        signal,
        onProgress: (progress) => {
          try { onProgress?.({ stage: 'database-export', ...progress }); } catch {}
        }
      });
    } catch (error) {
      return {
        ok: false,
        code: error?.name === 'AbortError' ? 'CATALOG_SYNC_ABORTED' : 'CATALOG_SYNC_EXPORT_FAILED',
        message: error instanceof Error ? error.message : 'A helyi katalógus exportja nem sikerült.'
      };
    }

    const assets = await uploadImageAssets(snapshot, { onProgress, signal });
    if (!assets.ok) return assets;

    const data = snapshot.database;
    if (!(data instanceof Blob) || !data.size) {
      return { ok: false, code: 'CATALOG_SYNC_EXPORT_INVALID', syncId: assets.data.syncId };
    }
    const result = await request(SYNC_ENDPOINT, {
      method: 'POST',
      body: data,
      signal,
      headers: {
        'Content-Type': 'application/vnd.sqlite3',
        'x-catalog-sync-id': assets.data.syncId,
        'x-catalog-record-count': String(snapshot.recordCount),
        'if-match': assets.data.parentEtag || ''
      }
    });
    if (!result.ok && result.code === 'CATALOG_SYNC_OUTCOME_UNKNOWN') {
      const status = await request(STATUS_ENDPOINT, { method: 'GET', signal });
      if (status.ok && status.data.activeSyncId === assets.data.syncId) {
        return {
          ok: true,
          data: {
            ...status.data,
            syncId: assets.data.syncId,
            version: status.data.activeVersion,
            message: 'A katalógus aktiválása megtörtént; a szerverállapot visszaellenőrizve.'
          }
        };
      }
    }
    return result;
  }

  return {
    setAccessToken,
    clearAccessToken,
    hasAccessToken: () => Boolean(accessToken),
    probeAvailability,
    checkStatus: () => request(STATUS_ENDPOINT, { method: 'GET' }),
    sync: () => request(SYNC_ENDPOINT, { method: 'POST' }),
    syncSnapshot,
    uploadImageAssets
  };
}

export function mountCatalogSyncUI({ documentRef = globalThis.document, fetchImpl = globalThis.fetch } = {}) {
  if (!documentRef) return null;
  const button = documentRef.getElementById('catalog-sync-btn');
  const status = documentRef.getElementById('catalog-sync-status');
  const credentials = documentRef.getElementById('catalog-sync-credentials');
  const tokenInput = documentRef.getElementById('catalog-sync-token');
  if (!button || !status || !credentials || !tokenInput) return null;

  const client = createCatalogSyncClient({ fetchImpl });
  let inFlight = false;

  function setStatus(tone, message) {
    status.classList.remove('is-ok', 'is-warn', 'is-error');
    if (tone) status.classList.add(`is-${tone}`);
    status.textContent = message;
  }

  function showTokenEntry() {
    credentials.hidden = false;
    button.textContent = 'Kapcsolódás és Sync';
    tokenInput.focus();
    setStatus('warn', 'Add meg a szinkronizációs hozzáférési tokent. A helyi katalógus közben továbbra is használható.');
  }

  function renderResult(result) {
    if (result.code === 'CATALOG_SYNC_NOT_AVAILABLE') {
      setStatus('warn', 'A távoli szinkronizáció szerveroldali része ezen a tárhelyen nem érhető el. A helyi katalógus változatlanul használható; hozzáférési tokent nem küldtünk el.');
    } else if (result.code === 'CATALOG_SYNC_NETWORK_UNAVAILABLE' || result.code === 'CATALOG_SYNC_SERVICE_UNAVAILABLE') {
      setStatus('warn', 'A távoli szerver nem érhető el. Helyi módban folytathatod a munkát.');
    } else if (result.code === 'CATALOG_SYNC_UNAUTHORIZED') {
      credentials.hidden = false;
      tokenInput.value = '';
      button.textContent = 'Kapcsolódás és Sync';
      setStatus('error', 'A hozzáférési token érvénytelen vagy lejárt. Add meg újra.');
    } else if (result.code === 'CATALOG_SYNC_INVALID_RESPONSE') {
      setStatus('error', 'A szerver érvénytelen választ küldött. A szinkronizáció nem tekinthető sikeresnek.');
    } else if (!result.ok) {
      setStatus('error', result.message || 'A szinkronizációs kérés nem sikerült.');
    } else {
      const message = typeof result.data?.message === 'string'
        ? result.data.message
        : 'A szerver válasza megérkezett. A szinkronizáció állapotát a szerver visszajelzése határozza meg.';
      setStatus('ok', message);
    }
  }

  async function runSync() {
    if (inFlight) return;
    inFlight = true;
    button.disabled = true;
    button.textContent = 'Kapcsolat ellenőrzése…';
    setStatus('', 'A távoli szinkronizációs szolgáltatás ellenőrzése…');

    try {
      // Probe without credentials first. GitHub Pages and other static hosts return 404,
      // so the user is never prompted to disclose a token to a host without the API.
      const availability = await client.probeAvailability();
      if (!availability.ok) {
        renderResult(availability);
        return;
      }

      const candidate = String(tokenInput.value || '').trim();
      if (candidate) {
        try {
          client.setAccessToken(candidate);
        } catch {
          credentials.hidden = false;
          setStatus('error', 'A token formátuma nem megfelelő. 32–256 karakteres, csak betűt, számot, kötőjelet és aláhúzást tartalmazhat.');
          tokenInput.focus();
          return;
        }
        tokenInput.value = '';
      } else if (!client.hasAccessToken()) {
        showTokenEntry();
        return;
      }

      button.textContent = 'Szinkronizálás…';
      setStatus('', 'Kapcsolódás a távoli katalógushoz…');
      const result = await client.syncSnapshot({
        onProgress: (progress) => {
          const stage = progress.stage === 'images-upload' ? 'Képek feltöltése' : 'SQLite export';
          setStatus('', `${stage}: ${progress.completed || 0}${progress.total ? ` / ${progress.total}` : ''}`);
        }
      });
      renderResult(result);
      if (result.ok) {
        credentials.hidden = true;
        button.textContent = 'Sync';
      }
    } finally {
      inFlight = false;
      button.disabled = false;
      if (button.textContent === 'Kapcsolat ellenőrzése…' || button.textContent === 'Szinkronizálás…') {
        button.textContent = client.hasAccessToken() ? 'Sync' : 'Kapcsolódás és Sync';
      }
    }
  }

  button.addEventListener('click', runSync);
  tokenInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); runSync(); }
  });

  // Credentials are deliberately memory-only. After a reload the app remains local-first.
  return {
    client,
    runSync,
    setStatus,
    hasAccessToken: () => client.hasAccessToken(),
    exportLocalSnapshot: exportCatalogSqliteSnapshot,
    uploadImageAssets: client.uploadImageAssets
  };
}
