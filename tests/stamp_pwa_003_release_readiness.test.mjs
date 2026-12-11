import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';

const rootDir = process.cwd();
const PLAYWRIGHT_CORE = '/usr/local/share/bun-global/node_modules/playwright-core/index.js';
const CHROMIUM_EXEC =
  '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell';

function readPngDimensions(buf) {
  assert.equal(
    buf.subarray(0, 8).toString('hex'),
    '89504e470d0a1a0a',
    'Buffer must start with valid PNG magic bytes'
  );
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20)
  };
}

test('PWA3-01: Default Vite build generates reproducible non-placeholder APP_VERSION across version.js, bundle, and service-worker.js', async () => {
  // Run two consecutive clean builds without APP_VERSION env var (simulating Railway)
  const cleanEnv = { ...process.env };
  delete cleanEnv.APP_VERSION;

  execFileSync('npx', ['vite', 'build'], { cwd: rootDir, env: cleanEnv, stdio: 'pipe' });
  const versionJs1 = await fsp.readFile(path.resolve(rootDir, 'dist/version.js'), 'utf8');
  const sw1 = await fsp.readFile(path.resolve(rootDir, 'dist/service-worker.js'), 'utf8');

  execFileSync('npx', ['vite', 'build'], { cwd: rootDir, env: cleanEnv, stdio: 'pipe' });
  const versionJs2 = await fsp.readFile(path.resolve(rootDir, 'dist/version.js'), 'utf8');
  const sw2 = await fsp.readFile(path.resolve(rootDir, 'dist/service-worker.js'), 'utf8');

  assert.equal(versionJs1, versionJs2, 'Consecutive builds must produce reproducible version.js');
  assert.equal(sw1, sw2, 'Consecutive builds must produce reproducible service-worker.js');

  assert.equal(versionJs1.includes('__APP_VERSION__'), false, 'dist/version.js must not contain __APP_VERSION__');
  assert.equal(sw1.includes('__APP_VERSION__'), false, 'dist/service-worker.js must not contain __APP_VERSION__');

  const verMatch = versionJs1.match(/export const APP_VERSION = '([^']+)';/);
  assert.ok(verMatch, 'dist/version.js must export APP_VERSION');
  const resolvedVersion = verMatch[1];
  assert.match(resolvedVersion, /^1\.0\.0-[0-9a-f]{8}$/, `Unexpected resolved version: ${resolvedVersion}`);

  assert.equal(sw1.includes(`const VERSION = '${resolvedVersion}';`), true, 'SW VERSION must match version.js');
  assert.equal(sw1.includes("const APP_CACHE_PREFIX = 'belyegtar-';"), true);

  const assetFiles = await fsp.readdir(path.resolve(rootDir, 'dist/assets'));
  assert.equal(
    assetFiles.some((f) => /^manifest-.*\.json$/.test(f)),
    false,
    'No duplicate dist/assets/manifest-*.json may exist'
  );
  const indexBundle = assetFiles.find((f) => /^index-.*\.js$/.test(f));
  assert.ok(indexBundle, 'Expected built index-*.js');
  const indexBundleCode = await fsp.readFile(path.resolve(rootDir, 'dist/assets', indexBundle), 'utf8');
  assert.equal(indexBundleCode.includes(resolvedVersion), true, 'Built app bundle must embed resolved APP_VERSION');
});

test('PWA3-02: Root SPA-fallback server (Railway simulation) passes manifest, PNG icons, root scope, SW cache isolation, UI version, and IndexedDB retention', async (t) => {
  if (!fs.existsSync(PLAYWRIGHT_CORE) || !fs.existsSync(CHROMIUM_EXEC)) {
    t.skip('Playwright Chromium unavailable in this environment');
    return;
  }

  const pw = await import(PLAYWRIGHT_CORE);
  const chromium = pw.chromium || pw.default.chromium;

  const mimeMap = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml'
  };

  // Serve dist/ at root '/' with SPA HTML fallback for missing routes (just like Railway static SPA hosting)
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    let pathname = reqUrl.pathname;
    if (pathname === '/') pathname = '/index.html';
    const filePath = path.join(rootDir, 'dist', pathname);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      // Simulate Railway SPA fallback returning index.html with 200 text/html
      const fallbackHtml = fs.readFileSync(path.join(rootDir, 'dist/index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fallbackHtml);
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const origin = `http://127.0.0.1:${port}`;
  const baseUrl = `${origin}/`;

  const browser = await chromium.launch({
    executablePath: CHROMIUM_EXEC,
    args: ['--no-sandbox']
  });

  try {
    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true
    });
    const page = await context.newPage();

    const requestedUrls = [];
    page.on('request', (req) => requestedUrls.push(req.url()));

    // Pre-populate an unrelated cache, a legacy app cache, AND a real stamp record in IndexedDB before SW activates
    await page.addInitScript(() => {
      window.__seedDone = (async () => {
        if ('caches' in window) {
          await caches.open('belyegtar-legacy-old');
          await caches.open('unrelated-other-app-cache');
        }
      })();
    });

    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // Seed an IndexedDB stamp record via the app's own UI ("+ Új tétel") before verifying SW activation & reload
    await page.click('#top-new-btn');
    await page.fill('#field-megnevezes', 'Railway Teszt Bélyeg');
    await page.fill('#field-ev', '1956');
    await page.click('#form-save-btn');
    await page.waitForSelector('.stamp-card');

    // Verify SW activated and purged ONLY old belyegtar-* cache (keeping unrelated-other-app-cache)
    const swDiag = await page.evaluate(async () => {
      await window.__seedDone;
      const reg = await navigator.serviceWorker.ready;
      const worker = reg.active;
      if (worker && worker.state !== 'activated') {
        await new Promise((resolve) => {
          const onChange = () => {
            if (worker.state === 'activated' || worker.state === 'redundant') {
              worker.removeEventListener('statechange', onChange);
              resolve();
            }
          };
          worker.addEventListener('statechange', onChange);
        });
      }
      const cacheKeys = await caches.keys();
      return {
        scope: reg.scope,
        state: worker?.state,
        cacheKeys
      };
    });

    assert.equal(swDiag.scope, baseUrl);
    assert.equal(swDiag.state, 'activated');
    assert.equal(swDiag.cacheKeys.includes('belyegtar-legacy-old'), false, 'Old belyegtar-* cache must be deleted on activate');
    assert.equal(
      swDiag.cacheKeys.includes('unrelated-other-app-cache'),
      true,
      'Non-app cache must NOT be deleted by service worker'
    );
    const activeAppCacheName = swDiag.cacheKeys.find((k) => k.startsWith('belyegtar-'));
    assert.ok(activeAppCacheName && !activeAppCacheName.includes('__APP_VERSION__'), `Unexpected cache name: ${activeAppCacheName}`);

    // Verify manifest & icons via HTTP fetch and CDP Page.getAppManifest
    const cdp = await context.newCDPSession(page);
    const cdpManifest = await cdp.send('Page.getAppManifest');
    assert.deepEqual(cdpManifest.errors, []);
    assert.equal(cdpManifest.url, `${origin}/manifest.json`);
    assert.equal(cdpManifest.manifest.startUrl, baseUrl);
    assert.equal(cdpManifest.manifest.scope, baseUrl);

    const manifestRes = await fetch(`${origin}/manifest.json`);
    assert.equal(manifestRes.status, 200);
    const manifestJson = await manifestRes.json();
    assert.equal(manifestJson.start_url, './');
    assert.equal(manifestJson.scope, './');

    const iconUrls = cdpManifest.manifest.icons.map((i) => i.url);
    assert.equal(iconUrls.some((u) => u.includes('/assets/icons/')), false, 'Icons must never resolve under /assets/icons/');
    assert.deepEqual(iconUrls, [
      `${origin}/icons/icon-192.png`,
      `${origin}/icons/icon-512.png`,
      `${origin}/icons/icon-maskable-512.png`
    ]);

    for (const ic of manifestJson.icons) {
      const resolvedIconUrl = new URL(ic.src, `${origin}/manifest.json`).href;
      const r = await fetch(resolvedIconUrl);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type') || '', /^image\/png/i);
      const buf = Buffer.from(await r.arrayBuffer());
      const dims = readPngDimensions(buf);
      const [expW, expH] = ic.sizes.split('x').map(Number);
      assert.equal(dims.width, expW);
      assert.equal(dims.height, expH);
    }

    assert.equal(
      requestedUrls.some((u) => u.includes('/assets/icons/') || u.includes('assets/manifest-')),
      false,
      'Browser must never request /assets/icons/ or assets/manifest-*'
    );

    // Ensure SPA HTML fallback on a fake .png path is NOT stored into SW cache
    await page.evaluate(async () => {
      await fetch('/non-existent-icon.png');
    });
    const poisonedCacheHit = await page.evaluate(async (cacheName) => {
      const c = await caches.open(cacheName);
      const m = await c.match('/non-existent-icon.png');
      return Boolean(m);
    }, activeAppCacheName);
    assert.equal(poisonedCacheHit, false, 'Service Worker must never cache HTML SPA fallback under .png URLs');

    // Verify rendered Settings & About version displays show real resolved version (not 'fejlesztői verzió' or __APP_VERSION__)
    await page.click('[data-nav="settings"]');
    const versionText = (await page.textContent('#app-version-display'))?.trim() || '';
    const aboutVersionText = (await page.textContent('#about-version-display'))?.trim() || '';
    assert.match(versionText, /^1\.0\.0-[0-9a-f]{8}$/);
    assert.equal(aboutVersionText, versionText);
    assert.notEqual(versionText, 'fejlesztői verzió');

    // Reload page and confirm IndexedDB stamp record persisted across SW activation
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('.stamp-card');
    const cardText = await page.textContent('.stamp-card');
    assert.match(cardText || '', /Railway Teszt Bélyeg/);

    await context.close();
  } finally {
    await browser.close();
    server.close();
  }
});
