// @ts-check

const POPCOUNT_NIBBLE = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

/**
 * Formats a hex hash concisely for compact UI index badges.
 * @param {string | null | undefined} hex
 * @param {number} [prefixLen]
 * @returns {string}
 */
export function formatShortHash(hex, prefixLen = 10) {
  const clean = String(hex ?? '').trim().toLowerCase();
  if (!clean) return '—';
  if (clean.length <= prefixLen) return clean;
  return `${clean.slice(0, prefixLen)}…`;
}

/**
 * Computes lowercase SHA-256 hex digest of a Blob, ArrayBuffer, or Uint8Array.
 * @param {Blob | ArrayBuffer | Uint8Array | null | undefined} input
 * @returns {Promise<string>}
 */
export async function computeSha256Hex(input) {
  if (!input) return '';
  /** @type {ArrayBuffer} */
  let buffer;
  if (input instanceof ArrayBuffer) {
    buffer = input;
  } else if (ArrayBuffer.isView(input)) {
    const view = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    buffer = view.slice().buffer;
  } else if (typeof input.arrayBuffer === 'function') {
    buffer = await input.arrayBuffer();
  } else {
    return '';
  }

  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== 'function') {
    return '';
  }

  const digest = await subtle.digest('SHA-256', buffer);
  const bytes = new Uint8Array(digest);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Area-averaged grayscale grid sampler (returns rows * cols luminance values 0..255).
 * @param {Uint8ClampedArray | Uint8Array} rgba
 * @param {number} srcW
 * @param {number} srcH
 * @param {number} cols
 * @param {number} rows
 * @returns {Float64Array}
 */
function sampleGrayGrid(rgba, srcW, srcH, cols, rows) {
  const out = new Float64Array(cols * rows);
  for (let gy = 0; gy < rows; gy += 1) {
    const yStart = Math.floor((gy * srcH) / rows);
    const yEnd = Math.max(yStart + 1, Math.floor(((gy + 1) * srcH) / rows));
    for (let gx = 0; gx < cols; gx += 1) {
      const xStart = Math.floor((gx * srcW) / cols);
      const xEnd = Math.max(xStart + 1, Math.floor(((gx + 1) * srcW) / cols));
      let sumLum = 0;
      let count = 0;
      for (let y = yStart; y < yEnd; y += 1) {
        const rowOffset = y * srcW;
        for (let x = xStart; x < xEnd; x += 1) {
          const idx = (rowOffset + x) * 4;
          const lum = 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
          sumLum += lum;
          count += 1;
        }
      }
      out[gy * cols + gx] = count > 0 ? sumLum / count : 0;
    }
  }
  return out;
}

/**
 * Packs a 64-element boolean bit array (MSB first per nibble) into 16 hex chars.
 * @param {number[]} bits
 * @returns {string}
 */
function bits64ToHex(bits) {
  let hex = '';
  for (let i = 0; i < 64; i += 4) {
    const nibble = (bits[i] << 3) | (bits[i + 1] << 2) | (bits[i + 2] << 1) | bits[i + 3];
    hex += nibble.toString(16);
  }
  return hex;
}

/**
 * Computes deterministic perceptual visual hashes (dHash, aHash, colorSig) from RGBA pixels.
 * Pure pixel math — runs cleanly in both Browser Canvas and Node tests.
 * @param {Uint8ClampedArray | Uint8Array} rgba
 * @param {number} width
 * @param {number} height
 * @returns {{ dhash: string, ahash: string, colorSig: string, isFlat: boolean }}
 */
export function computeVisualHashesFromRgba(rgba, width, height) {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));

  // 1. 64-bit dHash from 9x8 area-averaged grayscale grid
  const dGrid = sampleGrayGrid(rgba, w, h, 9, 8);
  /** @type {number[]} */
  const dBits = new Array(64);
  let dPtr = 0;
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      dBits[dPtr] = dGrid[y * 9 + x] > dGrid[y * 9 + x + 1] ? 1 : 0;
      dPtr += 1;
    }
  }

  // 2. 64-bit aHash + luminance stdDev from 8x8 area-averaged grayscale grid
  const aGrid = sampleGrayGrid(rgba, w, h, 8, 8);
  let sumA = 0;
  for (let i = 0; i < 64; i += 1) {
    sumA += aGrid[i];
  }
  const meanA = sumA / 64;
  let sqDiffSum = 0;
  /** @type {number[]} */
  const aBits = new Array(64);
  for (let i = 0; i < 64; i += 1) {
    const diff = aGrid[i] - meanA;
    sqDiffSum += diff * diff;
    aBits[i] = aGrid[i] >= meanA ? 1 : 0;
  }
  const stdDev = Math.sqrt(sqDiffSum / 64);

  // 3. Compact 12-char RGB color signature: global mean RGB + center 50% mean RGB
  let gR = 0;
  let gG = 0;
  let gB = 0;
  let gCount = 0;
  let cR = 0;
  let cG = 0;
  let cB = 0;
  let cCount = 0;

  const cx0 = Math.floor(w * 0.25);
  const cx1 = Math.max(cx0 + 1, Math.ceil(w * 0.75));
  const cy0 = Math.floor(h * 0.25);
  const cy1 = Math.max(cy0 + 1, Math.ceil(h * 0.75));

  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      gR += r;
      gG += g;
      gB += b;
      gCount += 1;

      if (x >= cx0 && x < cx1 && y >= cy0 && y < cy1) {
        cR += r;
        cG += g;
        cB += b;
        cCount += 1;
      }
    }
  }

  /** @param {number} v */
  const toHexByte = (v) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0');

  const colorSig =
    toHexByte(gR / Math.max(1, gCount)) +
    toHexByte(gG / Math.max(1, gCount)) +
    toHexByte(gB / Math.max(1, gCount)) +
    toHexByte(cR / Math.max(1, cCount)) +
    toHexByte(cG / Math.max(1, cCount)) +
    toHexByte(cB / Math.max(1, cCount));

  return {
    dhash: bits64ToHex(dBits),
    ahash: bits64ToHex(aBits),
    colorSig,
    isFlat: stdDev < 2.2
  };
}

/**
 * Computes Hamming distance (0..64) between two 16-char hex hashes.
 * @param {string | null | undefined} hexA
 * @param {string | null | undefined} hexB
 * @returns {number}
 */
export function hammingDistanceHex64(hexA, hexB) {
  const a = String(hexA ?? '').trim().toLowerCase();
  const b = String(hexB ?? '').trim().toLowerCase();
  if (a.length !== 16 || b.length !== 16) return 64;
  let dist = 0;
  for (let i = 0; i < 16; i += 1) {
    const na = parseInt(a[i], 16);
    const nb = parseInt(b[i], 16);
    if (Number.isNaN(na) || Number.isNaN(nb)) return 64;
    dist += POPCOUNT_NIBBLE[na ^ nb];
  }
  return dist;
}

/**
 * Computes average per-channel distance (0..255) between two 12-char RGB color signatures.
 * @param {string | null | undefined} sigA
 * @param {string | null | undefined} sigB
 * @returns {number}
 */
export function colorSignatureDistance(sigA, sigB) {
  const a = String(sigA ?? '').trim().toLowerCase();
  const b = String(sigB ?? '').trim().toLowerCase();
  if (a.length !== 12 || b.length !== 12) return 0;
  let diffSum = 0;
  for (let i = 0; i < 12; i += 2) {
    const va = parseInt(a.slice(i, i + 2), 16);
    const vb = parseInt(b.slice(i, i + 2), 16);
    if (Number.isNaN(va) || Number.isNaN(vb)) return 0;
    diffSum += Math.abs(va - vb);
  }
  return diffSum / 6;
}

/**
 * Decodes an image Blob in the browser using Canvas and computes exact SHA-256 + visual hashes.
 * Falls back gracefully to SHA-256 only if Canvas/decoding is unavailable (e.g. Node unit environment).
 * @param {Blob} blob
 * @param {Blob | null} [rawFile]
 * @returns {Promise<{
 *   sha256: string,
 *   rawSha256: string,
 *   dhash: string,
 *   ahash: string,
 *   colorSig: string,
 *   isFlat: boolean,
 *   width: number,
 *   height: number
 * }>}
 */
export async function computeImageFingerprintsFromBlob(blob, rawFile = null) {
  const sha256 = await computeSha256Hex(blob);
  const rawSha256 = rawFile && rawFile !== blob ? await computeSha256Hex(rawFile) : sha256;

  const emptyVisual = {
    sha256,
    rawSha256,
    dhash: '',
    ahash: '',
    colorSig: '',
    isFlat: false,
    width: 0,
    height: 0
  };

  if (typeof document === 'undefined' || !blob) {
    return emptyVisual;
  }

  let source = null;
  let srcW = 0;
  let srcH = 0;
  let isBitmap = false;

  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob);
      source = bitmap;
      srcW = bitmap.width;
      srcH = bitmap.height;
      isBitmap = true;
    } catch {
      source = null;
    }
  }

  if (!source && typeof Image !== 'undefined' && typeof URL?.createObjectURL === 'function') {
    const objectUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Image decode failed'));
        el.src = objectUrl;
      });
      source = img;
      srcW = img.naturalWidth || img.width || 0;
      srcH = img.naturalHeight || img.height || 0;
    } catch {
      source = null;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  if (!source || srcW <= 0 || srcH <= 0) {
    return emptyVisual;
  }

  try {
    const sampleSize = 32;
    const canvas = document.createElement('canvas');
    canvas.width = sampleSize;
    canvas.height = sampleSize;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { ...emptyVisual, width: srcW, height: srcH };

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, sampleSize, sampleSize);
    ctx.drawImage(source, 0, 0, sampleSize, sampleSize);
    const imageData = ctx.getImageData(0, 0, sampleSize, sampleSize);
    const visual = computeVisualHashesFromRgba(imageData.data, sampleSize, sampleSize);

    return {
      sha256,
      rawSha256,
      dhash: visual.dhash,
      ahash: visual.ahash,
      colorSig: visual.colorSig,
      isFlat: visual.isFlat,
      width: srcW,
      height: srcH
    };
  } catch {
    return { ...emptyVisual, width: srcW, height: srcH };
  } finally {
    if (isBitmap && source && typeof source.close === 'function') {
      source.close();
    }
  }
}

/**
 * Evaluates exact SHA-256 identity and perceptual visual similarity between two image fingerprints.
 * @param {Record<string, any> | null | undefined} candidateFp
 * @param {Record<string, any> | null | undefined} existingFp
 * @returns {{
 *   matchKind: 'exact' | 'similar',
 *   similarity: number,
 *   dDistance: number,
 *   aDistance: number,
 *   reasons: string[]
 * } | null}
 */
export function assessImageSimilarity(candidateFp, existingFp) {
  if (!candidateFp || !existingFp) return null;

  const candSha = String(candidateFp.sha256 || '').trim().toLowerCase();
  const exSha = String(existingFp.sha256 || '').trim().toLowerCase();
  if (candSha && exSha && candSha === exSha) {
    return {
      matchKind: 'exact',
      similarity: 100,
      dDistance: 0,
      aDistance: 0,
      reasons: ['Azonos képfájl (SHA-256 egyezés)']
    };
  }

  const candRawSha = String(candidateFp.rawSha256 || '').trim().toLowerCase();
  const exRawSha = String(existingFp.rawSha256 || '').trim().toLowerCase();
  if (candRawSha && exRawSha && candRawSha === exRawSha) {
    return {
      matchKind: 'exact',
      similarity: 100,
      dDistance: 0,
      aDistance: 0,
      reasons: ['Azonos eredeti fotó (SHA-256 egyezés)']
    };
  }

  const candD = String(candidateFp.dhash || '').trim().toLowerCase();
  const exD = String(existingFp.dhash || '').trim().toLowerCase();
  const candA = String(candidateFp.ahash || '').trim().toLowerCase();
  const exA = String(existingFp.ahash || '').trim().toLowerCase();
  if (candD.length !== 16 || exD.length !== 16 || candA.length !== 16 || exA.length !== 16) {
    return null;
  }

  const colorDiff = colorSignatureDistance(candidateFp.colorSig, existingFp.colorSig);

  // Guard flat/uniform images against matching arbitrary unrelated images
  const candFlat = Boolean(candidateFp.isFlat) || candD === '0000000000000000';
  const exFlat = Boolean(existingFp.isFlat) || exD === '0000000000000000';
  if (candFlat || exFlat) {
    if (candFlat && exFlat && colorDiff <= 10) {
      return {
        matchKind: 'similar',
        similarity: Math.max(85, Math.round(100 - colorDiff)),
        dDistance: 0,
        aDistance: 0,
        reasons: ['Azonos egyszínű képminta']
      };
    }
    return null;
  }

  const dDistance = hammingDistanceHex64(candD, exD);
  const aDistance = hammingDistanceHex64(candA, exA);
  const visualSim = Math.round(((1 - dDistance / 64) * 0.65 + (1 - aDistance / 64) * 0.35) * 100);

  if (dDistance <= 3 && aDistance <= 4 && colorDiff <= 22) {
    return {
      matchKind: 'exact',
      similarity: Math.max(95, Math.min(99, visualSim)),
      dDistance,
      aDistance,
      reasons: ['Vizuálisan gyakorlatilag azonos kép (pHash/dHash)']
    };
  }

  if (((dDistance <= 10 && aDistance <= 11) || (dDistance <= 8 && aDistance <= 14)) && colorDiff <= 38) {
    return {
      matchKind: 'similar',
      similarity: Math.max(70, Math.min(94, visualSim)),
      dDistance,
      aDistance,
      reasons: ['Vizuálisan hasonló bélyegkép (pHash/dHash)']
    };
  }

  return null;
}
