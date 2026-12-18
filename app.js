import {
  DEFAULT_CONDITIONS,
  DEFAULT_TYPES,
  backfillMissingImageHashes,
  countStamps,
  deleteStampWithImages,
  fetchDirectModifiedPage,
  findPotentialDuplicateImages,
  findPotentialDuplicateStamps,
  getCollectionSummary,
  getFilterFacets,
  getImagesForStamp,
  getMeta,
  getSeriesGroupsSummary,
  getSeriesItemsPage,
  getSettings,
  getStampById,
  getStampsByIds,
  getThumbnailBlob,
  openDB,
  previewNextId,
  queryMatchedStampIds,
  requestPersistentStorage,
  saveSettings,
  saveStampWithImages,
  shouldShowBackupReminder,
  updateStoredImageHashes
} from './db.js';
import { exportCollection, importCollection, validateCsvFileSize } from './export.js';
import {
  classifyAndValidateCatalogImportFiles,
  classifyOutOfZoneDrop,
  hasDraggedDirectory,
  hasDraggedFiles,
  validateImageUploadFile,
  validateImportCatalogFile,
  validateImportZipFile
} from './dnd.js';
import {
  assessImageSimilarity,
  computeImageFingerprintsFromBlob,
  formatShortHash
} from './image-similarity.js';
import {
  computePwaInstallUiState,
  detectInstallPlatform,
  executeInstallTrigger,
  getInstallGuideContent,
  isStandaloneDisplayMode
} from './pwa-install.js';
import {
  buildColnectFormPatch,
  buildColnectImageProxyUrl,
  buildColnectItemWebUrl,
  buildWnsItemWebUrl,
  normalizeColnectLang
} from './colnect-client.js';
import {
  normalizeColnectNumberInput,
  validateStampFormInput
} from './stamp-validation.js';
import { APP_VERSION } from './version.js';

const VERSION_PLACEHOLDER = '__' + 'APP_VERSION' + '__';
const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;
const SEARCH_DEBOUNCE_MS = 150;
const SERIES_PAGE_SIZE = 50;
const MAX_STAMP_CACHE = 300;
const MAX_THUMB_CACHE = 80;
const VGRID_OVERSCAN_ROWS = 3;
const DIRECT_FETCH_MIN_CHUNK = 60;

function getDisplayVersion() {
  return !APP_VERSION || APP_VERSION === VERSION_PLACEHOLDER ? 'fejlesztői verzió' : APP_VERSION;
}

const state = {
  activeView: 'list', // 'list' | 'form' | 'summary' | 'settings'
  listMode: 'items', // 'items' | 'series'
  totalCatalogCount: 0,
  facets: {
    types: /** @type {string[]} */ ([]),
    conditions: /** @type {string[]} */ ([]),
    series: /** @type {string[]} */ ([])
  },
  matchedIds: /** @type {string[] | null} */ (null), // null when using direct cursor mode
  matchedTotalCount: 0,
  matchedTotalPieces: /** @type {number | null} */ (null),
  seriesGroups: /** @type {Array<{ key: string, displayName: string, count: number, totalDb: number, yearSpan: string }>} */ ([]),
  seriesLoadedPages: /** @type {Map<string, { total: number, items: Array<Record<string, any>>, loading: boolean }>} */ (new Map()),
  settings: getSettings(),
  storageStatus: { supported: false, persisted: false, usage: 0, quota: 0 },
  search: '',
  filterType: '',
  filterCondition: '',
  filterSeries: '',
  sortBy: 'modositva-desc',
  expandedSeries: new Set(),
  reminderDismissed: false,

  // Form state
  editingId: /** @type {string | null} */ (null),
  editingUuid: /** @type {string | null} */ (null),
  editingCreatedAt: /** @type {string | null} */ (null),
  frontAction: /** @type {'keep' | 'set' | 'delete'} */ ('keep'),
  frontBlob: /** @type {Blob | null} */ (null),
  frontPreviewUrl: /** @type {string | null} */ (null),
  frontHashes: /** @type {Record<string, any> | null} */ (null),
  backAction: /** @type {'keep' | 'set' | 'delete'} */ ('keep'),
  backBlob: /** @type {Blob | null} */ (null),
  backPreviewUrl: /** @type {string | null} */ (null),
  backHashes: /** @type {Record<string, any> | null} */ (null),
  acknowledgedImageMatchKey: { front: '', back: '' },
  imageBackfillPromise: /** @type {Promise<number> | null} */ (null),

  // Detail modal state
  detailStampId: /** @type {string | null} */ (null),
  detailStamp: /** @type {Record<string, any> | null} */ (null),
  detailObjectUrls: /** @type {string[]} */ ([]),

  // PWA install & update state
  deferredInstallPrompt: /** @type {any} */ (null),
  isInstalled: false,
  isIOS: false,
  installPlatform: /** @type {'ios' | 'android' | 'other'} */ ('other'),
  appVersion: getDisplayVersion(),
  swRegistration: /** @type {ServiceWorkerRegistration | null} */ (null),
  waitingWorker: /** @type {ServiceWorker | null} */ (null),
  userRequestedReload: false,
  controllerChangedPendingReload: false,
  refreshing: false,
  formDirty: false,

  // Form & import async/concurrency guards
  photoLoadSeq: { front: 0, back: 0 },
  importCsvFile: /** @type {File | null} */ (null),
  importZipFile: /** @type {File | null} */ (null),
  importInProgress: false,

  // Query concurrency guards
  listQueryToken: 0,
  activeListAbort: /** @type {AbortController | null} */ (null),
  searchDebounceTimer: /** @type {number | null} */ (null),
  summaryAbort: /** @type {AbortController | null} */ (null),

  // Colnect API identification state
  colnectResults: /** @type {Array<Record<string, any>>} */ ([]),
  colnectPage: 1,
  colnectHasMore: false,
  colnectTotal: 0,
  colnectSearchInFlight: false
};

/** @type {HTMLElement | null} */
let activeDropzoneEl = null;

// Bounded LRU Stamp Cache (max 300 records)
/** @type {Map<string, Record<string, any>>} */
const stampCache = new Map();
/** @type {Map<number, string>} */
const directIndexToId = new Map();
/** @type {Set<number>} */
const directIndexInFlight = new Set();
/** @type {Set<string>} */
const compactIdInFlight = new Set();

function getCachedStamp(id) {
  if (!id || !stampCache.has(id)) return null;
  const val = stampCache.get(id);
  stampCache.delete(id);
  stampCache.set(id, val);
  return val;
}

function setCachedStamp(stamp) {
  if (!stamp || !stamp.id) return;
  if (stampCache.has(stamp.id)) {
    stampCache.delete(stamp.id);
  }
  stampCache.set(stamp.id, stamp);
  while (stampCache.size > MAX_STAMP_CACHE) {
    const oldestKey = stampCache.keys().next().value;
    if (oldestKey === undefined) break;
    stampCache.delete(oldestKey);
  }
}

function clearStampCaches() {
  stampCache.clear();
  directIndexToId.clear();
  directIndexInFlight.clear();
  compactIdInFlight.clear();
}

async function getCachedOrFetchStampById(stampId) {
  if (!stampId) return null;
  const cached = getCachedStamp(stampId);
  if (cached) return cached;
  const fresh = await getStampById(stampId);
  if (fresh) setCachedStamp(fresh);
  return fresh;
}

// Bounded LRU Thumbnail ObjectURL Cache (max 80 URLs)
/** @type {Map<string, string | null>} */
const thumbUrlCache = new Map();
/** @type {Map<string, Promise<string | null>>} */
const thumbInFlight = new Map();

// Virtual Grid Runtime State
const vgrid = {
  initialized: false,
  /** @type {HTMLElement | null} */
  hostEl: null,
  /** @type {HTMLElement | null} */
  spacerEl: null,
  /** @type {HTMLElement | null} */
  windowEl: null,
  /** @type {Map<string, HTMLElement>} */
  mountedCards: new Map(),
  /** @type {ResizeObserver | null} */
  resizeObserver: null,
  rafPending: false,
  hydratingRange: false,
  pendingHydrationRange: /** @type {{ startIdx: number, endIdx: number } | null} */ (null),
  geom: {
    cols: 1,
    gap: 10,
    cardH: 108,
    rowPitch: 118
  },
  anchorIndex: 0,
  anchorRemainder: 0,
  focusedIndex: /** @type {number | null} */ (null),
  renderedStartIdx: -1,
  renderedEndIdx: -1
};

/** @type {number | null} */
let toastTimer = null;
/** @type {((confirmed: boolean) => void) | null} */
let confirmResolver = null;
/** @type {((resolution: { action: 'edit-back' | 'save-anyway' | 'increment-existing' | 'open-existing', stamp?: Record<string, any> }) => void) | null} */
let duplicateResolver = null;
/** @type {Array<{ stamp: Record<string, any>, matchKind: 'exact' | 'similar', score: number, reasons: string[] }>} */
let activeDuplicateMatches = [];
/** @type {((resolution: { action: 'discard-image' | 'keep-image' | 'dismiss' | 'increment-existing' | 'open-existing', stamp?: Record<string, any> }) => void) | null} */
let imageDuplicateResolver = null;
/** @type {Array<Record<string, any>>} */
let activeImageDuplicateMatches = [];
/** @type {string[]} */
let activeImageDuplicateUrls = [];

// Modal Focus Trap & Stack
/** @type {Array<{ modalId: string, returnFocusEl: HTMLElement | null, onClose?: () => void }>} */
const modalStack = [];

// DOM helpers
const $ = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatNumber(num) {
  return new Intl.NumberFormat('hu-HU').format(num);
}

function formatCurrency(val) {
  if (val === null || val === undefined || val === '' || Number.isNaN(Number(val))) {
    return '';
  }
  return `${new Intl.NumberFormat('hu-HU').format(Number(val))} Ft`;
}

function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return new Intl.DateTimeFormat('hu-HU', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  }).format(d);
}

function showToast(message) {
  const el = $('toast');
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.hidden = true;
  }, 3200);
}

// Accessible Modal Management (Focus Trap + Escape Stack + Return Focus)
function getModalFocusableElements(modalEl) {
  if (!modalEl) return [];
  const selector =
    'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  return Array.from(modalEl.querySelectorAll(selector)).filter((el) => {
    const htmlEl = /** @type {HTMLElement} */ (el);
    if (htmlEl.closest('[hidden]')) return false;
    const style = window.getComputedStyle(htmlEl);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
}

function openManagedModal(modalId, initialFocusId = null, onClose = undefined) {
  const modalEl = $(modalId);
  if (!modalEl) return;

  const existingIdx = modalStack.findIndex((entry) => entry.modalId === modalId);
  if (existingIdx !== -1) {
    modalStack.splice(existingIdx, 1);
  }

  const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  modalStack.push({
    modalId,
    returnFocusEl: activeEl,
    onClose
  });

  modalEl.hidden = false;

  window.requestAnimationFrame(() => {
    if (modalEl.hidden) return;
    const target = initialFocusId ? $(initialFocusId) : null;
    if (target && !target.hasAttribute('disabled') && !target.closest('[hidden]')) {
      target.focus({ preventScroll: true });
      return;
    }
    const focusables = getModalFocusableElements(modalEl);
    if (focusables.length > 0) {
      focusables[0].focus({ preventScroll: true });
    }
  });
}

function closeManagedModal(modalId, options = {}) {
  const { restoreFocus = true, fallbackFocusEl = null } = options;
  const modalEl = $(modalId);
  const idx = modalStack.findIndex((entry) => entry.modalId === modalId);
  const frame = idx !== -1 ? modalStack.splice(idx, 1)[0] : null;

  if (modalEl) {
    modalEl.hidden = true;
  }

  if (frame?.onClose) {
    frame.onClose();
  }

  if (!restoreFocus) return;

  const candidate = frame?.returnFocusEl || fallbackFocusEl;
  if (candidate && candidate.isConnected && !candidate.closest('[hidden]')) {
    candidate.focus({ preventScroll: true });
    return;
  }

  if (fallbackFocusEl && fallbackFocusEl.isConnected && !fallbackFocusEl.closest('[hidden]')) {
    fallbackFocusEl.focus({ preventScroll: true });
  }
}

function askConfirmation(message, okLabel = 'Törlés', title = 'Megerősítés') {
  return new Promise((resolve) => {
    confirmResolver = resolve;
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    $('confirm-ok-btn').textContent = okLabel;
    openManagedModal('confirm-modal', 'confirm-cancel-btn', () => {
      if (confirmResolver) {
        const fn = confirmResolver;
        confirmResolver = null;
        fn(false);
      }
    });
  });
}

function closeConfirm(result, restoreFocus = true) {
  const fn = confirmResolver;
  confirmResolver = null;
  closeManagedModal('confirm-modal', { restoreFocus });
  if (fn) {
    fn(result);
  }
}

const FORM_VALIDATED_FIELDS = [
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

function setFieldValidationError(fieldName, message) {
  const inputEl = $(`field-${fieldName}`);
  const errEl = $(`error-field-${fieldName}`);
  if (message) {
    inputEl?.classList.add('is-invalid');
    inputEl?.setAttribute('aria-invalid', 'true');
    if (errEl) {
      inputEl?.setAttribute('aria-describedby', `error-field-${fieldName}`);
      errEl.textContent = message;
      errEl.hidden = false;
    }
  } else {
    inputEl?.classList.remove('is-invalid');
    inputEl?.removeAttribute('aria-invalid');
    inputEl?.removeAttribute('aria-describedby');
    if (errEl) {
      errEl.textContent = '';
      errEl.hidden = true;
    }
  }
}

function clearAllFormValidationErrors() {
  for (const fieldName of FORM_VALIDATED_FIELDS) {
    setFieldValidationError(fieldName, null);
  }
}

function applyFormValidationErrors(errors, firstErrorField) {
  for (const fieldName of FORM_VALIDATED_FIELDS) {
    setFieldValidationError(fieldName, errors[fieldName] || null);
  }
  if (firstErrorField) {
    const target = $(`field-${firstErrorField}`);
    target?.focus();
  }
}

function formatStampComparisonMeta(stamp) {
  const parts = [];
  if (stamp.ev) parts.push(String(stamp.ev));
  if (stamp.sorozatNeve) parts.push(`Sorozat: ${stamp.sorozatNeve}`);
  if (stamp.tipus) parts.push(String(stamp.tipus));
  if (stamp.allapot) parts.push(String(stamp.allapot));
  parts.push(`${formatNumber(stamp.db || 1)} db`);
  if (stamp.katalogusszam) parts.push(`Kat.: ${stamp.katalogusszam}`);
  if (stamp.blokkSorszam) parts.push(`Blokk: ${stamp.blokkSorszam}`);
  if (stamp.wnsSzam) parts.push(`WNS: ${stamp.wnsSzam}`);
  if (stamp.colnectSzam) parts.push(`Colnect: #${stamp.colnectSzam}`);
  if (stamp.hely) parts.push(`Hely: ${stamp.hely}`);
  const valLabel = formatCurrency(stamp.becsultErtek);
  if (valLabel) parts.push(valLabel);
  return parts.join(' · ');
}

function buildDuplicateSubtitle(duplicateResult) {
  const { exactCount, similarCount } = duplicateResult;
  if (exactCount > 0 && similarCount > 0) {
    return `${formatNumber(exactCount)} pontos egyezés és ${formatNumber(similarCount)} hasonló tétel már szerepel a katalógusban. Válaszd ki, hogyan szeretnéd folytatni:`;
  }
  if (exactCount > 0) {
    return exactCount === 1
      ? 'A megadott adatok megegyeznek egy már meglévő tétellel. Válaszd ki, hogyan szeretnéd folytatni:'
      : `${formatNumber(exactCount)} pontosan vagy nagyban egyező tétel már szerepel a katalógusban. Válaszd ki, hogyan szeretnéd folytatni:`;
  }
  return similarCount === 1
    ? 'Egy hasonló bélyeg már szerepel a katalógusban. Ellenőrizd mentés előtt, vagy válassz az alábbi lehetőségek közül:'
    : `${formatNumber(similarCount)} hasonló tétel már szerepel a katalógusban. Ellenőrizd mentés előtt, vagy válassz az alábbi lehetőségek közül:`;
}

function askDuplicateResolution(candidate, duplicateResult, { isEditing = false } = {}) {
  return new Promise((resolve) => {
    duplicateResolver = resolve;
    activeDuplicateMatches = duplicateResult.matches || [];

    const badgeEl = $('duplicate-severity-badge');
    const titleEl = $('duplicate-title');
    const subtitleEl = $('duplicate-subtitle');
    const candidateBoxEl = $('duplicate-candidate-box');
    const listEl = $('duplicate-match-list');
    const overflowEl = $('duplicate-overflow-note');
    const saveAnywayBtn = $('duplicate-save-anyway-btn');

    if (badgeEl) {
      badgeEl.textContent = duplicateResult.hasExactMatch
        ? 'Lehetséges duplikátum'
        : 'Hasonló tétel';
      badgeEl.classList.toggle('is-exact', Boolean(duplicateResult.hasExactMatch));
    }

    if (titleEl) {
      titleEl.textContent = duplicateResult.hasExactMatch
        ? 'Ez a bélyeg már szerepelhet a katalógusban'
        : 'Hasonló bélyeg található a gyűjteményben';
    }

    if (subtitleEl) {
      subtitleEl.textContent = buildDuplicateSubtitle(duplicateResult);
    }

    if (candidateBoxEl) {
      const candidateHeading = isEditing ? 'Módosított adatok' : 'Újként megadott adatok';
      candidateBoxEl.innerHTML = `
        <span class="duplicate-section-label">${escapeHtml(candidateHeading)}</span>
        <div class="duplicate-candidate-title">${escapeHtml(candidate.megnevezes)}</div>
        <div class="duplicate-candidate-meta tabular">${escapeHtml(formatStampComparisonMeta(candidate))}</div>
      `;
    }

    if (listEl) {
      listEl.innerHTML = activeDuplicateMatches
        .map((match, index) => {
          const s = match.stamp;
          const isExact = match.matchKind === 'exact';
          const currentDb = Math.max(1, Number(s.db) || 1);
          const addedDb = Math.max(1, Number(candidate.db) || 1);
          const nextDb = Math.min(1_000_000, currentDb + addedDb);
          const incrementBtnHtml = !isEditing
            ? `<button type="button" class="btn btn-secondary" data-dup-action="increment-existing" data-dup-index="${index}">Darabszám növelése (${formatNumber(currentDb)} → ${formatNumber(nextDb)} db)</button>`
            : '';
          const reasonsHtml = (match.reasons || [])
            .map((r) => `<span class="duplicate-reason-tag">${escapeHtml(r)}</span>`)
            .join('');

          return `
            <article class="duplicate-match-card ${isExact ? 'is-exact' : ''}">
              <div class="duplicate-match-top">
                <div class="duplicate-match-id-row">
                  <span class="mono-id">${escapeHtml(s.id)}</span>
                  <span class="duplicate-match-badge ${isExact ? 'is-exact' : ''}">${isExact ? 'Pontos egyezés' : 'Hasonló'}</span>
                </div>
              </div>
              <h3 class="duplicate-match-title">${escapeHtml(s.megnevezes)}</h3>
              <div class="duplicate-match-meta tabular">${escapeHtml(formatStampComparisonMeta(s))}</div>
              ${reasonsHtml ? `<div class="duplicate-match-reasons">${reasonsHtml}</div>` : ''}
              <div class="duplicate-match-actions">
                ${incrementBtnHtml}
                <button type="button" class="btn btn-secondary" data-dup-action="open-existing" data-dup-index="${index}">Meglévő szerkesztése</button>
              </div>
            </article>
          `;
        })
        .join('');
    }

    if (overflowEl) {
      const hiddenCount = Math.max(0, (duplicateResult.totalMatches || 0) - activeDuplicateMatches.length);
      if (hiddenCount > 0) {
        overflowEl.textContent = `További ${formatNumber(hiddenCount)} hasonló tétel is található a gyűjteményben.`;
        overflowEl.hidden = false;
      } else {
        overflowEl.textContent = '';
        overflowEl.hidden = true;
      }
    }

    if (saveAnywayBtn) {
      saveAnywayBtn.textContent = isEditing ? 'Módosítások mentése mégis' : 'Mentés külön tételként';
    }

    openManagedModal('duplicate-modal', 'duplicate-back-btn', () => {
      activeDuplicateMatches = [];
      if (duplicateResolver) {
        const fn = duplicateResolver;
        duplicateResolver = null;
        fn({ action: 'edit-back' });
      }
    });
  });
}

function closeDuplicateModal(resolution = { action: 'edit-back' }, restoreFocus = true) {
  const fn = duplicateResolver;
  duplicateResolver = null;
  activeDuplicateMatches = [];
  closeManagedModal('duplicate-modal', {
    restoreFocus,
    fallbackFocusEl: $('field-megnevezes')
  });
  if (fn) {
    fn(resolution);
  }
}

function extractHashFields(record) {
  if (!record || (!record.sha256 && !record.dhash)) return null;
  return {
    sha256: String(record.sha256 || ''),
    rawSha256: String(record.rawSha256 || record.sha256 || ''),
    dhash: String(record.dhash || ''),
    ahash: String(record.ahash || ''),
    colorSig: String(record.colorSig || ''),
    isFlat: Boolean(record.isFlat),
    width: Number(record.width) || 0,
    height: Number(record.height) || 0
  };
}

function buildHashIndexHtml(hashes) {
  if (!hashes || (!hashes.sha256 && !hashes.dhash)) return '';
  const chips = [];
  if (hashes.sha256) {
    chips.push(
      `<span class="hash-chip" title="SHA-256: ${escapeHtml(hashes.sha256)}"><span class="hash-chip-key">SHA-256</span><span class="hash-chip-val">${escapeHtml(formatShortHash(hashes.sha256, 10))}</span></span>`
    );
  }
  if (hashes.dhash) {
    const titleAttr = `Vizuális (dHash): ${hashes.dhash}${hashes.ahash ? ` · aHash: ${hashes.ahash}` : ''}`;
    chips.push(
      `<span class="hash-chip" title="${escapeHtml(titleAttr)}"><span class="hash-chip-key">Vizuális</span><span class="hash-chip-val">${escapeHtml(hashes.dhash)}</span></span>`
    );
  }
  return chips.join('');
}

function renderHashIndexElement(el, hashes) {
  if (!el) return;
  const html = buildHashIndexHtml(hashes);
  el.innerHTML = html;
  el.hidden = !html;
}

function buildImageAckKey(hashes) {
  if (!hashes) return '';
  return `${hashes.sha256 || ''}|${hashes.rawSha256 || ''}|${hashes.dhash || ''}`;
}

async function ensureImageHashIndexReady() {
  if (!state.imageBackfillPromise) {
    state.imageBackfillPromise = backfillMissingImageHashes(computeImageFingerprintsFromBlob, {
      batchSize: 15
    })
      .catch(() => 0)
      .finally(() => {
        state.imageBackfillPromise = null;
      });
  }
  return state.imageBackfillPromise;
}

async function checkImageDuplicatesForSlot(side, hashes) {
  if (!hashes || (!hashes.sha256 && !hashes.rawSha256 && !hashes.dhash)) {
    return null;
  }

  await ensureImageHashIndexReady();

  /** @type {Array<Record<string, any>>} */
  const matches = [];
  let exactCount = 0;
  let similarCount = 0;

  const otherSide = side === 'front' ? 'back' : 'front';
  const otherHashes = otherSide === 'front' ? state.frontHashes : state.backHashes;
  const otherPreviewUrl = otherSide === 'front' ? state.frontPreviewUrl : state.backPreviewUrl;
  const otherAction = otherSide === 'front' ? state.frontAction : state.backAction;
  if (otherAction !== 'delete' && otherHashes) {
    const selfAssessment = assessImageSimilarity(hashes, otherHashes);
    if (selfAssessment) {
      if (selfAssessment.matchKind === 'exact') exactCount += 1;
      else similarCount += 1;
      matches.push({
        isCurrentFormSlot: true,
        side: otherSide,
        previewUrl: otherPreviewUrl,
        hashes: otherHashes,
        stamp: null,
        blob: null,
        matchKind: selfAssessment.matchKind,
        similarity: selfAssessment.similarity,
        reasons: [
          ...selfAssessment.reasons,
          `Ugyanennek a bélyegnek a ${otherSide === 'front' ? 'előlap' : 'hátoldal'} mezője`
        ]
      });
    }
  }

  const excludeImageId = state.editingUuid ? `${state.editingUuid}_${side}` : null;
  const catalogResult = await findPotentialDuplicateImages(hashes, {
    excludeStampId: state.editingId,
    excludeImageId,
    maxResults: 6
  });

  exactCount += catalogResult.exactCount || 0;
  similarCount += catalogResult.similarCount || 0;
  for (const m of catalogResult.matches || []) {
    matches.push({
      isCurrentFormSlot: false,
      ...m
    });
  }

  if (matches.length === 0) {
    return null;
  }

  return {
    totalMatches: exactCount + similarCount,
    exactCount,
    similarCount,
    hasExactMatch: exactCount > 0,
    matches
  };
}

function cleanupImageDuplicateUrls() {
  for (const url of activeImageDuplicateUrls) {
    URL.revokeObjectURL(url);
  }
  activeImageDuplicateUrls = [];
}

function askImageDuplicateResolution(
  { side, previewUrl, hashes, duplicateResult, isEditing = false, addedDb = 1 }
) {
  return new Promise((resolve) => {
    cleanupImageDuplicateUrls();
    imageDuplicateResolver = resolve;
    activeImageDuplicateMatches = duplicateResult.matches || [];

    const badgeEl = $('image-duplicate-severity-badge');
    const titleEl = $('image-duplicate-title');
    const subtitleEl = $('image-duplicate-subtitle');
    const candidateBoxEl = $('image-duplicate-candidate-box');
    const listEl = $('image-duplicate-match-list');
    const overflowEl = $('image-duplicate-overflow-note');

    const slotLabel = side === 'back' ? 'Hátoldal' : 'Előlap';

    if (badgeEl) {
      badgeEl.textContent = duplicateResult.hasExactMatch
        ? 'Azonos kép található'
        : 'Hasonló kép található';
      badgeEl.classList.toggle('is-exact', Boolean(duplicateResult.hasExactMatch));
    }

    if (titleEl) {
      titleEl.textContent = duplicateResult.hasExactMatch
        ? 'Ez a kép már szerepel a katalógusban'
        : 'Vizuálisan hasonló kép található';
    }

    if (subtitleEl) {
      subtitleEl.textContent = duplicateResult.hasExactMatch
        ? `A feltöltött ${slotLabel.toLowerCase()} kép ujjlenyomata megegyezik egy meglévő képpel. Válaszd ki, mit szeretnél tenni:`
        : `A feltöltött ${slotLabel.toLowerCase()} kép hasonlít egy vagy több már tárolt bélyegképre. Ellenőrizd az alábbi egyezéseket:`;
    }

    if (candidateBoxEl) {
      const candidateHashHtml = buildHashIndexHtml(hashes);
      candidateBoxEl.innerHTML = `
        <span class="duplicate-section-label">Feltöltött kép (${escapeHtml(slotLabel)})</span>
        <div class="image-duplicate-candidate-row">
          <div class="image-duplicate-thumb-wrap">
            ${
              previewUrl
                ? `<img src="${escapeHtml(previewUrl)}" class="image-duplicate-thumb" alt="Feltöltött ${escapeHtml(slotLabel.toLowerCase())} kép" />`
                : '<span class="image-duplicate-thumb-empty">Nincs előnézet</span>'
            }
          </div>
          <div class="image-duplicate-info">
            <div class="duplicate-candidate-meta tabular">
              ${hashes?.width && hashes?.height ? `${hashes.width}×${hashes.height} px` : 'Új feltöltés'}
            </div>
            ${candidateHashHtml ? `<div class="photo-hash-index">${candidateHashHtml}</div>` : ''}
          </div>
        </div>
      `;
    }

    if (listEl) {
      const parsedAddedDb = Math.max(1, Number(addedDb) || 1);
      listEl.innerHTML = activeImageDuplicateMatches
        .map((match, index) => {
          const isExact = match.matchKind === 'exact';
          const sideLabel = match.side === 'back' ? 'Hátoldal' : 'Előlap';
          const similarityPill = `${Math.max(1, Math.min(100, Number(match.similarity) || 0))}% egyezés`;
          const hashHtml = buildHashIndexHtml(match.hashes);
          const reasonsHtml = (match.reasons || [])
            .map((r) => `<span class="duplicate-reason-tag">${escapeHtml(r)}</span>`)
            .join('');

          let thumbUrl = '';
          if (match.isCurrentFormSlot && match.previewUrl) {
            thumbUrl = match.previewUrl;
          } else if (match.blob) {
            thumbUrl = URL.createObjectURL(match.blob);
            activeImageDuplicateUrls.push(thumbUrl);
          }

          if (match.isCurrentFormSlot) {
            return `
              <article class="duplicate-match-card ${isExact ? 'is-exact' : ''}">
                <div class="duplicate-match-top">
                  <div class="duplicate-match-id-row">
                    <span class="mono-id">Jelenlegi űrlap · ${escapeHtml(sideLabel)}</span>
                    <span class="duplicate-match-badge ${isExact ? 'is-exact' : ''}">${isExact ? 'Azonos kép' : 'Hasonló'}</span>
                    <span class="image-duplicate-similarity-pill">${escapeHtml(similarityPill)}</span>
                  </div>
                </div>
                <div class="image-duplicate-match-row">
                  <div class="image-duplicate-thumb-wrap">
                    ${
                      thumbUrl
                        ? `<img src="${escapeHtml(thumbUrl)}" class="image-duplicate-thumb" alt="${escapeHtml(sideLabel)} egyezés" />`
                        : '<span class="image-duplicate-thumb-empty">Nincs kép</span>'
                    }
                  </div>
                  <div class="image-duplicate-info">
                    <h3 class="duplicate-match-title">Ugyanennek a bélyegnek a másik oldala</h3>
                    ${hashHtml ? `<div class="photo-hash-index">${hashHtml}</div>` : ''}
                    ${reasonsHtml ? `<div class="duplicate-match-reasons">${reasonsHtml}</div>` : ''}
                  </div>
                </div>
              </article>
            `;
          }

          const s = match.stamp;
          const displayId = s?.id || match.stampId || 'Ismeretlen';
          const displayTitle = s?.megnevezes || `Bélyeg (${displayId})`;
          const metaLine = s ? formatStampComparisonMeta(s) : '';
          const currentDb = Math.max(1, Number(s?.db) || 1);
          const nextDb = Math.min(1_000_000, currentDb + parsedAddedDb);

          const actionsHtml = s
            ? `
              <div class="duplicate-match-actions">
                ${
                  !isEditing
                    ? `<button type="button" class="btn btn-secondary" data-img-dup-action="increment-existing" data-img-dup-index="${index}">Darabszám növelése (${formatNumber(currentDb)} → ${formatNumber(nextDb)} db)</button>`
                    : ''
                }
                <button type="button" class="btn btn-secondary" data-img-dup-action="open-existing" data-img-dup-index="${index}">Meglévő szerkesztése</button>
              </div>
            `
            : '';

          return `
            <article class="duplicate-match-card ${isExact ? 'is-exact' : ''}">
              <div class="duplicate-match-top">
                <div class="duplicate-match-id-row">
                  <span class="mono-id">${escapeHtml(displayId)} · ${escapeHtml(sideLabel)}</span>
                  <span class="duplicate-match-badge ${isExact ? 'is-exact' : ''}">${isExact ? 'Azonos kép' : 'Hasonló'}</span>
                  <span class="image-duplicate-similarity-pill">${escapeHtml(similarityPill)}</span>
                </div>
              </div>
              <div class="image-duplicate-match-row">
                <div class="image-duplicate-thumb-wrap">
                  ${
                    thumbUrl
                      ? `<img src="${escapeHtml(thumbUrl)}" class="image-duplicate-thumb" alt="${escapeHtml(displayTitle)}" />`
                      : '<span class="image-duplicate-thumb-empty">Nincs kép</span>'
                  }
                </div>
                <div class="image-duplicate-info">
                  <h3 class="duplicate-match-title">${escapeHtml(displayTitle)}</h3>
                  ${metaLine ? `<div class="duplicate-match-meta tabular">${escapeHtml(metaLine)}</div>` : ''}
                  ${hashHtml ? `<div class="photo-hash-index">${hashHtml}</div>` : ''}
                  ${reasonsHtml ? `<div class="duplicate-match-reasons">${reasonsHtml}</div>` : ''}
                </div>
              </div>
              ${actionsHtml}
            </article>
          `;
        })
        .join('');
    }

    if (overflowEl) {
      const hiddenCount = Math.max(
        0,
        (duplicateResult.totalMatches || 0) - activeImageDuplicateMatches.length
      );
      if (hiddenCount > 0) {
        overflowEl.textContent = `További ${formatNumber(hiddenCount)} hasonló kép is található a gyűjteményben.`;
        overflowEl.hidden = false;
      } else {
        overflowEl.textContent = '';
        overflowEl.hidden = true;
      }
    }

    openManagedModal('image-duplicate-modal', 'image-duplicate-discard-btn', () => {
      activeImageDuplicateMatches = [];
      cleanupImageDuplicateUrls();
      if (imageDuplicateResolver) {
        const fn = imageDuplicateResolver;
        imageDuplicateResolver = null;
        fn({ action: 'dismiss' });
      }
    });
  });
}

function closeImageDuplicateModal(resolution = { action: 'dismiss' }, restoreFocus = true) {
  const fn = imageDuplicateResolver;
  imageDuplicateResolver = null;
  activeImageDuplicateMatches = [];
  cleanupImageDuplicateUrls();
  closeManagedModal('image-duplicate-modal', {
    restoreFocus,
    fallbackFocusEl: $('field-megnevezes')
  });
  if (fn) {
    fn(resolution);
  }
}

async function applyExistingStampResolutionFromImageModal(resolution) {
  if (resolution.action === 'open-existing' && resolution.stamp?.id) {
    state.formDirty = false;
    resetFormImagesState();
    clearAllFormValidationErrors();
    await openEditStampForm(resolution.stamp.id);
    showToast(`Megnyitva szerkesztésre: ${resolution.stamp.id}`);
    return true;
  }

  if (resolution.action === 'increment-existing' && resolution.stamp?.id) {
    const dbInput = /** @type {HTMLInputElement | null} */ ($('field-db'));
    const addedDb = Math.max(1, parseInt(dbInput?.value || '1', 10) || 1);
    const latestExisting = (await getStampById(resolution.stamp.id)) || resolution.stamp;
    const currentDb = Math.max(1, Number(latestExisting.db) || 1);
    const nextDb = Math.min(1_000_000, currentDb + addedDb);
    const updated = await saveStampWithImages(
      {
        ...latestExisting,
        db: nextDb
      },
      {
        frontAction: 'keep',
        backAction: 'keep'
      }
    );

    invalidateThumbCache(updated.uuid || updated.id);
    clearStampCaches();
    state.seriesLoadedPages.clear();
    state.formDirty = false;
    resetFormImagesState();
    clearAllFormValidationErrors();
    await refreshFacetsAndCounts();
    setActiveView('list');
    showToast(`Darabszám frissítve: ${updated.id} (${formatNumber(updated.db)} db)`);
    return true;
  }

  return false;
}

function openLightbox(url) {
  const img = /** @type {HTMLImageElement} */ ($('lightbox-img'));
  img.src = url;
  openManagedModal('lightbox-modal', 'lightbox-close-btn', () => {
    img.removeAttribute('src');
  });
}

function closeLightbox() {
  closeManagedModal('lightbox-modal', { restoreFocus: true });
}

function renderInstallGuideModal(platform = state.installPlatform) {
  const content = getInstallGuideContent(platform);
  const titleEl = $('ios-title');
  const introEl = $('install-guide-intro');
  const stepsEl = $('install-guide-steps');
  const noteEl = $('install-guide-note');

  if (titleEl) {
    titleEl.textContent = content.title;
  }
  if (introEl) {
    introEl.textContent = content.intro;
    introEl.hidden = !content.intro;
  }
  if (stepsEl) {
    stepsEl.textContent = '';
    for (const parts of content.steps) {
      const li = document.createElement('li');
      for (const part of parts) {
        if (typeof part === 'string') {
          li.appendChild(document.createTextNode(part));
        } else if (part && typeof part.strong === 'string') {
          const strong = document.createElement('strong');
          strong.textContent = part.strong;
          li.appendChild(strong);
        }
      }
      stepsEl.appendChild(li);
    }
  }
  if (noteEl) {
    noteEl.textContent = content.note;
    noteEl.hidden = !content.note;
  }
}

function openInstallGuideModal(platform = state.installPlatform) {
  renderInstallGuideModal(platform);
  openManagedModal('ios-modal', 'ios-close-btn');
}

function closeInstallGuideModal() {
  closeManagedModal('ios-modal', { restoreFocus: true });
}

// Thumbnail LRU Cache Helpers
function getCurrentlyMountedThumbKeys() {
  const mounted = new Set();
  for (const card of vgrid.mountedCards.values()) {
    const k = card.getAttribute('data-thumb-key');
    if (k) mounted.add(k);
  }
  return mounted;
}

function evictThumbCacheIfNeeded() {
  if (thumbUrlCache.size <= MAX_THUMB_CACHE) return;
  const mountedKeys = getCurrentlyMountedThumbKeys();
  for (const [key, url] of thumbUrlCache.entries()) {
    if (thumbUrlCache.size <= MAX_THUMB_CACHE) break;
    if (mountedKeys.has(key)) continue;
    if (url) URL.revokeObjectURL(url);
    thumbUrlCache.delete(key);
  }
}

function invalidateThumbCache(cacheKey) {
  if (!cacheKey) return;
  const cached = thumbUrlCache.get(cacheKey);
  if (cached) {
    URL.revokeObjectURL(cached);
  }
  thumbUrlCache.delete(cacheKey);
}

function clearAllThumbCache() {
  for (const url of thumbUrlCache.values()) {
    if (url) URL.revokeObjectURL(url);
  }
  thumbUrlCache.clear();
  thumbInFlight.clear();
}

function touchThumbCache(cacheKey, url) {
  if (thumbUrlCache.has(cacheKey)) {
    thumbUrlCache.delete(cacheKey);
  }
  thumbUrlCache.set(cacheKey, url);
  evictThumbCacheIfNeeded();
}

function renderThumbImg(slot, url) {
  if (!slot) return;
  slot.innerHTML = '';
  const img = document.createElement('img');
  img.src = url;
  img.alt = '';
  img.decoding = 'async';
  slot.appendChild(img);
}

function resetThumbPlaceholder(slot) {
  if (!slot) return;
  const existingImg = slot.querySelector('img');
  if (existingImg) {
    existingImg.removeAttribute('src');
  }
  slot.innerHTML =
    '<svg class="stamp-thumb-placeholder" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">' +
    '<rect x="3" y="3" width="18" height="18" rx="2" stroke-dasharray="2 2"/>' +
    '<circle cx="9" cy="9" r="1.5"/>' +
    '<path d="M21 16l-5-5-8 8"/>' +
    '</svg>';
}

async function attachThumbnailToCard(card, stamp) {
  const slot = card.querySelector('.stamp-thumb');
  if (!slot) return;
  const stampUuid = String(stamp.uuid || stamp.id);
  const stampId = String(stamp.id);

  if (thumbUrlCache.has(stampUuid)) {
    const cachedUrl = thumbUrlCache.get(stampUuid) ?? null;
    touchThumbCache(stampUuid, cachedUrl);
    if (cachedUrl && card.isConnected && card.getAttribute('data-open-id') === stampId) {
      renderThumbImg(slot, cachedUrl);
    }
    return;
  }

  let promise = thumbInFlight.get(stampUuid);
  if (!promise) {
    promise = (async () => {
      try {
        const blob = await getThumbnailBlob(stampUuid, stampId);
        if (!blob) {
          touchThumbCache(stampUuid, null);
          return null;
        }
        const url = URL.createObjectURL(blob);
        touchThumbCache(stampUuid, url);
        return url;
      } catch {
        return null;
      } finally {
        thumbInFlight.delete(stampUuid);
      }
    })();
    thumbInFlight.set(stampUuid, promise);
  }

  const resolvedUrl = await promise;
  if (resolvedUrl && card.isConnected && card.getAttribute('data-open-id') === stampId) {
    renderThumbImg(slot, resolvedUrl);
  }
}

/**
 * Resizes an image File on an HTML5 Canvas so its longest side is at most 800 px,
 * encoded as JPEG quality 0.8.
 * @param {File} file
 * @returns {Promise<{ blob: Blob, width: number, height: number }>}
 */
async function resizeImageToJpeg(file, maxLongSide = 800, quality = 0.8) {
  let source = null;
  let origW = 0;
  let origH = 0;
  let isBitmap = false;

  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      source = bitmap;
      origW = bitmap.width;
      origH = bitmap.height;
      isBitmap = true;
    } catch {
      source = null;
    }
  }

  if (!source) {
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('A kép nem olvasható be.'));
        el.src = objectUrl;
      });
      source = img;
      origW = img.naturalWidth || img.width;
      origH = img.naturalHeight || img.height;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  try {
    const longSide = Math.max(origW, origH);
    const scale = longSide > maxLongSide ? maxLongSide / longSide : 1;
    const targetW = Math.max(1, Math.round(origW * scale));
    const targetH = Math.max(1, Math.round(origH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('A böngésző nem támogatja a képátméretezést.');
    }

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(source, 0, 0, targetW, targetH);

    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob(
        (result) => {
          if (result) resolve(result);
          else reject(new Error('Nem sikerült JPEG képpé alakítani a fotót.'));
        },
        'image/jpeg',
        quality
      );
    });

    return { blob, width: targetW, height: targetH };
  } finally {
    if (isBitmap && source && typeof source.close === 'function') {
      source.close();
    }
  }
}

// Navigation & View Switching
function setActiveView(viewName, { focusForm = false } = {}) {
  clearActiveDropzone();
  state.activeView = viewName;

  $('view-list').hidden = viewName !== 'list';
  $('view-form').hidden = viewName !== 'form';
  $('view-summary').hidden = viewName !== 'summary';
  $('view-settings').hidden = viewName !== 'settings';

  const navTab = viewName === 'form' ? 'new' : viewName;
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    const isTarget = btn.getAttribute('data-nav') === navTab;
    btn.classList.toggle('is-active', isTarget);
    if (isTarget) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
  });

  if (viewName === 'list') {
    scheduleListQuery(true);
  } else {
    if (state.activeListAbort) {
      state.activeListAbort.abort();
      state.activeListAbort = null;
    }
    unmountAllVirtualCards();

    if (viewName === 'summary') {
      renderSummaryView();
    } else if (viewName === 'settings') {
      renderSettingsView();
    } else if (viewName === 'form' && focusForm) {
      window.requestAnimationFrame(() => {
        $('field-megnevezes')?.focus();
      });
    }
  }

  window.scrollTo({ top: 0, behavior: 'auto' });
}

function updateBackupReminderBanner() {
  const banner = $('backup-reminder-banner');
  if (!banner) return;
  const shouldShow = !state.reminderDismissed && shouldShowBackupReminder(state.totalCatalogCount);
  if (shouldShow) {
    const days = state.settings.reminderDays ?? 7;
    const desc = $('backup-reminder-desc');
    if (desc) {
      desc.textContent = `Több mint ${days} napja nem készült export a legutóbbi módosítás óta.`;
    }
  }
  banner.hidden = !shouldShow;
}

// Facets & Select Population (IndexedDB key cursors ONLY)
async function refreshFacetsAndCounts() {
  const [count, facets] = await Promise.all([countStamps(), getFilterFacets()]);
  state.totalCatalogCount = count;
  state.facets = facets;
  populateSelectOptions();
  updateBackupReminderBanner();
}

function populateSelectOptions() {
  const allTypes = new Set([...state.settings.types, ...state.facets.types]);
  const allConditions = new Set([...state.settings.conditions, ...state.facets.conditions]);
  const seriesList = state.facets.series || [];

  const typeFilter = /** @type {HTMLSelectElement} */ ($('filter-type'));
  const prevType = state.filterType || typeFilter.value;
  typeFilter.innerHTML = '<option value="">Minden típus</option>';
  for (const t of allTypes) {
    const opt = document.createElement('option');
    opt.value = t;
    opt.textContent = t;
    typeFilter.appendChild(opt);
  }
  if (allTypes.has(prevType)) {
    typeFilter.value = prevType;
  } else {
    typeFilter.value = '';
    state.filterType = '';
  }

  const condFilter = /** @type {HTMLSelectElement} */ ($('filter-condition'));
  const prevCond = state.filterCondition || condFilter.value;
  condFilter.innerHTML = '<option value="">Minden állapot</option>';
  for (const c of allConditions) {
    const opt = document.createElement('option');
    opt.value = c;
    opt.textContent = c;
    condFilter.appendChild(opt);
  }
  if (allConditions.has(prevCond)) {
    condFilter.value = prevCond;
  } else {
    condFilter.value = '';
    state.filterCondition = '';
  }

  const seriesFilter = /** @type {HTMLSelectElement} */ ($('filter-series'));
  const prevSeries = state.filterSeries || seriesFilter.value;
  seriesFilter.innerHTML = '<option value="">Minden sorozat</option>';
  for (const sr of seriesList) {
    const opt = document.createElement('option');
    opt.value = sr;
    opt.textContent = sr;
    seriesFilter.appendChild(opt);
  }
  if (prevSeries && seriesList.includes(prevSeries)) {
    seriesFilter.value = prevSeries;
  } else {
    seriesFilter.value = '';
    state.filterSeries = '';
  }

  const formType = /** @type {HTMLSelectElement} */ ($('field-tipus'));
  const prevFormType = formType.value;
  formType.innerHTML = '';
  for (const t of allTypes) {
    const opt = document.createElement('option');
    opt.value = t;
    opt.textContent = t;
    formType.appendChild(opt);
  }
  if (prevFormType && allTypes.has(prevFormType)) {
    formType.value = prevFormType;
  }

  const formCond = /** @type {HTMLSelectElement} */ ($('field-allapot'));
  const prevFormCond = formCond.value;
  formCond.innerHTML = '';
  for (const c of allConditions) {
    const opt = document.createElement('option');
    opt.value = c;
    opt.textContent = c;
    formCond.appendChild(opt);
  }
  if (prevFormCond && allConditions.has(prevFormCond)) {
    formCond.value = prevFormCond;
  }

  const datalist = $('series-datalist');
  datalist.innerHTML = '';
  for (const sr of seriesList) {
    const opt = document.createElement('option');
    opt.value = sr;
    datalist.appendChild(opt);
  }
}

function isDirectModifiedMode() {
  return (
    !state.search.trim() &&
    !state.filterType &&
    !state.filterCondition &&
    !state.filterSeries &&
    state.sortBy === 'modositva-desc'
  );
}

// Virtual Grid Geometry & Helpers
function readVirtualGeometry() {
  const hostEl = vgrid.hostEl || $('stamp-list-container');
  if (!hostEl) return vgrid.geom;
  const cs = window.getComputedStyle(hostEl);
  const cols = Math.max(1, parseInt(cs.getPropertyValue('--vgrid-cols'), 10) || 1);
  const gap = Math.max(0, parseFloat(cs.getPropertyValue('--vgrid-gap')) || 10);
  const cardH = Math.max(60, parseFloat(cs.getPropertyValue('--vgrid-card-h')) || 108);
  return {
    cols,
    gap,
    cardH,
    rowPitch: cardH + gap
  };
}

function getStickyHeaderOffset() {
  const topBar = document.querySelector('.top-bar');
  return topBar ? topBar.getBoundingClientRect().height + 8 : 56;
}

function ensureVirtualGridHost() {
  const host = $('stamp-list-container');
  if (!host) return null;
  if (!vgrid.initialized) {
    host.innerHTML = '';
    const spacer = document.createElement('div');
    spacer.className = 'virtual-grid-spacer';
    const win = document.createElement('div');
    win.className = 'virtual-grid-window';
    spacer.appendChild(win);
    host.appendChild(spacer);

    vgrid.hostEl = host;
    vgrid.spacerEl = spacer;
    vgrid.windowEl = win;
    vgrid.geom = readVirtualGeometry();
    vgrid.initialized = true;

    window.addEventListener('scroll', onWindowScrollForVirtualGrid, { passive: true });
    window.addEventListener('resize', onViewportOrHostResize, { passive: true });

    if (typeof ResizeObserver === 'function') {
      vgrid.resizeObserver = new ResizeObserver(() => {
        onViewportOrHostResize();
      });
      vgrid.resizeObserver.observe(host);
    }

    host.addEventListener('focusin', (e) => {
      const card = /** @type {HTMLElement | null} */ (e.target)?.closest?.('.stamp-card[data-v-idx]');
      if (card) {
        const idx = parseInt(card.getAttribute('data-v-idx') || '-1', 10);
        if (!Number.isNaN(idx) && idx >= 0) {
          vgrid.focusedIndex = idx;
        }
      }
    });

    host.addEventListener('keydown', handleVirtualGridKeydown);
  }
  return vgrid;
}

function onWindowScrollForVirtualGrid() {
  if (state.activeView !== 'list' || state.listMode !== 'items' || !vgrid.hostEl || vgrid.hostEl.hidden) {
    return;
  }
  if (vgrid.rafPending) return;
  vgrid.rafPending = true;
  window.requestAnimationFrame(() => {
    vgrid.rafPending = false;
    if (state.activeView !== 'list' || state.listMode !== 'items' || !vgrid.hostEl || vgrid.hostEl.hidden) {
      return;
    }
    updateScrollAnchor();
    renderVirtualWindow();
  });
}

function updateScrollAnchor() {
  if (!vgrid.hostEl || state.matchedTotalCount <= 0) {
    vgrid.anchorIndex = 0;
    vgrid.anchorRemainder = 0;
    return;
  }
  const rect = vgrid.hostEl.getBoundingClientRect();
  const topOffset = getStickyHeaderOffset();
  const viewportTopInHost = Math.max(0, topOffset - rect.top);
  const anchorRow = Math.max(0, Math.floor(viewportTopInHost / vgrid.geom.rowPitch));
  vgrid.anchorRemainder = Math.max(0, viewportTopInHost - anchorRow * vgrid.geom.rowPitch);
  vgrid.anchorIndex = Math.min(state.matchedTotalCount - 1, anchorRow * vgrid.geom.cols);
}

function onViewportOrHostResize() {
  if (state.activeView !== 'list' || state.listMode !== 'items' || !vgrid.hostEl || vgrid.hostEl.hidden) {
    return;
  }

  const prevGeom = vgrid.geom;
  const nextGeom = readVirtualGeometry();
  const layoutChanged =
    nextGeom.cols !== prevGeom.cols ||
    Math.abs(nextGeom.cardH - prevGeom.cardH) > 0.5 ||
    Math.abs(nextGeom.gap - prevGeom.gap) > 0.5;

  if (layoutChanged) {
    vgrid.geom = nextGeom;
    updateVirtualSpacerHeight();

    if (window.scrollY > 40 && vgrid.anchorIndex > 0 && state.matchedTotalCount > 0) {
      const topOffset = getStickyHeaderOffset();
      const hostDocTop = window.scrollY + vgrid.hostEl.getBoundingClientRect().top;
      const newRow = Math.floor(vgrid.anchorIndex / nextGeom.cols);
      const remainder = Math.min(vgrid.anchorRemainder, Math.max(0, nextGeom.rowPitch - 1));
      const targetY = Math.max(0, Math.round(hostDocTop - topOffset + newRow * nextGeom.rowPitch + remainder));
      window.scrollTo({ top: targetY, behavior: 'auto' });
    }
  }

  renderVirtualWindow();
}

function computeVisibleWindowRange() {
  const totalCount = state.matchedTotalCount;
  if (totalCount <= 0 || !vgrid.hostEl) {
    return { startIdx: 0, endIdx: -1, startRow: 0 };
  }

  const { cols, rowPitch } = vgrid.geom;
  const totalRows = Math.ceil(totalCount / cols);
  const totalHeight = totalRows > 0 ? totalRows * rowPitch - vgrid.geom.gap : 0;
  const hostRect = vgrid.hostEl.getBoundingClientRect();

  const visibleTop = Math.max(0, -hostRect.top);
  const visibleBottom = Math.max(0, Math.min(totalHeight, window.innerHeight - hostRect.top));

  const firstVisibleRow = Math.max(0, Math.floor(visibleTop / rowPitch));
  const lastVisibleRow = Math.max(
    firstVisibleRow,
    Math.min(totalRows - 1, Math.floor(visibleBottom / rowPitch))
  );

  const startRow = Math.max(0, firstVisibleRow - VGRID_OVERSCAN_ROWS);
  const endRow = Math.min(totalRows - 1, lastVisibleRow + VGRID_OVERSCAN_ROWS);

  const startIdx = startRow * cols;
  const endIdx = Math.min(totalCount - 1, (endRow + 1) * cols - 1);
  return { startIdx, endIdx, startRow };
}

function updateVirtualSpacerHeight() {
  if (!vgrid.spacerEl) return;
  const totalCount = state.matchedTotalCount;
  if (totalCount <= 0) {
    vgrid.spacerEl.style.height = '0px';
    return;
  }
  const { cols, gap, rowPitch } = vgrid.geom;
  const totalRows = Math.ceil(totalCount / cols);
  const totalHeight = Math.max(0, totalRows * rowPitch - gap);
  vgrid.spacerEl.style.height = `${totalHeight}px`;
}

function unmountAllVirtualCards() {
  for (const card of vgrid.mountedCards.values()) {
    const thumb = card.querySelector('.stamp-thumb');
    const img = thumb?.querySelector('img');
    if (img) img.removeAttribute('src');
    card.remove();
  }
  vgrid.mountedCards.clear();
  if (vgrid.windowEl) {
    vgrid.windowEl.innerHTML = '';
    vgrid.windowEl.style.transform = 'translate3d(0, 0px, 0)';
  }
  if (vgrid.spacerEl) {
    vgrid.spacerEl.style.height = '0px';
  }
  vgrid.renderedStartIdx = -1;
  vgrid.renderedEndIdx = -1;
  evictThumbCacheIfNeeded();
}

function getStampIdAtIndex(index) {
  if (isDirectModifiedMode()) {
    return directIndexToId.get(index) || null;
  }
  return state.matchedIds && index >= 0 && index < state.matchedIds.length ? state.matchedIds[index] : null;
}

function getStampAtIndex(index) {
  const id = getStampIdAtIndex(index);
  return id ? getCachedStamp(id) : null;
}

function createStampCardElement(stamp, idx) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'stamp-card';
  btn.setAttribute('data-open-id', String(stamp.id));
  btn.setAttribute('data-v-idx', String(idx));
  btn.setAttribute('data-thumb-key', String(stamp.uuid || stamp.id));

  const metaParts = [];
  if (stamp.sorozatNeve) metaParts.push(stamp.sorozatNeve);
  if (stamp.tipus) metaParts.push(stamp.tipus);
  if (stamp.allapot) metaParts.push(stamp.allapot);
  if (stamp.wnsSzam) metaParts.push(`WNS: ${stamp.wnsSzam}`);
  if (stamp.colnectSzam) metaParts.push(`Colnect #${stamp.colnectSzam}`);
  metaParts.push(`${stamp.db || 1} db`);

  const valueText = formatCurrency(stamp.becsultErtek);
  const idYearParts = [
    `<span class="mono-id">${escapeHtml(stamp.id)}</span>`,
    stamp.ev ? `<span class="tabular">${escapeHtml(stamp.ev)}</span>` : '',
    stamp.katalogusszam ? `<span>${escapeHtml(stamp.katalogusszam)}</span>` : ''
  ]
    .filter(Boolean)
    .join('<span>·</span>');

  btn.innerHTML = `
    <div class="stamp-thumb">
      <svg class="stamp-thumb-placeholder" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
        <rect x="3" y="3" width="18" height="18" rx="2" stroke-dasharray="2 2"/>
        <circle cx="9" cy="9" r="1.5"/>
        <path d="M21 16l-5-5-8 8"/>
      </svg>
    </div>
    <div class="stamp-card-body">
      <div class="stamp-card-top">
        <div class="stamp-card-id-year">${idYearParts}</div>
        ${valueText ? `<span class="stamp-card-value">${escapeHtml(valueText)}</span>` : ''}
      </div>
      <h3 class="stamp-card-title">${escapeHtml(stamp.megnevezes)}</h3>
      <div class="stamp-card-meta">${escapeHtml(metaParts.join(' · '))}</div>
    </div>
  `;

  attachThumbnailToCard(btn, stamp);
  return btn;
}

function createLoadingCardPlaceholder(idx) {
  const div = document.createElement('div');
  div.className = 'stamp-card';
  div.setAttribute('data-v-placeholder', String(idx));
  div.setAttribute('aria-hidden', 'true');
  div.innerHTML = `
    <div class="stamp-thumb"></div>
    <div class="stamp-card-body">
      <div class="stamp-card-top"><span class="muted-text">Betöltés…</span></div>
    </div>
  `;
  return div;
}

function hasFetchableMissingInRange(startIdx, endIdx) {
  if (endIdx < startIdx || state.matchedTotalCount <= 0) return false;
  if (isDirectModifiedMode()) {
    for (let i = startIdx; i <= endIdx; i += 1) {
      if (!getStampAtIndex(i) && !directIndexInFlight.has(i)) {
        return true;
      }
    }
    return false;
  }
  if (!state.matchedIds) return false;
  for (let i = startIdx; i <= endIdx; i += 1) {
    const id = state.matchedIds[i];
    if (id && !getCachedStamp(id) && !compactIdInFlight.has(id)) {
      return true;
    }
  }
  return false;
}

async function ensureVirtualRangeLoaded(startIdx, endIdx, token = state.listQueryToken, signal = state.activeListAbort?.signal || null) {
  if (endIdx < startIdx || state.matchedTotalCount <= 0) return false;

  if (isDirectModifiedMode()) {
    let minMissing = -1;
    let maxMissing = -1;
    for (let i = startIdx; i <= endIdx; i += 1) {
      if (!getStampAtIndex(i) && !directIndexInFlight.has(i)) {
        if (minMissing === -1) minMissing = i;
        maxMissing = i;
      }
    }
    if (minMissing === -1) return false;

    const chunkStart = Math.max(0, minMissing - 8);
    const neededSpan = maxMissing - chunkStart + 16;
    const limit = Math.max(DIRECT_FETCH_MIN_CHUNK, neededSpan);
    for (let i = chunkStart; i < chunkStart + limit && i < state.matchedTotalCount; i += 1) {
      directIndexInFlight.add(i);
    }

    try {
      const page = await fetchDirectModifiedPage({ offset: chunkStart, limit, signal });
      if (page.cancelled || token !== state.listQueryToken) return false;
      page.items.forEach((item, offsetIdx) => {
        const absIdx = chunkStart + offsetIdx;
        directIndexToId.set(absIdx, String(item.id));
        setCachedStamp(item);
      });
      return page.items.length > 0;
    } finally {
      for (let i = chunkStart; i < chunkStart + limit; i += 1) {
        directIndexInFlight.delete(i);
      }
    }
  }

  // Compact ID index mode
  if (!state.matchedIds) return false;
  const missingIds = [];
  for (let i = startIdx; i <= endIdx; i += 1) {
    const id = state.matchedIds[i];
    if (id && !getCachedStamp(id) && !compactIdInFlight.has(id)) {
      missingIds.push(id);
    }
  }
  if (missingIds.length === 0) return false;

  const prefetchEnd = Math.min(state.matchedIds.length - 1, endIdx + 24);
  const prefetchIds = [...missingIds];
  for (let i = endIdx + 1; i <= prefetchEnd; i += 1) {
    const id = state.matchedIds[i];
    if (id && !getCachedStamp(id) && !compactIdInFlight.has(id)) prefetchIds.push(id);
  }

  for (const id of prefetchIds) compactIdInFlight.add(id);
  try {
    const fetched = await getStampsByIds(prefetchIds);
    if ((signal && signal.aborted) || token !== state.listQueryToken) return false;
    for (const item of fetched) {
      setCachedStamp(item);
    }
    return fetched.length > 0;
  } finally {
    for (const id of prefetchIds) compactIdInFlight.delete(id);
  }
}

function renderVirtualWindow() {
  if (!vgrid.hostEl || !vgrid.windowEl || !vgrid.spacerEl) return;
  if (state.activeView !== 'list' || state.listMode !== 'items' || vgrid.hostEl.hidden) return;

  vgrid.geom = readVirtualGeometry();
  updateVirtualSpacerHeight();

  const { startIdx, endIdx, startRow } = computeVisibleWindowRange();
  if (endIdx < startIdx) {
    unmountAllVirtualCards();
    return;
  }

  const topPx = startRow * vgrid.geom.rowPitch;
  vgrid.windowEl.style.transform = `translate3d(0, ${topPx}px, 0)`;

  const activeFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const focusedCardBefore =
    activeFocus && vgrid.windowEl.contains(activeFocus) ? activeFocus.closest('.stamp-card[data-open-id]') : null;
  const focusedOpenId = focusedCardBefore ? focusedCardBefore.getAttribute('data-open-id') : null;

  /** @type {HTMLElement[]} */
  const desiredNodes = [];
  /** @type {Set<string>} */
  const keepIds = new Set();

  for (let idx = startIdx; idx <= endIdx; idx += 1) {
    const stamp = getStampAtIndex(idx);
    if (!stamp) {
      desiredNodes.push(createLoadingCardPlaceholder(idx));
      continue;
    }

    const id = String(stamp.id);
    keepIds.add(id);
    let card = vgrid.mountedCards.get(id);
    if (!card) {
      card = createStampCardElement(stamp, idx);
      vgrid.mountedCards.set(id, card);
    } else if (card.getAttribute('data-v-idx') !== String(idx)) {
      card.setAttribute('data-v-idx', String(idx));
    }
    desiredNodes.push(card);
  }

  // If the currently focused card is about to unmount (e.g., user wheeled far away),
  // move focus cleanly to the virtual list host rather than dropping to <body>.
  if (focusedOpenId && !keepIds.has(focusedOpenId) && vgrid.hostEl) {
    vgrid.hostEl.focus({ preventScroll: true });
  }

  // Remove stale cards no longer in window
  for (const [id, card] of vgrid.mountedCards.entries()) {
    if (!keepIds.has(id)) {
      const slot = card.querySelector('.stamp-thumb');
      resetThumbPlaceholder(slot);
      card.remove();
      vgrid.mountedCards.delete(id);
    }
  }

  // Keyed DOM reconciliation preserving existing mounted nodes cleanly
  const win = vgrid.windowEl;
  // Remove placeholder nodes first
  Array.from(win.children).forEach((child) => {
    if (child.hasAttribute('data-v-placeholder')) {
      child.remove();
    }
  });

  for (let i = 0; i < desiredNodes.length; i += 1) {
    const desired = desiredNodes[i];
    const currentAtSlot = win.children[i] || null;
    if (currentAtSlot !== desired) {
      win.insertBefore(desired, currentAtSlot);
    }
  }

  // Prune any unexpected trailing children
  while (win.children.length > desiredNodes.length) {
    const last = win.lastElementChild;
    if (!last) break;
    last.remove();
  }

  vgrid.renderedStartIdx = startIdx;
  vgrid.renderedEndIdx = endIdx;
  evictThumbCacheIfNeeded();

  const hasFetchableMissing = hasFetchableMissingInRange(startIdx, endIdx);
  if (hasFetchableMissing && !vgrid.hydratingRange) {
    hydrateRangeAsync(startIdx, endIdx);
  } else if (hasFetchableMissing) {
    vgrid.pendingHydrationRange = { startIdx, endIdx };
  }
}

async function hydrateRangeAsync(startIdx, endIdx) {
  vgrid.hydratingRange = true;
  const token = state.listQueryToken;
  const signal = state.activeListAbort?.signal || null;

  try {
    const loaded = await ensureVirtualRangeLoaded(startIdx, endIdx, token, signal);
    if (loaded && token === state.listQueryToken && state.activeView === 'list' && state.listMode === 'items') {
      renderVirtualWindow();
    }
  } catch {
    // Ignore aborted range fetch
  } finally {
    vgrid.hydratingRange = false;
    if (vgrid.pendingHydrationRange && token === state.listQueryToken) {
      const next = vgrid.pendingHydrationRange;
      vgrid.pendingHydrationRange = null;
      if (hasFetchableMissingInRange(next.startIdx, next.endIdx)) {
        hydrateRangeAsync(next.startIdx, next.endIdx);
      }
    }
  }
}

async function focusVirtualIndex(targetIdx) {
  if (state.matchedTotalCount <= 0 || !vgrid.hostEl) return;
  const clamped = Math.max(0, Math.min(state.matchedTotalCount - 1, targetIdx));
  vgrid.focusedIndex = clamped;

  const { cols, rowPitch, cardH } = vgrid.geom;
  const targetRow = Math.floor(clamped / cols);
  const hostDocTop = window.scrollY + vgrid.hostEl.getBoundingClientRect().top;
  const itemTopInDoc = hostDocTop + targetRow * rowPitch;
  const itemBottomInDoc = itemTopInDoc + cardH;
  const topBound = window.scrollY + getStickyHeaderOffset() + 8;
  const bottomBound = window.scrollY + window.innerHeight - 84;

  if (itemTopInDoc < topBound) {
    window.scrollTo({ top: Math.max(0, Math.round(itemTopInDoc - getStickyHeaderOffset() - 12)), behavior: 'auto' });
  } else if (itemBottomInDoc > bottomBound) {
    window.scrollTo({
      top: Math.max(0, Math.round(itemBottomInDoc - window.innerHeight + 92)),
      behavior: 'auto'
    });
  }

  const token = state.listQueryToken;
  const signal = state.activeListAbort?.signal || null;
  const fetchStart = Math.max(0, clamped - cols * 2);
  const fetchEnd = Math.min(state.matchedTotalCount - 1, clamped + cols * 2);
  await ensureVirtualRangeLoaded(fetchStart, fetchEnd, token, signal);
  if (token !== state.listQueryToken || state.activeView !== 'list' || state.listMode !== 'items') return;

  renderVirtualWindow();
  const targetCard = vgrid.windowEl?.querySelector(`.stamp-card[data-v-idx="${clamped}"]`);
  if (targetCard instanceof HTMLElement) {
    targetCard.focus({ preventScroll: true });
  }
}

function handleVirtualGridKeydown(e) {
  if (state.activeView !== 'list' || state.listMode !== 'items' || state.matchedTotalCount <= 0) return;

  const card = e.target instanceof HTMLElement ? e.target.closest('.stamp-card[data-v-idx]') : null;
  const currentIdx = card
    ? parseInt(card.getAttribute('data-v-idx') || '0', 10)
    : vgrid.focusedIndex !== null
      ? vgrid.focusedIndex
      : 0;

  const { cols } = vgrid.geom;
  let nextIdx = null;

  switch (e.key) {
    case 'ArrowRight':
      nextIdx = Math.min(state.matchedTotalCount - 1, currentIdx + 1);
      break;
    case 'ArrowLeft':
      nextIdx = Math.max(0, currentIdx - 1);
      break;
    case 'ArrowDown':
      nextIdx = Math.min(state.matchedTotalCount - 1, currentIdx + cols);
      break;
    case 'ArrowUp':
      nextIdx = Math.max(0, currentIdx - cols);
      break;
    case 'Home':
      nextIdx = 0;
      break;
    case 'End':
      nextIdx = state.matchedTotalCount - 1;
      break;
    default:
      return;
  }

  if (nextIdx !== null) {
    e.preventDefault();
    focusVirtualIndex(nextIdx);
  }
}

// Query Orchestration (Items & Series Modes)
function updateListHeaderAndEmptyState() {
  const countText = `${formatNumber(state.matchedTotalCount)} tétel`;
  $('list-subtitle').textContent =
    state.matchedTotalPieces !== null ? `${countText} · ${formatNumber(state.matchedTotalPieces)} db` : countText;

  const hasFilters = Boolean(
    state.search.trim() || state.filterType || state.filterCondition || state.filterSeries
  );
  $('active-filters-bar').hidden = !hasFilters;
  if (hasFilters) {
    $('active-filters-text').textContent = `Szűrt találat: ${formatNumber(state.matchedTotalCount)} tétel`;
  }

  const isItems = state.listMode === 'items';
  $('mode-items-btn').classList.toggle('is-active', isItems);
  $('mode-items-btn').setAttribute('aria-selected', String(isItems));
  $('mode-items-btn').setAttribute('tabindex', isItems ? '0' : '-1');

  $('mode-series-btn').classList.toggle('is-active', !isItems);
  $('mode-series-btn').setAttribute('aria-selected', String(!isItems));
  $('mode-series-btn').setAttribute('tabindex', !isItems ? '0' : '-1');

  const listContainer = $('stamp-list-container');
  const seriesContainer = $('series-list-container');
  const emptyState = $('empty-state');

  if (state.matchedTotalCount === 0) {
    unmountAllVirtualCards();
    seriesContainer.innerHTML = '';
    listContainer.hidden = true;
    seriesContainer.hidden = true;
    emptyState.hidden = false;

    if (state.totalCatalogCount === 0) {
      $('empty-state-title').textContent = 'Még nincs rögzített bélyeg';
      $('empty-state-desc').textContent =
        'Kezdd el a gyűjteményed katalogizálását az első bélyeg fotójával és adataival, vagy tölts vissza korábbi mentést a Beállításokban.';
      $('empty-add-btn').hidden = false;
      $('empty-reset-btn').hidden = true;
    } else {
      $('empty-state-title').textContent = 'Nincs a szűrésnek megfelelő tétel';
      $('empty-state-desc').textContent = 'Próbálj meg más keresőszót vagy szűrőbeállítást választani.';
      $('empty-add-btn').hidden = true;
      $('empty-reset-btn').hidden = false;
    }
    return false;
  }

  emptyState.hidden = true;
  if (isItems) {
    seriesContainer.hidden = true;
    listContainer.hidden = false;
  } else {
    unmountAllVirtualCards();
    listContainer.hidden = true;
    seriesContainer.hidden = false;
  }
  return true;
}

function scheduleListQuery(immediate = false, { resetScroll = false } = {}) {
  if (state.searchDebounceTimer) {
    clearTimeout(state.searchDebounceTimer);
    state.searchDebounceTimer = null;
  }

  if (resetScroll && window.scrollY > 0) {
    window.scrollTo({ top: 0, behavior: 'auto' });
    vgrid.anchorIndex = 0;
    vgrid.anchorRemainder = 0;
  }

  if (immediate) {
    executeListQuery();
    return;
  }

  state.searchDebounceTimer = window.setTimeout(() => {
    state.searchDebounceTimer = null;
    executeListQuery();
  }, SEARCH_DEBOUNCE_MS);
}

async function executeListQuery() {
  if (state.activeView !== 'list') return;

  if (state.activeListAbort) {
    state.activeListAbort.abort();
  }
  const controller = new AbortController();
  state.activeListAbort = controller;
  const token = ++state.listQueryToken;
  const signal = controller.signal;
  vgrid.pendingHydrationRange = null;

  try {
    if (state.listMode === 'items') {
      ensureVirtualGridHost();

      if (isDirectModifiedMode()) {
        const count = await countStamps();
        if (signal.aborted || token !== state.listQueryToken) return;
        state.totalCatalogCount = count;
        state.matchedIds = null;
        state.matchedTotalCount = count;
        state.matchedTotalPieces = null;
      } else {
        const res = await queryMatchedStampIds({
          search: state.search,
          filterType: state.filterType,
          filterCondition: state.filterCondition,
          filterSeries: state.filterSeries,
          sortBy: state.sortBy,
          signal
        });
        if (res.cancelled || signal.aborted || token !== state.listQueryToken) return;
        state.matchedIds = res.ids;
        state.matchedTotalCount = res.totalCount;
        state.matchedTotalPieces = res.totalPieces;
      }

      updateBackupReminderBanner();
      const hasResults = updateListHeaderAndEmptyState();
      if (!hasResults) return;

      vgrid.geom = readVirtualGeometry();
      updateVirtualSpacerHeight();
      const { startIdx, endIdx } = computeVisibleWindowRange();
      await ensureVirtualRangeLoaded(startIdx, Math.max(startIdx, endIdx), token, signal);
      if (signal.aborted || token !== state.listQueryToken || state.activeView !== 'list') return;

      renderVirtualWindow();
      return;
    }

    // Series mode: aggregate headers via streaming IDB cursor
    const res = await getSeriesGroupsSummary({
      search: state.search,
      filterType: state.filterType,
      filterCondition: state.filterCondition,
      filterSeries: state.filterSeries,
      signal
    });
    if (res.cancelled || signal.aborted || token !== state.listQueryToken) return;

    state.seriesGroups = res.groups;
    state.matchedTotalCount = res.totalCount;
    state.matchedTotalPieces = res.totalPieces;

    if (res.groups.length === 1) {
      state.expandedSeries.add(res.groups[0].key);
    }

    updateBackupReminderBanner();
    const hasResults = updateListHeaderAndEmptyState();
    if (!hasResults) return;

    // Fetch first page for any currently expanded groups
    const openKeys = res.groups
      .filter((g) => state.expandedSeries.has(g.key))
      .map((g) => g.key);

    await Promise.all(
      openKeys.map(async (key) => {
        const existing = state.seriesLoadedPages.get(key);
        const limit = existing ? Math.max(SERIES_PAGE_SIZE, existing.items.length) : SERIES_PAGE_SIZE;
        const page = await getSeriesItemsPage({
          seriesKey: key,
          search: state.search,
          filterType: state.filterType,
          filterCondition: state.filterCondition,
          filterSeries: state.filterSeries,
          sortBy: state.sortBy,
          offset: 0,
          limit,
          signal
        });
        if (!page.cancelled && token === state.listQueryToken) {
          state.seriesLoadedPages.set(key, { total: page.total, items: page.items, loading: false });
          for (const item of page.items) setCachedStamp(item);
        }
      })
    );

    if (signal.aborted || token !== state.listQueryToken || state.activeView !== 'list') return;
    renderSeriesGroupsDom($('series-list-container'));
  } catch (err) {
    if (signal.aborted) return;
    showToast(err instanceof Error ? err.message : 'Hiba történt a lista frissítésekor.');
  }
}

function renderSeriesGroupsDom(container) {
  const UNGROUPED_KEY = '__NO_SERIES__';
  const groups = state.seriesGroups;

  container.innerHTML = groups
    .map((g) => {
      const isOpen = state.expandedSeries.has(g.key) || groups.length === 1;
      const metaLine = [
        `${formatNumber(g.count)} tétel`,
        `${formatNumber(g.totalDb)} db`,
        g.yearSpan
      ]
        .filter(Boolean)
        .join(' · ');

      let innerHtml = '';
      if (isOpen) {
        const pageData = state.seriesLoadedPages.get(g.key);
        const items = pageData ? pageData.items : [];
        const totalInGroup = pageData ? pageData.total : g.count;

        const rowsHtml = pageData
          ? items
              .map((item) => {
                const sub = [item.id, item.ev, item.tipus, item.allapot, `${item.db || 1} db`]
                  .filter(Boolean)
                  .join(' · ');
                return `
                  <button type="button" class="series-row-btn" data-open-id="${escapeHtml(item.id)}">
                    <div class="series-row-main">
                      <div class="series-row-title">${escapeHtml(item.megnevezes)}</div>
                      <div class="series-row-sub">${escapeHtml(sub)}</div>
                    </div>
                    <span class="muted-text" aria-hidden="true">›</span>
                  </button>
                `;
              })
              .join('')
          : '<p class="muted-text">Betöltés…</p>';

        const remaining = Math.max(0, totalInGroup - items.length);
        const loadMoreBtn =
          pageData && remaining > 0
            ? `<button type="button" class="btn btn-secondary btn-compact series-load-more" data-load-more-series="${escapeHtml(g.key)}">Továbbiak betöltése (${formatNumber(items.length)} / ${formatNumber(totalInGroup)})</button>`
            : '';

        const quickAddBtn =
          g.key !== UNGROUPED_KEY
            ? `<button type="button" class="btn btn-secondary btn-compact series-quick-add" data-add-series="${escapeHtml(g.key)}">+ Új tétel ehhez a sorozathoz</button>`
            : '';

        innerHtml = rowsHtml + loadMoreBtn + quickAddBtn;
      }

      return `
        <div class="series-group ${isOpen ? 'is-open' : ''}">
          <button
            type="button"
            class="series-group-header"
            data-toggle-series="${escapeHtml(g.key)}"
            aria-expanded="${isOpen ? 'true' : 'false'}"
          >
            <div>
              <div class="series-group-title">${escapeHtml(g.displayName)}</div>
              <div class="series-group-meta">${escapeHtml(metaLine)}</div>
            </div>
            <svg class="series-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <path d="m6 9 6 6 6-6"/>
            </svg>
          </button>
          <div class="series-group-items" ${isOpen ? '' : 'hidden'}>
            ${innerHtml}
          </div>
        </div>
      `;
    })
    .join('');
}

async function loadMoreSeriesItems(seriesKey) {
  const existing = state.seriesLoadedPages.get(seriesKey) || { total: 0, items: [], loading: false };
  if (existing.loading) return;
  existing.loading = true;
  state.seriesLoadedPages.set(seriesKey, existing);

  const token = state.listQueryToken;
  const signal = state.activeListAbort?.signal || null;

  try {
    const page = await getSeriesItemsPage({
      seriesKey,
      search: state.search,
      filterType: state.filterType,
      filterCondition: state.filterCondition,
      filterSeries: state.filterSeries,
      sortBy: state.sortBy,
      offset: existing.items.length,
      limit: SERIES_PAGE_SIZE,
      signal
    });
    if (page.cancelled || token !== state.listQueryToken) return;
    const merged = existing.items.concat(page.items);
    for (const item of page.items) setCachedStamp(item);
    state.seriesLoadedPages.set(seriesKey, { total: page.total, items: merged, loading: false });
    if (state.activeView === 'list' && state.listMode === 'series') {
      renderSeriesGroupsDom($('series-list-container'));
    }
  } catch {
    existing.loading = false;
  }
}

// Form Management
function resetFormImagesState() {
  state.photoLoadSeq.front += 1;
  state.photoLoadSeq.back += 1;
  if (state.frontPreviewUrl) URL.revokeObjectURL(state.frontPreviewUrl);
  if (state.backPreviewUrl) URL.revokeObjectURL(state.backPreviewUrl);
  state.frontAction = 'keep';
  state.frontBlob = null;
  state.frontPreviewUrl = null;
  state.frontHashes = null;
  state.backAction = 'keep';
  state.backBlob = null;
  state.backPreviewUrl = null;
  state.backHashes = null;
  state.acknowledgedImageMatchKey = { front: '', back: '' };

  $('front-camera-input').value = '';
  $('front-file-input').value = '';
  $('back-camera-input').value = '';
  $('back-file-input').value = '';

  updatePhotoSlotUI('front', null, '', null);
  updatePhotoSlotUI('back', null, '', null);
}

function updatePhotoSlotUI(side, url, metaText, hashes = null) {
  const img = /** @type {HTMLImageElement} */ ($(`${side}-preview-img`));
  const placeholder = $(`${side}-preview-placeholder`);
  const removeBtn = $(`${side}-remove-btn`);
  const metaEl = $(`${side}-photo-meta`);
  const hashIndexEl = $(`${side}-photo-hash-index`);

  if (url) {
    img.src = url;
    img.hidden = false;
    placeholder.hidden = true;
    removeBtn.hidden = false;
  } else {
    img.removeAttribute('src');
    img.hidden = true;
    placeholder.hidden = false;
    removeBtn.hidden = true;
  }
  metaEl.textContent = metaText || '';
  renderHashIndexElement(hashIndexEl, url ? hashes : null);
}

async function openNewStampForm(prefill = null) {
  populateSelectOptions();
  resetFormImagesState();
  clearAllFormValidationErrors();

  state.editingId = null;
  state.editingUuid = null;
  state.editingCreatedAt = null;
  state.formDirty = false;
  state.frontAction = 'delete';
  state.backAction = 'delete';

  const nextId = await previewNextId();
  $('heading-form').textContent = prefill ? 'Másolás új tételként' : 'Új bélyeg';
  $('form-id-display').textContent = nextId;

  $('field-megnevezes').value = prefill?.megnevezes || '';
  $('field-ev').value = prefill?.ev || '';
  $('field-db').value = String(prefill?.db || 1);
  $('field-sorozatNeve').value = prefill?.sorozatNeve || '';

  const tipusSelect = /** @type {HTMLSelectElement} */ ($('field-tipus'));
  tipusSelect.value =
    prefill?.tipus && hasOption(tipusSelect, prefill.tipus)
      ? prefill.tipus
      : state.settings.types[0] || DEFAULT_TYPES[0];

  const allapotSelect = /** @type {HTMLSelectElement} */ ($('field-allapot'));
  allapotSelect.value =
    prefill?.allapot && hasOption(allapotSelect, prefill.allapot)
      ? prefill.allapot
      : state.settings.conditions[0] || DEFAULT_CONDITIONS[0];

  $('field-katalogusszam').value = prefill?.katalogusszam || '';
  $('field-blokkSorszam').value = prefill?.blokkSorszam || '';
  $('field-wnsSzam').value = prefill?.wnsSzam || '';
  $('field-colnectSzam').value = prefill?.colnectSzam || '';
  $('field-hely').value = prefill?.hely || '';
  $('field-becsultErtek').value =
    prefill?.becsultErtek !== null && prefill?.becsultErtek !== undefined ? String(prefill.becsultErtek) : '';
  $('field-megjegyzes').value = prefill?.megjegyzes || '';

  const colnectIdentifyBtn = $('form-colnect-identify-btn');
  if (colnectIdentifyBtn) {
    colnectIdentifyBtn.hidden = !state.settings.colnectEnabled;
  }

  setActiveView('form', { focusForm: true });
}

function hasOption(selectEl, value) {
  return Array.from(selectEl.options).some((opt) => opt.value === value);
}

async function openEditStampForm(stampId) {
  const stamp = await getCachedOrFetchStampById(stampId);
  if (!stamp) {
    showToast('A kiválasztott tétel nem található.');
    return;
  }

  populateSelectOptions();
  resetFormImagesState();
  clearAllFormValidationErrors();

  state.editingId = stamp.id;
  state.editingUuid = stamp.uuid || null;
  state.editingCreatedAt = stamp.letrehozva || null;
  state.formDirty = false;

  $('heading-form').textContent = 'Bélyeg szerkesztése';
  $('form-id-display').textContent = stamp.id;

  $('field-megnevezes').value = stamp.megnevezes || '';
  $('field-ev').value = stamp.ev || '';
  $('field-db').value = String(stamp.db || 1);
  $('field-sorozatNeve').value = stamp.sorozatNeve || '';

  const tipusSelect = /** @type {HTMLSelectElement} */ ($('field-tipus'));
  if (stamp.tipus && !hasOption(tipusSelect, stamp.tipus)) {
    const opt = document.createElement('option');
    opt.value = stamp.tipus;
    opt.textContent = stamp.tipus;
    tipusSelect.appendChild(opt);
  }
  tipusSelect.value = stamp.tipus || state.settings.types[0];

  const allapotSelect = /** @type {HTMLSelectElement} */ ($('field-allapot'));
  if (stamp.allapot && !hasOption(allapotSelect, stamp.allapot)) {
    const opt = document.createElement('option');
    opt.value = stamp.allapot;
    opt.textContent = stamp.allapot;
    allapotSelect.appendChild(opt);
  }
  allapotSelect.value = stamp.allapot || state.settings.conditions[0];

  $('field-katalogusszam').value = stamp.katalogusszam || '';
  $('field-blokkSorszam').value = stamp.blokkSorszam || '';
  $('field-wnsSzam').value = stamp.wnsSzam || '';
  $('field-colnectSzam').value = stamp.colnectSzam || '';
  $('field-hely').value = stamp.hely || '';
  $('field-becsultErtek').value =
    stamp.becsultErtek !== null && stamp.becsultErtek !== undefined ? String(stamp.becsultErtek) : '';
  $('field-megjegyzes').value = stamp.megjegyzes || '';

  const colnectIdentifyBtn = $('form-colnect-identify-btn');
  if (colnectIdentifyBtn) {
    colnectIdentifyBtn.hidden = !state.settings.colnectEnabled;
  }

  setActiveView('form', { focusForm: true });

  try {
    const imgs = await getImagesForStamp(stamp.uuid, stamp.id);
    if (state.activeView !== 'form' || state.editingId !== stamp.id) return;

    const missingUpdates = [];

    if (imgs.front && imgs.front.blob) {
      state.frontPreviewUrl = URL.createObjectURL(imgs.front.blob);
      const frontHashes = extractHashFields(imgs.front);
      state.frontHashes = frontHashes;
      const kb = Math.round(imgs.front.blob.size / 1024);
      updatePhotoSlotUI('front', state.frontPreviewUrl, `Mentett kép · ${kb} KB`, frontHashes);

      if (!frontHashes || !frontHashes.sha256 || !frontHashes.dhash) {
        const computed = await computeImageFingerprintsFromBlob(imgs.front.blob);
        if (state.activeView === 'form' && state.editingId === stamp.id && state.frontAction === 'keep') {
          state.frontHashes = computed;
          renderHashIndexElement($('front-photo-hash-index'), computed);
        }
        missingUpdates.push({ id: imgs.front.id, ...computed });
      }
    }

    if (imgs.back && imgs.back.blob) {
      state.backPreviewUrl = URL.createObjectURL(imgs.back.blob);
      const backHashes = extractHashFields(imgs.back);
      state.backHashes = backHashes;
      const kb = Math.round(imgs.back.blob.size / 1024);
      updatePhotoSlotUI('back', state.backPreviewUrl, `Mentett kép · ${kb} KB`, backHashes);

      if (!backHashes || !backHashes.sha256 || !backHashes.dhash) {
        const computed = await computeImageFingerprintsFromBlob(imgs.back.blob);
        if (state.activeView === 'form' && state.editingId === stamp.id && state.backAction === 'keep') {
          state.backHashes = computed;
          renderHashIndexElement($('back-photo-hash-index'), computed);
        }
        missingUpdates.push({ id: imgs.back.id, ...computed });
      }
    }

    if (missingUpdates.length > 0) {
      updateStoredImageHashes(missingUpdates).catch(() => {});
    }
  } catch {
    // ignore image load issue
  }
}

async function handlePhotoSelected(side, file) {
  if (!file) return;
  const targetSide = side === 'back' ? 'back' : 'front';
  const token = ++state.photoLoadSeq[targetSide];

  try {
    await validateImageUploadFile(file);
    if (token !== state.photoLoadSeq[targetSide] || state.activeView !== 'form') return;

    showToast('Kép feldolgozása…');
    const { blob, width, height } = await resizeImageToJpeg(file, 800, 0.8);
    if (token !== state.photoLoadSeq[targetSide] || state.activeView !== 'form') return;

    const hashes = await computeImageFingerprintsFromBlob(blob, file);
    if (token !== state.photoLoadSeq[targetSide] || state.activeView !== 'form') return;

    const kb = Math.max(1, Math.round(blob.size / 1024));
    const url = URL.createObjectURL(blob);
    if (token !== state.photoLoadSeq[targetSide] || state.activeView !== 'form') {
      URL.revokeObjectURL(url);
      return;
    }

    if (targetSide === 'front') {
      if (state.frontPreviewUrl) URL.revokeObjectURL(state.frontPreviewUrl);
      state.frontAction = 'set';
      state.frontBlob = blob;
      state.frontPreviewUrl = url;
      state.frontHashes = hashes;
    } else {
      if (state.backPreviewUrl) URL.revokeObjectURL(state.backPreviewUrl);
      state.backAction = 'set';
      state.backBlob = blob;
      state.backPreviewUrl = url;
      state.backHashes = hashes;
    }
    state.acknowledgedImageMatchKey[targetSide] = '';

    state.formDirty = true;
    updatePhotoSlotUI(targetSide, url, `${width}×${height} px · ${kb} KB`, hashes);

    const dupResult = await checkImageDuplicatesForSlot(targetSide, hashes);
    if (token !== state.photoLoadSeq[targetSide] || state.activeView !== 'form') return;

    if (dupResult && dupResult.totalMatches > 0) {
      const dbInput = /** @type {HTMLInputElement | null} */ ($('field-db'));
      const addedDb = Math.max(1, parseInt(dbInput?.value || '1', 10) || 1);
      const resolution = await askImageDuplicateResolution({
        side: targetSide,
        previewUrl: url,
        hashes,
        duplicateResult: dupResult,
        isEditing: Boolean(state.editingId),
        addedDb
      });

      if (resolution.action === 'discard-image') {
        removeFormPhoto(targetSide);
        showToast('A kiválasztott kép elvetve, válassz másikat.');
        return;
      }

      if (resolution.action === 'keep-image') {
        state.acknowledgedImageMatchKey[targetSide] = buildImageAckKey(hashes);
        showToast('Kép megtartva az űrlapon.');
        return;
      }

      if (resolution.action === 'open-existing' || resolution.action === 'increment-existing') {
        await applyExistingStampResolutionFromImageModal(resolution);
      }
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Nem sikerült feldolgozni a képet.');
  }
}

function removeFormPhoto(side) {
  const targetSide = side === 'back' ? 'back' : 'front';
  state.photoLoadSeq[targetSide] += 1;
  if (targetSide === 'front') {
    if (state.frontPreviewUrl) URL.revokeObjectURL(state.frontPreviewUrl);
    state.frontAction = 'delete';
    state.frontBlob = null;
    state.frontPreviewUrl = null;
    state.frontHashes = null;
    state.acknowledgedImageMatchKey.front = '';
    $('front-camera-input').value = '';
    $('front-file-input').value = '';
  } else {
    if (state.backPreviewUrl) URL.revokeObjectURL(state.backPreviewUrl);
    state.backAction = 'delete';
    state.backBlob = null;
    state.backPreviewUrl = null;
    state.backHashes = null;
    state.acknowledgedImageMatchKey.back = '';
    $('back-camera-input').value = '';
    $('back-file-input').value = '';
  }
  state.formDirty = true;
  updatePhotoSlotUI(targetSide, null, '', null);
}

async function handleFormSubmit(e) {
  e.preventDefault();

  const dbInput = /** @type {HTMLInputElement} */ ($('field-db'));
  const ertekInput = /** @type {HTMLInputElement} */ ($('field-becsultErtek'));
  const validation = validateStampFormInput(
    {
      megnevezes: /** @type {HTMLInputElement} */ ($('field-megnevezes')).value,
      ev: /** @type {HTMLInputElement} */ ($('field-ev')).value,
      db: dbInput.value,
      sorozatNeve: /** @type {HTMLInputElement} */ ($('field-sorozatNeve')).value,
      tipus: /** @type {HTMLSelectElement} */ ($('field-tipus')).value,
      allapot: /** @type {HTMLSelectElement} */ ($('field-allapot')).value,
      katalogusszam: /** @type {HTMLInputElement} */ ($('field-katalogusszam')).value,
      blokkSorszam: /** @type {HTMLInputElement} */ ($('field-blokkSorszam')).value,
      wnsSzam: /** @type {HTMLInputElement} */ ($('field-wnsSzam')).value,
      colnectSzam: /** @type {HTMLInputElement} */ ($('field-colnectSzam')).value,
      hely: /** @type {HTMLInputElement} */ ($('field-hely')).value,
      becsultErtek: ertekInput.value,
      megjegyzes: /** @type {HTMLTextAreaElement} */ ($('field-megjegyzes')).value
    },
    {
      badInputs: {
        db: Boolean(dbInput?.validity?.badInput),
        becsultErtek: Boolean(ertekInput?.validity?.badInput)
      }
    }
  );

  applyFormValidationErrors(validation.errors, validation.firstErrorField);
  if (!validation.valid) {
    const firstMsg = validation.firstErrorField ? validation.errors[validation.firstErrorField] : '';
    showToast(firstMsg || 'Ellenőrizd a megadott adatokat!');
    return;
  }

  const saveBtn = /** @type {HTMLButtonElement} */ ($('form-save-btn'));
  saveBtn.disabled = true;

  try {
    const stampPayload = {
      id: state.editingId || undefined,
      letrehozva: state.editingCreatedAt || undefined,
      ...validation.normalized
    };

    // Guard image duplicate / similarity checks for unacknowledged newly set images
    for (const side of /** @type {const} */ (['front', 'back'])) {
      const action = side === 'front' ? state.frontAction : state.backAction;
      const blob = side === 'front' ? state.frontBlob : state.backBlob;
      if (action !== 'set' || !blob) continue;

      let hashes = side === 'front' ? state.frontHashes : state.backHashes;
      if (!hashes) {
        hashes = await computeImageFingerprintsFromBlob(blob);
        if (side === 'front') state.frontHashes = hashes;
        else state.backHashes = hashes;
        renderHashIndexElement($(`${side}-photo-hash-index`), hashes);
      }

      const ackKey = buildImageAckKey(hashes);
      if (state.acknowledgedImageMatchKey[side] !== ackKey) {
        const imgDupResult = await checkImageDuplicatesForSlot(side, hashes);
        if (imgDupResult && imgDupResult.totalMatches > 0) {
          const resolution = await askImageDuplicateResolution({
            side,
            previewUrl: side === 'front' ? state.frontPreviewUrl : state.backPreviewUrl,
            hashes,
            duplicateResult: imgDupResult,
            isEditing: Boolean(state.editingId),
            addedDb: stampPayload.db
          });

          if (resolution.action === 'discard-image') {
            removeFormPhoto(side);
            showToast('A kiválasztott kép elvetve, válassz másikat.');
            return;
          }

          if (resolution.action === 'dismiss') {
            return;
          }

          if (resolution.action === 'open-existing' || resolution.action === 'increment-existing') {
            await applyExistingStampResolutionFromImageModal(resolution);
            return;
          }

          if (resolution.action === 'keep-image') {
            state.acknowledgedImageMatchKey[side] = ackKey;
          }
        }
      }
    }

    const duplicateResult = await findPotentialDuplicateStamps(stampPayload, {
      excludeId: state.editingId,
      maxResults: 8
    });

    if (duplicateResult.totalMatches > 0) {
      const resolution = await askDuplicateResolution(stampPayload, duplicateResult, {
        isEditing: Boolean(state.editingId)
      });

      if (resolution.action === 'edit-back') {
        return;
      }

      if (resolution.action === 'open-existing' && resolution.stamp?.id) {
        state.formDirty = false;
        resetFormImagesState();
        clearAllFormValidationErrors();
        await openEditStampForm(resolution.stamp.id);
        showToast(`Megnyitva szerkesztésre: ${resolution.stamp.id}`);
        return;
      }

      if (resolution.action === 'increment-existing' && resolution.stamp?.id) {
        const latestExisting = (await getStampById(resolution.stamp.id)) || resolution.stamp;
        const currentDb = Math.max(1, Number(latestExisting.db) || 1);
        const nextDb = Math.min(1_000_000, currentDb + stampPayload.db);
        const updated = await saveStampWithImages(
          {
            ...latestExisting,
            db: nextDb
          },
          {
            frontAction: 'keep',
            backAction: 'keep'
          }
        );

        invalidateThumbCache(updated.uuid || updated.id);
        clearStampCaches();
        state.seriesLoadedPages.clear();
        state.formDirty = false;
        resetFormImagesState();
        clearAllFormValidationErrors();
        await refreshFacetsAndCounts();
        setActiveView('list');
        showToast(`Darabszám frissítve: ${updated.id} (${formatNumber(updated.db)} db)`);
        return;
      }
    }

    const saved = await saveStampWithImages(stampPayload, {
      frontAction: state.frontAction,
      frontBlob: state.frontBlob,
      frontHashes: state.frontHashes,
      backAction: state.backAction,
      backBlob: state.backBlob,
      backHashes: state.backHashes
    });

    invalidateThumbCache(saved.uuid || saved.id);
    clearStampCaches();
    state.seriesLoadedPages.clear();
    state.formDirty = false;
    resetFormImagesState();
    clearAllFormValidationErrors();
    await refreshFacetsAndCounts();
    setActiveView('list');
    showToast(`Mentve: ${saved.id}`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Hiba történt a mentéskor.');
  } finally {
    saveBtn.disabled = false;
  }
}

// Detail Modal
function cleanupDetailUrls() {
  for (const url of state.detailObjectUrls) {
    URL.revokeObjectURL(url);
  }
  state.detailObjectUrls = [];
}

function closeDetailModal({ restoreFocus = true } = {}) {
  const detailBody = $('detail-body');
  if (detailBody) detailBody.classList.remove('has-photos');
  state.detailStampId = null;
  state.detailStamp = null;
  cleanupDetailUrls();
  closeManagedModal('detail-modal', {
    restoreFocus,
    fallbackFocusEl: $('stamp-list-container')
  });
}

async function openDetailModal(stampId) {
  const stamp = await getCachedOrFetchStampById(stampId);
  if (!stamp) {
    showToast('A kiválasztott tétel nem található.');
    return;
  }

  cleanupDetailUrls();
  state.detailStampId = stamp.id;
  state.detailStamp = stamp;

  $('detail-id').textContent = stamp.id;
  $('detail-title').textContent = stamp.megnevezes;

  const detailBody = $('detail-body');
  detailBody.classList.remove('has-photos');
  detailBody.innerHTML = '<p class="muted-text">Adatok betöltése…</p>';

  openManagedModal('detail-modal', 'detail-close-btn', () => {
    detailBody.classList.remove('has-photos');
    state.detailStampId = null;
    state.detailStamp = null;
    cleanupDetailUrls();
  });

  const imgs = await getImagesForStamp(stamp.uuid, stamp.id);
  if (state.detailStampId !== stamp.id || $('detail-modal').hidden) {
    return;
  }

  const photoBlocks = [];
  const missingHashTasks = [];

  if (imgs.front && imgs.front.blob) {
    const url = URL.createObjectURL(imgs.front.blob);
    state.detailObjectUrls.push(url);
    const frontHashes = extractHashFields(imgs.front);
    const frontHashHtml = buildHashIndexHtml(frontHashes);
    photoBlocks.push(`
      <div class="detail-photo-card">
        <button type="button" class="detail-photo-btn" data-zoom-url="${url}">
          <img src="${url}" alt="${escapeHtml(stamp.megnevezes)} előlap" />
          <span class="detail-photo-caption">Előlap (koppints a nagyításhoz)</span>
        </button>
        <div class="photo-hash-index" data-detail-hash-side="front" ${frontHashHtml ? '' : 'hidden'}>${frontHashHtml}</div>
      </div>
    `);
    if (!frontHashes || !frontHashes.sha256 || !frontHashes.dhash) {
      missingHashTasks.push({ side: 'front', record: imgs.front });
    }
  }

  if (imgs.back && imgs.back.blob) {
    const url = URL.createObjectURL(imgs.back.blob);
    state.detailObjectUrls.push(url);
    const backHashes = extractHashFields(imgs.back);
    const backHashHtml = buildHashIndexHtml(backHashes);
    photoBlocks.push(`
      <div class="detail-photo-card">
        <button type="button" class="detail-photo-btn" data-zoom-url="${url}">
          <img src="${url}" alt="${escapeHtml(stamp.megnevezes)} hátoldal" />
          <span class="detail-photo-caption">Hátoldal (koppints a nagyításhoz)</span>
        </button>
        <div class="photo-hash-index" data-detail-hash-side="back" ${backHashHtml ? '' : 'hidden'}>${backHashHtml}</div>
      </div>
    `);
    if (!backHashes || !backHashes.sha256 || !backHashes.dhash) {
      missingHashTasks.push({ side: 'back', record: imgs.back });
    }
  }

  const hasPhotos = photoBlocks.length > 0;
  detailBody.classList.toggle('has-photos', hasPhotos);
  const photosHtml = hasPhotos ? `<div class="detail-photos">${photoBlocks.join('')}</div>` : '';

  const fields = [
    { label: 'Év', value: stamp.ev || '—' },
    { label: 'Darabszám', value: `${formatNumber(stamp.db || 1)} db` },
    { label: 'Sorozat neve', value: stamp.sorozatNeve || '—', full: true },
    { label: 'Típus', value: stamp.tipus || '—' },
    { label: 'Állapot', value: stamp.allapot || '—' },
    { label: 'Katalógusszám', value: stamp.katalogusszam || '—' },
    { label: 'Blokk sorszám', value: stamp.blokkSorszam || '—' },
    { label: 'WNS szám', value: stamp.wnsSzam || '—' },
    { label: 'Colnect szám', value: stamp.colnectSzam || '—' },
    { label: 'Tárolási hely', value: stamp.hely || '—' },
    { label: 'Becsült érték', value: formatCurrency(stamp.becsultErtek) || '—' },
    { label: 'Megjegyzés', value: stamp.megjegyzes || '—', full: true },
    { label: 'Létrehozva', value: formatDateTime(stamp.letrehozva) },
    { label: 'Módosítva', value: formatDateTime(stamp.modositva) },
    { label: 'UUID', value: stamp.uuid || '—', full: true }
  ];

  const colnectExtUrl = buildColnectItemWebUrl(stamp.colnectSzam, state.settings.colnectLang);
  const wnsExtUrl = buildWnsItemWebUrl(stamp.wnsSzam);
  const extLinks = [];
  if (colnectExtUrl) {
    extLinks.push(
      `<a href="${escapeHtml(colnectExtUrl)}" target="_blank" rel="noopener noreferrer" class="detail-ext-link">Megnyitás Colnect-en ↗</a>`
    );
  }
  if (wnsExtUrl) {
    extLinks.push(
      `<a href="${escapeHtml(wnsExtUrl)}" target="_blank" rel="noopener noreferrer" class="detail-ext-link">WNS katalógus ↗</a>`
    );
  }
  const extLinksHtml =
    extLinks.length > 0
      ? `<div class="detail-kv-item is-full"><span class="detail-kv-label">Külső hivatkozások</span><div class="detail-ext-links">${extLinks.join('')}</div></div>`
      : '';

  const kvHtml = `
    <div class="detail-kv-grid">
      ${fields
        .map(
          (f) => `
          <div class="detail-kv-item ${f.full ? 'is-full' : ''}">
            <span class="detail-kv-label">${escapeHtml(f.label)}</span>
            <span class="detail-kv-val tabular">${escapeHtml(f.value)}</span>
          </div>
        `
        )
        .join('')}
      ${extLinksHtml}
    </div>
  `;

  detailBody.innerHTML = photosHtml + kvHtml;

  if (missingHashTasks.length > 0) {
    (async () => {
      const updates = [];
      for (const task of missingHashTasks) {
        try {
          const fp = await computeImageFingerprintsFromBlob(task.record.blob);
          if (fp && (fp.sha256 || fp.dhash)) {
            updates.push({ id: task.record.id, ...fp });
            if (state.detailStampId === stamp.id && !$('detail-modal').hidden) {
              const targetEl = detailBody.querySelector(`[data-detail-hash-side="${task.side}"]`);
              renderHashIndexElement(targetEl, fp);
            }
          }
        } catch {
          // ignore lazy hash error
        }
      }
      if (updates.length > 0) {
        await updateStoredImageHashes(updates).catch(() => {});
      }
    })();
  }
}

// Summary View (Streaming Cursor Aggregation — Zero Heap Explosion & Zero Blobs)
async function renderSummaryView() {
  if (state.summaryAbort) {
    state.summaryAbort.abort();
  }
  const controller = new AbortController();
  state.summaryAbort = controller;

  const kpiEl = $('summary-kpis');
  const secEl = $('summary-secondary');
  const breakdownsEl = $('summary-breakdowns');

  try {
    const summary = await getCollectionSummary({ signal: controller.signal });
    if (!summary || controller.signal.aborted || state.activeView !== 'summary') return;

    const {
      totalRecords,
      totalPieces,
      mintPieces,
      usedPieces,
      totalValue,
      seriesCount,
      stampsWithImagesCount,
      byCondition,
      byType
    } = summary;

    kpiEl.innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">Összes darab</div>
        <div class="kpi-value">${formatNumber(totalPieces)}</div>
        <div class="kpi-sub">db bélyeg</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Tételek száma</div>
        <div class="kpi-value">${formatNumber(totalRecords)}</div>
        <div class="kpi-sub">nyilvántartott rekord</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Postatiszta</div>
        <div class="kpi-value">${formatNumber(mintPieces)}</div>
        <div class="kpi-sub">${totalPieces ? Math.round((mintPieces / totalPieces) * 100) : 0}% az összesből</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Pecsétes</div>
        <div class="kpi-value">${formatNumber(usedPieces)}</div>
        <div class="kpi-sub">${totalPieces ? Math.round((usedPieces / totalPieces) * 100) : 0}% az összesből</div>
      </div>
    `;

    secEl.innerHTML = `
      <div class="secondary-kpi-item">Sorozatok száma: <strong>${formatNumber(seriesCount)}</strong></div>
      <div class="secondary-kpi-item">Fényképpel ellátva: <strong>${formatNumber(stampsWithImagesCount)} / ${formatNumber(totalRecords)}</strong> tétel</div>
      <div class="secondary-kpi-item">Becsült összérték: <strong>${formatNumber(Math.round(totalValue))} Ft</strong></div>
    `;

    const renderBreakdownCard = (title, map) => {
      const entries = Array.from(map.entries()).sort((a, b) => b[1].pieces - a[1].pieces);
      const body =
        entries.length === 0
          ? '<p class="muted-text">Még nincs adat az összesítéshez.</p>'
          : `<ul class="breakdown-list">
              ${entries
                .map(([label, stats]) => {
                  const pct = totalPieces > 0 ? Math.round((stats.pieces / totalPieces) * 100) : 0;
                  return `
                    <li class="breakdown-row">
                      <div class="breakdown-row-top">
                        <span>${escapeHtml(label)}</span>
                        <span class="breakdown-row-nums">${formatNumber(stats.pieces)} db (${formatNumber(stats.records)} tétel · ${pct}%)</span>
                      </div>
                      <div class="progress-track" aria-hidden="true">
                        <div class="progress-fill" data-pct="${Math.max(0, Math.min(100, pct))}"></div>
                      </div>
                    </li>
                  `;
                })
                .join('')}
            </ul>`;

      return `
        <article class="breakdown-card">
          <h2 class="card-heading">${escapeHtml(title)}</h2>
          ${body}
        </article>
      `;
    };

    breakdownsEl.innerHTML =
      renderBreakdownCard('Megoszlás állapot szerint', byCondition) +
      renderBreakdownCard('Megoszlás típus szerint', byType);
    breakdownsEl.querySelectorAll('.progress-fill[data-pct]').forEach((el) => {
      const pct = Number(el.getAttribute('data-pct')) || 0;
      /** @type {HTMLElement} */ (el).style.width = `${Math.max(0, Math.min(100, pct))}%`;
    });
  } catch (err) {
    if (!controller.signal.aborted) {
      showToast(err instanceof Error ? err.message : 'Hiba az összesítő számításakor.');
    }
  }
}

// Settings View
function renderSettingsView() {
  const meta = getMeta();
  $('last-export-status').textContent = meta.lastExportAt
    ? `Utolsó sikeres mentés: ${formatDateTime(new Date(meta.lastExportAt).toISOString())}${
        meta.hasChangesSinceExport ? ' (azóta történt módosítás)' : ' (naprakész)'
      }`
    : 'Még nem készült exportált biztonsági mentés.';

  const reminderSelect = /** @type {HTMLSelectElement | null} */ ($('backup-reminder-days-select'));
  if (reminderSelect) {
    reminderSelect.value = String(state.settings.reminderDays ?? 7);
  }

  renderEditableOptionList('types', 'settings-types-list', state.settings.types);
  renderEditableOptionList('conditions', 'settings-conditions-list', state.settings.conditions);

  $('app-version-display').textContent = state.appVersion;

  const aboutVersionEl = $('about-version-display');
  if (aboutVersionEl) {
    aboutVersionEl.textContent = state.appVersion;
  }
  const aboutCopyrightEl = $('about-copyright');
  if (aboutCopyrightEl) {
    aboutCopyrightEl.textContent = `© ${new Date().getFullYear()} HES Projects by FePe`;
  }

  const st = state.storageStatus;
  const mbUsed = st.usage ? (st.usage / (1024 * 1024)).toFixed(2) : '0.00';
  const persistLabel = st.persisted
    ? 'Állandó védett tárhely engedélyezve (persistent storage aktív).'
    : st.supported
      ? 'Normál böngésző-tárhely (az állandó tárolást a böngésző később engedélyezheti).'
      : 'A böngésző nem támogatja a storage.persist() lekérdezést.';
  $('storage-persist-status').textContent = `${persistLabel} Jelenlegi tárhelyhasználat: ${mbUsed} MB.`;

  const colnectEnabledInput = /** @type {HTMLInputElement | null} */ ($('setting-colnect-enabled'));
  if (colnectEnabledInput) {
    colnectEnabledInput.checked = Boolean(state.settings.colnectEnabled);
  }
  const colnectIncludeNotesInput = /** @type {HTMLInputElement | null} */ ($('setting-colnect-include-notes'));
  if (colnectIncludeNotesInput) {
    colnectIncludeNotesInput.checked = state.settings.colnectIncludeNotes !== false;
  }
  const colnectLangSelect = /** @type {HTMLSelectElement | null} */ ($('setting-colnect-lang'));
  if (colnectLangSelect) {
    colnectLangSelect.value = normalizeColnectLang(state.settings.colnectLang);
  }
  const colnectAutoFillSelect = /** @type {HTMLSelectElement | null} */ ($('setting-colnect-autofill'));
  if (colnectAutoFillSelect) {
    colnectAutoFillSelect.value = state.settings.colnectAutoFillMode === 'overwrite' ? 'overwrite' : 'empty-only';
  }
  const colnectCountryInput = /** @type {HTMLInputElement | null} */ ($('setting-colnect-country'));
  if (colnectCountryInput) {
    colnectCountryInput.value = String(state.settings.colnectDefaultCountry || '');
  }
  const colnectPageSizeSelect = /** @type {HTMLSelectElement | null} */ ($('setting-colnect-page-size'));
  if (colnectPageSizeSelect) {
    colnectPageSizeSelect.value = String(state.settings.colnectPageSize || 20);
  }
  const colnectTimeoutSelect = /** @type {HTMLSelectElement | null} */ ($('setting-colnect-timeout'));
  if (colnectTimeoutSelect) {
    colnectTimeoutSelect.value = String(state.settings.colnectTimeoutMs || 10000);
  }
  const colnectLoadThumbsInput = /** @type {HTMLInputElement | null} */ ($('setting-colnect-load-thumbs'));
  if (colnectLoadThumbsInput) {
    colnectLoadThumbsInput.checked = state.settings.colnectLoadThumbs !== false;
  }
  refreshColnectServerStatus({ probe: false });

  updatePwaInstallUI();
}

function setColnectStatusBanner(el, tone, text) {
  if (!el) return;
  el.classList.remove('is-ok', 'is-warn', 'is-error');
  if (tone === 'ok') el.classList.add('is-ok');
  else if (tone === 'warn') el.classList.add('is-warn');
  else if (tone === 'error') el.classList.add('is-error');
  el.textContent = text;
  el.hidden = !text;
}

function renderColnectServerDiag(data) {
  const diagEl = $('colnect-server-diag');
  if (!diagEl) return;

  if (!data || typeof data !== 'object') {
    diagEl.innerHTML = '';
    diagEl.hidden = true;
    return;
  }

  const configured = Boolean(data.configured);
  const authMode = String(data.authMode || 'path');
  const userAgentValid = Boolean(data.userAgentValid);
  const timeoutSec = Math.round((Number(data.timeoutMs) || 10000) / 1000);
  const cacheSec = Number.isFinite(Number(data.imageCacheSeconds)) ? Number(data.imageCacheSeconds) : 3600;
  const minInterval = Number.isFinite(Number(data.minRequestIntervalMs)) ? Number(data.minRequestIntervalMs) : 0;

  const items = [
    {
      label: 'API kulcs (COLNECT_API_KEY)',
      value: configured ? 'Beállítva' : 'Hiányzik',
      tone: configured ? 'is-ok' : 'is-warn'
    },
    {
      label: 'Adapter mód',
      value: authMode,
      tone: ''
    },
    {
      label: 'User-Agent',
      value: userAgentValid ? 'Érvényes' : 'Hiányos',
      tone: userAgentValid ? 'is-ok' : 'is-warn'
    },
    {
      label: 'Szerver időtúllépés',
      value: `${timeoutSec} mp`,
      tone: ''
    },
    {
      label: 'Kép gyorsítótár',
      value: cacheSec > 0 ? `${formatNumber(cacheSec)} mp` : 'Kikapcsolva',
      tone: ''
    },
    {
      label: 'Kéréskorlát',
      value: minInterval > 0 ? `${formatNumber(minInterval)} ms` : 'Nincs',
      tone: ''
    }
  ];

  diagEl.innerHTML = `<div class="colnect-diag-grid">${items
    .map(
      (item) => `
      <div class="colnect-diag-item">
        <span class="colnect-diag-label">${escapeHtml(item.label)}</span>
        <span class="colnect-diag-val ${item.tone}">${escapeHtml(item.value)}</span>
      </div>`
    )
    .join('')}</div>`;
  diagEl.hidden = false;
}

async function refreshColnectServerStatus({ probe = false } = {}) {
  const statusEl = $('colnect-server-status');
  const testBtn = /** @type {HTMLButtonElement | null} */ ($('colnect-test-btn'));
  if (!statusEl) return;

  if (!navigator.onLine) {
    renderColnectServerDiag(null);
    setColnectStatusBanner(
      statusEl,
      'warn',
      'Offline mód: a Colnect API azonosításhoz aktív internetkapcsolat szükséges.'
    );
    return;
  }

  if (probe && testBtn) {
    testBtn.disabled = true;
    setColnectStatusBanner(statusEl, '', 'Kapcsolat tesztelése a Colnect szerverrel…');
  }

  try {
    const lang = normalizeColnectLang(state.settings.colnectLang);
    const timeoutMs = Number(state.settings.colnectTimeoutMs) || 10000;
    const resp = await fetch(
      `/api/colnect/status?lang=${encodeURIComponent(lang)}&timeoutMs=${encodeURIComponent(String(timeoutMs))}${probe ? '&probe=1' : ''}`,
      {
        headers: { Accept: 'application/json' }
      }
    );
    const contentType = String(resp.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      renderColnectServerDiag(null);
      setColnectStatusBanner(
        statusEl,
        'warn',
        'A Colnect API háttérszolgáltatás ebben a statikus környezetben nem érhető el.'
      );
      return;
    }

    const data = await resp.json();
    renderColnectServerDiag(data);
    const authModeSuffix = data.authMode ? ` · adapter: ${data.authMode}` : '';
    if (!data.configured) {
      setColnectStatusBanner(
        statusEl,
        'warn',
        `${data.message || 'A szerveren nincs beállítva a COLNECT_API_KEY környezeti változó.'}${authModeSuffix}`
      );
      if (probe) showToast('A COLNECT_API_KEY kulcs még nincs beállítva a szerveren.');
      return;
    }

    if (probe) {
      if (resp.ok && data.reachable) {
        const extra = Number(data.countryCount) > 0 ? ` (${formatNumber(data.countryCount)} ország elérhető)` : '';
        setColnectStatusBanner(statusEl, 'ok', `Sikeres kapcsolat a Colnect API-val${extra}${authModeSuffix}.`);
        showToast('Colnect API kapcsolat rendben.');
      } else {
        setColnectStatusBanner(statusEl, 'error', data.message || 'Sikertelen Colnect API kapcsolat.');
        showToast(data.message || 'Sikertelen Colnect API kapcsolat.');
      }
      return;
    }

    setColnectStatusBanner(
      statusEl,
      'ok',
      `${data.message || 'A Colnect API kulcs be van állítva a szerveren.'}${authModeSuffix}`
    );
  } catch {
    renderColnectServerDiag(null);
    setColnectStatusBanner(
      statusEl,
      'warn',
      'Nem sikerült elérni a Colnect API szervervégpontot.'
    );
    if (probe) showToast('Nem sikerült elérni a Colnect API szervervégpontot.');
  } finally {
    if (probe && testBtn) {
      testBtn.disabled = false;
    }
  }
}

function openColnectIdentifyModal() {
  if (!state.settings.colnectEnabled) {
    showToast('A Colnect azonosítás ki van kapcsolva a Beállításokban.');
    return;
  }

  const queryInput = /** @type {HTMLInputElement | null} */ ($('colnect-query-input'));
  const countryInput = /** @type {HTMLInputElement | null} */ ($('colnect-country-input'));
  const yearInput = /** @type {HTMLInputElement | null} */ ($('colnect-year-input'));
  const codeInput = /** @type {HTMLInputElement | null} */ ($('colnect-code-input'));
  const statusEl = $('colnect-modal-status');
  const resultsEl = $('colnect-results-list');
  const paginationBar = $('colnect-pagination-bar');

  const nameVal = String(/** @type {HTMLInputElement} */ ($('field-megnevezes')).value || '').trim();
  const seriesVal = String(/** @type {HTMLInputElement} */ ($('field-sorozatNeve')).value || '').trim();
  const yearVal = String(/** @type {HTMLInputElement} */ ($('field-ev')).value || '').trim();
  const colnectVal = String(/** @type {HTMLInputElement} */ ($('field-colnectSzam')).value || '').trim();
  const wnsVal = String(/** @type {HTMLInputElement} */ ($('field-wnsSzam')).value || '').trim();
  const catVal = String(/** @type {HTMLInputElement} */ ($('field-katalogusszam')).value || '').trim();

  if (queryInput) queryInput.value = nameVal || seriesVal;
  if (countryInput) countryInput.value = String(state.settings.colnectDefaultCountry || '');
  if (yearInput) yearInput.value = yearVal;
  if (codeInput) codeInput.value = colnectVal || wnsVal || catVal;

  state.colnectResults = [];
  state.colnectPage = 1;
  state.colnectHasMore = false;
  state.colnectTotal = 0;
  if (resultsEl) resultsEl.innerHTML = '';
  if (paginationBar) paginationBar.hidden = true;
  if (statusEl) {
    if (!navigator.onLine) {
      setColnectStatusBanner(statusEl, 'warn', 'Offline mód: a Colnect kereséshez internetkapcsolat szükséges.');
    } else {
      statusEl.textContent = '';
      statusEl.hidden = true;
    }
  }

  openManagedModal('colnect-identify-modal', 'colnect-query-input', () => {
    state.colnectResults = [];
    state.colnectPage = 1;
    state.colnectHasMore = false;
    state.colnectTotal = 0;
  });
}

function closeColnectIdentifyModal(restoreFocus = true) {
  closeManagedModal('colnect-identify-modal', {
    restoreFocus,
    fallbackFocusEl: $('form-colnect-identify-btn') || $('field-megnevezes')
  });
}

function renderColnectSearchResults(items) {
  const listEl = $('colnect-results-list');
  if (!listEl) return;

  if (!items || items.length === 0) {
    listEl.innerHTML = '';
    return;
  }

  const loadThumbs = state.settings.colnectLoadThumbs !== false;

  listEl.innerHTML = items
    .map((item, idx) => {
      const proxyThumb = loadThumbs ? buildColnectImageProxyUrl(item.rawImageUrl) : '';
      const metaParts = [];
      if (item.year) metaParts.push(item.year);
      if (item.country) metaParts.push(item.country);
      if (item.series) metaParts.push(`Sorozat: ${item.series}`);
      if (item.catalogCodes) metaParts.push(`Kat.: ${item.catalogCodes}`);
      if (item.wnsNumber) metaParts.push(`WNS: ${item.wnsNumber}`);
      if (item.faceValue) metaParts.push(`Névérték: ${item.faceValue}`);

      return `
        <article class="colnect-result-card">
          <div class="colnect-result-thumb-wrap">
            ${
              proxyThumb
                ? `<img src="${escapeHtml(proxyThumb)}" class="colnect-result-thumb" alt="${escapeHtml(item.title)}" loading="lazy" />`
                : `<span class="colnect-result-thumb-empty">${loadThumbs ? 'Nincs kép' : 'Előnézet kikapcsolva'}</span>`
            }
          </div>
          <div class="colnect-result-body">
            <div class="colnect-result-top">
              ${item.colnectId ? `<span class="mono-id">#${escapeHtml(item.colnectId)}</span>` : ''}
              ${item.year ? `<span class="duplicate-reason-tag tabular">${escapeHtml(item.year)}</span>` : ''}
            </div>
            <h3 class="colnect-result-title">${escapeHtml(item.title)}</h3>
            ${metaParts.length > 0 ? `<div class="colnect-result-meta">${escapeHtml(metaParts.join(' · '))}</div>` : ''}
            <div class="colnect-result-actions">
              <button type="button" class="btn btn-primary btn-compact" data-colnect-apply="${idx}">
                Adatok átvétele
              </button>
              ${
                item.colnectUrl
                  ? `<a href="${escapeHtml(item.colnectUrl)}" target="_blank" rel="noopener noreferrer" class="detail-ext-link">Colnect oldal ↗</a>`
                  : ''
              }
            </div>
          </div>
        </article>
      `;
    })
    .join('');
}

async function fetchColnectSearchPage({ append = false } = {}) {
  if (state.colnectSearchInFlight) return;

  const statusEl = $('colnect-modal-status');
  const resultsEl = $('colnect-results-list');
  const paginationBar = $('colnect-pagination-bar');
  const loadMoreBtn = /** @type {HTMLButtonElement | null} */ ($('colnect-load-more-btn'));
  const submitBtn = /** @type {HTMLButtonElement | null} */ ($('colnect-search-submit-btn'));

  if (!navigator.onLine) {
    setColnectStatusBanner(statusEl, 'warn', 'Offline módban a Colnect keresés nem érhető el.');
    return;
  }

  const queryVal = String(/** @type {HTMLInputElement | null} */ ($('colnect-query-input'))?.value || '').trim();
  const countryVal = String(/** @type {HTMLInputElement | null} */ ($('colnect-country-input'))?.value || '').trim();
  const yearVal = String(/** @type {HTMLInputElement | null} */ ($('colnect-year-input'))?.value || '').trim();
  const codeVal = String(/** @type {HTMLInputElement | null} */ ($('colnect-code-input'))?.value || '').trim();

  if (!queryVal && !countryVal && !yearVal && !codeVal) {
    setColnectStatusBanner(
      statusEl,
      'warn',
      'Adj meg nevet/keresőszót, országot, évszámot vagy katalógus-/WNS-/Colnect-számot.'
    );
    return;
  }

  const targetPage = append ? state.colnectPage + 1 : 1;
  const pageLimit = Number(state.settings.colnectPageSize) || 20;
  const timeoutMs = Number(state.settings.colnectTimeoutMs) || 10000;

  const params = new URLSearchParams();
  params.set('lang', normalizeColnectLang(state.settings.colnectLang));
  params.set('page', String(targetPage));
  params.set('limit', String(pageLimit));
  params.set('timeoutMs', String(timeoutMs));
  if (queryVal) params.set('q', queryVal);
  if (countryVal) params.set('country', countryVal);
  if (yearVal) params.set('year', yearVal);

  if (codeVal) {
    const normalizedColnect = normalizeColnectNumberInput(codeVal);
    const formWns = String(/** @type {HTMLInputElement | null} */ ($('field-wnsSzam'))?.value || '').trim();
    if (/^\d{1,12}$/.test(normalizedColnect)) {
      params.set('colnectId', normalizedColnect);
    } else if (formWns && formWns.toLowerCase() === codeVal.toLowerCase()) {
      params.set('wns', codeVal);
    } else {
      params.set('catalog', codeVal);
    }
  }

  state.colnectSearchInFlight = true;
  if (submitBtn) submitBtn.disabled = true;
  if (loadMoreBtn) loadMoreBtn.disabled = true;
  if (!append) {
    if (resultsEl) resultsEl.innerHTML = '';
    if (paginationBar) paginationBar.hidden = true;
    state.colnectResults = [];
    state.colnectPage = 1;
    state.colnectHasMore = false;
    state.colnectTotal = 0;
  }
  setColnectStatusBanner(
    statusEl,
    '',
    append ? 'További Colnect találatok betöltése…' : 'Keresés a Colnect adatbázisban…'
  );

  try {
    const resp = await fetch(`/api/colnect/search?${params.toString()}`, {
      headers: { Accept: 'application/json' }
    });
    const contentType = String(resp.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      setColnectStatusBanner(
        statusEl,
        'warn',
        'A Colnect API végpont ebben a környezetben nem válaszol JSON-nal.'
      );
      return;
    }

    const data = await resp.json();
    if (!resp.ok) {
      const tone = data.code === 'COLNECT_NOT_CONFIGURED' ? 'warn' : 'error';
      setColnectStatusBanner(
        statusEl,
        tone,
        data.error || 'Nem sikerült lekérni a Colnect találatokat.'
      );
      return;
    }

    const incomingItems = Array.isArray(data.items) ? data.items : [];
    const nextItems = append ? [...state.colnectResults, ...incomingItems] : incomingItems;
    const total = Number.isFinite(Number(data.total)) ? Number(data.total) : nextItems.length;
    const hasMore = Boolean(data.hasMore);

    state.colnectResults = nextItems;
    state.colnectPage = Number(data.page) || targetPage;
    state.colnectTotal = total;
    state.colnectHasMore = hasMore;

    renderColnectSearchResults(nextItems);
    if (paginationBar) {
      paginationBar.hidden = !hasMore;
    }

    if (nextItems.length === 0) {
      setColnectStatusBanner(statusEl, 'warn', 'Nincs találat a megadott keresési feltételekre.');
    } else if (total > nextItems.length) {
      setColnectStatusBanner(
        statusEl,
        'ok',
        `${formatNumber(nextItems.length)} / ${formatNumber(total)} találat megjelenítve a Colnect katalógusból.`
      );
    } else {
      setColnectStatusBanner(statusEl, 'ok', `${formatNumber(nextItems.length)} találat a Colnect katalógusból.`);
    }
  } catch {
    setColnectStatusBanner(statusEl, 'error', 'Hálózati hiba történt a Colnect keresés során.');
  } finally {
    state.colnectSearchInFlight = false;
    if (submitBtn) submitBtn.disabled = false;
    if (loadMoreBtn) loadMoreBtn.disabled = false;
  }
}

async function runColnectSearch(e) {
  e.preventDefault();
  await fetchColnectSearchPage({ append: false });
}

function applyColnectItemToForm(item) {
  if (!item) return;

  const currentValues = {
    megnevezes: /** @type {HTMLInputElement} */ ($('field-megnevezes')).value,
    ev: /** @type {HTMLInputElement} */ ($('field-ev')).value,
    sorozatNeve: /** @type {HTMLInputElement} */ ($('field-sorozatNeve')).value,
    katalogusszam: /** @type {HTMLInputElement} */ ($('field-katalogusszam')).value,
    wnsSzam: /** @type {HTMLInputElement} */ ($('field-wnsSzam')).value,
    colnectSzam: /** @type {HTMLInputElement} */ ($('field-colnectSzam')).value,
    megjegyzes: /** @type {HTMLTextAreaElement} */ ($('field-megjegyzes')).value
  };

  const mode = state.settings.colnectAutoFillMode === 'overwrite' ? 'overwrite' : 'empty-only';
  const includeNotes = state.settings.colnectIncludeNotes !== false;
  const { patch, appliedFields } = buildColnectFormPatch(item, currentValues, mode, { includeNotes });

  for (const [field, value] of Object.entries(patch)) {
    const el = /** @type {HTMLInputElement | HTMLTextAreaElement | null} */ ($(`field-${field}`));
    if (el) {
      el.value = value;
      setFieldValidationError(field, null);
    }
  }

  if (appliedFields.length > 0) {
    state.formDirty = true;
    showToast(`Colnect adatok átvéve (${appliedFields.length} mező).`);
  } else {
    showToast('Minden célmező már ki volt töltve (csak üres mezők mód).');
  }

  closeColnectIdentifyModal(true);
}

function renderEditableOptionList(kind, listId, items) {
  const ul = $(listId);
  ul.innerHTML = items
    .map(
      (item, idx) => `
      <li class="editable-list-item">
        <span>${escapeHtml(item)}</span>
        <button
          type="button"
          class="btn btn-ghost btn-compact btn-danger-text"
          data-remove-option="${kind}"
          data-option-index="${idx}"
          aria-label="${escapeHtml(item)} törlése"
        >
          Eltávolítás
        </button>
      </li>
    `
    )
    .join('');
}

function updatePwaInstallUI() {
  const topBtn = $('top-install-btn');
  const settingsBtn = $('settings-install-btn');
  const iosBtn = $('settings-ios-guide-btn');
  const installedNote = $('pwa-installed-note');

  const ui = computePwaInstallUiState({
    isInstalled: state.isInstalled,
    deferredInstallPrompt: state.deferredInstallPrompt,
    platform: state.installPlatform
  });

  if (topBtn) {
    topBtn.textContent = ui.topInstallLabel;
    topBtn.hidden = !ui.showTopInstallBtn;
  }
  if (settingsBtn) {
    settingsBtn.textContent = ui.settingsInstallLabel;
    settingsBtn.hidden = !ui.showSettingsInstallBtn;
  }
  if (iosBtn) {
    iosBtn.hidden = !ui.showSettingsIosGuideBtn;
  }
  if (installedNote) {
    installedNote.hidden = !ui.showInstalledNote;
  }
}

async function triggerPwaInstall() {
  await executeInstallTrigger({
    state,
    openGuide: (platform) => openInstallGuideModal(platform),
    updateUI: updatePwaInstallUI,
    showToast
  });
}

async function runExport({ includeCsv, includeZip, format = 'belyegtar-csv' }) {
  try {
    showToast('Mentés előkészítése…');
    const res = await exportCollection({ includeCsv, includeZip, format });
    updateBackupReminderBanner();
    if (state.activeView === 'settings') {
      renderSettingsView();
    }

    const fmtLabel = res.formatLabel || 'CSV';
    if (includeCsv && includeZip) {
      if (res.imageCount > 0) {
        showToast(`Mentve: ${res.csvCount} tétel (${fmtLabel}) és ${res.imageCount} kép (ZIP).`);
      } else {
        showToast(`Mentve: ${res.csvCount} tétel (${fmtLabel}). Kép még nincs a gyűjteményben.`);
      }
    } else if (includeCsv) {
      showToast(`${fmtLabel} mentve (${res.csvCount} tétel).`);
    } else {
      showToast(res.imageCount > 0 ? `Képek ZIP mentve (${res.imageCount} kép).` : 'Nincs menthető kép.');
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Hiba történt az exportálás során.');
  }
}

function formatShortFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function syncFileInputValue(inputEl, file) {
  if (!inputEl) return;
  if (!file) {
    inputEl.value = '';
    return;
  }
  if (typeof DataTransfer === 'function') {
    try {
      const dt = new DataTransfer();
      dt.items.add(file);
      inputEl.files = dt.files;
    } catch {
      // Ignore browsers disallowing programmatic input.files assignment
    }
  }
}

function getEffectiveImportFiles() {
  const csvInput = /** @type {HTMLInputElement | null} */ ($('import-csv-input'));
  const zipInput = /** @type {HTMLInputElement | null} */ ($('import-zip-input'));
  const csvFile =
    state.importCsvFile || (csvInput?.files && csvInput.files[0] ? csvInput.files[0] : null);
  const zipFile =
    state.importZipFile || (zipInput?.files && zipInput.files[0] ? zipInput.files[0] : null);
  return { csvFile, zipFile, csvInput, zipInput };
}

function getShortCatalogLabel(file) {
  const name = String(file?.name || '').toLowerCase();
  const type = String(file?.type || '').toLowerCase();
  if (name.endsWith('.json') || type.includes('json')) return 'JSON';
  if (name.endsWith('.xml') || type.includes('xml')) return 'XML';
  if (name.endsWith('.tsv') || type.includes('tab-separated')) return 'TSV';
  return 'CSV';
}

function renderImportSelectionSummary() {
  const summaryEl = $('import-selection-summary');
  const textEl = $('import-selection-text');
  if (!summaryEl || !textEl) return;

  const { csvFile, zipFile } = getEffectiveImportFiles();
  const parts = [];
  if (csvFile) {
    const label = getShortCatalogLabel(csvFile);
    parts.push(`${label}: ${csvFile.name || 'katalogus'} (${formatShortFileSize(csvFile.size)})`);
  }
  if (zipFile) {
    parts.push(`ZIP: ${zipFile.name || 'kepek.zip'} (${formatShortFileSize(zipFile.size)})`);
  }

  if (parts.length === 0) {
    textEl.textContent = '';
    summaryEl.hidden = true;
    return;
  }

  textEl.textContent = `Kijelölt fájlok: ${parts.join(' · ')}`;
  summaryEl.hidden = false;
}

function clearImportSelection() {
  const csvInput = /** @type {HTMLInputElement | null} */ ($('import-csv-input'));
  const zipInput = /** @type {HTMLInputElement | null} */ ($('import-zip-input'));
  state.importCsvFile = null;
  state.importZipFile = null;
  if (csvInput) csvInput.value = '';
  if (zipInput) zipInput.value = '';
  renderImportSelectionSummary();
}

function applyImportSelection({ csvFile = null, zipFile = null }, { replaceCsv = false, replaceZip = false } = {}) {
  const csvInput = /** @type {HTMLInputElement | null} */ ($('import-csv-input'));
  const zipInput = /** @type {HTMLInputElement | null} */ ($('import-zip-input'));

  if (replaceCsv) {
    state.importCsvFile = csvFile;
    syncFileInputValue(csvInput, csvFile);
  }
  if (replaceZip) {
    state.importZipFile = zipFile;
    syncFileInputValue(zipInput, zipFile);
  }

  renderImportSelectionSummary();

  const added = [];
  if (csvFile) added.push(`${getShortCatalogLabel(csvFile)} (${csvFile.name || 'katalogus'})`);
  if (zipFile) added.push(`ZIP (${zipFile.name || 'kepek.zip'})`);
  if (added.length > 0) {
    showToast(`Importálásra kijelölve: ${added.join(' + ')}.`);
  }
}

async function runImport() {
  if (state.importInProgress) {
    showToast('Egy importálás már folyamatban van.');
    return;
  }

  const { csvFile, zipFile } = getEffectiveImportFiles();

  if (!csvFile && !zipFile) {
    showToast('Válassz legalább egy katalógusfájlt (CSV/TSV/JSON/XML) vagy egy ZIP fájlt!');
    return;
  }

  try {
    validateCsvFileSize(csvFile);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'A katalógusfájl túl nagy.');
    return;
  }

  const modeEl = /** @type {HTMLInputElement | null} */ (
    document.querySelector('input[name="import-mode"]:checked')
  );
  const replaceAll = modeEl ? modeEl.value === 'replace' : false;

  state.importInProgress = true;
  const btn = /** @type {HTMLButtonElement} */ ($('import-run-btn'));
  btn.disabled = true;

  try {
    if (replaceAll) {
      const ok = await askConfirmation(
        'A teljes csere törli az összes jelenleg tárolt bélyeget és képet az importálás előtt. Biztosan folytatod?',
        'Teljes csere',
        'Adatok lecserélése'
      );
      if (!ok) return;
    }

    showToast('Importálás folyamatban…');
    const result = await importCollection({ csvFile, zipFile, replaceAll });
    clearAllThumbCache();
    clearStampCaches();
    state.seriesLoadedPages.clear();
    clearImportSelection();
    await reloadCatalogData();
    if (state.activeView === 'settings') renderSettingsView();
    const fmtInfo = result.detectedFormatLabel ? ` (${result.detectedFormatLabel})` : '';
    showToast(`Import kész${fmtInfo}: ${result.importedCount} tétel, ${result.imageCount} kép.`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Sikertelen importálás.');
  } finally {
    state.importInProgress = false;
    btn.disabled = false;
  }
}

async function reloadCatalogData() {
  await refreshFacetsAndCounts();
  if (state.activeView === 'list') {
    await executeListQuery();
  } else if (state.activeView === 'summary') {
    await renderSummaryView();
  }
}

function updateOnlineStatus() {
  $('offline-indicator').hidden = navigator.onLine;
}

function switchListMode(mode) {
  if (state.listMode === mode) return;
  state.listMode = mode;
  scheduleListQuery(true, { resetScroll: true });
}

function bindEvents() {
  // Navigation Rail / Sidebar / Bottom Nav & Top New
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-nav');
      if (target === 'new') {
        openNewStampForm();
      } else if (target) {
        setActiveView(target);
      }
    });
  });

  $('top-new-btn').addEventListener('click', () => openNewStampForm());
  $('empty-add-btn').addEventListener('click', () => openNewStampForm());
  $('empty-reset-btn').addEventListener('click', resetAllFilters);

  // Backup reminder
  $('reminder-export-btn').addEventListener('click', () => runExport({ includeCsv: true, includeZip: true }));
  $('reminder-dismiss-btn').addEventListener('click', () => {
    state.reminderDismissed = true;
    updateBackupReminderBanner();
  });

  // Search (150ms debounced + abortable), Filters & Sort
  const searchInput = /** @type {HTMLInputElement} */ ($('search-input'));
  searchInput.addEventListener('input', () => {
    state.search = searchInput.value;
    $('search-clear-btn').hidden = !state.search;
    scheduleListQuery(false, { resetScroll: true });
  });

  $('search-clear-btn').addEventListener('click', () => {
    state.search = '';
    searchInput.value = '';
    $('search-clear-btn').hidden = true;
    scheduleListQuery(true, { resetScroll: true });
    searchInput.focus();
  });

  $('filter-type').addEventListener('change', (e) => {
    state.filterType = /** @type {HTMLSelectElement} */ (e.target).value;
    scheduleListQuery(true, { resetScroll: true });
  });

  $('filter-condition').addEventListener('change', (e) => {
    state.filterCondition = /** @type {HTMLSelectElement} */ (e.target).value;
    scheduleListQuery(true, { resetScroll: true });
  });

  $('filter-series').addEventListener('change', (e) => {
    state.filterSeries = /** @type {HTMLSelectElement} */ (e.target).value;
    scheduleListQuery(true, { resetScroll: true });
  });

  $('sort-select').addEventListener('change', (e) => {
    state.sortBy = /** @type {HTMLSelectElement} */ (e.target).value;
    scheduleListQuery(true, { resetScroll: true });
  });

  $('reset-filters-btn').addEventListener('click', resetAllFilters);

  // List Mode Segmented Control (Tablist with Roving Tabindex & Arrow/Home/End Navigation)
  const itemsTab = $('mode-items-btn');
  const seriesTab = $('mode-series-btn');
  const tablistEl = itemsTab.closest('[role="tablist"]');

  itemsTab.addEventListener('click', () => switchListMode('items'));
  seriesTab.addEventListener('click', () => switchListMode('series'));

  if (tablistEl) {
    tablistEl.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const nextMode = state.listMode === 'items' ? 'series' : 'items';
        switchListMode(nextMode);
        (nextMode === 'items' ? itemsTab : seriesTab).focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        switchListMode('items');
        itemsTab.focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        switchListMode('series');
        seriesTab.focus();
      }
    });
  }

  // Delegated clicks inside list & series views
  $('stamp-list-container').addEventListener('click', (e) => {
    const card = /** @type {HTMLElement | null} */ (e.target)?.closest('[data-open-id]');
    if (card) {
      openDetailModal(card.getAttribute('data-open-id'));
    }
  });

  $('series-list-container').addEventListener('click', async (e) => {
    const target = /** @type {HTMLElement} */ (e.target);

    const toggleBtn = target.closest('[data-toggle-series]');
    if (toggleBtn) {
      const key = toggleBtn.getAttribute('data-toggle-series');
      if (!key) return;
      if (state.expandedSeries.has(key)) {
        state.expandedSeries.delete(key);
        renderSeriesGroupsDom($('series-list-container'));
      } else {
        state.expandedSeries.add(key);
        renderSeriesGroupsDom($('series-list-container'));
        if (!state.seriesLoadedPages.has(key)) {
          await loadMoreSeriesItems(key);
        }
      }
      return;
    }

    const loadMoreBtn = target.closest('[data-load-more-series]');
    if (loadMoreBtn) {
      const key = loadMoreBtn.getAttribute('data-load-more-series');
      if (key) {
        await loadMoreSeriesItems(key);
      }
      return;
    }

    const openBtn = target.closest('[data-open-id]');
    if (openBtn) {
      openDetailModal(openBtn.getAttribute('data-open-id'));
      return;
    }

    const addSeriesBtn = target.closest('[data-add-series]');
    if (addSeriesBtn) {
      const seriesName = addSeriesBtn.getAttribute('data-add-series') || '';
      openNewStampForm({ sorozatNeve: seriesName, tipus: 'sorozat' });
    }
  });

  // Form Photo Inputs
  $('front-camera-input').addEventListener('change', (e) => {
    const input = /** @type {HTMLInputElement} */ (e.target);
    handlePhotoSelected('front', input.files?.[0]);
  });
  $('front-file-input').addEventListener('change', (e) => {
    const input = /** @type {HTMLInputElement} */ (e.target);
    handlePhotoSelected('front', input.files?.[0]);
  });
  $('back-camera-input').addEventListener('change', (e) => {
    const input = /** @type {HTMLInputElement} */ (e.target);
    handlePhotoSelected('back', input.files?.[0]);
  });
  $('back-file-input').addEventListener('change', (e) => {
    const input = /** @type {HTMLInputElement} */ (e.target);
    handlePhotoSelected('back', input.files?.[0]);
  });

  $('front-remove-btn').addEventListener('click', () => removeFormPhoto('front'));
  $('back-remove-btn').addEventListener('click', () => removeFormPhoto('back'));

  // Piece stepper
  $('db-minus-btn').addEventListener('click', () => {
    const input = /** @type {HTMLInputElement} */ ($('field-db'));
    const val = Math.max(1, (parseInt(input.value, 10) || 1) - 1);
    input.value = String(val);
    setFieldValidationError('db', null);
    state.formDirty = true;
  });
  $('db-plus-btn').addEventListener('click', () => {
    const input = /** @type {HTMLInputElement} */ ($('field-db'));
    const val = Math.max(1, (parseInt(input.value, 10) || 1) + 1);
    input.value = String(val);
    setFieldValidationError('db', null);
    state.formDirty = true;
  });

  // Form submit, dirty tracking & cancel
  const stampForm = $('stamp-form');
  stampForm.addEventListener('input', (e) => {
    state.formDirty = true;
    const target = e.target;
    if (target instanceof HTMLElement && target.id.startsWith('field-')) {
      setFieldValidationError(target.id.slice(6), null);
    }
  });
  stampForm.addEventListener('change', (e) => {
    state.formDirty = true;
    const target = e.target;
    if (target instanceof HTMLElement && target.id.startsWith('field-')) {
      setFieldValidationError(target.id.slice(6), null);
    }
  });
  stampForm.addEventListener('submit', handleFormSubmit);
  const cancelForm = () => {
    state.formDirty = false;
    resetFormImagesState();
    clearAllFormValidationErrors();
    setActiveView('list');
  };
  $('form-cancel-btn').addEventListener('click', cancelForm);
  $('form-cancel-top-btn').addEventListener('click', cancelForm);

  // Detail modal actions
  $('detail-close-btn').addEventListener('click', () => closeDetailModal({ restoreFocus: true }));
  $('detail-modal').addEventListener('click', (e) => {
    if (e.target === $('detail-modal')) {
      closeDetailModal({ restoreFocus: true });
      return;
    }
    const zoomBtn = /** @type {HTMLElement} */ (e.target).closest('[data-zoom-url]');
    if (zoomBtn) {
      const url = zoomBtn.getAttribute('data-zoom-url');
      if (url) openLightbox(url);
    }
  });

  $('detail-edit-btn').addEventListener('click', () => {
    const id = state.detailStampId;
    closeDetailModal({ restoreFocus: false });
    if (id) openEditStampForm(id);
  });

  $('detail-copy-btn').addEventListener('click', async () => {
    const id = state.detailStampId;
    const source = state.detailStamp || (id ? await getCachedOrFetchStampById(id) : null);
    closeDetailModal({ restoreFocus: false });
    if (source) {
      openNewStampForm({
        ev: source.ev,
        megnevezes: source.megnevezes,
        sorozatNeve: source.sorozatNeve,
        tipus: source.tipus,
        allapot: source.allapot,
        db: source.db,
        katalogusszam: source.katalogusszam,
        blokkSorszam: source.blokkSorszam,
        wnsSzam: source.wnsSzam,
        colnectSzam: source.colnectSzam,
        hely: source.hely,
        becsultErtek: source.becsultErtek,
        megjegyzes: source.megjegyzes
      });
      showToast('Adatok átmásolva új tételként.');
    }
  });

  $('detail-delete-btn').addEventListener('click', async () => {
    const id = state.detailStampId;
    const stamp = state.detailStamp || (id ? await getCachedOrFetchStampById(id) : null);
    if (!id || !stamp) return;

    const ok = await askConfirmation(
      `Biztosan törlöd a(z) „${stamp.megnevezes}” (${stamp.id}) tételt és a hozzá tartozó fotókat?`,
      'Törlés',
      'Bélyeg törlése'
    );
    if (!ok) return;

    try {
      await deleteStampWithImages(id, stamp.uuid);
      invalidateThumbCache(stamp.uuid || id);
      clearStampCaches();
      state.seriesLoadedPages.clear();
      closeDetailModal({ restoreFocus: false });
      await reloadCatalogData();
      window.requestAnimationFrame(() => {
        if (state.matchedTotalCount > 0 && state.listMode === 'items') {
          $('stamp-list-container')?.focus({ preventScroll: true });
        } else if (state.totalCatalogCount === 0) {
          $('empty-add-btn')?.focus({ preventScroll: true });
        } else {
          $('main-content')?.focus({ preventScroll: true });
        }
      });
      showToast(`Törölve: ${id}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Nem sikerült törölni a tételt.');
    }
  });

  // Confirmation modal
  $('confirm-cancel-btn').addEventListener('click', () => closeConfirm(false, true));
  $('confirm-ok-btn').addEventListener('click', () => closeConfirm(true, true));
  $('confirm-modal').addEventListener('click', (e) => {
    if (e.target === $('confirm-modal')) closeConfirm(false, true);
  });

  // Duplicate warning modal
  $('duplicate-back-btn')?.addEventListener('click', () => closeDuplicateModal({ action: 'edit-back' }, true));
  $('duplicate-save-anyway-btn')?.addEventListener('click', () =>
    closeDuplicateModal({ action: 'save-anyway' }, false)
  );
  $('duplicate-modal')?.addEventListener('click', (e) => {
    if (e.target === $('duplicate-modal')) {
      closeDuplicateModal({ action: 'edit-back' }, true);
      return;
    }
    const actionBtn = /** @type {HTMLElement} */ (e.target).closest('[data-dup-action]');
    if (!actionBtn) return;
    const action = actionBtn.getAttribute('data-dup-action');
    const idx = parseInt(actionBtn.getAttribute('data-dup-index') || '-1', 10);
    const matched = activeDuplicateMatches[idx];
    if (!matched || !matched.stamp) return;

    if (action === 'open-existing') {
      closeDuplicateModal({ action: 'open-existing', stamp: matched.stamp }, false);
    } else if (action === 'increment-existing') {
      closeDuplicateModal({ action: 'increment-existing', stamp: matched.stamp }, false);
    }
  });

  // Image duplicate / visual similarity modal
  $('image-duplicate-discard-btn')?.addEventListener('click', () =>
    closeImageDuplicateModal({ action: 'discard-image' }, true)
  );
  $('image-duplicate-keep-btn')?.addEventListener('click', () =>
    closeImageDuplicateModal({ action: 'keep-image' }, true)
  );
  $('image-duplicate-modal')?.addEventListener('click', (e) => {
    if (e.target === $('image-duplicate-modal')) {
      closeImageDuplicateModal({ action: 'dismiss' }, true);
      return;
    }
    const actionBtn = /** @type {HTMLElement} */ (e.target).closest('[data-img-dup-action]');
    if (!actionBtn) return;
    const action = actionBtn.getAttribute('data-img-dup-action');
    const idx = parseInt(actionBtn.getAttribute('data-img-dup-index') || '-1', 10);
    const matched = activeImageDuplicateMatches[idx];
    if (!matched || !matched.stamp) return;

    if (action === 'open-existing') {
      closeImageDuplicateModal({ action: 'open-existing', stamp: matched.stamp }, false);
    } else if (action === 'increment-existing') {
      closeImageDuplicateModal({ action: 'increment-existing', stamp: matched.stamp }, false);
    }
  });

  // Lightbox
  $('lightbox-close-btn').addEventListener('click', closeLightbox);
  $('lightbox-modal').addEventListener('click', (e) => {
    if (e.target === $('lightbox-modal')) {
      closeLightbox();
    }
  });

  // Settings Export & Import
  $('export-all-btn').addEventListener('click', () => runExport({ includeCsv: true, includeZip: true }));
  $('export-csv-btn').addEventListener('click', () => runExport({ includeCsv: true, includeZip: false }));
  $('export-zip-btn').addEventListener('click', () => runExport({ includeCsv: false, includeZip: true }));
  $('export-format-btn')?.addEventListener('click', () => {
    const sel = /** @type {HTMLSelectElement | null} */ ($('export-format-select'));
    const format = sel ? sel.value : 'belyegtar-csv';
    runExport({ includeCsv: true, includeZip: false, format });
  });
  $('import-run-btn').addEventListener('click', runImport);
  $('import-clear-btn')?.addEventListener('click', clearImportSelection);

  $('import-csv-input').addEventListener('change', async (e) => {
    const input = /** @type {HTMLInputElement} */ (e.target);
    const file = input.files?.[0] || null;
    if (!file) {
      state.importCsvFile = null;
      renderImportSelectionSummary();
      return;
    }
    try {
      await validateImportCatalogFile(file);
      state.importCsvFile = file;
      renderImportSelectionSummary();
    } catch (err) {
      state.importCsvFile = null;
      input.value = '';
      renderImportSelectionSummary();
      showToast(err instanceof Error ? err.message : 'Érvénytelen katalógus adatfájl.');
    }
  });

  $('import-zip-input').addEventListener('change', async (e) => {
    const input = /** @type {HTMLInputElement} */ (e.target);
    const file = input.files?.[0] || null;
    if (!file) {
      state.importZipFile = null;
      renderImportSelectionSummary();
      return;
    }
    try {
      await validateImportZipFile(file);
      state.importZipFile = file;
      renderImportSelectionSummary();
    } catch (err) {
      state.importZipFile = null;
      input.value = '';
      renderImportSelectionSummary();
      showToast(err instanceof Error ? err.message : 'Érvénytelen ZIP archívum.');
    }
  });

  bindDesktopDragAndDrop();

  $('backup-reminder-days-select').addEventListener('change', (e) => {
    const days = Number(/** @type {HTMLSelectElement} */ (e.target).value);
    state.settings = saveSettings({
      ...state.settings,
      reminderDays: days
    });
    state.reminderDismissed = false;
    updateBackupReminderBanner();
    showToast(
      days > 0
        ? `Mentési emlékeztető: ${days} naponta.`
        : 'Mentési emlékeztető kikapcsolva.'
    );
  });

  // Settings Editable Types & Conditions
  $('add-type-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = /** @type {HTMLInputElement} */ ($('new-type-input'));
    const val = input.value.trim();
    if (!val) return;
    if (state.settings.types.includes(val)) {
      showToast('Ez a típus már szerepel a listában.');
      return;
    }
    state.settings = saveSettings({
      ...state.settings,
      types: [...state.settings.types, val]
    });
    input.value = '';
    populateSelectOptions();
    renderSettingsView();
  });

  $('add-condition-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = /** @type {HTMLInputElement} */ ($('new-condition-input'));
    const val = input.value.trim();
    if (!val) return;
    if (state.settings.conditions.includes(val)) {
      showToast('Ez az állapot már szerepel a listában.');
      return;
    }
    state.settings = saveSettings({
      ...state.settings,
      conditions: [...state.settings.conditions, val]
    });
    input.value = '';
    populateSelectOptions();
    renderSettingsView();
  });

  $('view-settings').addEventListener('click', (e) => {
    const btn = /** @type {HTMLElement} */ (e.target).closest('[data-remove-option]');
    if (!btn) return;
    const kind = btn.getAttribute('data-remove-option');
    const idx = parseInt(btn.getAttribute('data-option-index') || '-1', 10);
    if (idx < 0) return;

    if (kind === 'types') {
      if (state.settings.types.length <= 1) {
        showToast('Legalább egy típusnak maradnia kell.');
        return;
      }
      const next = state.settings.types.filter((_, i) => i !== idx);
      state.settings = saveSettings({ ...state.settings, types: next });
    } else if (kind === 'conditions') {
      if (state.settings.conditions.length <= 1) {
        showToast('Legalább egy állapotnak maradnia kell.');
        return;
      }
      const next = state.settings.conditions.filter((_, i) => i !== idx);
      state.settings = saveSettings({ ...state.settings, conditions: next });
    }
    populateSelectOptions();
    renderSettingsView();
  });

  $('reset-types-btn').addEventListener('click', async () => {
    const ok = await askConfirmation(
      'Visszaállítod a típusok listáját az alapértelmezett értékekre?',
      'Visszaállítás',
      'Típusok visszaállítása'
    );
    if (!ok) return;
    state.settings = saveSettings({ ...state.settings, types: [...DEFAULT_TYPES] });
    populateSelectOptions();
    renderSettingsView();
  });

  $('reset-conditions-btn').addEventListener('click', async () => {
    const ok = await askConfirmation(
      'Visszaállítod az állapotok listáját az alapértelmezett értékekre?',
      'Visszaállítás',
      'Állapotok visszaállítása'
    );
    if (!ok) return;
    state.settings = saveSettings({ ...state.settings, conditions: [...DEFAULT_CONDITIONS] });
    populateSelectOptions();
    renderSettingsView();
  });

  // Colnect API identification & settings events
  $('form-colnect-identify-btn')?.addEventListener('click', openColnectIdentifyModal);
  $('colnect-close-btn')?.addEventListener('click', () => closeColnectIdentifyModal(true));
  $('colnect-identify-modal')?.addEventListener('click', (e) => {
    if (e.target === $('colnect-identify-modal')) {
      closeColnectIdentifyModal(true);
    }
  });
  $('colnect-search-form')?.addEventListener('submit', runColnectSearch);
  $('colnect-load-more-btn')?.addEventListener('click', () => fetchColnectSearchPage({ append: true }));
  $('colnect-results-list')?.addEventListener('click', (e) => {
    const applyBtn = /** @type {HTMLElement} */ (e.target).closest('[data-colnect-apply]');
    if (!applyBtn) return;
    const idx = parseInt(applyBtn.getAttribute('data-colnect-apply') || '-1', 10);
    const item = state.colnectResults[idx];
    if (item) applyColnectItemToForm(item);
  });

  $('setting-colnect-enabled')?.addEventListener('change', (e) => {
    const enabled = Boolean(/** @type {HTMLInputElement} */ (e.target).checked);
    state.settings = saveSettings({ ...state.settings, colnectEnabled: enabled });
    const btn = $('form-colnect-identify-btn');
    if (btn) btn.hidden = !enabled;
    showToast(enabled ? 'Colnect azonosítás engedélyezve.' : 'Colnect azonosítás elrejtve az űrlapról.');
  });
  $('setting-colnect-include-notes')?.addEventListener('change', (e) => {
    const includeNotes = Boolean(/** @type {HTMLInputElement} */ (e.target).checked);
    state.settings = saveSettings({ ...state.settings, colnectIncludeNotes: includeNotes });
    showToast(
      includeNotes
        ? 'Ország, névérték és leírás átvétele a Megjegyzésbe engedélyezve.'
        : 'A Megjegyzés mező nem töltődik fel Colnect-adatokból.'
    );
  });
  $('setting-colnect-lang')?.addEventListener('change', (e) => {
    const lang = /** @type {HTMLSelectElement} */ (e.target).value;
    state.settings = saveSettings({ ...state.settings, colnectLang: lang });
    showToast(`Colnect nyelv: ${state.settings.colnectLang}`);
  });
  $('setting-colnect-autofill')?.addEventListener('change', (e) => {
    const mode = /** @type {HTMLSelectElement} */ (e.target).value;
    state.settings = saveSettings({ ...state.settings, colnectAutoFillMode: mode });
    showToast(
      state.settings.colnectAutoFillMode === 'overwrite'
        ? 'Colnect adatátvétel: meglévő mezők felülírásával.'
        : 'Colnect adatátvétel: csak az üres mezők kitöltésével.'
    );
  });
  $('setting-colnect-country')?.addEventListener('change', (e) => {
    const input = /** @type {HTMLInputElement} */ (e.target);
    state.settings = saveSettings({ ...state.settings, colnectDefaultCountry: input.value });
    input.value = state.settings.colnectDefaultCountry;
    showToast(
      state.settings.colnectDefaultCountry
        ? `Alapértelmezett Colnect ország: ${state.settings.colnectDefaultCountry}`
        : 'Alapértelmezett Colnect országszűrő törölve.'
    );
  });
  $('setting-colnect-page-size')?.addEventListener('change', (e) => {
    const pageSize = Number(/** @type {HTMLSelectElement} */ (e.target).value);
    state.settings = saveSettings({ ...state.settings, colnectPageSize: pageSize });
    showToast(`Colnect találatok száma oldalanként: ${state.settings.colnectPageSize}`);
  });
  $('setting-colnect-timeout')?.addEventListener('change', (e) => {
    const timeoutMs = Number(/** @type {HTMLSelectElement} */ (e.target).value);
    state.settings = saveSettings({ ...state.settings, colnectTimeoutMs: timeoutMs });
    showToast(`Colnect szerver időtúllépés: ${Math.round(state.settings.colnectTimeoutMs / 1000)} másodperc`);
  });
  $('setting-colnect-load-thumbs')?.addEventListener('change', (e) => {
    const loadThumbs = Boolean(/** @type {HTMLInputElement} */ (e.target).checked);
    state.settings = saveSettings({ ...state.settings, colnectLoadThumbs: loadThumbs });
    showToast(
      loadThumbs
        ? 'Colnect előnézeti képek betöltése bekapcsolva.'
        : 'Colnect előnézeti képek betöltése kikapcsolva.'
    );
  });
  $('colnect-test-btn')?.addEventListener('click', () => refreshColnectServerStatus({ probe: true }));

  // PWA Install & Update events
  $('top-install-btn').addEventListener('click', triggerPwaInstall);
  $('settings-install-btn').addEventListener('click', triggerPwaInstall);
  $('check-updates-btn').addEventListener('click', checkForUpdatesManually);
  $('update-apply-btn').addEventListener('click', applyWaitingUpdate);
  $('settings-ios-guide-btn').addEventListener('click', () => openInstallGuideModal('ios'));
  $('ios-close-btn').addEventListener('click', closeInstallGuideModal);
  $('ios-modal').addEventListener('click', (e) => {
    if (e.target === $('ios-modal')) closeInstallGuideModal();
  });

  // Global keyboard handler: Escape & Modal Focus Trap (Tab / Shift+Tab)
  document.addEventListener('keydown', (e) => {
    const topFrame = modalStack.length > 0 ? modalStack[modalStack.length - 1] : null;
    if (!topFrame) return;

    const topModal = $(topFrame.modalId);
    if (!topModal || topModal.hidden) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      if (topFrame.modalId === 'lightbox-modal') {
        closeLightbox();
      } else if (topFrame.modalId === 'confirm-modal') {
        closeConfirm(false, true);
      } else if (topFrame.modalId === 'duplicate-modal') {
        closeDuplicateModal({ action: 'edit-back' }, true);
      } else if (topFrame.modalId === 'image-duplicate-modal') {
        closeImageDuplicateModal({ action: 'dismiss' }, true);
      } else if (topFrame.modalId === 'colnect-identify-modal') {
        closeColnectIdentifyModal(true);
      } else if (topFrame.modalId === 'ios-modal') {
        closeInstallGuideModal();
      } else if (topFrame.modalId === 'detail-modal') {
        closeDetailModal({ restoreFocus: true });
      }
      return;
    }

    if (e.key === 'Tab') {
      const focusables = getModalFocusableElements(topModal);
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const current = document.activeElement;

      if (e.shiftKey) {
        if (current === first || !topModal.contains(current)) {
          e.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (current === last || !topModal.contains(current)) {
        e.preventDefault();
        first.focus({ preventScroll: true });
      }
    }
  });

  window.addEventListener('online', updateOnlineStatus);
  window.addEventListener('offline', updateOnlineStatus);
}

function clearActiveDropzone() {
  if (activeDropzoneEl) {
    activeDropzoneEl.classList.remove('is-drag-over');
    activeDropzoneEl = null;
  }
  document.querySelectorAll('.is-drag-over').forEach((el) => {
    el.classList.remove('is-drag-over');
  });
}

function setActiveDropzone(nextEl) {
  if (activeDropzoneEl === nextEl) return;
  if (activeDropzoneEl) {
    activeDropzoneEl.classList.remove('is-drag-over');
  }
  activeDropzoneEl = nextEl || null;
  if (activeDropzoneEl) {
    activeDropzoneEl.classList.add('is-drag-over');
  }
}

function getActiveDropzoneForEvent(target) {
  if (modalStack.length > 0) return null;
  const el = target instanceof Element ? target : null;
  if (!el) return null;

  if (state.activeView === 'form') {
    return /** @type {HTMLElement | null} */ (el.closest('#front-photo-slot, #back-photo-slot'));
  }

  if (state.activeView === 'settings') {
    return /** @type {HTMLElement | null} */ (
      el.closest('#import-csv-box, #import-zip-box, #import-dropzone')
    );
  }

  return null;
}

function bindDesktopDragAndDrop() {
  document.addEventListener('dragenter', (e) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    setActiveDropzone(getActiveDropzoneForEvent(e.target));
  });

  document.addEventListener('dragover', (e) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    const zone = getActiveDropzoneForEvent(e.target);
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
    setActiveDropzone(zone);
  });

  document.addEventListener('dragleave', (e) => {
    if (e.relatedTarget === null) {
      clearActiveDropzone();
    }
  });

  document.addEventListener('dragend', clearActiveDropzone);
  window.addEventListener('blur', clearActiveDropzone);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearActiveDropzone();
  });

  document.addEventListener('drop', async (e) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();

    const targetZone = getActiveDropzoneForEvent(e.target);
    clearActiveDropzone();

    const dt = e.dataTransfer;
    if (hasDraggedDirectory(dt)) {
      showToast('Mappák nem tölthetők fel — húzz be egyedi fájlokat.');
      return;
    }

    if (modalStack.length > 0) {
      showToast('Zárd be a megnyitott ablakot, mielőtt fájlt húzol be.');
      return;
    }

    const files = dt?.files ? Array.from(dt.files) : [];
    if (files.length === 0) {
      showToast('Nem érkezett feldolgozható fájl.');
      return;
    }

    if (!targetZone) {
      const kind = classifyOutOfZoneDrop(files);
      if (state.activeView === 'form') {
        showToast('Húzd a képet közvetlenül az Előlap vagy a Hátoldal mezőbe.');
      } else if (kind === 'import') {
        showToast('Mentés visszatöltéséhez nyisd meg a Beállítások → Importálás részt.');
      } else if (kind === 'image') {
        showToast('Kép feltöltéséhez nyiss meg egy bélyeget szerkesztésre, vagy hozz létre új tételt.');
      } else {
        showToast('Nem támogatott fájl. Képeket az űrlapon, katalógusmentést (CSV/TSV/JSON/XML/ZIP) a Beállításokban tölthetsz fel.');
      }
      return;
    }

    const zoneType = targetZone.getAttribute('data-dropzone');
    if (zoneType === 'photo-front' || zoneType === 'photo-back') {
      if (files.length > 1) {
        showToast('Egyszerre csak egy képfájl húzható ebbe a mezőbe.');
        return;
      }
      const side = zoneType === 'photo-back' ? 'back' : 'front';
      await handlePhotoSelected(side, files[0]);
      return;
    }

    if (zoneType === 'import-csv' || zoneType === 'import-zip' || zoneType === 'import-package') {
      if (state.importInProgress) {
        showToast('Egy importálás már folyamatban van.');
        return;
      }
      const slot = zoneType === 'import-csv' ? 'csv' : zoneType === 'import-zip' ? 'zip' : 'package';
      try {
        const classified = await classifyAndValidateCatalogImportFiles(files, slot);
        applyImportSelection(classified, {
          replaceCsv: slot === 'csv' || Boolean(classified.csvFile),
          replaceZip: slot === 'zip' || Boolean(classified.zipFile)
        });
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Érvénytelen importfájl.');
      }
    }
  });
}

function resetAllFilters() {
  state.search = '';
  state.filterType = '';
  state.filterCondition = '';
  state.filterSeries = '';
  $('search-input').value = '';
  $('search-clear-btn').hidden = true;
  $('filter-type').value = '';
  $('filter-condition').value = '';
  $('filter-series').value = '';
  scheduleListQuery(true, { resetScroll: true });
}

function isFormOpenOrDirty() {
  return state.activeView === 'form' || state.formDirty;
}

function showUpdateToast(worker = null) {
  if (worker) {
    state.waitingWorker = worker;
  }
  const toast = $('update-toast');
  if (toast) {
    toast.hidden = false;
  }
}

function applyWaitingUpdate() {
  state.userRequestedReload = true;

  if (state.controllerChangedPendingReload) {
    if (!state.refreshing) {
      state.refreshing = true;
      window.location.reload();
    }
    return;
  }

  const waiting = state.waitingWorker || state.swRegistration?.waiting || null;
  if (waiting) {
    waiting.postMessage('SKIP_WAITING');
  } else if (!state.refreshing) {
    state.refreshing = true;
    window.location.reload();
  }
}

function waitForWorkerInstall(worker) {
  return new Promise((resolve) => {
    if (!worker) {
      resolve(false);
      return;
    }
    if (worker.state === 'installed') {
      resolve(Boolean(navigator.serviceWorker.controller));
      return;
    }
    if (worker.state === 'redundant' || worker.state === 'activated') {
      resolve(false);
      return;
    }

    const timeout = window.setTimeout(() => {
      worker.removeEventListener('statechange', onStateChange);
      resolve(false);
    }, 8000);

    const onStateChange = () => {
      if (worker.state === 'installed') {
        clearTimeout(timeout);
        worker.removeEventListener('statechange', onStateChange);
        resolve(Boolean(navigator.serviceWorker.controller));
      } else if (worker.state === 'redundant' || worker.state === 'activated') {
        clearTimeout(timeout);
        worker.removeEventListener('statechange', onStateChange);
        resolve(false);
      }
    };

    worker.addEventListener('statechange', onStateChange);
  });
}

async function checkForUpdatesManually() {
  const btn = /** @type {HTMLButtonElement} */ ($('check-updates-btn'));
  const statusEl = $('update-check-status');
  const setStatus = (text) => {
    if (statusEl) {
      statusEl.textContent = text;
      statusEl.hidden = false;
    }
  };

  if (!('serviceWorker' in navigator) || !state.swRegistration) {
    setStatus('A frissítés-ellenőrzés ebben a böngészőkörnyezetben nem elérhető.');
    showToast('A frissítés-ellenőrzés nem érhető el.');
    return;
  }

  btn.disabled = true;
  setStatus('Frissítések keresése…');

  try {
    await state.swRegistration.update();

    if (state.swRegistration.waiting && navigator.serviceWorker.controller) {
      showUpdateToast(state.swRegistration.waiting);
      setStatus('Új verzió érhető el.');
      showToast('Új verzió érhető el');
      return;
    }

    if (state.swRegistration.installing) {
      const hasUpdate = await waitForWorkerInstall(state.swRegistration.installing);
      if (hasUpdate) {
        const waiting = state.swRegistration.waiting || state.swRegistration.installing;
        showUpdateToast(waiting);
        setStatus('Új verzió érhető el.');
        showToast('Új verzió érhető el');
        return;
      }
    }

    setStatus('Naprakész vagy.');
    showToast('Naprakész vagy');
  } catch {
    setStatus('Nem sikerült ellenőrizni a frissítéseket.');
    showToast('Nem sikerült ellenőrizni a frissítéseket.');
  } finally {
    btn.disabled = false;
  }
}

function attachRegistrationListeners(registration) {
  state.swRegistration = registration;

  if (registration.waiting && navigator.serviceWorker.controller) {
    showUpdateToast(registration.waiting);
  }

  registration.addEventListener('updatefound', () => {
    const newWorker = registration.installing;
    if (!newWorker) return;

    newWorker.addEventListener('statechange', () => {
      if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
        showUpdateToast(newWorker);
      }
    });
  });
}

function initPwa() {
  state.isInstalled = isStandaloneDisplayMode(window);
  state.installPlatform = detectInstallPlatform(window.navigator);
  state.isIOS = state.installPlatform === 'ios';

  const standaloneMediaQuery =
    typeof window.matchMedia === 'function' ? window.matchMedia('(display-mode: standalone)') : null;
  if (standaloneMediaQuery && typeof standaloneMediaQuery.addEventListener === 'function') {
    standaloneMediaQuery.addEventListener('change', () => {
      state.isInstalled = isStandaloneDisplayMode(window);
      updatePwaInstallUI();
    });
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    updatePwaInstallUI();
  });

  window.addEventListener('appinstalled', () => {
    state.isInstalled = true;
    state.deferredInstallPrompt = null;
    const guideModal = $('ios-modal');
    if (guideModal && !guideModal.hidden) {
      closeInstallGuideModal();
    }
    updatePwaInstallUI();
  });

  if ('serviceWorker' in navigator) {
    let hadController = Boolean(navigator.serviceWorker.controller);

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) {
        hadController = true;
        return;
      }
      if (state.refreshing) return;

      if (!state.userRequestedReload && isFormOpenOrDirty()) {
        state.controllerChangedPendingReload = true;
        showUpdateToast(state.waitingWorker);
        return;
      }

      state.refreshing = true;
      window.location.reload();
    });

    window.addEventListener('load', async () => {
      try {
        const registration = await navigator.serviceWorker.register('./service-worker.js', {
          updateViaCache: 'none'
        });
        attachRegistrationListeners(registration);

        registration.update().catch(() => {});

        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible' && state.swRegistration) {
            state.swRegistration.update().catch(() => {});
          }
        });

        window.setInterval(() => {
          if (state.swRegistration) {
            state.swRegistration.update().catch(() => {});
          }
        }, UPDATE_CHECK_INTERVAL_MS);
      } catch {
        // Ignore registration error in restricted preview environments
      }
    });
  }

  updatePwaInstallUI();
}

async function bootstrap() {
  initPwa();
  updateOnlineStatus();
  bindEvents();

  try {
    await openDB();
    state.storageStatus = await requestPersistentStorage();
    await reloadCatalogData();
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Hiba az adatbázis inicializálásakor.');
  }
}

bootstrap();
