import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {
  buildAtlasDataset,
  computeHeatLevel,
  filterAndGroupAtlasDataset,
  formatYearSpan,
  getDecadeInfo,
  inferStampOrigin,
  parseStampYear
} from '../atlas-grouping.js';
import { createApp } from '../server.ts';

const PLAYWRIGHT_CORE = '/usr/local/share/bun-global/node_modules/playwright-core/index.js';
const CHROMIUM_EXEC =
  '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell';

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

test('ATLAS-01: inferStampOrigin detects country & region from explicit field, notes, WNS code, and keywords', () => {
  const fromExplicit = inferStampOrigin({ orszag: 'Ausztria' });
  assert.equal(fromExplicit.country, 'Ausztria');
  assert.equal(fromExplicit.regionId, 'central-eu');
  assert.equal(fromExplicit.source, 'orszag');

  const fromNotes = inferStampOrigin({
    megnevezes: 'Űrhajózás 2 Ft',
    megjegyzes: 'Ország: Japán\nNévérték: 50 yen'
  });
  assert.equal(fromNotes.country, 'Japán');
  assert.equal(fromNotes.regionId, 'asia');
  assert.equal(fromNotes.source, 'notes');

  const fromWns = inferStampOrigin({
    megnevezes: 'Épület sorozat',
    wnsSzam: 'FR014.12'
  });
  assert.equal(fromWns.country, 'Franciaország');
  assert.equal(fromWns.regionId, 'west-north-eu');
  assert.equal(fromWns.source, 'wns');

  const fromKeyword = inferStampOrigin({
    megnevezes: 'Kossuth Lajos 1 Ft',
    sorozatNeve: 'Magyar arcképcsarnok'
  });
  assert.equal(fromKeyword.country, 'Magyarország');
  assert.equal(fromKeyword.regionId, 'central-eu');
  assert.equal(fromKeyword.source, 'keyword');

  const unknown = inferStampOrigin({ megnevezes: 'Ismeretlen emlékkiadás' });
  assert.equal(unknown.country, 'Ismeretlen ország');
  assert.equal(unknown.regionId, 'unknown');
  assert.equal(unknown.source, 'unknown');
});

test('ATLAS-02: parseStampYear, getDecadeInfo, formatYearSpan, and computeHeatLevel', () => {
  assert.equal(parseStampYear('1952'), 1952);
  assert.equal(parseStampYear('1952-1954'), 1952);
  assert.equal(parseStampYear('ca. 1896'), 1896);
  assert.equal(parseStampYear('nincs adat'), null);

  assert.equal(getDecadeInfo(1871).key, '1840-1899');
  assert.equal(getDecadeInfo(1956).key, '1950s');
  assert.equal(getDecadeInfo(2024).label, '2020–2029');
  assert.equal(getDecadeInfo(null).key, 'undated');

  assert.equal(formatYearSpan(1952, 1952), '1952');
  assert.equal(formatYearSpan(1952, 1988), '1952–1988');
  assert.equal(formatYearSpan(null, null), 'Év nélkül');

  assert.equal(computeHeatLevel(0, 10), 'heat-0');
  assert.equal(computeHeatLevel(1, 10), 'heat-1');
  assert.equal(computeHeatLevel(2, 10), 'heat-2');
  assert.equal(computeHeatLevel(5, 10), 'heat-3');
  assert.equal(computeHeatLevel(9, 10), 'heat-4');
});

test('ATLAS-03: buildAtlasDataset and filterAndGroupAtlasDataset group by regions, countries, and timeline', () => {
  const sample = [
    { id: 'B0001', megnevezes: 'Kossuth 1 Ft', ev: '1952', db: 2, wnsSzam: '', megjegyzes: 'Ország: Magyarország' },
    { id: 'B0002', megnevezes: 'Balaton 60 f', ev: '1964', db: 1, wnsSzam: 'HU002.64', megjegyzes: '' },
    { id: 'B0003', megnevezes: 'Eiffel torony', ev: '1968', db: 3, wnsSzam: 'FR010.68', megjegyzes: '' },
    { id: 'B0004', megnevezes: 'Fuji hegy', ev: '2021', db: 1, wnsSzam: 'JP009.21', megjegyzes: '' }
  ];

  const dataset = buildAtlasDataset(sample);
  assert.equal(dataset.totalRecords, 4);
  assert.equal(dataset.totalPieces, 7);
  assert.equal(dataset.knownRegionsCount, 3);
  assert.equal(dataset.countriesCount, 3);
  assert.equal(dataset.minYear, 1952);
  assert.equal(dataset.maxYear, 2021);

  const byRegions = filterAndGroupAtlasDataset(dataset, { groupBy: 'regions', sortBy: 'count-desc' });
  assert.equal(byRegions.groups.length, 3);
  assert.equal(byRegions.groups[0].title, 'Közép-Európa');
  assert.equal(byRegions.groups[0].records, 2);

  const byCountries = filterAndGroupAtlasDataset(dataset, {
    groupBy: 'countries',
    regionFilter: 'central-eu'
  });
  assert.equal(byCountries.groups.length, 1);
  assert.equal(byCountries.groups[0].title, 'Magyarország');
  assert.equal(byCountries.groups[0].yearSpan, '1952–1964');

  const byTimeline = filterAndGroupAtlasDataset(dataset, {
    groupBy: 'timeline',
    sortBy: 'timeline-asc'
  });
  assert.deepEqual(
    byTimeline.groups.map((g) => g.title),
    ['1950–1959', '1960–1969', '2020–2029']
  );

  const byDecadeAndSearch = filterAndGroupAtlasDataset(dataset, {
    groupBy: 'countries',
    decadeFilter: '1960s',
    search: 'eiffel'
  });
  assert.equal(byDecadeAndSearch.groups.length, 1);
  assert.equal(byDecadeAndSearch.groups[0].title, 'Franciaország');
});

test('ATLAS-04: Playwright E2E verifies Atlas nav next to Settings, interactive map, timeline, drill-down, and 320px/1280px layout', async (t) => {
  if (!fs.existsSync(PLAYWRIGHT_CORE) || !fs.existsSync(CHROMIUM_EXEC)) {
    t.skip('Playwright or Chromium unavailable in this environment.');
    return;
  }

  const pw = await import(PLAYWRIGHT_CORE);
  const chromium = pw.chromium || pw.default.chromium;
  const app = await createApp({
    production: true,
    distDir: path.resolve(process.cwd(), 'dist')
  });
  const { server, baseUrl } = await startTestServer(app);
  let browser = null;

  try {
    browser = await chromium.launch({ executablePath: CHROMIUM_EXEC, headless: true });
    const context = await browser.newContext({ viewport: { width: 320, height: 740 } });
    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // Confirm Atlasz button sits right next to Beállítások in navigation
    const navOrder = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.nav-btn')).map((el) => el.getAttribute('data-nav'))
    );
    assert.deepEqual(navOrder, ['list', 'new', 'summary', 'atlas', 'settings']);

    // Add 2 stamps via UI across different regions and decades
    await page.click('#top-new-btn');
    await page.waitForSelector('#view-form:not([hidden])');
    await page.fill('#field-megnevezes', 'Kossuth 1 Ft');
    await page.fill('#field-ev', '1952');
    await page.fill('#field-megjegyzes', 'Ország: Magyarország');
    await page.click('#form-save-btn');
    await page.waitForSelector('#view-list:not([hidden])');

    await page.click('#top-new-btn');
    await page.waitForSelector('#view-form:not([hidden])');
    await page.fill('#field-megnevezes', 'Fuji 50 yen');
    await page.fill('#field-ev', '2021');
    await page.fill('#field-wnsSzam', 'JP005.21');
    await page.click('#form-save-btn');
    await page.waitForSelector('#view-list:not([hidden])');

    // Open Atlas view
    await page.click('.nav-btn[data-nav="atlas"]');
    await page.waitForSelector('#view-atlas:not([hidden])');
    await page.waitForSelector('.atlas-world-svg');

    // Zero horizontal overflow at 320px
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    assert.equal(mobileOverflow, false, 'Atlas view must not overflow horizontally at 320px');

    // Switch to Countries grouping
    await page.click('#atlas-group-countries-btn');
    const countryTitles = await page.locator('.atlas-card-title').allTextContents();
    assert.deepEqual(countryTitles.sort(), ['Japán', 'Magyarország'].sort());

    // Click Asia on the SVG world map to filter
    await page.click('.atlas-map-region[data-atlas-region="asia"]');
    const filteredCountryTitles = await page.locator('.atlas-card-title').allTextContents();
    assert.deepEqual(filteredCountryTitles, ['Japán']);

    // Drill down into Japán card and open the stamp detail modal
    await page.click('.atlas-group-card');
    await page.waitForSelector('#atlas-drilldown:not([hidden])');
    await page.click('.atlas-stamp-card');
    await page.waitForSelector('#detail-modal:not([hidden])');
    const detailTitle = await page.textContent('#detail-title');
    assert.equal(detailTitle?.trim(), 'Fuji 50 yen');
    await page.click('#detail-close-btn');

    // Reset region filter and switch to Timeline mode
    await page.click('#atlas-reset-region-btn');
    await page.click('#atlas-group-timeline-btn');
    const timelineTitles = await page.locator('.atlas-card-title').allTextContents();
    assert.deepEqual(timelineTitles, ['1950–1959', '2020–2029']);

    // Filter by decade bar button
    await page.click('.atlas-decade-btn[data-atlas-decade-btn="1950s"]');
    const filteredTimelineTitles = await page.locator('.atlas-card-title').allTextContents();
    assert.deepEqual(filteredTimelineTitles, ['1950–1959']);

    // Verify desktop layout at 1280px has zero overflow
    await page.setViewportSize({ width: 1280, height: 800 });
    const desktopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    assert.equal(desktopOverflow, false, 'Atlas view must not overflow horizontally at 1280px');

    await context.close();
  } finally {
    if (browser) await browser.close();
    await stopTestServer(server);
  }
});
