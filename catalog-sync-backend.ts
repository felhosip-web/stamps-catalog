import express, { type Express, type Request, type Response } from 'express';
import { createHash, createHmac, timingSafeEqual, randomUUID } from 'node:crypto';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'ascii');
const MAX_SQLITE_BYTES = 128 * 1024 * 1024;
const R2_REQUEST_TIMEOUT_MS = 15_000;
const SYNC_TOTAL_TIMEOUT_MS = 45_000;

export interface CatalogSyncConfig {
  configured: boolean;
  accessToken: string;
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  endpoint: string;
}

export function getCatalogSyncConfig(env: Record<string, string | undefined>): CatalogSyncConfig {
  const accountId = String(env.R2_ACCOUNT_ID || '').trim();
  const accessKeyId = String(env.R2_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(env.R2_SECRET_ACCESS_KEY || '');
  const bucket = String(env.R2_BUCKET_NAME || '').trim();
  const accessToken = String(env.CATALOG_SYNC_ACCESS_TOKEN || '');
  const endpoint = String(env.R2_ENDPOINT || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '')).replace(/\/$/, '');
  let endpointValid = false;
  try {
    const parsedEndpoint = new URL(endpoint);
    endpointValid = parsedEndpoint.protocol === 'https:' && !parsedEndpoint.username && !parsedEndpoint.password && !parsedEndpoint.search && !parsedEndpoint.hash && parsedEndpoint.pathname === '/';
  } catch { endpointValid = false; }
  const bucketValid = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket);
  const configured = Boolean(accountId && accessKeyId && secretAccessKey && bucketValid && endpointValid && TOKEN_PATTERN.test(accessToken));
  return { configured, accessToken, accountId, accessKeyId, secretAccessKey, bucket, endpoint };
}

export function verifyCatalogSyncToken(expected: string, supplied: string): boolean {
  if (!TOKEN_PATTERN.test(expected) || !TOKEN_PATTERN.test(supplied)) return false;
  const a = Buffer.from(expected, 'ascii');
  const b = Buffer.from(supplied, 'ascii');
  return a.length === b.length && timingSafeEqual(a, b);
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}
function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac('sha256', key).update(value).digest();
}
function encodePath(value: string): string {
  return value.split('/').map((part) => encodeURIComponent(part).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');
}

export class R2StorageProvider {
  private readonly config: CatalogSyncConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: CatalogSyncConfig, fetchImpl: typeof fetch = globalThis.fetch) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  private async request(method: string, key: string, body?: Buffer, extraHeaders: Record<string, string> = {}, parentSignal?: AbortSignal) {
    const url = new URL(`${this.config.endpoint}/${encodePath(this.config.bucket)}/${encodePath(key)}`);
    const payloadHash = sha256(body || Buffer.alloc(0));
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const headers: Record<string, string> = {
      host: url.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      ...extraHeaders
    };
    const signedNames = Object.keys(headers).map((name) => name.toLowerCase()).sort();
    const canonicalHeaders = signedNames.map((name) => `${name}:${headers[name].trim().replace(/\s+/g, ' ')}\n`).join('');
    const canonicalRequest = [method, url.pathname, url.searchParams.toString(), canonicalHeaders, signedNames.join(';'), payloadHash].join('\n');
    const scope = `${dateStamp}/auto/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
    const kDate = hmac(`AWS4${this.config.secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, 'auto');
    const kService = hmac(kRegion, 's3');
    const signingKey = hmac(kService, 'aws4_request');
    const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
    const authorization = `AWS4-HMAC-SHA256 Credential=${this.config.accessKeyId}/${scope}, SignedHeaders=${signedNames.join(';')}, Signature=${signature}`;
    const outgoing: Record<string, string> = { ...headers, Authorization: authorization };
    delete outgoing.host;
    const response = await this.fetchImpl(url, {
      method,
      headers: outgoing,
      body: body ? new Uint8Array(body) : undefined,
      redirect: 'error',
      signal: parentSignal
        ? AbortSignal.any([parentSignal, AbortSignal.timeout(R2_REQUEST_TIMEOUT_MS)])
        : AbortSignal.timeout(R2_REQUEST_TIMEOUT_MS)
    });
    return response;
  }

  async get(key: string, signal?: AbortSignal): Promise<{ body: Buffer; etag: string } | null> {
    const response = await this.request('GET', key, undefined, {}, signal);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`R2_GET_FAILED_${response.status}`);
    const body = Buffer.from(await response.arrayBuffer());
    return { body, etag: String(response.headers.get('etag') || '').replace(/^"|"$/g, '') };
  }

  async put(key: string, body: Buffer, contentType: string, condition?: { ifMatch?: string; ifNoneMatch?: boolean }, signal?: AbortSignal): Promise<string> {
    const headers: Record<string, string> = { 'content-type': contentType };
    if (condition?.ifMatch) headers['if-match'] = `"${condition.ifMatch}"`;
    if (condition?.ifNoneMatch) headers['if-none-match'] = '*';
    const response = await this.request('PUT', key, body, headers, signal);
    if (response.status === 412) throw new Error('CATALOG_SYNC_VERSION_CONFLICT');
    if (!response.ok) throw new Error(`R2_PUT_FAILED_${response.status}`);
    return String(response.headers.get('etag') || '').replace(/^"|"$/g, '');
  }
}

export function isSqliteDatabase(data: Buffer): boolean {
  return data.length >= 100 && data.length <= MAX_SQLITE_BYTES &&
    data.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER);
}

export function buildCatalogManifest(input: {
  version: number; parentVersion: number | null; database: Buffer; recordCount: number;
  createdAt?: string; syncId?: string;
}) {
  return {
    schemaVersion: 1,
    catalogVersion: input.version,
    parentVersion: input.parentVersion,
    syncId: input.syncId || randomUUID(),
    createdAt: input.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    dataFormat: 'sqlite',
    database: { key: `catalog/versions/${input.version}/${input.syncId || 'unassigned'}/catalog.sqlite`, sha256: sha256(input.database), bytes: input.database.length },
    recordCount: input.recordCount,
    imageCount: 0,
    state: 'active'
  };
}

export { MAX_SQLITE_BYTES, TOKEN_PATTERN };


function bearerToken(req: Request): string {
  const header = String(req.get('authorization') || '');
  const match = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(header);
  return match ? match[1] : '';
}

function sendSyncAuth(req: Request, res: Response, config: CatalogSyncConfig): boolean {
  if (!config.configured) {
    res.status(503).json({ code: 'CATALOG_SYNC_NOT_CONFIGURED', message: 'A távoli katalógus tárhelye nincs teljesen beállítva a Railway környezetben.' });
    return false;
  }
  if (!verifyCatalogSyncToken(config.accessToken, bearerToken(req))) {
    res.status(401).json({ code: 'CATALOG_SYNC_UNAUTHORIZED', message: 'Hiányzó vagy érvénytelen szinkronizációs hozzáférési token.' });
    return false;
  }
  return true;
}

export function registerCatalogSyncRoutes(
  app: Express,
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch = globalThis.fetch
): void {
  const config = getCatalogSyncConfig(env);
  const storage = new R2StorageProvider(config, fetchImpl);
  let syncInFlight = false;
  const syncIpWindows = new Map<string, number[]>();

  app.get('/api/catalog-sync/status', async (req: Request, res: Response) => {
    if (!sendSyncAuth(req, res, config)) return;
    try {
      const active = await storage.get('catalog/manifest.json');
      let manifest: Record<string, unknown> | null = null;
      if (active) {
        try {
          const parsed = JSON.parse(active.body.toString('utf8'));
          if (parsed && parsed.state === 'active' && parsed.dataFormat === 'sqlite') manifest = parsed;
        } catch { /* Invalid active metadata is reported, never trusted. */ }
        if (!manifest) {
          res.status(503).json({ code: 'CATALOG_SYNC_MANIFEST_INVALID', message: 'A távoli katalógus manifestje sérült vagy nem támogatott.' });
          return;
        }
      }
      res.json({
        ok: true,
        configured: true,
        canonicalFormat: 'sqlite',
        manifestFormat: 'json',
        activeVersion: manifest?.catalogVersion ?? null,
        activeSyncId: manifest?.syncId ?? null,
        recordCount: manifest?.recordCount ?? 0,
        updatedAt: manifest?.updatedAt ?? null,
        etag: active?.etag || null,
        message: manifest ? 'A távoli katalógus elérhető.' : 'A távoli katalógus még üres; az első feltöltésre vár.'
      });
    } catch {
      res.status(502).json({ code: 'CATALOG_SYNC_STORAGE_UNAVAILABLE', message: 'A távoli katalógus állapotát nem sikerült lekérni.' });
    }
  });

  app.post('/api/catalog-sync/run', (req: Request, res: Response, next) => {
    if (!sendSyncAuth(req, res, config)) return;
    const now = Date.now();
    const ip = req.socket.remoteAddress || 'unknown';
    const recent = (syncIpWindows.get(ip) || []).filter((timestamp) => now - timestamp < 60_000);
    if (recent.length >= 5) {
      res.setHeader('Retry-After', '60');
      res.status(429).json({ code: 'CATALOG_SYNC_RATE_LIMIT', message: 'Túl sok szinkronizálási kérés érkezett erről a hálózatról. Próbáld újra később.' });
      return;
    }
    recent.push(now);
    syncIpWindows.set(ip, recent);
    for (const [peer, timestamps] of syncIpWindows) {
      const active = timestamps.filter((timestamp) => now - timestamp < 60_000);
      if (active.length) syncIpWindows.set(peer, active);
      else syncIpWindows.delete(peer);
    }

    // Reserve the only upload slot before reading any request bytes. This
    // bounds aggregate in-memory upload buffering to one 128 MiB body.
    if (syncInFlight) {
      res.status(409).json({ code: 'CATALOG_SYNC_BUSY', message: 'Már folyamatban van egy katalógusszinkronizálás.' });
      return;
    }
    syncInFlight = true;
    req.once('close', () => {
      if (!req.complete) syncInFlight = false;
    });
    const uploadDeadline = setTimeout(() => req.destroy(), 60_000);
    express.raw({ type: 'application/vnd.sqlite3', limit: MAX_SQLITE_BYTES })(req, res, (err) => {
      clearTimeout(uploadDeadline);
      if (err) {
        syncInFlight = false;
        const status = (err as { status?: number }).status === 413 ? 413 : 400;
        res.status(status).json({ code: status === 413 ? 'CATALOG_SYNC_PAYLOAD_TOO_LARGE' : 'CATALOG_SYNC_INVALID_PAYLOAD', message: status === 413 ? 'A SQLite adatbázis túllépi a 128 MiB korlátot.' : 'A SQLite adatbázis feltöltése nem olvasható.' });
        return;
      }
      next();
    });
  }, async (req: Request, res: Response) => {
    const syncDeadline = AbortSignal.timeout(SYNC_TOTAL_TIMEOUT_MS);
    let manifestActivationAttempted = false;
    const syncId = randomUUID();
    try {
      const database = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!database.length) {
        res.status(400).json({ code: 'CATALOG_SYNC_EXPORT_REQUIRED', message: 'A kliensoldali IndexedDB → SQLite export még nincs bekötve. A helyi katalógus változatlan maradt.' });
        return;
      }
      if (!isSqliteDatabase(database)) {
        res.status(400).json({ code: 'CATALOG_SYNC_INVALID_SQLITE', message: 'A feltöltött fájl nem érvényes SQLite adatbázis.' });
        return;
      }
      const recordCountHeader = String(req.get('x-catalog-record-count') || '');
      if (!/^(0|[1-9]\d{0,6})$/.test(recordCountHeader)) {
        res.status(400).json({ code: 'CATALOG_SYNC_INVALID_RECORD_COUNT', message: 'Hiányzó vagy érvénytelen rekorddarabszám.' });
        return;
      }

      const active = await storage.get('catalog/manifest.json', syncDeadline);
      const suppliedEtag = String(req.get('if-match') || '').replace(/^"|"$/g, '');
      if (active && (!suppliedEtag || suppliedEtag !== active.etag)) {
        res.status(409).json({ code: 'CATALOG_SYNC_VERSION_CONFLICT', message: 'A távoli katalógus időközben megváltozott. Frissítsd az állapotot, majd indítsd újra a szinkronizálást.' });
        return;
      }
      if (!active && suppliedEtag) {
        res.status(409).json({ code: 'CATALOG_SYNC_VERSION_CONFLICT', message: 'A távoli katalógus állapota megváltozott az első feltöltés előtt.' });
        return;
      }
      const parentVersion = active ? Number(JSON.parse(active.body.toString('utf8')).catalogVersion) : null;
      if (parentVersion !== null && (!Number.isSafeInteger(parentVersion) || parentVersion < 1)) {
        res.status(503).json({ code: 'CATALOG_SYNC_MANIFEST_INVALID', message: 'A távoli katalógus verziószáma érvénytelen.' });
        return;
      }
      const version = (parentVersion || 0) + 1;
      const manifest = buildCatalogManifest({ version, parentVersion, database, recordCount: Number(recordCountHeader), syncId });
      const finalKey = `catalog/versions/${version}/${syncId}/catalog.sqlite`;
      await storage.put(finalKey, database, 'application/vnd.sqlite3', undefined, syncDeadline);
      const uploaded = await storage.get(finalKey, syncDeadline);
      if (!uploaded || sha256(uploaded.body) !== manifest.database.sha256) {
        throw new Error('CATALOG_SYNC_CHECKSUM_MISMATCH');
      }
      manifest.database.key = finalKey;
      const manifestBody = Buffer.from(JSON.stringify(manifest, null, 2));
      manifestActivationAttempted = true;
      await storage.put('catalog/manifest.json', manifestBody, 'application/json', active ? { ifMatch: active.etag } : { ifNoneMatch: true }, syncDeadline);
      res.json({ ok: true, version, syncId, recordCount: manifest.recordCount, checksum: manifest.database.sha256, message: `A távoli katalógus sikeresen frissült (v${version}).` });
    } catch (err) {
      const isConflict = err instanceof Error && err.message === 'CATALOG_SYNC_VERSION_CONFLICT';
      const code = isConflict ? 'CATALOG_SYNC_VERSION_CONFLICT'
        : manifestActivationAttempted ? 'CATALOG_SYNC_OUTCOME_UNKNOWN' : 'CATALOG_SYNC_STORAGE_ERROR';
      res.status(isConflict ? 409 : manifestActivationAttempted ? 503 : 502).json({
        code,
        syncId,
        message: isConflict
          ? 'A távoli katalógus időközben megváltozott; ez a verzió nem lett aktiválva.'
          : manifestActivationAttempted
            ? 'A manifest aktiválási válasza nem érkezett meg. Az eredmény bizonytalan; ellenőrizd az állapotot és az aktív syncId értékét az újrapróbálás előtt.'
            : 'A távoli katalógus mentése nem sikerült az aktiválási kísérlet előtt.'
      });
    } finally {
      syncInFlight = false;
    }
  });
}
