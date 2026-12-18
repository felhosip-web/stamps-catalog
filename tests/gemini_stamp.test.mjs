import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {
  MAX_GEMINI_IMAGE_BYTES,
  STAMP_RECOGNITION_MODEL,
  STAMP_RECOGNITION_SCHEMA,
  detectImageMimeFromBytes,
  identifyStampWithGemini,
  mapGeminiError,
  normalizeGeminiStampResult,
  parseValidatedBase64Image,
  sanitizeGeminiErrorMessage
} from '../gemini-stamp.js';
import { createApp } from '../server.ts';

const PLAYWRIGHT_CORE = '/usr/local/share/bun-global/node_modules/playwright-core/index.js';
const CHROMIUM_EXEC =
  '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell';

// Minimal valid 1x1 PNG binary
const VALID_1X1_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const VALID_1X1_PNG_BYTES = Buffer.from(VALID_1X1_PNG_BASE64, 'base64');

// Minimal valid JPEG SOI header + padding bytes
const VALID_JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const VALID_JPEG_BASE64 = VALID_JPEG_BYTES.toString('base64');
const token = 'test-access-token-32-characters-minimum';

function startTestServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function stopTestServer(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

test('GEM-01: magic-byte detection and base64 image validation', () => {
  assert.equal(detectImageMimeFromBytes(new Uint8Array(VALID_1X1_PNG_BYTES)), 'image/png');
  assert.equal(detectImageMimeFromBytes(new Uint8Array(VALID_JPEG_BYTES)), 'image/jpeg');
  assert.equal(detectImageMimeFromBytes(new Uint8Array(Buffer.from('<svg></svg>'))), null);

  const parsedPng = parseValidatedBase64Image({
    dataBase64: `data:image/png;base64,${VALID_1X1_PNG_BASE64}`,
    mimeType: 'image/png'
  });
  assert.equal(parsedPng.mimeType, 'image/png');
  assert.equal(parsedPng.byteLength, VALID_1X1_PNG_BYTES.byteLength);

  const parsedJpeg = parseValidatedBase64Image({
    dataBase64: VALID_JPEG_BASE64,
    mimeType: 'image/jpg'
  });
  assert.equal(parsedJpeg.mimeType, 'image/jpeg');

  assert.throws(
    () =>
      parseValidatedBase64Image({
        dataBase64: Buffer.from('<svg onload="alert(1)"></svg>').toString('base64'),
        mimeType: 'image/png'
      }),
    /nem támogatott képformátum/i
  );

  assert.throws(
    () =>
      parseValidatedBase64Image({
        dataBase64: VALID_1X1_PNG_BASE64,
        mimeType: 'image/jpeg'
      }),
    /MIME-típusa nem egyezik/i
  );

  const oversized = Buffer.alloc(MAX_GEMINI_IMAGE_BYTES + 32, 0x00);
  oversized[0] = 0xff;
  oversized[1] = 0xd8;
  oversized[2] = 0xff;
  assert.throws(
    () =>
      parseValidatedBase64Image({
        dataBase64: oversized.toString('base64'),
        mimeType: 'image/jpeg'
      }),
    /6 MB határt/i
  );
});

test('GEM-02: normalizeGeminiStampResult enforces enums, safe own-keys, and clamping', () => {
  const malicious = JSON.parse(
    '{"__proto__":{"polluted":true},"megnevezes":"  Kossuth Lajos 1 Ft  ","ev":"1952-03-15","tipus":"ismeretlen","allapot":"szuper","bizonyossag":"MAGAS","bizonytalansagok":["  hátoldal nincs ", "", "vízjel nem látható"]}'
  );
  const out = normalizeGeminiStampResult(malicious);
  assert.equal(({}).polluted, undefined);
  assert.equal(out.megnevezes, 'Kossuth Lajos 1 Ft');
  assert.equal(out.ev, '1952');
  assert.equal(out.tipus, 'egyedi');
  assert.equal(out.allapot, '');
  assert.equal(out.bizonyossag, 'magas');
  assert.deepEqual(out.bizonytalansagok, ['hátoldal nincs', 'vízjel nem látható']);
});

test('GEM-03: sanitizeGeminiErrorMessage and mapGeminiError never leak API keys', () => {
  const secretKey = 'AIzaSyTESTSECRETKEY1234567890';
  const msg = sanitizeGeminiErrorMessage(
    new Error(`Request failed with key=${secretKey} and encoded=${encodeURIComponent(secretKey)}`),
    secretKey
  );
  assert.equal(msg.includes(secretKey), false);
  assert.equal(msg.includes('[REDACTED]'), true);

  const authErr = mapGeminiError(Object.assign(new Error(`Invalid key ${secretKey}`), { status: 403 }), secretKey);
  assert.equal(authErr.status, 403);
  assert.equal(authErr.code, 'GEMINI_AUTH_ERROR');
  assert.equal(authErr.message.includes(secretKey), false);

  const quotaErr = mapGeminiError(Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 }), secretKey);
  assert.equal(quotaErr.status, 429);
  assert.equal(quotaErr.code, 'GEMINI_RATE_LIMITED');

  const modelErr = mapGeminiError(Object.assign(new Error('NOT_FOUND'), { status: 404 }), secretKey);
  assert.equal(modelErr.status, 502);
  assert.equal(modelErr.code, 'GEMINI_MODEL_NOT_FOUND');
});

test('GEM-04: identifyStampWithGemini sends Structured Outputs payload and retries transient 500', async () => {
  await assert.rejects(
    () =>
      identifyStampWithGemini({
        frontImage: { dataBase64: VALID_1X1_PNG_BASE64, mimeType: 'image/png' },
        env: {}
      }),
    (err) => err.code === 'GEMINI_NOT_CONFIGURED' && err.status === 503
  );

  let calls = 0;
  let capturedArgs = null;
  let capturedOptions = null;
  const result = await identifyStampWithGemini({
    frontImage: { dataBase64: VALID_1X1_PNG_BASE64, mimeType: 'image/png' },
    backImage: { dataBase64: VALID_JPEG_BASE64, mimeType: 'image/jpeg' },
    hint: '1950-es évek',
    env: { GEMINI_API_KEY: 'AIzaSyFAKEUNITTESTKEY987654' },
    clientFactory: () => ({
      interactions: {
        create: async (args, options) => {
          calls += 1;
          capturedArgs = args;
          capturedOptions = options;
          if (calls === 1) {
            throw Object.assign(new Error('Temporary backend error'), { status: 500 });
          }
          return {
            output_text: JSON.stringify({
              megnevezes: 'Kossuth Lajos 1 Ft',
              orszag: 'Magyarország',
              ev: '1952',
              sorozatNeve: 'Kossuth sorozat',
              nevertEk: '1 Ft',
              tipus: 'egyedi',
              allapot: 'pecsétes',
              katalogusszamJavaslat: 'Mi 1230',
              wnsSzamJavaslat: '',
              szinEsMotivum: 'Kék színű portré, postabélyegzővel.',
              megjegyzes: 'Ép fogazat látszik.',
              bizonyossag: 'magas',
              bizonytalansagok: ['Vízjel nem ellenőrizhető fotóról.']
            })
          };
        }
      }
    })
  });

  assert.equal(calls, 2);
  assert.equal(capturedArgs.model, STAMP_RECOGNITION_MODEL);
  assert.equal(capturedArgs.store, false);
  assert.equal(capturedOptions.timeout_ms, 60_000);
  assert.equal(Object.hasOwn(capturedArgs, 'timeout_ms'), false);
  assert.equal(capturedArgs.response_format.type, 'text');
  assert.equal(capturedArgs.response_format.mime_type, 'application/json');
  assert.deepEqual(capturedArgs.response_format.schema, STAMP_RECOGNITION_SCHEMA);
  assert.equal(capturedArgs.input.length, 3);
  assert.equal(capturedArgs.input[0].type, 'image');
  assert.equal(capturedArgs.input[1].type, 'image');
  assert.equal(capturedArgs.input[2].type, 'text');
  assert.match(capturedArgs.input[2].text, /1950-es évek/);
  assert.equal(result.hasBackImage, true);
  assert.equal(result.result.megnevezes, 'Kossuth Lajos 1 Ft');
  assert.equal(JSON.parse(result.rawJson).orszag, 'Magyarország');
});

test('GEM-05: Express /api/gemini/status and /api/gemini/identify-stamp endpoints enforce safety', async () => {
  // 1. Unconfigured environment
  const unconfApp = await createApp({ env: {}, production: true });
  const unconfSrv = await startTestServer(unconfApp);
  try {
    const statusRes = await fetch(`${unconfSrv.baseUrl}/api/gemini/status`);
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.deepEqual(statusBody, {
      provider: 'gemini',
      configured: false,
      model: STAMP_RECOGNITION_MODEL
    });

    const idRes = await fetch(`${unconfSrv.baseUrl}/api/gemini/identify-stamp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        frontImage: { dataBase64: VALID_1X1_PNG_BASE64, mimeType: 'image/png' }
      })
    });
    assert.equal(idRes.status, 503);
    const idBody = await idRes.json();
    assert.equal(idBody.code, 'GEMINI_ACCESS_NOT_CONFIGURED');
  } finally {
    await stopTestServer(unconfSrv.server);
  }

  // 2. Configured environment with mocked clientFactory
  const secretKey = 'AIzaSySUPERSECRETEXPRESSKEY1111';
  const confApp = await createApp({
    env: { GEMINI_API_KEY: secretKey, BELYEGTAR_ACCESS_TOKEN: token, GEMINI_MIN_INTERVAL_MS: '0' },
    production: true,
    geminiClientFactory: (apiKey) => {
      assert.equal(apiKey, secretKey);
      return {
        interactions: {
          create: async () => ({
            output_text: JSON.stringify({
              megnevezes: 'Szent István 60 fillér',
              orszag: 'Magyarország',
              ev: '1938',
              sorozatNeve: 'Szent István sorozat',
              nevertEk: '60 fillér',
              tipus: 'egyedi',
              allapot: 'pecsétes',
              katalogusszamJavaslat: 'Mi 580',
              wnsSzamJavaslat: '',
              szinEsMotivum: 'Barnás árnyalatú emlékkiadás.',
              megjegyzes: '',
              bizonyossag: 'közepes',
              bizonytalansagok: ['Hátoldal nem látható.']
            })
          })
        }
      };
    }
  });
  const confSrv = await startTestServer(confApp);
  try {
    const statusRes = await fetch(`${confSrv.baseUrl}/api/gemini/status`);
    const statusText = await statusRes.text();
    assert.equal(statusText.includes(secretKey), false);
    assert.deepEqual(JSON.parse(statusText), {
      provider: 'gemini',
      configured: true,
      model: STAMP_RECOGNITION_MODEL
    });

    // Missing application token is rejected before JSON parsing.
    const unauthorizedRes = await fetch(`${confSrv.baseUrl}/api/gemini/identify-stamp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ frontImage: { dataBase64: VALID_1X1_PNG_BASE64, mimeType: 'image/png' } })
    });
    assert.equal(unauthorizedRes.status, 401);
    assert.equal((await unauthorizedRes.json()).code, 'GEMINI_UNAUTHORIZED');

    // Invalid JSON
    const badJsonRes = await fetch(`${confSrv.baseUrl}/api/gemini/identify-stamp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-App-Token': token },
      body: '{invalid'
    });
    assert.equal(badJsonRes.status, 400);

    // Spoofed SVG image
    const badImgRes = await fetch(`${confSrv.baseUrl}/api/gemini/identify-stamp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-App-Token': token },
      body: JSON.stringify({
        frontImage: { dataBase64: Buffer.from('<svg></svg>').toString('base64'), mimeType: 'image/png' }
      })
    });
    assert.equal(badImgRes.status, 400);

    // Valid request
    const okRes = await fetch(`${confSrv.baseUrl}/api/gemini/identify-stamp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-App-Token': token },
      body: JSON.stringify({
        frontImage: { dataBase64: VALID_1X1_PNG_BASE64, mimeType: 'image/png' }
      })
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.ok, true);
    assert.equal(okBody.result.megnevezes, 'Szent István 60 fillér');
    assert.equal(okBody.rawJson.includes('Szent István 60 fillér'), true);
    assert.equal(JSON.stringify(okBody).includes(secretKey), false);
  } finally {
    await stopTestServer(confSrv.server);
  }
});

test('GEM-06: Playwright E2E modal flow, zero API key inputs, JSON viewer, form import, and 320px safety', async (t) => {
  if (!fs.existsSync(PLAYWRIGHT_CORE) || !fs.existsSync(CHROMIUM_EXEC)) {
    t.skip('Playwright or Chromium unavailable in this environment.');
    return;
  }

  const pw = await import(PLAYWRIGHT_CORE);
  const chromium = pw.chromium || pw.default.chromium;
  const app = await createApp({
    env: { GEMINI_API_KEY: 'AIzaSyE2ETESTKEY0000000000', BELYEGTAR_ACCESS_TOKEN: 'e2e-access-token-32-characters-minimum', GEMINI_MIN_INTERVAL_MS: '0' },
    production: true,
    distDir: path.resolve(process.cwd(), 'dist'),
    geminiClientFactory: () => ({
      interactions: {
        create: async () => ({
          output_text: JSON.stringify({
            megnevezes: 'Tesztes Bélyeg 2 Ft',
            orszag: 'Magyarország',
            ev: '1965',
            sorozatNeve: 'Űrkutatás',
            nevertEk: '2 Ft',
            tipus: 'egyedi',
            allapot: 'postatiszta',
            katalogusszamJavaslat: 'Mi 2110',
            wnsSzamJavaslat: '',
            szinEsMotivum: 'Kék-ezüst rakéta motívum.',
            megjegyzes: 'Éles nyomat.',
            bizonyossag: 'magas',
            bizonytalansagok: ['Hátoldal nem látható, a ragasztás nem ellenőrizhető.']
          })
        })
      }
    })
  });
  const { server, baseUrl } = await startTestServer(app);
  let browser = null;

  try {
    browser = await chromium.launch({ executablePath: CHROMIUM_EXEC, headless: true });
    const context = await browser.newContext({ viewport: { width: 320, height: 740 } });
    const page = await context.newPage();
    const tokenPrompts = ['wrong-ő-token', 'e2e-access-token-32-characters-minimum'];
    page.on('dialog', (dialog) => dialog.accept(tokenPrompts.shift() || 'e2e-access-token-32-characters-minimum'));
    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // No horizontal overflow at 320px on main screen with new AI felismerés button
    const headerOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    assert.equal(headerOverflow, false, 'Main screen must not overflow at 320px');

    await page.click('#top-ai-scan-btn');
    await page.waitForSelector('#gemini-identify-modal:not([hidden])');

    // Verify zero API key input fields inside modal
    const secretInputCount = await page.evaluate(() => {
      const modal = document.getElementById('gemini-identify-modal');
      if (!modal) return -1;
      const inputs = Array.from(modal.querySelectorAll('input, textarea'));
      return inputs.filter(
        (el) =>
          el.getAttribute('type') === 'password' ||
          /api|key|kulcs|token|secret/i.test(`${el.id} ${el.getAttribute('name') || ''} ${el.getAttribute('placeholder') || ''}`)
      ).length;
    });
    assert.equal(secretInputCount, 0, 'Modal must contain zero API key input fields');

    await page.waitForFunction(
      () => document.getElementById('gemini-modal-status')?.textContent?.includes('Gemini API kész')
    );

    // Upload valid 1x1 PNG
    await page.setInputFiles('#gemini-front-input', {
      name: 'stamp.png',
      mimeType: 'image/png',
      buffer: VALID_1X1_PNG_BYTES
    });

    await page.waitForSelector('#gemini-front-preview:not([hidden])');
    await page.fill('#gemini-hint-input', 'űr');
    await page.click('#gemini-analyze-btn');
    await page.waitForFunction(
      () => document.getElementById('gemini-modal-status')?.textContent?.includes('A token formátuma hibás')
    );
    // An invalid Unicode header value must not be cached; the next attempt prompts again.
    await page.click('#gemini-analyze-btn');

    await page.waitForSelector('#gemini-result-panel:not([hidden])');
    const resTitle = await page.textContent('#gemini-res-title');
    assert.equal(resTitle?.trim(), 'Tesztes Bélyeg 2 Ft');
    const rawJsonText = await page.textContent('#gemini-raw-json');
    assert.match(rawJsonText || '', /"orszag": "Magyarország"/);

    // Still no horizontal overflow at 320px with result card visible
    const modalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    assert.equal(modalOverflow, false, 'Gemini modal must not overflow at 320px');

    // Apply result to a new stamp form
    await page.click('#gemini-apply-btn');
    await page.waitForSelector('#view-form:not([hidden])');
    assert.equal(await page.inputValue('#field-megnevezes'), 'Tesztes Bélyeg 2 Ft');
    assert.equal(await page.inputValue('#field-ev'), '1965');
    assert.equal(await page.inputValue('#field-sorozatNeve'), 'Űrkutatás');
    assert.equal(await page.inputValue('#field-katalogusszam'), 'Mi 2110');
    const notesVal = await page.inputValue('#field-megjegyzes');
    assert.match(notesVal, /Ország: Magyarország/);
    assert.match(notesVal, /Névérték: 2 Ft/);

    await context.close();
  } finally {
    if (browser) await browser.close();
    await stopTestServer(server);
  }
});


test('GEM-07: Gemini IP throttling enforces a rolling 60-second window', async () => {
  const originalNow = Date.now;
  let now = 100_000;
  Date.now = () => now;
  const app = await createApp({
    env: { GEMINI_API_KEY: 'AIzaSyROLLINGWINDOWTESTKEY000', BELYEGTAR_ACCESS_TOKEN: token, GEMINI_MIN_INTERVAL_MS: '0' },
    production: true,
    geminiClientFactory: () => ({
      interactions: { create: async () => ({ output_text: '{}' }) }
    })
  });
  const { server, baseUrl } = await startTestServer(app);
  try {
    for (const timestamp of [100_000, 120_000, 130_000, 140_000, 150_000, 160_000]) {
      now = timestamp;
      const response = await fetch(`${baseUrl}/api/gemini/identify-stamp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-App-Token': token },
        body: JSON.stringify({ frontImage: { dataBase64: VALID_1X1_PNG_BASE64, mimeType: 'image/png' } })
      });
      assert.equal(response.status, 200, `request at ${timestamp} should be admitted`);
    }
    now = 170_000;
    const limited = await fetch(`${baseUrl}/api/gemini/identify-stamp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-App-Token': token },
      body: JSON.stringify({ frontImage: { dataBase64: VALID_1X1_PNG_BASE64, mimeType: 'image/png' } })
    });
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).code, 'GEMINI_IP_RATE_LIMIT');
  } finally {
    Date.now = originalNow;
    await stopTestServer(server);
  }
});

test('GEM-08: a disconnected client does not release the Gemini slot before provider work settles', async () => {
  let finishFirstProviderCall;
  let signalProviderStarted;
  const providerStarted = new Promise((resolve) => { signalProviderStarted = resolve; });
  let providerCalls = 0;
  const app = await createApp({
    env: { GEMINI_API_KEY: 'AIzaSyDISCONNECTTESTKEY000000', BELYEGTAR_ACCESS_TOKEN: token, GEMINI_MIN_INTERVAL_MS: '0' },
    production: true,
    geminiClientFactory: () => ({
      interactions: {
        create: async () => {
          providerCalls += 1;
          if (providerCalls === 1) {
            signalProviderStarted();
            return new Promise((resolve) => { finishFirstProviderCall = () => resolve({ output_text: '{}' }); });
          }
          return { output_text: '{}' };
        }
      }
    })
  });
  const { server, baseUrl } = await startTestServer(app);
  const payload = JSON.stringify({ frontImage: { dataBase64: VALID_1X1_PNG_BASE64, mimeType: 'image/png' } });
  try {
    const abortedRequest = http.request(new URL('/api/gemini/identify-stamp', baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'X-App-Token': token
      }
    });
    abortedRequest.on('error', () => {});
    abortedRequest.end(payload);
    await providerStarted;
    abortedRequest.destroy();

    const whileBusy = await fetch(`${baseUrl}/api/gemini/identify-stamp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-App-Token': token },
      body: payload
    });
    assert.equal(whileBusy.status, 429);
    assert.equal((await whileBusy.json()).code, 'GEMINI_BUSY');

    finishFirstProviderCall();
    await new Promise((resolve) => setImmediate(resolve));

    const afterSettled = await fetch(`${baseUrl}/api/gemini/identify-stamp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-App-Token': token },
      body: payload
    });
    assert.equal(afterSettled.status, 200);
    assert.equal(providerCalls, 2);
  } finally {
    await stopTestServer(server);
  }
});


test('GEM-09: Gemini provider timeout is bounded and releases the single-flight slot', async () => {
  let providerCalls = 0;
  const app = await createApp({
    env: { GEMINI_API_KEY: 'AIzaSyTIMEOUTTESTKEY000000', BELYEGTAR_ACCESS_TOKEN: token, GEMINI_MIN_INTERVAL_MS: '0' },
    production: true,
    geminiClientFactory: () => ({
      interactions: { create: async (args, options) => {
        providerCalls += 1;
        assert.equal(options.timeout_ms, 60_000);
        assert.equal(Object.hasOwn(args, 'timeout_ms'), false);
        if (providerCalls === 1) throw Object.assign(new Error('provider deadline exceeded'), { name: 'TimeoutError', code: 'ETIMEDOUT' });
        return { output_text: '{}' };
      } }
    })
  });
  const { server, baseUrl } = await startTestServer(app);
  const payload = JSON.stringify({ frontImage: { dataBase64: VALID_1X1_PNG_BASE64, mimeType: 'image/png' } });
  try {
    const timedOut = await fetch(`${baseUrl}/api/gemini/identify-stamp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-App-Token': token }, body: payload
    });
    assert.equal(timedOut.status, 504);
    assert.equal((await timedOut.json()).code, 'GEMINI_PROVIDER_TIMEOUT');
    const recovered = await fetch(`${baseUrl}/api/gemini/identify-stamp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-App-Token': token }, body: payload
    });
    assert.equal(recovered.status, 200);
    assert.equal(providerCalls, 2);
  } finally { await stopTestServer(server); }
});

test('GEM-10: malformed access tokens are rejected before body parsing', async () => {
  const app = await createApp({
    env: { GEMINI_API_KEY: 'AIzaSyTOKENFORMATTESTKEY000', BELYEGTAR_ACCESS_TOKEN: token, GEMINI_MIN_INTERVAL_MS: '0' },
    production: true,
    geminiClientFactory: () => ({ interactions: { create: async () => ({ output_text: '{}' }) } })
  });
  const { server, baseUrl } = await startTestServer(app);
  try {
    for (const invalid of ['short', 'bad token value 12345678901234567890', 'line\\nbreak-123456789012345678901234']) {
      const response = await fetch(`${baseUrl}/api/gemini/identify-stamp`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-App-Token': invalid }, body: '{invalid'
      });
      assert.equal(response.status, 401);
      assert.equal((await response.json()).code, 'GEMINI_UNAUTHORIZED');
    }
    const valid = await fetch(`${baseUrl}/api/gemini/identify-stamp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-App-Token': token },
      body: JSON.stringify({ frontImage: { dataBase64: VALID_1X1_PNG_BASE64, mimeType: 'image/png' } })
    });
    assert.equal(valid.status, 200);
  } finally { await stopTestServer(server); }
});

test('GEM-11: slow incomplete body does not reserve Gemini provider concurrency', async () => {
  let providerCalls = 0;
  const app = await createApp({
    env: { GEMINI_API_KEY: 'AIzaSySLOWBODYTESTKEY000000', BELYEGTAR_ACCESS_TOKEN: token, GEMINI_MIN_INTERVAL_MS: '0' },
    production: true,
    geminiClientFactory: () => ({ interactions: { create: async () => {
      providerCalls += 1; return { output_text: '{}' };
    } } })
  });
  const { server, baseUrl } = await startTestServer(app);
  const payload = JSON.stringify({ frontImage: { dataBase64: VALID_1X1_PNG_BASE64, mimeType: 'image/png' } });
  const slowRequest = http.request(new URL('/api/gemini/identify-stamp', baseUrl), {
    method: 'POST', headers: {
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) + 100, 'X-App-Token': token
    }
  });
  slowRequest.on('error', () => {});
  try {
    slowRequest.write(payload.slice(0, 10));
    const valid = await fetch(`${baseUrl}/api/gemini/identify-stamp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-App-Token': token }, body: payload
    });
    assert.equal(valid.status, 200);
    assert.equal(providerCalls, 1);
  } finally { slowRequest.destroy(); await stopTestServer(server); }
});

test('GEM-12: declared oversized Gemini request is rejected without provider admission', async () => {
  const app = await createApp({
    env: { GEMINI_API_KEY: 'AIzaSyOVERSIZETESTKEY00000', BELYEGTAR_ACCESS_TOKEN: token, GEMINI_MIN_INTERVAL_MS: '0' },
    production: true,
    geminiClientFactory: () => ({ interactions: { create: async () => ({ output_text: '{}' }) } })
  });
  const { server, baseUrl } = await startTestServer(app);
  try {
    const response = await new Promise((resolve, reject) => {
      const request = http.request(new URL('/api/gemini/identify-stamp', baseUrl), {
        method: 'POST', headers: {
          'Content-Type': 'application/json', 'Content-Length': String(12 * 1024 * 1024 + 1), 'X-App-Token': token
        }
      }, (incoming) => {
        let data = ''; incoming.setEncoding('utf8');
        incoming.on('data', (chunk) => { data += chunk; });
        incoming.on('end', () => resolve({ status: incoming.statusCode, body: JSON.parse(data) }));
      });
      request.on('error', reject); request.end(' ');
    });
    assert.equal(response.status, 413);
    assert.equal(response.body.code, 'GEMINI_PAYLOAD_TOO_LARGE');
  } finally { await stopTestServer(server); }
});
