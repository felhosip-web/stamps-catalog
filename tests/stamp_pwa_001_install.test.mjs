import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {
  canUseNativeInstallPrompt,
  computePwaInstallUiState,
  detectInstallPlatform,
  executeInstallTrigger,
  getInstallGuideContent,
  isStandaloneDisplayMode
} from '../pwa-install.js';

const rootDir = process.cwd();
const PLAYWRIGHT_CORE = '/usr/local/share/bun-global/node_modules/playwright-core/index.js';
const CHROMIUM_EXEC =
  '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell';

const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const IOS_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const DESKTOP_UNKNOWN_UA =
  'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0';

function getGuidePlainText(platform) {
  const guide = getInstallGuideContent(platform);
  const stepsText = guide.steps
    .map((parts) => parts.map((p) => (typeof p === 'string' ? p : p.strong)).join(''))
    .join(' ');
  return `${guide.title} ${guide.intro} ${stepsText} ${guide.note}`;
}

test('PWA-01: Android without beforeinstallprompt shows install options and opens Android Chrome guide without calling prompt()', async () => {
  const platform = detectInstallPlatform({ userAgent: ANDROID_UA });
  assert.equal(platform, 'android');

  const ui = computePwaInstallUiState({
    isInstalled: false,
    deferredInstallPrompt: null,
    platform
  });
  assert.equal(ui.showTopInstallBtn, true);
  assert.equal(ui.showSettingsInstallBtn, true);
  assert.equal(ui.showSettingsIosGuideBtn, false);
  assert.equal(ui.showInstalledNote, false);

  const state = {
    isInstalled: false,
    deferredInstallPrompt: null,
    installPlatform: platform
  };
  let openedPlatform = null;
  const toasts = [];
  const res = await executeInstallTrigger({
    state,
    openGuide: (p) => {
      openedPlatform = p;
    },
    updateUI: () => {},
    showToast: (msg) => toasts.push(msg)
  });

  assert.equal(res.action, 'opened-guide');
  assert.equal(openedPlatform, 'android');
  assert.deepEqual(toasts, []);

  const guideText = getGuidePlainText('android');
  assert.match(guideText, /három pont/i);
  assert.match(guideText, /Alkalmazás telepítése/);
  assert.match(guideText, /Hozzáadás a kezdőképernyőhöz/);
  assert.match(guideText, /eltérhet/i);
});

test('PWA-02 & PWA-03: Android with beforeinstallprompt invokes prompt(), and accepted choice transitions to installed state', async () => {
  let promptCalls = 0;
  const mockPrompt = {
    async prompt() {
      promptCalls += 1;
    },
    userChoice: Promise.resolve({ outcome: 'accepted', platform: 'web' })
  };

  const state = {
    isInstalled: false,
    deferredInstallPrompt: mockPrompt,
    installPlatform: /** @type {const} */ ('android')
  };
  let guideOpened = false;
  let uiUpdates = 0;
  const toasts = [];

  const res = await executeInstallTrigger({
    state,
    openGuide: () => {
      guideOpened = true;
    },
    updateUI: () => {
      uiUpdates += 1;
    },
    showToast: (msg) => toasts.push(msg)
  });

  assert.equal(promptCalls, 1);
  assert.equal(guideOpened, false);
  assert.equal(res.action, 'prompt-accepted');
  assert.equal(state.isInstalled, true);
  assert.equal(state.deferredInstallPrompt, null);
  assert.equal(uiUpdates, 1);
  assert.equal(toasts.length, 1);

  const uiAfter = computePwaInstallUiState(state);
  assert.equal(uiAfter.showTopInstallBtn, false);
  assert.equal(uiAfter.showSettingsInstallBtn, false);
  assert.equal(uiAfter.showSettingsIosGuideBtn, false);
  assert.equal(uiAfter.showInstalledNote, true);
});

test('PWA-04: beforeinstallprompt dismissed consumes single-use event, keeps install option available via fallback, and shows no false success', async () => {
  let promptCalls = 0;
  const mockPrompt = {
    async prompt() {
      promptCalls += 1;
    },
    userChoice: Promise.resolve({ outcome: 'dismissed', platform: 'web' })
  };

  const state = {
    isInstalled: false,
    deferredInstallPrompt: mockPrompt,
    installPlatform: /** @type {const} */ ('android')
  };
  const toasts = [];
  let openedGuideCount = 0;

  const res1 = await executeInstallTrigger({
    state,
    openGuide: () => {
      openedGuideCount += 1;
    },
    updateUI: () => {},
    showToast: (msg) => toasts.push(msg)
  });

  assert.equal(promptCalls, 1);
  assert.equal(res1.action, 'prompt-dismissed');
  assert.equal(state.isInstalled, false);
  assert.equal(state.deferredInstallPrompt, null);
  assert.deepEqual(toasts, []);

  const uiAfterDismiss = computePwaInstallUiState({
    isInstalled: state.isInstalled,
    deferredInstallPrompt: state.deferredInstallPrompt,
    platform: state.installPlatform
  });
  assert.equal(uiAfterDismiss.showTopInstallBtn, true);
  assert.equal(uiAfterDismiss.showSettingsInstallBtn, true);
  assert.equal(uiAfterDismiss.showInstalledNote, false);

  // Subsequent click does not call spent .prompt() again; falls back cleanly to guide
  const res2 = await executeInstallTrigger({
    state,
    openGuide: () => {
      openedGuideCount += 1;
    },
    updateUI: () => {},
    showToast: (msg) => toasts.push(msg)
  });
  assert.equal(promptCalls, 1);
  assert.equal(openedGuideCount, 1);
  assert.equal(res2.action, 'opened-guide');
});

test('PWA-05: Already installed PWA (standalone display-mode or iOS navigator.standalone) hides install buttons and shows installed note', () => {
  assert.equal(
    isStandaloneDisplayMode({
      matchMedia: (q) => ({ matches: q === '(display-mode: standalone)' }),
      navigator: {}
    }),
    true
  );
  assert.equal(
    isStandaloneDisplayMode({
      matchMedia: () => ({ matches: false }),
      navigator: { standalone: true }
    }),
    true
  );
  assert.equal(
    isStandaloneDisplayMode({
      matchMedia: () => ({ matches: false }),
      navigator: { standalone: false }
    }),
    false
  );

  for (const platform of /** @type {const} */ (['android', 'ios', 'other'])) {
    const ui = computePwaInstallUiState({
      isInstalled: true,
      deferredInstallPrompt: { prompt: async () => {} },
      platform
    });
    assert.equal(ui.showTopInstallBtn, false);
    assert.equal(ui.showSettingsInstallBtn, false);
    assert.equal(ui.showSettingsIosGuideBtn, false);
    assert.equal(ui.showInstalledNote, true);
  }
});

test('PWA-06: iOS browser keeps iOS Safari install guide button and Safari guide steps', async () => {
  const platform = detectInstallPlatform({ userAgent: IOS_UA });
  assert.equal(platform, 'ios');

  const ui = computePwaInstallUiState({
    isInstalled: false,
    deferredInstallPrompt: null,
    platform
  });
  assert.equal(ui.showTopInstallBtn, true);
  assert.equal(ui.showSettingsInstallBtn, false);
  assert.equal(ui.showSettingsIosGuideBtn, true);
  assert.equal(ui.showInstalledNote, false);

  const guideText = getGuidePlainText('ios');
  assert.match(guideText, /Safari/);
  assert.match(guideText, /Megosztás/);
  assert.match(guideText, /Főképernyőhöz adás/);
});

test('PWA-07: Late-arriving beforeinstallprompt updates UI state and upgrades click behavior to native prompt()', async () => {
  const state = {
    isInstalled: false,
    deferredInstallPrompt: null,
    installPlatform: /** @type {const} */ ('android')
  };

  assert.equal(canUseNativeInstallPrompt(state.deferredInstallPrompt), false);
  const initialUi = computePwaInstallUiState({
    isInstalled: state.isInstalled,
    deferredInstallPrompt: state.deferredInstallPrompt,
    platform: state.installPlatform
  });
  assert.equal(initialUi.mode, 'guide-android');

  let nativePromptCalled = false;
  state.deferredInstallPrompt = {
    async prompt() {
      nativePromptCalled = true;
    },
    userChoice: Promise.resolve({ outcome: 'accepted', platform: 'web' })
  };

  const upgradedUi = computePwaInstallUiState({
    isInstalled: state.isInstalled,
    deferredInstallPrompt: state.deferredInstallPrompt,
    platform: state.installPlatform
  });
  assert.equal(upgradedUi.mode, 'prompt');
  assert.equal(upgradedUi.showTopInstallBtn, true);
  assert.equal(upgradedUi.showSettingsInstallBtn, true);

  const res = await executeInstallTrigger({
    state,
    openGuide: () => {
      throw new Error('Should not open manual guide when deferred prompt arrived');
    },
    updateUI: () => {},
    showToast: () => {}
  });
  assert.equal(nativePromptCalled, true);
  assert.equal(res.action, 'prompt-accepted');
});

test('PWA-08: Unknown / unsupported browser never invokes invalid prompt(), avoids false success, and provides clear fallback info', async () => {
  const platform = detectInstallPlatform({ userAgent: DESKTOP_UNKNOWN_UA });
  assert.equal(platform, 'other');

  const invalidPrompt = { notAPrompt: true };
  assert.equal(canUseNativeInstallPrompt(invalidPrompt), false);

  const state = {
    isInstalled: false,
    deferredInstallPrompt: invalidPrompt,
    installPlatform: platform
  };
  let openedPlatform = null;
  const toasts = [];

  const res = await executeInstallTrigger({
    state,
    openGuide: (p) => {
      openedPlatform = p;
    },
    updateUI: () => {},
    showToast: (msg) => toasts.push(msg)
  });

  assert.equal(res.action, 'opened-guide');
  assert.equal(openedPlatform, 'other');
  assert.deepEqual(toasts, []);

  const guideText = getGuidePlainText('other');
  assert.match(guideText, /Alkalmazás telepítése|Hozzáadás a kezdőképernyőhöz/);
  assert.match(guideText, /nem érhető el automatikus/i);
});

test('PWA-09: Built dist/ preserves ./manifest.json href and serves valid manifest, icons, and SW without 404s', async (t) => {
  const distIndexPath = path.resolve(rootDir, 'dist/index.html');
  if (!fs.existsSync(distIndexPath)) {
    t.skip('dist/ has not been built yet');
    return;
  }

  const distHtml = await fsp.readFile(distIndexPath, 'utf8');
  assert.match(distHtml, /<link\s+rel=["']manifest["']\s+href=["']\.\/manifest\.json["']\s*\/?>/i);
  assert.equal(/assets\/manifest-.*\.json/.test(distHtml), false, 'dist/index.html must not reference hashed manifest inside assets/');

  const manifest = JSON.parse(await fsp.readFile(path.resolve(rootDir, 'dist/manifest.json'), 'utf8'));
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.scope, './');
  assert.equal(manifest.display, 'standalone');
  assert.equal('id' in manifest, false, 'Omitting id lets browser derive id === resolved start_url');
  for (const icon of manifest.icons) {
    const iconFile = path.resolve(rootDir, 'dist', icon.src);
    assert.equal(fs.existsSync(iconFile), true, `Missing icon asset ${icon.src}`);
  }
});

test('PWA-10: End-to-end Chromium browser verification of Android, late prompt, iOS, unknown, standalone, 320px layout, and SW/manifest', async (t) => {
  if (!fs.existsSync(PLAYWRIGHT_CORE) || !fs.existsSync(CHROMIUM_EXEC) || !fs.existsSync(path.resolve(rootDir, 'dist/index.html'))) {
    t.skip('Playwright Chromium or dist/ unavailable in this environment');
    return;
  }

  const pw = await import(PLAYWRIGHT_CORE);
  const chromium = pw.chromium || pw.default.chromium;

  const mimeMap = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/manifest+json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml'
  };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    let pathname = reqUrl.pathname;
    if (pathname.startsWith('/stamps-catalog/')) {
      pathname = pathname.slice('/stamps-catalog'.length);
    }
    if (pathname === '/') pathname = '/index.html';
    const filePath = path.join(rootDir, 'dist', pathname);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const baseUrl = `http://127.0.0.1:${port}/stamps-catalog/`;

  const browser = await chromium.launch({
    executablePath: CHROMIUM_EXEC,
    args: ['--no-sandbox']
  });

  try {
    // 1. Android context without beforeinstallprompt + manifest/SW + late prompt + 320px check
    {
      const context = await browser.newContext({
        userAgent: ANDROID_UA,
        viewport: { width: 320, height: 568 },
        hasTouch: true,
        isMobile: true
      });
      const page = await context.newPage();
      const failedUrls = [];
      page.on('response', (res) => {
        if (res.status() >= 400 && res.url().startsWith('http://127.0.0.1')) {
          failedUrls.push({ url: res.url(), status: res.status() });
        }
      });

      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#top-install-btn:not([hidden])');

      // Wait for SW activated & verify manifest via CDP
      const swState = await page.evaluate(async () => {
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
        return {
          scope: reg.scope,
          state: worker?.state
        };
      });
      assert.equal(swState.scope, baseUrl);
      assert.equal(swState.state, 'activated');

      const cdp = await context.newCDPSession(page);
      const manifestRes = await cdp.send('Page.getAppManifest');
      assert.deepEqual(manifestRes.errors, []);
      assert.equal(manifestRes.manifest.startUrl, baseUrl);
      assert.equal(manifestRes.manifest.scope, baseUrl);
      assert.equal(manifestRes.manifest.id, baseUrl);
      assert.equal(failedUrls.length, 0, `Unexpected 4xx/5xx responses: ${JSON.stringify(failedUrls)}`);

      // 320px horizontal overflow check with #top-install-btn visible
      const noOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth
      );
      assert.equal(noOverflow, true, '320px viewport must not overflow horizontally when #top-install-btn is visible');

      // Check Settings install button visibility when no beforeinstallprompt arrived
      await page.click('[data-nav="settings"]');
      assert.equal(await page.isVisible('#settings-install-btn'), true);
      assert.equal(await page.isVisible('#settings-ios-guide-btn'), false);
      assert.equal(await page.isVisible('#pwa-installed-note'), false);

      // Click Settings install button -> Android guide opens
      await page.click('#settings-install-btn');
      assert.equal(await page.isVisible('#ios-modal'), true);
      const modalTitle = await page.textContent('#ios-title');
      const modalText = await page.textContent('#ios-modal');
      assert.match(modalTitle || '', /Android/i);
      assert.match(modalText || '', /Alkalmazás telepítése/);
      assert.match(modalText || '', /Hozzáadás a kezdőképernyőhöz/);

      // Escape closes modal and restores focus to #settings-install-btn
      await page.keyboard.press('Escape');
      assert.equal(await page.isVisible('#ios-modal'), false);
      assert.equal(
        await page.evaluate(() => document.activeElement?.id),
        'settings-install-btn'
      );

      // Late-arriving beforeinstallprompt: dismissed first, then late accepted
      await page.evaluate(() => {
        window.__promptCalls = 0;
        const ev = new Event('beforeinstallprompt', { cancelable: true });
        ev.prompt = async () => {
          window.__promptCalls += 1;
        };
        ev.userChoice = Promise.resolve({ outcome: 'dismissed', platform: 'web' });
        window.dispatchEvent(ev);
      });
      await page.click('#top-install-btn');
      await page.waitForTimeout(50);
      assert.equal(await page.evaluate(() => window.__promptCalls), 1);
      assert.equal(await page.isVisible('#top-install-btn'), true);
      assert.equal(await page.isVisible('#settings-install-btn'), true);
      assert.equal(await page.isVisible('#pwa-installed-note'), false);

      // Second beforeinstallprompt arrives and user accepts
      await page.evaluate(() => {
        const ev = new Event('beforeinstallprompt', { cancelable: true });
        ev.prompt = async () => {
          window.__promptCalls += 1;
        };
        ev.userChoice = Promise.resolve({ outcome: 'accepted', platform: 'web' });
        window.dispatchEvent(ev);
      });
      await page.click('#settings-install-btn');
      await page.waitForSelector('#pwa-installed-note:not([hidden])');
      assert.equal(await page.evaluate(() => window.__promptCalls), 2);
      assert.equal(await page.isVisible('#top-install-btn'), false);
      assert.equal(await page.isVisible('#settings-install-btn'), false);
      assert.equal(await page.isVisible('#pwa-installed-note'), true);

      await context.close();
    }

    // 2. Standalone display-mode emulation (already installed PWA)
    {
      const context = await browser.newContext({
        userAgent: ANDROID_UA,
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true
      });
      const page = await context.newPage();
      await page.addInitScript(() => {
        const origMatchMedia = window.matchMedia.bind(window);
        window.matchMedia = (q) => {
          if (q === '(display-mode: standalone)') {
            return {
              matches: true,
              media: q,
              onchange: null,
              addEventListener() {},
              removeEventListener() {},
              addListener() {},
              removeListener() {},
              dispatchEvent() {
                return false;
              }
            };
          }
          return origMatchMedia(q);
        };
      });
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.click('[data-nav="settings"]');
      assert.equal(await page.isVisible('#top-install-btn'), false);
      assert.equal(await page.isVisible('#settings-install-btn'), false);
      assert.equal(await page.isVisible('#settings-ios-guide-btn'), false);
      assert.equal(await page.isVisible('#pwa-installed-note'), true);
      await context.close();
    }

    // 3. iOS browser guide preserved
    {
      const context = await browser.newContext({
        userAgent: IOS_UA,
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true
      });
      const page = await context.newPage();
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.click('[data-nav="settings"]');
      assert.equal(await page.isVisible('#top-install-btn'), true);
      assert.equal(await page.isVisible('#settings-ios-guide-btn'), true);
      assert.equal(await page.isVisible('#settings-install-btn'), false);
      await page.click('#settings-ios-guide-btn');
      assert.equal(await page.isVisible('#ios-modal'), true);
      assert.match((await page.textContent('#ios-title')) || '', /iPhone \/ iPad/);
      assert.match((await page.textContent('#ios-modal')) || '', /Safari/);
      await context.close();
    }

    // 4. Unknown / unsupported desktop browser fallback + late prompt
    {
      const context = await browser.newContext({
        userAgent: DESKTOP_UNKNOWN_UA,
        viewport: { width: 1280, height: 800 }
      });
      const page = await context.newPage();
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.click('[data-nav="settings"]');
      assert.equal(await page.isVisible('#top-install-btn'), false);
      assert.equal(await page.isVisible('#settings-install-btn'), true);
      await page.click('#settings-install-btn');
      assert.equal(await page.isVisible('#ios-modal'), true);
      assert.match((await page.textContent('#ios-modal')) || '', /nem érhető el automatikus/i);
      await page.keyboard.press('Escape');

      // When Chromium desktop fires beforeinstallprompt, #top-install-btn appears immediately
      await page.evaluate(() => {
        const ev = new Event('beforeinstallprompt', { cancelable: true });
        ev.prompt = async () => {};
        ev.userChoice = Promise.resolve({ outcome: 'dismissed', platform: 'web' });
        window.dispatchEvent(ev);
      });
      assert.equal(await page.isVisible('#top-install-btn'), true);
      await context.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
});
