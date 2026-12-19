import { createHash, createHmac, timingSafeEqual, randomUUID } from 'node:crypto';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;
const SQLITE_HEADER = Buffer.from('SQLite format 3\\0', 'ascii');
const MAX_SQLITE_BYTES = 128 * 1024 * 1024;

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
  const endpoint = String(env.R2_ENDPOINT || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '')).replace(/\\/$/, '');
  const configured = Boolean(accountId && accessKeyId && secretAccessKey && bucket && endpoint && TOKEN_PATTERN.test(accessToken));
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
  constructor(
    private readonly config: CatalogSyncConfig,
    private readonly fetchImpl: typeof fetch = globalThis.fetch
  ) {}

  private async request(method: string, key: string, body?: Buffer, extraHeaders: Record<string, string> = {}) {
    const url = new URL(`${this.config.endpoint}/${encodePath(this.config.bucket)}/${encodePath(key)}`);
    const payloadHash = sha256(body || Buffer.alloc(0));
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\\.\\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const headers: Record<string, string> = {
      host: url.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      ...extraHeaders
    };
    const signedNames = Object.keys(headers).map((name) => name.toLowerCase()).sort();
    const canonicalHeaders = signedNames.map((name) => `${name}:${headers[name].trim().replace(/\\s+/g, ' ')}\\n`).join('');
    const canonicalRequest = [method, url.pathname, url.searchParams.toString(), canonicalHeaders, signedNames.join(';'), payloadHash].join('\\n');
    const scope = `${dateStamp}/auto/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\\n');
    const kDate = hmac(`AWS4${this.config.secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, 'auto');
    const kService = hmac(kRegion, 's3');
    const signingKey = hmac(hmac(kService, 'aws4_request'), '');
    const signature = createHmac('sha256', hmac(hmac(hmac(`AWS4${this.config.secretAccessKey}`, dateStamp), 'auto'), 's3'))
      .update(stringToSign).digest('hex');
    const authorization = `AWS4-HMAC-SHA256 Credential=${this.config.accessKeyId}/${scope}, SignedHeaders=${signedNames.join(';')}, Signature=${signature}`;
    const outgoing: Record<string, string> = { ...headers, Authorization: authorization };
    delete outgoing.host;
    const response = await this.fetchImpl(url, {
      method,
      headers: outgoing,
      body: body ? new Uint8Array(body) : undefined,
      redirect: 'error'
    });
    return response;
  }

  async get(key: string): Promise<{ body: Buffer; etag: string } | null> {
    const response = await this.request('GET', key);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`R2_GET_FAILED_${response.status}`);
    const body = Buffer.from(await response.arrayBuffer());
    return { body, etag: String(response.headers.get('etag') || '').replace(/^"|"$/g, '') };
  }

  async put(key: string, body: Buffer, contentType: string, ifMatch?: string): Promise<string> {
    const headers: Record<string, string> = { 'content-type': contentType };
    if (ifMatch) headers['if-match'] = `"${ifMatch}"`;
    const response = await this.request('PUT', key, body, headers);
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
    database: { key: `catalog/versions/${input.version}/catalog.sqlite`, sha256: sha256(input.database), bytes: input.database.length },
    recordCount: input.recordCount,
    imageCount: 0,
    state: 'active'
  };
}

export { MAX_SQLITE_BYTES, TOKEN_PATTERN };
