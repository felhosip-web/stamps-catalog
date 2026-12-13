// @ts-check

export const STAMP_FIELD_LIMITS = Object.freeze({
  megnevezesMin: 2,
  megnevezesMax: 200,
  sorozatNeveMax: 200,
  katalogusszamMax: 100,
  blokkSorszamMax: 100,
  wnsSzamMax: 60,
  colnectSzamMax: 60,
  helyMax: 200,
  megjegyzesMax: 2000,
  dbMin: 1,
  dbMax: 1_000_000,
  ertekMin: 0,
  ertekMax: 1_000_000_000,
  minYear: 1800
});

/**
 * Normalizes whitespace and casing for comparisons.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeMatchText(value) {
  return String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * Normalizes text for accent-insensitive comparisons (e.g. Hungarian diacritics).
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeFoldText(value) {
  return normalizeMatchText(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Normalizes a catalog number by stripping spaces, dashes, dots, and slashes.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeCatalogKey(value) {
  return normalizeFoldText(value).replace(/[^a-z0-9]/g, '');
}

/**
 * Normalizes a souvenir-sheet / block serial number (keeps leading zeros).
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeBlockKey(value) {
  return normalizeFoldText(value).replace(/[\s\-./]+/g, '');
}

/**
 * Extracts and normalizes a Colnect stamp identifier (accepts raw ID/code or full Colnect stamp URL).
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeColnectNumberInput(value) {
  const trimmed = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!trimmed) return '';
  const urlMatch = /^https?:\/\/(?:www\.)?colnect\.com\/(?:[a-z]{2,5}\/)?stamps\/stamp\/(\d+)(?:-[^\s?#]*)?(?:[?#].*)?$/i.exec(
    trimmed
  );
  if (urlMatch) {
    return urlMatch[1];
  }
  return trimmed;
}

/**
 * Normalizes a WNS number string for storage/display.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeWnsNumberInput(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ');
}

/**
 * Normalizes WNS code for comparison (e.g. "HU 001.12" -> "hu00112").
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeWnsKey(value) {
  return normalizeFoldText(value).replace(/[^a-z0-9]/g, '');
}

/**
 * Normalizes Colnect ID/code for comparison.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeColnectKey(value) {
  return normalizeFoldText(normalizeColnectNumberInput(value)).replace(/[^a-z0-9]/g, '');
}

/**
 * Validates and normalizes the year field (`ev`).
 * Accepts empty, a 4-digit year (1800..currentYear+1), or a range YYYY-YYYY / YYYY–YYYY.
 * @param {unknown} rawEv
 * @param {number} [currentYear]
 * @returns {{ valid: boolean, normalized: string, error: string | null }}
 */
export function validateStampYear(rawEv, currentYear = new Date().getFullYear()) {
  const trimmed = String(rawEv ?? '').trim();
  if (!trimmed) {
    return { valid: true, normalized: '', error: null };
  }

  const maxYear = Math.max(STAMP_FIELD_LIMITS.minYear, currentYear + 1);
  const singleMatch = /^(\d{4})$/.exec(trimmed);
  if (singleMatch) {
    const year = Number(singleMatch[1]);
    if (year < STAMP_FIELD_LIMITS.minYear || year > maxYear) {
      return {
        valid: false,
        normalized: trimmed,
        error: `Az évszám ${STAMP_FIELD_LIMITS.minYear} és ${maxYear} között legyen (pl. 1956).`
      };
    }
    return { valid: true, normalized: String(year), error: null };
  }

  const rangeMatch = /^(\d{4})\s*[-–]\s*(\d{4})$/.exec(trimmed);
  if (rangeMatch) {
    const startYear = Number(rangeMatch[1]);
    const endYear = Number(rangeMatch[2]);
    if (
      startYear < STAMP_FIELD_LIMITS.minYear ||
      endYear < STAMP_FIELD_LIMITS.minYear ||
      startYear > maxYear ||
      endYear > maxYear
    ) {
      return {
        valid: false,
        normalized: trimmed,
        error: `Az évszámtartomány ${STAMP_FIELD_LIMITS.minYear} és ${maxYear} között legyen.`
      };
    }
    if (endYear < startYear) {
      return {
        valid: false,
        normalized: trimmed,
        error: 'Az évszámtartomány záró éve nem lehet kisebb a kezdő évnél.'
      };
    }
    return {
      valid: true,
      normalized: startYear === endYear ? String(startYear) : `${startYear}–${endYear}`,
      error: null
    };
  }

  return {
    valid: false,
    normalized: trimmed,
    error: `Adj meg érvényes 4 jegyű évszámot (${STAMP_FIELD_LIMITS.minYear}–${maxYear}), pl. 1956 vagy 1945–1946.`
  };
}

/**
 * Validates stamp form values before persistence or duplicate checks.
 * @param {Record<string, any>} raw
 * @param {{ currentYear?: number, badInputs?: { db?: boolean, becsultErtek?: boolean } }} [options]
 * @returns {{
 *   valid: boolean,
 *   errors: Record<string, string>,
 *   firstErrorField: string | null,
 *   normalized: {
 *     megnevezes: string,
 *     ev: string,
 *     db: number,
 *     sorozatNeve: string,
 *     tipus: string,
 *     allapot: string,
 *     katalogusszam: string,
 *     blokkSorszam: string,
 *     wnsSzam: string,
 *     colnectSzam: string,
 *     hely: string,
 *     becsultErtek: number | null,
 *     megjegyzes: string
 *   }
 * }}
 */
export function validateStampFormInput(raw, options = {}) {
  const currentYear = options.currentYear ?? new Date().getFullYear();
  const badInputs = options.badInputs || {};
  /** @type {Record<string, string>} */
  const errors = {};
  /** @type {string[]} */
  const orderedFields = [
    'megnevezes',
    'ev',
    'db',
    'sorozatNeve',
    'tipus',
    'allapot',
    'katalogusszam',
    'blokkSorszam',
    'wnsSzam',
    'colnectSzam',
    'hely',
    'becsultErtek',
    'megjegyzes'
  ];

  const megnevezes = String(raw?.megnevezes ?? '').trim().replace(/\s+/g, ' ');
  if (!megnevezes) {
    errors.megnevezes = 'A bélyeg megnevezése kötelező.';
  } else if (megnevezes.length < STAMP_FIELD_LIMITS.megnevezesMin) {
    errors.megnevezes = `A megnevezés legalább ${STAMP_FIELD_LIMITS.megnevezesMin} karakter legyen.`;
  } else if (megnevezes.length > STAMP_FIELD_LIMITS.megnevezesMax) {
    errors.megnevezes = `A megnevezés legfeljebb ${STAMP_FIELD_LIMITS.megnevezesMax} karakter lehet.`;
  }

  const evCheck = validateStampYear(raw?.ev, currentYear);
  if (!evCheck.valid && evCheck.error) {
    errors.ev = evCheck.error;
  }

  const rawDb = String(raw?.db ?? '').trim();
  let parsedDb = 1;
  if (badInputs.db) {
    errors.db = 'A darabszám csak egész szám lehet (legalább 1).';
  } else if (!rawDb) {
    errors.db = 'Add meg a darabszámot (legalább 1).';
  } else if (!/^\d+$/.test(rawDb)) {
    errors.db = 'A darabszám pozitív egész szám legyen (tört vagy negatív érték nem adható meg).';
  } else {
    parsedDb = Number(rawDb);
    if (!Number.isSafeInteger(parsedDb) || parsedDb < STAMP_FIELD_LIMITS.dbMin) {
      errors.db = 'A darabszám legalább 1 legyen.';
    } else if (parsedDb > STAMP_FIELD_LIMITS.dbMax) {
      errors.db = 'A darabszám legfeljebb 1 000 000 lehet.';
    }
  }

  const sorozatNeve = String(raw?.sorozatNeve ?? '').trim().replace(/\s+/g, ' ');
  if (sorozatNeve.length > STAMP_FIELD_LIMITS.sorozatNeveMax) {
    errors.sorozatNeve = `A sorozat neve legfeljebb ${STAMP_FIELD_LIMITS.sorozatNeveMax} karakter lehet.`;
  }

  const tipus = String(raw?.tipus ?? '').trim();
  if (!tipus) {
    errors.tipus = 'Válassz egy típust.';
  } else if (tipus.length > 100) {
    errors.tipus = 'A típus neve legfeljebb 100 karakter lehet.';
  }

  const allapot = String(raw?.allapot ?? '').trim();
  if (!allapot) {
    errors.allapot = 'Válassz egy állapotot.';
  } else if (allapot.length > 100) {
    errors.allapot = 'Az állapot neve legfeljebb 100 karakter lehet.';
  }

  const katalogusszam = String(raw?.katalogusszam ?? '').trim().replace(/\s+/g, ' ');
  if (katalogusszam.length > STAMP_FIELD_LIMITS.katalogusszamMax) {
    errors.katalogusszam = `A katalógusszám legfeljebb ${STAMP_FIELD_LIMITS.katalogusszamMax} karakter lehet.`;
  }

  const blokkSorszam = String(raw?.blokkSorszam ?? '').trim().replace(/\s+/g, ' ');
  if (blokkSorszam.length > STAMP_FIELD_LIMITS.blokkSorszamMax) {
    errors.blokkSorszam = `A blokk sorszám legfeljebb ${STAMP_FIELD_LIMITS.blokkSorszamMax} karakter lehet.`;
  }

  const wnsSzam = normalizeWnsNumberInput(raw?.wnsSzam);
  if (wnsSzam.length > STAMP_FIELD_LIMITS.wnsSzamMax) {
    errors.wnsSzam = `A WNS szám legfeljebb ${STAMP_FIELD_LIMITS.wnsSzamMax} karakter lehet.`;
  } else if (wnsSzam && !/^[A-Za-z0-9._/\-\s]+$/.test(wnsSzam)) {
    errors.wnsSzam = 'A WNS szám csak betűt, számot, pontot, kötőjelet és perjelet tartalmazhat (pl. HU001.12).';
  }

  const colnectSzam = normalizeColnectNumberInput(raw?.colnectSzam);
  if (colnectSzam.length > STAMP_FIELD_LIMITS.colnectSzamMax) {
    errors.colnectSzam = `A Colnect szám legfeljebb ${STAMP_FIELD_LIMITS.colnectSzamMax} karakter lehet.`;
  } else if (colnectSzam && !/^[A-Za-z0-9._/\-\s]+$/.test(colnectSzam)) {
    errors.colnectSzam = 'A Colnect szám csak számot, betűt, pontot vagy kötőjelet tartalmazhat (vagy colnect.com linket).';
  }

  const hely = String(raw?.hely ?? '').trim().replace(/\s+/g, ' ');
  if (hely.length > STAMP_FIELD_LIMITS.helyMax) {
    errors.hely = `A tárolási hely legfeljebb ${STAMP_FIELD_LIMITS.helyMax} karakter lehet.`;
  }

  const rawErtek = String(raw?.becsultErtek ?? '').trim();
  /** @type {number | null} */
  let parsedErtek = null;
  if (badInputs.becsultErtek) {
    errors.becsultErtek = 'Érvényes számot adj meg becsült értékként (pl. 2500).';
  } else if (rawErtek !== '') {
    const normalizedNumText = rawErtek.replace(/\s+/g, '').replace(',', '.');
    const numericVal = Number(normalizedNumText);
    if (!Number.isFinite(numericVal)) {
      errors.becsultErtek = 'Érvényes számot adj meg becsült értékként.';
    } else if (numericVal < STAMP_FIELD_LIMITS.ertekMin) {
      errors.becsultErtek = 'A becsült érték nem lehet negatív.';
    } else if (numericVal > STAMP_FIELD_LIMITS.ertekMax) {
      errors.becsultErtek = 'A becsült érték túl nagy (max. 1 000 000 000 Ft).';
    } else {
      parsedErtek = Math.round(numericVal * 100) / 100;
    }
  }

  const megjegyzes = String(raw?.megjegyzes ?? '').trim();
  if (megjegyzes.length > STAMP_FIELD_LIMITS.megjegyzesMax) {
    errors.megjegyzes = `A megjegyzés legfeljebb ${STAMP_FIELD_LIMITS.megjegyzesMax} karakter lehet.`;
  }

  const firstErrorField = orderedFields.find((f) => Boolean(errors[f])) || null;

  return {
    valid: firstErrorField === null,
    errors,
    firstErrorField,
    normalized: {
      megnevezes,
      ev: evCheck.normalized,
      db: parsedDb,
      sorozatNeve,
      tipus,
      allapot,
      katalogusszam,
      blokkSorszam,
      wnsSzam,
      colnectSzam,
      hely,
      becsultErtek: parsedErtek,
      megjegyzes
    }
  };
}

/**
 * Bounded Levenshtein edit distance returning distance or > maxDist if exceeded.
 * @param {string} a
 * @param {string} b
 * @param {number} maxDist
 * @returns {number}
 */
function boundedLevenshtein(a, b, maxDist) {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > maxDist) return maxDist + 1;
  if (lenA === 0) return lenB;
  if (lenB === 0) return lenA;

  let prev = new Uint16Array(lenB + 1);
  let curr = new Uint16Array(lenB + 1);
  for (let j = 0; j <= lenB; j += 1) {
    prev[j] = j;
  }

  for (let i = 1; i <= lenA; i += 1) {
    curr[0] = i;
    let rowMin = curr[0];
    const chA = a.charCodeAt(i - 1);

    for (let j = 1; j <= lenB; j += 1) {
      const cost = chA === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      const val = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }

    if (rowMin > maxDist) {
      return maxDist + 1;
    }

    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[lenB];
}

/**
 * Computes token Jaccard/overlap + normalized edit similarity between two folded names.
 * @param {string} a
 * @param {string} b
 * @returns {number} 0..1
 */
function computeTextSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;

  const maxLen = Math.max(a.length, b.length);
  const minLen = Math.min(a.length, b.length);
  if (minLen < 3) return 0;

  let containmentScore = 0;
  if (minLen >= 5 && (a.includes(b) || b.includes(a))) {
    const ratio = minLen / maxLen;
    if (ratio >= 0.55) {
      containmentScore = 0.72 + ratio * 0.2;
    }
  }

  let tokenScore = 0;
  const tokensA = a.split(' ').filter((t) => t.length >= 2);
  const tokensB = b.split(' ').filter((t) => t.length >= 2);
  if (tokensA.length >= 2 && tokensB.length >= 2) {
    const setB = new Set(tokensB);
    let shared = 0;
    for (const tok of new Set(tokensA)) {
      if (setB.has(tok)) shared += 1;
    }
    const unionSize = new Set([...tokensA, ...tokensB]).size;
    if (unionSize > 0) {
      tokenScore = shared / unionSize;
    }
  }

  let editScore = 0;
  const maxAllowedDist = Math.floor(maxLen * 0.3);
  if (maxAllowedDist >= 1 && Math.abs(a.length - b.length) <= maxAllowedDist) {
    const dist = boundedLevenshtein(a, b, maxAllowedDist);
    if (dist <= maxAllowedDist) {
      editScore = 1 - dist / maxLen;
    }
  }

  return Math.max(containmentScore, tokenScore, editScore);
}

/**
 * Pre-normalizes a candidate stamp once before scanning a collection.
 * @param {Record<string, any>} candidate
 */
export function prepareDuplicateCandidate(candidate) {
  return {
    id: candidate?.id ? String(candidate.id) : '',
    nameStrict: normalizeMatchText(candidate?.megnevezes),
    nameFold: normalizeFoldText(candidate?.megnevezes),
    ev: normalizeMatchText(candidate?.ev),
    seriesFold: normalizeFoldText(candidate?.sorozatNeve),
    typeFold: normalizeFoldText(candidate?.tipus),
    conditionFold: normalizeFoldText(candidate?.allapot),
    catalogKey: normalizeCatalogKey(candidate?.katalogusszam),
    blockKey: normalizeBlockKey(candidate?.blokkSorszam),
    wnsKey: normalizeWnsKey(candidate?.wnsSzam),
    colnectKey: normalizeColnectKey(candidate?.colnectSzam)
  };
}

/**
 * Assesses whether an existing record is an exact duplicate or similar item
 * relative to a candidate stamp.
 * @param {Record<string, any> | ReturnType<typeof prepareDuplicateCandidate>} candidateOrPrepared
 * @param {Record<string, any>} existing
 * @returns {{ matchKind: 'exact' | 'similar', score: number, reasons: string[] } | null}
 */
export function assessStampDuplicate(candidateOrPrepared, existing) {
  if (!existing) return null;

  const cand =
    candidateOrPrepared &&
    typeof candidateOrPrepared === 'object' &&
    'nameFold' in candidateOrPrepared &&
    'catalogKey' in candidateOrPrepared &&
    'wnsKey' in candidateOrPrepared
      ? /** @type {ReturnType<typeof prepareDuplicateCandidate>} */ (candidateOrPrepared)
      : prepareDuplicateCandidate(candidateOrPrepared);

  if (cand.id && existing.id && cand.id === String(existing.id)) {
    return null;
  }

  const exNameFold = normalizeFoldText(existing.megnevezes);
  const exEv = normalizeMatchText(existing.ev);
  const exSeriesFold = normalizeFoldText(existing.sorozatNeve);
  const exTypeFold = normalizeFoldText(existing.tipus);
  const exConditionFold = normalizeFoldText(existing.allapot);
  const exCatalogKey = normalizeCatalogKey(existing.katalogusszam);
  const exBlockKey = normalizeBlockKey(existing.blokkSorszam);
  const exWnsKey = normalizeWnsKey(existing.wnsSzam);
  const exColnectKey = normalizeColnectKey(existing.colnectSzam);

  const exactName = Boolean(cand.nameFold && exNameFold && cand.nameFold === exNameFold);
  const sameEv = Boolean(cand.ev && exEv && cand.ev === exEv);
  const differentEv = Boolean(cand.ev && exEv && cand.ev !== exEv);
  const sameSeries = Boolean(cand.seriesFold && exSeriesFold && cand.seriesFold === exSeriesFold);
  const sameType = Boolean(cand.typeFold && exTypeFold && cand.typeFold === exTypeFold);
  const sameCondition = Boolean(
    cand.conditionFold && exConditionFold && cand.conditionFold === exConditionFold
  );
  const sameCatalog = Boolean(
    cand.catalogKey.length >= 2 && exCatalogKey.length >= 2 && cand.catalogKey === exCatalogKey
  );
  const sameBlock = Boolean(
    cand.blockKey.length >= 2 && exBlockKey.length >= 2 && cand.blockKey === exBlockKey
  );
  const sameWns = Boolean(
    cand.wnsKey.length >= 3 && exWnsKey.length >= 3 && cand.wnsKey === exWnsKey
  );
  const sameColnect = Boolean(
    cand.colnectKey.length >= 2 && exColnectKey.length >= 2 && cand.colnectKey === exColnectKey
  );

  // Fast pre-filter before string edit distance:
  let nameSimilarity = exactName ? 1 : 0;
  if (!exactName && cand.nameFold && exNameFold) {
    const lenDiff = Math.abs(cand.nameFold.length - exNameFold.length);
    const maxLen = Math.max(cand.nameFold.length, exNameFold.length);
    if (lenDiff <= Math.max(8, Math.floor(maxLen * 0.45))) {
      nameSimilarity = computeTextSimilarity(cand.nameFold, exNameFold);
    }
  }

  /** @type {string[]} */
  const reasons = [];
  let score = 0;
  /** @type {'exact' | 'similar' | null} */
  let matchKind = null;

  const sameVariant =
    (!cand.typeFold || !exTypeFold || sameType) &&
    (!cand.conditionFold || !exConditionFold || sameCondition);

  // 1. Exact duplicate rules
  if (sameColnect || sameWns) {
    matchKind = sameVariant ? 'exact' : 'similar';
    score = sameVariant ? (sameColnect && sameWns ? 100 : 98) : 90;
    if (sameColnect) reasons.push('Azonos Colnect szám');
    if (sameWns) reasons.push('Azonos WNS szám');
    if (exactName) reasons.push('Azonos megnevezés');
    if (sameEv) reasons.push('Azonos évjárat');
    if (sameCatalog) reasons.push('Azonos katalógusszám');
    if (cand.conditionFold && exConditionFold && !sameCondition) reasons.push('Eltérő állapot');
    if (cand.typeFold && exTypeFold && !sameType) reasons.push('Eltérő típus');
  } else if (exactName && !differentEv && sameType && sameCondition && (sameEv || (!cand.ev && !exEv))) {
    matchKind = 'exact';
    score = sameCatalog ? 100 : 98;
    reasons.push(sameEv ? 'Azonos megnevezés és évjárat' : 'Azonos megnevezés');
    reasons.push('Azonos típus és állapot');
    if (sameCatalog) reasons.push('Azonos katalógusszám');
    if (sameBlock) reasons.push('Azonos blokk sorszám');
  } else if (sameBlock && (sameEv || exactName || sameSeries || nameSimilarity >= 0.6)) {
    matchKind = 'exact';
    score = 96;
    reasons.push('Azonos blokk sorszám');
    if (exactName) reasons.push('Azonos megnevezés');
    if (sameEv) reasons.push('Azonos évjárat');
  } else if (
    sameCatalog &&
    (sameEv || exactName || nameSimilarity >= 0.65 || (sameType && sameCondition))
  ) {
    matchKind = sameVariant && (exactName || sameEv || sameCondition) ? 'exact' : 'similar';
    score = matchKind === 'exact' ? 94 : 88;
    reasons.push('Azonos katalógusszám');
    if (exactName) reasons.push('Azonos megnevezés');
    else if (nameSimilarity >= 0.65) reasons.push('Hasonló megnevezés');
    if (sameEv) reasons.push('Azonos évjárat');
    if (cand.conditionFold && exConditionFold && !sameCondition) reasons.push('Eltérő állapot');
    if (cand.typeFold && exTypeFold && !sameType) reasons.push('Eltérő típus');
  } else if (exactName && sameEv) {
    matchKind = 'similar';
    score = 86;
    reasons.push('Azonos megnevezés és évjárat');
    if (!sameCondition || !sameType) {
      reasons.push('Eltérő állapot vagy típus');
    }
  } else if (sameCatalog) {
    matchKind = 'similar';
    score = 82;
    reasons.push('Azonos katalógusszám');
  } else if (sameBlock) {
    matchKind = 'similar';
    score = 85;
    reasons.push('Azonos blokk sorszám');
  } else if (exactName) {
    matchKind = 'similar';
    score = differentEv ? 74 : 78;
    reasons.push(differentEv ? 'Azonos megnevezés (eltérő évjárat)' : 'Azonos megnevezés');
    if (sameSeries) reasons.push('Azonos sorozat');
  } else if (nameSimilarity >= 0.78 && (sameEv || sameSeries || nameSimilarity >= 0.83)) {
    matchKind = 'similar';
    score = Math.round(62 + nameSimilarity * 18 + (sameEv ? 6 : 0) + (sameSeries ? 4 : 0));
    reasons.push('Hasonló megnevezés');
    if (sameEv) reasons.push('Azonos évjárat');
    if (sameSeries) reasons.push('Azonos sorozat');
  } else if (sameSeries && sameEv && nameSimilarity >= 0.55) {
    matchKind = 'similar';
    score = 65;
    reasons.push('Azonos sorozat és évjárat');
    reasons.push('Hasonló megnevezés');
  }

  if (!matchKind || score < 60) {
    return null;
  }

  return {
    matchKind,
    score: Math.min(100, score),
    reasons: Array.from(new Set(reasons))
  };
}
