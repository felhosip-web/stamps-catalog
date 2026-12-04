import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as fflate from 'fflate';
import {
  classifyAndValidateImportFiles,
  classifyOutOfZoneDrop,
  hasDraggedDirectory,
  hasDraggedFiles,
  validateImageUploadFile,
  validateImportCsvFile,
  validateImportZipFile
} from '../dnd.js';
import { MAX_CSV_IMPORT_BYTES, ZIP_IMPORT_LIMITS } from '../export.js';

function makeFileLike(bytes, name, type = '') {
  const blob = new Blob([bytes], { type });
  return Object.assign(blob, { name });
}

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x12, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('2E-01: hasDraggedFiles detects file drags only and ignores text/URI drags', () => {
  assert.equal(hasDraggedFiles({ types: ['Files'], files: [] }), true);
  assert.equal(hasDraggedFiles({ types: { contains: (t) => t === 'Files' }, files: [] }), true);
  assert.equal(hasDraggedFiles({ types: ['text/plain'], files: [] }), false);
  assert.equal(hasDraggedFiles({ types: ['text/uri-list', 'text/html'], files: [] }), false);
  assert.equal(hasDraggedFiles(null), false);
});

test('2E-02: hasDraggedDirectory detects dragged directories safely', () => {
  assert.equal(
    hasDraggedDirectory({
      items: [{ webkitGetAsEntry: () => ({ isDirectory: true }) }]
    }),
    true
  );
  assert.equal(
    hasDraggedDirectory({
      items: [{ webkitGetAsEntry: () => ({ isDirectory: false }) }]
    }),
    false
  );
  assert.equal(hasDraggedDirectory({ items: [] }), false);
});

test('2E-03: validateImageUploadFile accepts valid JPEG, PNG, GIF, WebP including empty MIME', async () => {
  assert.deepEqual(await validateImageUploadFile(makeFileLike(JPEG_BYTES, 'stamp.JPG', 'image/jpeg')), {
    mime: 'image/jpeg',
    extension: 'jpg'
  });
  assert.deepEqual(await validateImageUploadFile(makeFileLike(PNG_BYTES, 'stamp.png', 'image/png')), {
    mime: 'image/png',
    extension: 'png'
  });
  assert.deepEqual(await validateImageUploadFile(makeFileLike(GIF_BYTES, 'stamp.gif', 'image/gif')), {
    mime: 'image/gif',
    extension: 'gif'
  });
  assert.deepEqual(await validateImageUploadFile(makeFileLike(WEBP_BYTES, 'camera_photo', '')), {
    mime: 'image/webp',
    extension: 'webp'
  });
  assert.deepEqual(await validateImageUploadFile(makeFileLike(JPEG_BYTES, 'photo.jpeg', 'image/jpg')), {
    mime: 'image/jpeg',
    extension: 'jpg'
  });
});

test('2E-04: validateImageUploadFile rejects spoofed SVG, HTML, MIME mismatch, bad extension, empty, and oversized files', async () => {
  const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  await assert.rejects(
    () => validateImageUploadFile(makeFileLike(svgBytes, 'evil.jpg', 'image/jpeg')),
    /magic byte|nem érvényes kép/i
  );

  await assert.rejects(
    () => validateImageUploadFile(makeFileLike(svgBytes, 'evil.svg', 'image/svg+xml')),
    /JPEG, PNG, GIF vagy WebP/i
  );

  await assert.rejects(
    () => validateImageUploadFile(makeFileLike(JPEG_BYTES, 'mismatch.png', 'image/png')),
    /nem egyezik/i
  );

  await assert.rejects(
    () => validateImageUploadFile(makeFileLike(JPEG_BYTES, 'disguised.csv', 'image/jpeg')),
    /JPEG, PNG, GIF vagy WebP/i
  );

  await assert.rejects(
    () => validateImageUploadFile(makeFileLike(new Uint8Array(0), 'empty.jpg', 'image/jpeg')),
    /üres/i
  );

  await assert.rejects(
    () =>
      validateImageUploadFile({
        name: 'huge.jpg',
        type: 'image/jpeg',
        size: ZIP_IMPORT_LIMITS.MAX_IMAGE_ENTRY_BYTES + 1,
        slice: () => new Blob([JPEG_BYTES]),
        arrayBuffer: async () => JPEG_BYTES.buffer
      }),
    /túl nagy/i
  );
});

test('2E-05: validateImportCsvFile and validateImportZipFile enforce format, headers, and size caps', async () => {
  const validCsv = new TextEncoder().encode('\uFEFFid;megnevezes\r\nB0001;Kossuth\r\n');
  await validateImportCsvFile(makeFileLike(validCsv, 'backup.csv', 'text/csv'));

  await assert.rejects(
    () => validateImportCsvFile(makeFileLike(JPEG_BYTES, 'fake.csv', 'text/csv')),
    /bináris/i
  );

  await assert.rejects(
    () => validateImportCsvFile(makeFileLike(new Uint8Array([0x61, 0x00, 0x62]), 'nul.csv', 'text/csv')),
    /NUL/i
  );

  await assert.rejects(
    () =>
      validateImportCsvFile({
        name: 'giant.csv',
        type: 'text/csv',
        size: MAX_CSV_IMPORT_BYTES + 1,
        slice: () => new Blob([validCsv]),
        arrayBuffer: async () => validCsv.buffer
      }),
    /túl nagy/i
  );

  const validZip = fflate.zipSync({ 'B0001.jpg': JPEG_BYTES });
  await validateImportZipFile(makeFileLike(validZip, 'images.zip', 'application/zip'));

  await assert.rejects(
    () => validateImportZipFile(makeFileLike(new TextEncoder().encode('not a zip'), 'fake.zip', 'application/zip')),
    /hibás ZIP fejléc/i
  );

  await assert.rejects(
    () =>
      validateImportZipFile({
        name: 'huge.zip',
        type: 'application/zip',
        size: ZIP_IMPORT_LIMITS.MAX_COMPRESSED_BYTES + 1,
        slice: () => new Blob([validZip]),
        arrayBuffer: async () => validZip.buffer
      }),
    /túl nagy/i
  );
});

test('2E-06: classifyAndValidateImportFiles handles single, paired CSV+ZIP, and rejects mixed/duplicate drops', async () => {
  const csvFile = makeFileLike(new TextEncoder().encode('id;megnevezes\nB0001;Teszt'), 'stamps.csv', 'text/csv');
  const zipFile = makeFileLike(fflate.zipSync({ 'B0001.jpg': JPEG_BYTES }), 'images.zip', 'application/zip');
  const imgFile = makeFileLike(JPEG_BYTES, 'photo.jpg', 'image/jpeg');

  const pairRes = await classifyAndValidateImportFiles([csvFile, zipFile], 'package');
  assert.equal(pairRes.csvFile, csvFile);
  assert.equal(pairRes.zipFile, zipFile);

  const csvOnly = await classifyAndValidateImportFiles([csvFile], 'csv');
  assert.equal(csvOnly.csvFile, csvFile);
  assert.equal(csvOnly.zipFile, null);

  await assert.rejects(() => classifyAndValidateImportFiles([zipFile], 'csv'), /\.csv/i);
  await assert.rejects(() => classifyAndValidateImportFiles([csvFile], 'zip'), /\.zip/i);
  await assert.rejects(() => classifyAndValidateImportFiles([csvFile, csvFile], 'package'), /legfeljebb egy CSV/i);
  await assert.rejects(() => classifyAndValidateImportFiles([zipFile, zipFile], 'package'), /legfeljebb egy ZIP/i);
  await assert.rejects(() => classifyAndValidateImportFiles([csvFile, imgFile], 'package'), /Csak \.csv adatfájl és \.zip/i);
  await assert.rejects(() => classifyAndValidateImportFiles([csvFile, zipFile, imgFile], 'package'), /legfeljebb egy CSV és egy ZIP/i);
});

test('2E-07: classifyOutOfZoneDrop provides accurate contextual routing hints', () => {
  assert.equal(classifyOutOfZoneDrop([makeFileLike(new Uint8Array([1]), 'backup.csv', 'text/csv')]), 'import');
  assert.equal(classifyOutOfZoneDrop([makeFileLike(new Uint8Array([1]), 'archive.zip', 'application/zip')]), 'import');
  assert.equal(classifyOutOfZoneDrop([makeFileLike(JPEG_BYTES, 'stamp.jpg', 'image/jpeg')]), 'image');
  assert.equal(classifyOutOfZoneDrop([makeFileLike(new Uint8Array([1]), 'notes.txt', 'text/plain')]), 'unknown');
});

test('2E-08: Desktop DnD HTML/CSS/JS preserve CSP and pointer-capability adaptation', async () => {
  const rootDir = process.cwd();
  const [html, css, appSrc] = await Promise.all([
    fs.readFile(path.resolve(rootDir, 'index.html'), 'utf8'),
    fs.readFile(path.resolve(rootDir, 'style.css'), 'utf8'),
    fs.readFile(path.resolve(rootDir, 'app.js'), 'utf8')
  ]);

  assert.equal(/\sstyle\s*=/i.test(html), false, 'index.html must remain free of inline style= attributes');
  assert.equal(/\sstyle\s*=\s*["'`]/i.test(appSrc), false, 'app.js must remain free of inline style= attributes');
  assert.ok(html.includes('data-dropzone="photo-front"'));
  assert.ok(html.includes('data-dropzone="photo-back"'));
  assert.ok(html.includes('data-dropzone="import-package"'));
  assert.ok(html.includes('data-dropzone="import-csv"'));
  assert.ok(html.includes('data-dropzone="import-zip"'));
  assert.match(css, /@media \(hover: hover\) and \(pointer: fine\)[\s\S]*\.desktop-import-drop-banner/);
});

let passed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}:`, err);
    process.exitCode = 1;
  }
}

console.log(`\nSummary: ${passed}/${tests.length} STAMP-UI-001-2E tests passed.`);
