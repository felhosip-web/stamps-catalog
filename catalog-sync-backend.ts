import express, { type Express, type Request, type Response } from 'express';
import { createHash, createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import initSqlJs from 'sql.js';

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

export async function validateCatalogSnapshotDatabase(
  database: Buffer,
  expectedRecordCount: number,
  imageIndex: { images: Array<{ stampId: string; stampUuid: string }> }
): Promise<void> {
  const SQL = await initSqlJs();
  const db = new SQL.Database(new Uint8Array(database));
  try {
    const countResult = db.exec('SELECT COUNT(*) AS count FROM catalog_stamps');
    const actualRecordCount = Number(countResult[0]?.values?.[0]?.[0]);
    if (!Number.isSafeInteger(actualRecordCount) || actualRecordCount !== expectedRecordCount) {
      throw new Error('CATALOG_SYNC_SQLITE_RECORD_COUNT_MISMATCH');
    }

    const metadataResult = db.exec(
      "SELECT value_json FROM catalog_metadata WHERE key = 'imageIndex'"
    );
    if (!metadataResult.length) throw new Error('CATALOG_SYNC_SQLITE_IMAGE_METADATA_MISSING');
    let metadata: any;
    try { metadata = JSON.parse(String(metadataResult[0].values[0][0])); } catch {
      throw new Error('CATALOG_SYNC_SQLITE_IMAGE_METADATA_INVALID');
    }
    if (!metadata || metadata.formatVersion !== 1 || metadata.count !== imageIndex.images.length) {
      throw new Error('CATALOG_SYNC_SQLITE_IMAGE_COUNT_MISMATCH');
    }

    const stampRows = db.exec('SELECT id, uuid FROM catalog_stamps');
    const stampUuidById = new Map<string, string>();
    const stampIdByUuid = new Map<string, string>();
    for (const row of stampRows[0]?.values || []) {
      const id = String(row[0] ?? '');
      const uuid = String(row[1] ?? '');
      if (!id || !uuid || stampUuidById.has(id) || stampIdByUuid.has(uuid)) {
        throw new Error('CATALOG_SYNC_SQLITE_STAMP_IDENTITY_INVALID');
      }
      stampUuidById.set(id, uuid);
      stampIdByUuid.set(uuid, id);
    }
    for (const image of imageIndex.images) {
      if (stampUuidById.get(image.stampId) !== image.stampUuid ||
          stampIdByUuid.get(image.stampUuid) !== image.stampId) {
        throw new Error('CATALOG_SYNC_IMAGE_STAMP_RELATION_MISMATCH');
      }
    }
  } finally {
    db.close();
  }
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

const MAX_CATALOG_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_CATALOG_IMAGES = 5000;
const MAX_CATALOG_IMAGE_INDEX_BYTES = 20 * 1024 * 1024;
const MAX_CATALOG_IMAGE_TOTAL_BYTES = 1024 * 1024 * 1024;
const IMAGE_INDEX_VERIFY_TIMEOUT_MS = 15 * 60 * 1000;
const CATALOG_SYNC_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export function detectCatalogImageMime(data: Buffer): 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' | null {
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff && data[data.length - 2] === 0xff && data[data.length - 1] === 0xd9) return 'image/jpeg';
  if (data.length >= 24 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && data.subarray(12, 16).toString('ascii') === 'IHDR') return 'image/png';
  if (data.length >= 14 && ['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (data.length >= 20 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

export function buildCatalogImageObjectKey(version: number, syncId: string, digest: string, mime: string): string {
  if (!Number.isSafeInteger(version) || version < 1) throw new TypeError('Érvénytelen katalógusverzió.');
  if (!CATALOG_SYNC_UUID_PATTERN.test(syncId)) throw new TypeError('Érvénytelen syncId.');
  if (!SHA256_PATTERN.test(digest)) throw new TypeError('Érvénytelen SHA-256.');
  const extension = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' } as Record<string, string>)[mime];
  if (!extension) throw new TypeError('Nem támogatott képtípus.');
  return `catalog/versions/${version}/${syncId}/images/${digest}.${extension}`;
}

function parseActiveCatalogVersion(body: Buffer | null): number {
  if (!body) return 0;
  let parsed: any;
  try { parsed = JSON.parse(body.toString('utf8')); } catch { throw new Error('CATALOG_SYNC_MANIFEST_INVALID'); }
  const version = Number(parsed?.catalogVersion);
  if (parsed?.state !== 'active' || parsed?.dataFormat !== 'sqlite' || !Number.isSafeInteger(version) || version < 1) {
    throw new Error('CATALOG_SYNC_MANIFEST_INVALID');
  }
  return version;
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
  const uploadSlotReleases = new WeakMap<Request, () => void>();
  const reserveUploadSlot = (req: Request, res: Response): (() => void) | null => {
    if (syncInFlight) {
      res.status(409).json({ code: 'CATALOG_SYNC_BUSY', message: 'Már folyamatban van egy katalógusszinkronizálás vagy képfeltöltés.' });
      return null;
    }
    syncInFlight = true;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      syncInFlight = false;
    };
    req.once('close', () => { if (!req.complete) release(); });
    res.once('close', () => { if (!res.writableEnded) release(); });
    return release;
  };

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
    const suppliedSyncId = String(req.get('x-catalog-sync-id') || '');
    const syncId = CATALOG_SYNC_UUID_PATTERN.test(suppliedSyncId) ? suppliedSyncId : '';
    try {
      if (!syncId) {
        res.status(400).json({ code: 'CATALOG_SYNC_SYNC_ID_REQUIRED', message: 'Hiányzó vagy érvénytelen közös szinkronazonosító.' });
        return;
      }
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
      // The database is not allowed to become active unless the matching image
      // index was staged and verified under this exact version + syncId.
      const imageIndexKey = `catalog/versions/${version}/${syncId}/image-index.json`;
      const stagedIndex = await storage.get(imageIndexKey, syncDeadline);
      if (!stagedIndex) {
        res.status(409).json({ code: 'CATALOG_SYNC_IMAGE_INDEX_REQUIRED', message: 'A képek és az image-index feltöltése nem teljes; a korábbi katalógus maradt aktív.' });
        return;
      }
      let imageIndex: any;
      try { imageIndex = JSON.parse(stagedIndex.body.toString('utf8')); } catch {
        res.status(503).json({ code: 'CATALOG_SYNC_IMAGE_INDEX_INVALID', message: 'A feltöltött image-index sérült; a korábbi katalógus maradt aktív.' });
        return;
      }
      if (!imageIndex || imageIndex.format !== 'belyegtar-image-index' || imageIndex.version !== 1 ||
        imageIndex.syncId !== syncId || imageIndex.catalogVersion !== version ||
        !Array.isArray(imageIndex.images) || imageIndex.imageCount !== imageIndex.images.length ||
        imageIndex.images.length > MAX_CATALOG_IMAGES) {
        res.status(409).json({ code: 'CATALOG_SYNC_IMAGE_INDEX_MISMATCH', message: 'Az image-index nem ehhez a katalógusverzióhoz vagy szinkronizáláshoz tartozik.' });
        return;
      }
      try {
        await validateCatalogSnapshotDatabase(database, Number(recordCountHeader), imageIndex);
      } catch (error) {
        const validationCode = error instanceof Error ? error.message : 'CATALOG_SYNC_SQLITE_VALIDATION_FAILED';
        res.status(400).json({
          code: validationCode.startsWith('CATALOG_SYNC_') ? validationCode : 'CATALOG_SYNC_SQLITE_VALIDATION_FAILED',
          message: 'A SQLite-adatbázis rekord- vagy képkapcsolati adatai nem egyeznek az ellenőrzött image-indexszel; a korábbi katalógus maradt aktív.'
        });
        return;
      }
      const latestBeforeWrite = await storage.get('catalog/manifest.json', syncDeadline);
      if ((latestBeforeWrite?.etag || '') !== (active?.etag || '')) {
        res.status(409).json({ code: 'CATALOG_SYNC_VERSION_CONFLICT', message: 'A távoli katalógus időközben megváltozott; az új verzió nem lett aktiválva.' });
        return;
      }
      const manifest = buildCatalogManifest({ version, parentVersion, database, recordCount: Number(recordCountHeader), syncId });
      manifest.imageCount = imageIndex.images.length;
      (manifest as any).imageIndex = {
        key: imageIndexKey,
        sha256: sha256(stagedIndex.body),
        bytes: stagedIndex.body.length,
        imageCount: imageIndex.images.length,
        totalBytes: Number(imageIndex.totalBytes) || 0
      };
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
  });  app.post('/api/catalog-sync/images/:syncId/:sha256', (req: Request, res: Response, next) => {
    if (!sendSyncAuth(req, res, config)) return;
    const releaseUploadSlot = reserveUploadSlot(req, res);
    if (!releaseUploadSlot) return;
    uploadSlotReleases.set(req, releaseUploadSlot);
    express.raw({
      type: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
      limit: MAX_CATALOG_IMAGE_BYTES
    })(req, res, (err) => {
      if (err) {
        releaseUploadSlot();
        const status = (err as { status?: number }).status === 413 ? 413 : 400;
        res.status(status).json({
          code: status === 413 ? 'CATALOG_SYNC_IMAGE_TOO_LARGE' : 'CATALOG_SYNC_IMAGE_BODY_INVALID',
          message: status === 413 ? 'A kép túllépi a 10 MiB korlátot.' : 'A képfeltöltés törzse nem olvasható.'
        });
        return;
      }
      next();
    });
  }, async (req: Request, res: Response) => {
    const releaseUploadSlot = uploadSlotReleases.get(req) || (() => {});
    const deadline = AbortSignal.timeout(SYNC_TOTAL_TIMEOUT_MS);
    try {
      const syncId = String(req.params.syncId || '');
      const claimedHash = String(req.params.sha256 || '').toLowerCase();
      if (!CATALOG_SYNC_UUID_PATTERN.test(syncId) || !SHA256_PATTERN.test(claimedHash)) {
        res.status(400).json({ code: 'CATALOG_SYNC_IMAGE_ID_INVALID', message: 'Érvénytelen syncId vagy SHA-256.' });
        return;
      }
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!body.length || body.length > MAX_CATALOG_IMAGE_BYTES) {
        res.status(400).json({ code: 'CATALOG_SYNC_IMAGE_BODY_INVALID', message: 'Üres vagy túl nagy képfájl.' });
        return;
      }
      const detectedMime = detectCatalogImageMime(body);
      const declaredMime = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!detectedMime || detectedMime !== declaredMime) {
        res.status(415).json({ code: 'CATALOG_SYNC_IMAGE_TYPE_INVALID', message: 'A kép MIME típusa nem egyezik a bináris fájl aláírásával.' });
        return;
      }
      const actualHash = sha256(body);
      if (actualHash !== claimedHash) {
        res.status(400).json({ code: 'CATALOG_SYNC_IMAGE_CHECKSUM_INVALID', message: 'A kliens által jelzett SHA-256 nem egyezik a szerver által számított értékkel.' });
        return;
      }

      const active = await storage.get('catalog/manifest.json', deadline);
      const parentVersion = parseActiveCatalogVersion(active?.body || null);
      const suppliedParent = String(req.get('x-catalog-parent-version') || '');
      const suppliedEtag = String(req.get('x-catalog-parent-etag') || '');
      if (suppliedParent !== String(parentVersion) || suppliedEtag !== (active?.etag || '')) {
        res.status(409).json({ code: 'CATALOG_SYNC_VERSION_CONFLICT', message: 'A távoli katalógus verziója megváltozott a képfeltöltés előtt.' });
        return;
      }

      const version = parentVersion + 1;
      const key = buildCatalogImageObjectKey(version, syncId, actualHash, detectedMime);
      try {
        await storage.put(key, body, detectedMime, { ifNoneMatch: true }, deadline);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'CATALOG_SYNC_VERSION_CONFLICT') throw error;
        // A retry is accepted only when the immutable object already stored at this key
        // has exactly the same bytes and checksum.
      }
      const stored = await storage.get(key, deadline);
      if (!stored || stored.body.length !== body.length || sha256(stored.body) !== actualHash) {
        throw new Error('CATALOG_SYNC_IMAGE_READBACK_MISMATCH');
      }
      // Do not report success for an upload whose parent was superseded while
      // the object was being written and read back.
      const latest = await storage.get('catalog/manifest.json', deadline);
      const latestVersion = parseActiveCatalogVersion(latest?.body || null);
      if (latestVersion !== parentVersion || (latest?.etag || '') !== (active?.etag || '')) {
        res.status(409).json({ code: 'CATALOG_SYNC_VERSION_CONFLICT', message: 'A távoli katalógus verziója megváltozott a képfeltöltés ellenőrzése közben.' });
        return;
      }
      res.json({
        ok: true,
        syncId,
        version,
        objectKey: key,
        sha256: actualHash,
        bytes: body.length,
        mimeType: detectedMime,
        etag: stored.etag
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const conflict = message === 'CATALOG_SYNC_VERSION_CONFLICT';
      const invalidManifest = message === 'CATALOG_SYNC_MANIFEST_INVALID';
      res.status(conflict ? 409 : invalidManifest ? 503 : 502).json({
        code: conflict ? 'CATALOG_SYNC_VERSION_CONFLICT' : invalidManifest ? 'CATALOG_SYNC_MANIFEST_INVALID' : 'CATALOG_SYNC_IMAGE_UPLOAD_FAILED',
        message: conflict ? 'A távoli katalógus verziója megváltozott; indíts új szinkronizálást.' :
          invalidManifest ? 'A távoli katalógus manifestje sérült vagy nem támogatott.' :
          'A képfájl feltöltése vagy visszaellenőrzése nem sikerült.'
      });
    } finally {
      releaseUploadSlot();
    }
  });

  app.post('/api/catalog-sync/image-index/:syncId', (req: Request, res: Response, next) => {
    if (!sendSyncAuth(req, res, config)) return;
    const releaseUploadSlot = reserveUploadSlot(req, res);
    if (!releaseUploadSlot) return;
    uploadSlotReleases.set(req, releaseUploadSlot);
    express.raw({ type: 'application/json', limit: MAX_CATALOG_IMAGE_INDEX_BYTES })(req, res, (err) => {
      if (err) {
        releaseUploadSlot();
        const status = (err as { status?: number }).status === 413 ? 413 : 400;
        res.status(status).json({
          code: status === 413 ? 'CATALOG_SYNC_IMAGE_INDEX_TOO_LARGE' : 'CATALOG_SYNC_IMAGE_INDEX_BODY_INVALID',
          message: status === 413 ? 'Az image-index túllépi a 20 MiB korlátot.' : 'Az image-index JSON nem olvasható.'
        });
        return;
      }
      next();
    });
  }, async (req: Request, res: Response) => {
    const releaseUploadSlot = uploadSlotReleases.get(req) || (() => {});
    const deadline = AbortSignal.timeout(IMAGE_INDEX_VERIFY_TIMEOUT_MS);
    try {
      const syncId = String(req.params.syncId || '');
      if (!CATALOG_SYNC_UUID_PATTERN.test(syncId)) {
        res.status(400).json({ code: 'CATALOG_SYNC_IMAGE_ID_INVALID', message: 'Érvénytelen syncId.' });
        return;
      }
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      let index: any;
      try { index = JSON.parse(raw.toString('utf8')); } catch {
        res.status(400).json({ code: 'CATALOG_SYNC_IMAGE_INDEX_INVALID', message: 'Az image-index nem érvényes JSON.' });
        return;
      }
      if (!index || index.format !== 'belyegtar-image-index' || index.version !== 1 || !Array.isArray(index.images) || index.images.length > MAX_CATALOG_IMAGES) {
        res.status(400).json({ code: 'CATALOG_SYNC_IMAGE_INDEX_INVALID', message: 'Az image-index formátuma vagy elemszáma érvénytelen.' });
        return;
      }

      const active = await storage.get('catalog/manifest.json', deadline);
      const parentVersion = parseActiveCatalogVersion(active?.body || null);
      const suppliedParent = String(req.get('x-catalog-parent-version') || '');
      const suppliedEtag = String(req.get('x-catalog-parent-etag') || '');
      if (suppliedParent !== String(parentVersion) || suppliedEtag !== (active?.etag || '')) {
        res.status(409).json({ code: 'CATALOG_SYNC_VERSION_CONFLICT', message: 'A távoli katalógus verziója megváltozott az image-index feltöltése előtt.' });
        return;
      }
      const version = parentVersion + 1;
      const prefix = `catalog/versions/${version}/${syncId}/images/`;
      const ids = new Set<string>();
      const objectMetadata = new Map<string, { sha256: string; mimeType: string; size: number }>();
      let totalBytes = 0;
      for (const entry of index.images) {
        if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id || entry.id.length > 200 ||
          typeof entry.stampUuid !== 'string' || !CATALOG_SYNC_UUID_PATTERN.test(entry.stampUuid) ||
          typeof entry.stampId !== 'string' || !entry.stampId || entry.stampId.length > 200 ||
          !['front', 'back'].includes(entry.side) || !['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(entry.mimeType) ||
          !SHA256_PATTERN.test(String(entry.sha256 || '')) ||
          !Number.isSafeInteger(entry.size) || entry.size < 1 || entry.size > MAX_CATALOG_IMAGE_BYTES) {
          res.status(400).json({ code: 'CATALOG_SYNC_IMAGE_INDEX_INVALID', message: 'Az image-index egyik képrekordja érvénytelen.' });
          return;
        }
        const expectedKey = buildCatalogImageObjectKey(version, syncId, entry.sha256, entry.mimeType);
        const existingObject = objectMetadata.get(expectedKey);
        if (entry.objectKey !== expectedKey || !expectedKey.startsWith(prefix) || ids.has(entry.id) ||
          (existingObject && (existingObject.sha256 !== entry.sha256 || existingObject.mimeType !== entry.mimeType || existingObject.size !== entry.size))) {
          res.status(400).json({ code: 'CATALOG_SYNC_IMAGE_INDEX_INVALID', message: 'Az image-index duplikált azonosítót, nem engedélyezett objektumkulcsot vagy egymással ellentmondó közös objektumhivatkozást tartalmaz.' });
          return;
        }
        ids.add(entry.id);
        if (!existingObject) objectMetadata.set(expectedKey, { sha256: entry.sha256, mimeType: entry.mimeType, size: entry.size });
        totalBytes += entry.size;
        if (totalBytes > MAX_CATALOG_IMAGE_TOTAL_BYTES) {
          res.status(413).json({ code: 'CATALOG_SYNC_IMAGE_TOTAL_TOO_LARGE', message: 'A képek összmérete meghaladja az 1 GiB korlátot.' });
          return;
        }
      }

      // Verify every referenced object against R2 before accepting the index.
      const verifiedObjects = new Set<string>();
      for (const entry of index.images) {
        if (verifiedObjects.has(entry.objectKey)) continue;
        const stored = await storage.get(entry.objectKey, deadline);
        if (!stored || stored.body.length !== entry.size || sha256(stored.body) !== entry.sha256) {
          throw new Error('CATALOG_SYNC_IMAGE_READBACK_MISMATCH');
        }
        verifiedObjects.add(entry.objectKey);
      }

      // Verification can take minutes for a large index. Re-read the parent
      // immediately before publishing the index to avoid accepting a stale parent.
      const latest = await storage.get('catalog/manifest.json', deadline);
      const latestVersion = parseActiveCatalogVersion(latest?.body || null);
      if (latestVersion !== parentVersion || (latest?.etag || '') !== (active?.etag || '')) {
        res.status(409).json({ code: 'CATALOG_SYNC_VERSION_CONFLICT', message: 'A távoli katalógus verziója megváltozott az image-index ellenőrzése közben.' });
        return;
      }

      const canonicalIndex = {
        format: 'belyegtar-image-index',
        version: 1,
        syncId,
        catalogVersion: version,
        imageCount: index.images.length,
        totalBytes,
        images: index.images
      };
      const indexBody = Buffer.from(JSON.stringify(canonicalIndex));
      const indexHash = sha256(indexBody);
      const indexKey = `catalog/versions/${version}/${syncId}/image-index.json`;
      try {
        await storage.put(indexKey, indexBody, 'application/json', { ifNoneMatch: true }, deadline);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'CATALOG_SYNC_VERSION_CONFLICT') throw error;
      }
      const storedIndex = await storage.get(indexKey, deadline);
      if (!storedIndex || storedIndex.body.length !== indexBody.length || sha256(storedIndex.body) !== indexHash) {
        throw new Error('CATALOG_SYNC_IMAGE_INDEX_READBACK_MISMATCH');
      }
      res.json({
        ok: true,
        syncId,
        version,
        imageCount: index.images.length,
        totalBytes,
        objectKey: indexKey,
        sha256: indexHash,
        bytes: indexBody.length
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const conflict = message === 'CATALOG_SYNC_VERSION_CONFLICT';
      const invalidManifest = message === 'CATALOG_SYNC_MANIFEST_INVALID';
      res.status(conflict ? 409 : invalidManifest ? 503 : 502).json({
        code: conflict ? 'CATALOG_SYNC_VERSION_CONFLICT' : invalidManifest ? 'CATALOG_SYNC_MANIFEST_INVALID' : 'CATALOG_SYNC_IMAGE_INDEX_VERIFY_FAILED',
        message: conflict ? 'A távoli katalógus verziója megváltozott; indíts új szinkronizálást.' :
          invalidManifest ? 'A távoli katalógus manifestje sérült vagy nem támogatott.' :
          'Az image-index feltöltése vagy valamelyik hivatkozott kép visszaellenőrzése nem sikerült.'
      });
    } finally {
      releaseUploadSlot();
    }
  });

}
