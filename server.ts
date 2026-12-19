import express from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clampColnectTimeoutMs,
  DEFAULT_COLNECT_USER_AGENT,
  getColnectConfigFromEnv,
  getColnectStampDetails,
  isValidColnectImageUrl,
  normalizeColnectLang,
  probeColnectConnection,
  sanitizeColnectErrorMessage,
  searchColnectStamps
} from './colnect-client.js';
import {
  getGeminiConfigFromEnv,
  identifyStampWithGemini,
  mapGeminiError,
  sanitizeGeminiErrorMessage,
  parseValidatedBase64Image
} from './gemini-stamp.js';
import { registerCatalogSyncRoutes } from './catalog-sync-backend.js';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const MAX_PROXY_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_PROXY_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp'
]);

export interface CreateAppOptions {
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  production?: boolean;
  distDir?: string;
  geminiClientFactory?: (apiKey: string) => any;
}

function getQueryString(val: unknown): string {
  if (typeof val === 'string') return val.trim();
  if (Array.isArray(val) && typeof val[0] === 'string') return val[0].trim();
  return '';
}

export async function createApp(options: CreateAppOptions = {}) {
  const app = express();
  const envSource = options.env || process.env;
  const fetchImpl = options.fetchFn || globalThis.fetch;
  const isProd = options.production ?? process.env.NODE_ENV === 'production';
  const distDir = options.distDir || path.resolve(rootDir, 'dist');

  let lastUpstreamCallAt = 0;
  let lastGeminiCallAt = 0;
  const geminiIpWindows = new Map<string, number[]>();
  const geminiDailyUsage = new Map<string, { day: string; count: number }>();
  let geminiInFlight = 0;
  const GEMINI_IP_WINDOW_MS = 60_000;
  const GEMINI_IP_MAX_REQUESTS = 5;
  const GEMINI_DAILY_MAX_REQUESTS = 30;
  const configuredGeminiInterval = Number(envSource.GEMINI_MIN_INTERVAL_MS);
  const GEMINI_MIN_INTERVAL_MS = Number.isFinite(configuredGeminiInterval) && configuredGeminiInterval >= 0
    ? Math.min(60_000, configuredGeminiInterval)
    : 10_000;
  const GEMINI_MAX_CONCURRENT = 1;

  const GEMINI_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;
  const GEMINI_BODY_LIMIT_BYTES = 12 * 1024 * 1024;
  const GEMINI_BODY_TIMEOUT_MS = 30_000;

  function rejectGeminiAuth(req: Request, res: Response): boolean {
    const expected = String(envSource.BELYEGTAR_ACCESS_TOKEN || '');
    const supplied = String(req.get('x-app-token') || '');
    if (!GEMINI_TOKEN_PATTERN.test(expected)) {
      res.status(503).json({ error: 'A BELYEGTAR_ACCESS_TOKEN formátuma hibás vagy nincs beállítva a szerveren.', code: 'GEMINI_ACCESS_NOT_CONFIGURED' });
      return true;
    }
    if (!GEMINI_TOKEN_PATTERN.test(supplied)) {
      res.status(401).json({ error: 'Érvénytelen vagy hiányzó alkalmazás-hozzáférési token.', code: 'GEMINI_UNAUTHORIZED' });
      return true;
    }
    const a = Buffer.from(expected, 'ascii');
    const b = Buffer.from(supplied, 'ascii');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      res.status(401).json({ error: 'Érvénytelen vagy hiányzó alkalmazás-hozzáférési token.', code: 'GEMINI_UNAUTHORIZED' });
      return true;
    }
    return false;
  }

  // Authenticated attempts count toward the per-peer abuse ceiling, but do not
  // reserve provider concurrency or consume the daily accepted-call quota.
  function recordGeminiRequestAttempt(req: Request, res: Response): boolean {
    const now = Date.now();
    const ip = req.socket.remoteAddress || 'unknown';
    const recent = (geminiIpWindows.get(ip) || []).filter(
      (timestamp) => now - timestamp < GEMINI_IP_WINDOW_MS
    );
    if (recent.length >= GEMINI_IP_MAX_REQUESTS) {
      const retryAfterMs = GEMINI_IP_WINDOW_MS - (now - recent[0]);
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
      res.status(429).json({ error: 'Túl sok felismerési kérés erről a hálózatról. Próbáld később.', code: 'GEMINI_IP_RATE_LIMIT' });
      return true;
    }
    recent.push(now);
    geminiIpWindows.set(ip, recent);
    for (const [peer, timestamps] of geminiIpWindows) {
      const active = timestamps.filter((timestamp) => now - timestamp < GEMINI_IP_WINDOW_MS);
      if (active.length) geminiIpWindows.set(peer, active);
      else geminiIpWindows.delete(peer);
    }
    return false;
  }

  // Synchronous check-and-increment is atomic within this Node process.
  // Called only after the complete body and both images have been validated.
  function acquireGeminiSlot(req: Request, res: Response): (() => void) | null {
    const now = Date.now();
    const tokenHash = createHash('sha256').update(String(req.get('x-app-token') || '')).digest('hex');
    const day = new Date().toISOString().slice(0, 10);
    const usage = geminiDailyUsage.get(tokenHash);
    if (usage?.day === day && usage.count >= GEMINI_DAILY_MAX_REQUESTS) {
      res.status(429).json({ error: 'A napi 30 felismerési keret elfogyott.', code: 'GEMINI_DAILY_QUOTA' });
      return null;
    }
    if (now - lastGeminiCallAt < GEMINI_MIN_INTERVAL_MS) {
      res.setHeader('Retry-After', String(Math.ceil((GEMINI_MIN_INTERVAL_MS - (now - lastGeminiCallAt)) / 1000)));
      res.status(429).json({ error: 'Kérlek várj néhány másodpercet a következő felismerés előtt.', code: 'GEMINI_REQUEST_INTERVAL' });
      return null;
    }
    if (geminiInFlight >= GEMINI_MAX_CONCURRENT) {
      res.status(429).json({ error: 'Már folyamatban van egy Gemini felismerés.', code: 'GEMINI_BUSY' });
      return null;
    }
    geminiInFlight += 1;
    lastGeminiCallAt = now;
    if (!usage || usage.day !== day) geminiDailyUsage.set(tokenHash, { day, count: 1 });
    else usage.count += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      geminiInFlight = Math.max(0, geminiInFlight - 1);
    };
  }

  function checkRateLimit(minIntervalMs: number): number {
    if (minIntervalMs <= 0) return 0;
    const now = Date.now();
    const elapsed = now - lastUpstreamCallAt;
    if (elapsed < minIntervalMs) {
      return minIntervalMs - elapsed;
    }
    lastUpstreamCallAt = now;
    return 0;
  }

  app.disable('x-powered-by');
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  app.get('/api/colnect/status', async (req: Request, res: Response) => {
    const config = getColnectConfigFromEnv(envSource);
    const shouldProbe = getQueryString(req.query.probe) === '1';
    const lang = normalizeColnectLang(getQueryString(req.query.lang) || 'hu');
    const requestedTimeoutMs = getQueryString(req.query.timeoutMs);
    const effectiveTimeoutMs = requestedTimeoutMs
      ? clampColnectTimeoutMs(requestedTimeoutMs, config.timeoutMs)
      : config.timeoutMs;

    const baseStatus = {
      provider: 'colnect',
      configured: config.configured,
      authMode: config.authMode,
      userAgentValid: config.userAgentValid,
      timeoutMs: config.timeoutMs,
      imageCacheSeconds: config.imageCacheSeconds,
      minRequestIntervalMs: config.minRequestIntervalMs,
      lang
    };

    if (!config.configured) {
      res.json({
        ...baseStatus,
        reachable: false,
        message: 'A szerveren nincs beállítva a COLNECT_API_KEY környezeti változó.'
      });
      return;
    }

    if (!shouldProbe) {
      res.json({
        ...baseStatus,
        reachable: null,
        message: 'A Colnect API kulcs be van állítva a szerveren.'
      });
      return;
    }

    const waitMs = checkRateLimit(config.minRequestIntervalMs);
    if (waitMs > 0) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(waitMs / 1000))));
      res.status(429).json({
        ...baseStatus,
        reachable: false,
        code: 'COLNECT_RATE_LIMITED',
        message: `Túl gyakori API kérés. Próbáld újra ${Math.ceil(waitMs / 1000)} másodperc múlva.`
      });
      return;
    }

    try {
      const probe = await probeColnectConnection({
        lang,
        env: envSource,
        fetchFn: fetchImpl,
        timeoutMs: effectiveTimeoutMs
      });
      res.json({
        ...baseStatus,
        reachable: probe.reachable,
        countryCount: probe.countryCount,
        message: 'Sikeres kapcsolat a Colnect API szerverrel.'
      });
    } catch (err) {
      const msg = sanitizeColnectErrorMessage(err, config.apiKey);
      res.status(502).json({
        ...baseStatus,
        reachable: false,
        message: msg
      });
    }
  });

  app.get('/api/colnect/search', async (req: Request, res: Response) => {
    const config = getColnectConfigFromEnv(envSource);
    const lang = normalizeColnectLang(getQueryString(req.query.lang) || 'hu');

    if (!config.configured) {
      res.status(503).json({
        error: 'A Colnect API kulcs (COLNECT_API_KEY) nincs beállítva a szerveren.',
        code: 'COLNECT_NOT_CONFIGURED'
      });
      return;
    }

    const query = getQueryString(req.query.q).slice(0, 200);
    const country = getQueryString(req.query.country).slice(0, 100);
    const year = getQueryString(req.query.year).slice(0, 16);
    const wns = getQueryString(req.query.wns).slice(0, 60);
    const catalog = getQueryString(req.query.catalog).slice(0, 80);
    const colnectId = getQueryString(req.query.colnectId).slice(0, 120);

    const parsedPage = Number.parseInt(getQueryString(req.query.page) || '1', 10);
    const page = Number.isFinite(parsedPage) && parsedPage >= 1 ? Math.min(100, parsedPage) : 1;
    const parsedLimit = Number.parseInt(getQueryString(req.query.limit) || '20', 10);
    const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(50, parsedLimit) : 20;
    const requestedTimeoutMs = getQueryString(req.query.timeoutMs);
    const effectiveTimeoutMs = requestedTimeoutMs
      ? clampColnectTimeoutMs(requestedTimeoutMs, config.timeoutMs)
      : config.timeoutMs;

    if (!query && !country && !year && !wns && !catalog && !colnectId) {
      res.status(400).json({
        error: 'Adj meg keresőszót, országot, évet, katalógusszámot, WNS számot vagy Colnect azonosítót.',
        code: 'COLNECT_EMPTY_QUERY'
      });
      return;
    }

    const waitMs = checkRateLimit(config.minRequestIntervalMs);
    if (waitMs > 0) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(waitMs / 1000))));
      res.status(429).json({
        error: `Túl gyakori API kérés. Várj ${Math.ceil(waitMs / 1000)} másodpercet a következő keresés előtt.`,
        code: 'COLNECT_RATE_LIMITED'
      });
      return;
    }

    try {
      const result = await searchColnectStamps({
        query,
        country,
        year,
        wns,
        catalog,
        colnectId,
        page,
        limit,
        lang,
        env: envSource,
        fetchFn: fetchImpl,
        timeoutMs: effectiveTimeoutMs
      });
      res.json({
        provider: 'colnect',
        configured: true,
        lang,
        page: result.page,
        limit: result.limit,
        total: result.total,
        hasMore: result.hasMore,
        items: result.items
      });
    } catch (err) {
      const msg = sanitizeColnectErrorMessage(err, config.apiKey);
      const status = msg.includes('Adj meg') ? 400 : 502;
      res.status(status).json({
        error: msg,
        code: status === 400 ? 'COLNECT_BAD_QUERY' : 'COLNECT_UPSTREAM_ERROR'
      });
    }
  });

  app.get('/api/colnect/item/:id', async (req: Request, res: Response) => {
    const config = getColnectConfigFromEnv(envSource);
    const lang = normalizeColnectLang(getQueryString(req.query.lang) || 'hu');
    const idParam = String(req.params.id || '').trim();
    const requestedTimeoutMs = getQueryString(req.query.timeoutMs);
    const effectiveTimeoutMs = requestedTimeoutMs
      ? clampColnectTimeoutMs(requestedTimeoutMs, config.timeoutMs)
      : config.timeoutMs;

    if (!/^\d{1,12}$/.test(idParam)) {
      res.status(400).json({
        error: 'Érvénytelen Colnect azonosító.',
        code: 'COLNECT_INVALID_ID'
      });
      return;
    }

    if (!config.configured) {
      res.status(503).json({
        error: 'A Colnect API kulcs (COLNECT_API_KEY) nincs beállítva a szerveren.',
        code: 'COLNECT_NOT_CONFIGURED'
      });
      return;
    }

    const waitMs = checkRateLimit(config.minRequestIntervalMs);
    if (waitMs > 0) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(waitMs / 1000))));
      res.status(429).json({
        error: `Túl gyakori API kérés. Várj ${Math.ceil(waitMs / 1000)} másodpercet.`,
        code: 'COLNECT_RATE_LIMITED'
      });
      return;
    }

    try {
      const item = await getColnectStampDetails({
        colnectId: idParam,
        lang,
        env: envSource,
        fetchFn: fetchImpl,
        timeoutMs: effectiveTimeoutMs
      });
      if (!item) {
        res.status(404).json({
          error: 'A keresett bélyeg nem található a Colnect adatbázisában.',
          code: 'COLNECT_NOT_FOUND'
        });
        return;
      }
      res.json({ configured: true, lang, item });
    } catch (err) {
      res.status(502).json({
        error: sanitizeColnectErrorMessage(err, config.apiKey),
        code: 'COLNECT_UPSTREAM_ERROR'
      });
    }
  });

  app.get('/api/colnect/image', async (req: Request, res: Response) => {
    const targetUrl = getQueryString(req.query.url);
    if (!isValidColnectImageUrl(targetUrl)) {
      res.status(400).json({
        error: 'Érvénytelen vagy nem engedélyezett Colnect kép URL.',
        code: 'COLNECT_INVALID_IMAGE_URL'
      });
      return;
    }

    const config = getColnectConfigFromEnv(envSource);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(config.timeoutMs, 10000));

    try {
      const upstream = await fetchImpl(targetUrl, {
        method: 'GET',
        redirect: 'error',
        headers: {
          'User-Agent': config.userAgent || DEFAULT_COLNECT_USER_AGENT,
          Accept: 'image/jpeg,image/png,image/webp,image/gif'
        },
        signal: controller.signal
      });

      if (!upstream.ok) {
        res.status(502).json({ error: `Képbetöltési hiba (HTTP ${upstream.status}).` });
        return;
      }

      const contentTypeHeader = String(upstream.headers.get('content-type') || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (!ALLOWED_PROXY_IMAGE_TYPES.has(contentTypeHeader)) {
        res.status(415).json({ error: 'Nem támogatott képtípus érkezett a Colnect szerverről.' });
        return;
      }

      const declaredLength = Number(upstream.headers.get('content-length') || '0');
      if (Number.isFinite(declaredLength) && declaredLength > MAX_PROXY_IMAGE_BYTES) {
        res.status(413).json({ error: 'A Colnect kép mérete meghaladja a 5 MB határt.' });
        return;
      }

      const arrayBuffer = await upstream.arrayBuffer();
      if (arrayBuffer.byteLength > MAX_PROXY_IMAGE_BYTES) {
        res.status(413).json({ error: 'A Colnect kép mérete meghaladja a 5 MB határt.' });
        return;
      }

      res.setHeader('Content-Type', contentTypeHeader);
      res.setHeader(
        'Cache-Control',
        config.imageCacheSeconds > 0 ? `public, max-age=${config.imageCacheSeconds}` : 'no-store'
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(Buffer.from(arrayBuffer));
    } catch {
      res.status(502).json({ error: 'Nem sikerült lekérni a Colnect előnézeti képet.' });
    } finally {
      clearTimeout(timer);
    }
  });

  app.get('/api/gemini/status', (_req: Request, res: Response) => {
    const config = getGeminiConfigFromEnv(envSource);
    res.json({
      provider: 'gemini',
      configured: config.configured,
      model: config.model
    });
  });

  const geminiJsonParser = express.json({ limit: '12mb' });
  app.post(
    '/api/gemini/identify-stamp',
    (req: Request, res: Response, next: NextFunction) => {
      if (rejectGeminiAuth(req, res)) return;
      if (recordGeminiRequestAttempt(req, res)) return;

      let bodyTimedOut = false;
      const contentLength = Number(req.headers['content-length'] || 0);
      if (Number.isFinite(contentLength) && contentLength > GEMINI_BODY_LIMIT_BYTES) {
        res.status(413).json({
          error: 'A feltöltött képek összesített mérete meghaladja a megengedett határt (12 MB).',
          code: 'GEMINI_PAYLOAD_TOO_LARGE'
        });
        return;
      }

      const socket = req.socket;
      socket.setTimeout(GEMINI_BODY_TIMEOUT_MS, () => {
        bodyTimedOut = true;
        if (!res.headersSent) {
          res.status(408).json({
            error: 'A kérés feltöltése túllépte a 30 másodperces inaktivitási időkorlátot.',
            code: 'GEMINI_BODY_TIMEOUT'
          });
          res.once('finish', () => socket.destroy());
        }
        req.resume();
      });
      res.once('finish', () => socket.setTimeout(0));
      res.locals.isGeminiBodyTimedOut = () => bodyTimedOut;
      next();
    },
    (req: Request, res: Response, next: NextFunction) => {
      geminiJsonParser(req, res, (err: unknown) => {
        if (res.locals.isGeminiBodyTimedOut?.()) return;
        req.socket.setTimeout(0);
        if (!err) {
          next();
          return;
        }
        const typedErr = err as { type?: string; status?: number; statusCode?: number };
        if (typedErr?.type === 'entity.too.large' || typedErr?.status === 413 || typedErr?.statusCode === 413) {
          res.status(413).json({
            error: 'A feltöltött képek összesített mérete meghaladja a megengedett határt (12 MB).',
            code: 'GEMINI_PAYLOAD_TOO_LARGE'
          });
          return;
        }
        res.status(400).json({
          error: 'Érvénytelen JSON kérés érkezett.',
          code: 'GEMINI_BAD_JSON'
        });
      });
    },
    async (req: Request, res: Response) => {
      const config = getGeminiConfigFromEnv(envSource);
      if (!config.configured) {
        res.status(503).json({
          error: 'A GEMINI_API_KEY nincs beállítva a szerveren. Add meg a Settings > Secrets panelen.',
          code: 'GEMINI_NOT_CONFIGURED'
        });
        return;
      }

      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : null;
      if (!body || !body.frontImage) {
        res.status(400).json({
          error: 'Legalább egy előlapi bélyegfotó szükséges a felismeréshez.',
          code: 'GEMINI_INVALID_IMAGE'
        });
        return;
      }
      try {
        parseValidatedBase64Image(body.frontImage as { dataBase64?: unknown; mimeType?: unknown }, 'előlapi kép');
        if (body.backImage) {
          parseValidatedBase64Image(body.backImage as { dataBase64?: unknown; mimeType?: unknown }, 'hátoldali kép');
        }
      } catch (err) {
        res.status(400).json({
          error: sanitizeGeminiErrorMessage(err, config.apiKey),
          code: 'GEMINI_INVALID_IMAGE'
        });
        return;
      }

      const releaseSlot = acquireGeminiSlot(req, res);
      if (!releaseSlot) return;
      try {
        const output = await identifyStampWithGemini({
          frontImage: body.frontImage as { dataBase64?: unknown; mimeType?: unknown },
          backImage: (body.backImage as { dataBase64?: unknown; mimeType?: unknown } | null | undefined) || null,
          hint: body.hint,
          env: envSource,
          clientFactory: options.geminiClientFactory
        });
        if (!res.headersSent && !res.destroyed) {
          res.json({
            ok: true,
            model: output.model,
            hasBackImage: output.hasBackImage,
            result: output.result,
            rawJson: output.rawJson
          });
        }
      } catch (err) {
        if (res.headersSent || res.destroyed) return;
        const typedErr = err as { code?: string };
        if (typedErr?.code === 'GEMINI_NOT_CONFIGURED') {
          res.status(503).json({
            error: 'A GEMINI_API_KEY nincs beállítva a szerveren. Add meg a Settings > Secrets panelen.',
            code: 'GEMINI_NOT_CONFIGURED'
          });
          return;
        }
        if (typedErr?.code === 'GEMINI_PROVIDER_TIMEOUT') {
          res.status(504).json({
            error: 'A Gemini szolgáltatás nem válaszolt a megengedett időn belül. Próbáld újra később.',
            code: 'GEMINI_PROVIDER_TIMEOUT'
          });
          return;
        }
        const safeMsg = sanitizeGeminiErrorMessage(err, config.apiKey);
        if (/Hiányzó|tartalma üres|érvénytelen base64|üres bináris|6 MB határt|nem támogatott képformátum|MIME-típusa nem egyezik/i.test(safeMsg)) {
          res.status(400).json({ error: safeMsg, code: 'GEMINI_INVALID_IMAGE' });
          return;
        }
        const mapped = mapGeminiError(err, config.apiKey);
        res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
      } finally {
        releaseSlot();
      }
    }
  );

  registerCatalogSyncRoutes(app, envSource, fetchImpl);

  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API végpont nem található.' });
  });

  if (isProd) {
    app.use(express.static(distDir, { index: 'index.html' }));
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        next();
        return;
      }
      if (req.path.startsWith('/api/') || path.extname(req.path)) {
        res.status(404).end();
        return;
      }
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).end();
      }
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      root: rootDir,
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== 'true'
      },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  }

  return app;
}

const isMainExecution =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainExecution) {
  const port = Number(process.env.PORT || 3000);
  createApp()
    .then((app) => {
      app.listen(port, '0.0.0.0', () => {
        console.log(`Bélyegtár szerver fut: http://0.0.0.0:${port}`);
      });
    })
    .catch((err) => {
      console.error('Szerver indítási hiba:', err);
      process.exit(1);
    });
}
