import {
  DEFAULT_CONDITIONS,
  DEFAULT_TYPES,
  deleteStampWithImages,
  getAllImages,
  getAllStamps,
  getImagesForStamp,
  getMeta,
  getSettings,
  getThumbnailBlob,
  openDB,
  parseIdSequence,
  previewNextId,
  requestPersistentStorage,
  saveSettings,
  saveStampWithImages,
  shouldShowBackupReminder
} from './db.js';
import { exportCollection, importCollection, validateCsvFileSize } from './export.js';
import { APP_VERSION } from './version.js';

const VERSION_PLACEHOLDER = '__' + 'APP_VERSION' + '__';
const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;

function getDisplayVersion() {
  return !APP_VERSION || APP_VERSION === VERSION_PLACEHOLDER ? 'fejlesztői verzió' : APP_VERSION;
}

const state = {
  activeView: 'list', // 'list' | 'form' | 'summary' | 'settings'
  listMode: 'items', // 'items' | 'series'
  stamps: /** @type {Array<Record<string, any>>} */ ([]),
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
  editingId: /** @type {string|null} */ (null),
  editingCreatedAt: /** @type {string|null} */ (null),
  frontAction: /** @type {'keep'|'set'|'delete'} */ ('keep'),
  frontBlob: /** @type {Blob|null} */ (null),
  frontPreviewUrl: /** @type {string|null} */ (null),
  backAction: /** @type {'keep'|'set'|'delete'} */ ('keep'),
  backBlob: /** @type {Blob|null} */ (null),
  backPreviewUrl: /** @type {string|null} */ (null),

  // Detail modal state
  detailStampId: /** @type {string|null} */ (null),
  detailObjectUrls: /** @type {string[]} */ ([]),

  // PWA install & update state
  deferredInstallPrompt: /** @type {any} */ (null),
  isInstalled: false,
  isIOS: false,
  appVersion: getDisplayVersion(),
  swRegistration: /** @type {ServiceWorkerRegistration | null} */ (null),
  waitingWorker: /** @type {ServiceWorker | null} */ (null),
  userRequestedReload: false,
  controllerChangedPendingReload: false,
  refreshing: false,
  formDirty: false
};

/** @type {Map<string, string | null>} */
const thumbUrlCache = new Map();
/** @type {IntersectionObserver | null} */
let thumbObserver = null;
/** @type {number | null} */
let toastTimer = null;
/** @type {((confirmed: boolean) => void) | null} */
let confirmResolver = null;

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

function askConfirmation(message, okLabel = 'Törlés', title = 'Megerősítés') {
  return new Promise((resolve) => {
    confirmResolver = resolve;
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    $('confirm-ok-btn').textContent = okLabel;
    $('confirm-modal').hidden = false;
    $('confirm-ok-btn').focus();
  });
}

function closeConfirm(result) {
  $('confirm-modal').hidden = true;
  if (confirmResolver) {
    const fn = confirmResolver;
    confirmResolver = null;
    fn(result);
  }
}

function invalidateThumbCache(stampId) {
  if (!stampId) return;
  const cached = thumbUrlCache.get(stampId);
  if (cached) {
    URL.revokeObjectURL(cached);
  }
  thumbUrlCache.delete(stampId);
}

function clearAllThumbCache() {
  for (const url of thumbUrlCache.values()) {
    if (url) URL.revokeObjectURL(url);
  }
  thumbUrlCache.clear();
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
function setActiveView(viewName) {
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
    renderListView();
  } else if (viewName === 'summary') {
    renderSummaryView();
  } else if (viewName === 'settings') {
    renderSettingsView();
  }

  window.scrollTo({ top: 0, behavior: 'auto' });
}

function updateBackupReminderBanner() {
  const banner = $('backup-reminder-banner');
  if (!banner) return;
  const shouldShow = !state.reminderDismissed && shouldShowBackupReminder(state.stamps.length);
  if (shouldShow) {
    const days = state.settings.reminderDays ?? 7;
    const desc = $('backup-reminder-desc');
    if (desc) {
      desc.textContent = `Több mint ${days} napja nem készült export a legutóbbi módosítás óta.`;
    }
  }
  banner.hidden = !shouldShow;
}

// Filtering & Sorting
function getUniqueSeriesList() {
  const set = new Set();
  for (const s of state.stamps) {
    const name = String(s.sorozatNeve || '').trim();
    if (name) set.add(name);
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b, 'hu'));
}

function populateSelectOptions() {
  const allTypes = new Set(state.settings.types);
  const allConditions = new Set(state.settings.conditions);
  for (const s of state.stamps) {
    if (s.tipus) allTypes.add(s.tipus);
    if (s.allapot) allConditions.add(s.allapot);
  }

  // Filter dropdowns
  const typeFilter = /** @type {HTMLSelectElement} */ ($('filter-type'));
  const prevType = typeFilter.value;
  typeFilter.innerHTML = '<option value="">Minden típus</option>';
  for (const t of allTypes) {
    const opt = document.createElement('option');
    opt.value = t;
    opt.textContent = t;
    typeFilter.appendChild(opt);
  }
  typeFilter.value = allTypes.has(prevType) ? prevType : '';

  const condFilter = /** @type {HTMLSelectElement} */ ($('filter-condition'));
  const prevCond = condFilter.value;
  condFilter.innerHTML = '<option value="">Minden állapot</option>';
  for (const c of allConditions) {
    const opt = document.createElement('option');
    opt.value = c;
    opt.textContent = c;
    condFilter.appendChild(opt);
  }
  condFilter.value = allConditions.has(prevCond) ? prevCond : '';

  const seriesFilter = /** @type {HTMLSelectElement} */ ($('filter-series'));
  const prevSeries = seriesFilter.value;
  const seriesList = getUniqueSeriesList();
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

  // Form dropdowns & datalist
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

function getFilteredAndSortedStamps() {
  const q = state.search.trim().toLowerCase();

  const filtered = state.stamps.filter((s) => {
    if (state.filterType && s.tipus !== state.filterType) return false;
    if (state.filterCondition && s.allapot !== state.filterCondition) return false;
    if (state.filterSeries && String(s.sorozatNeve || '').trim() !== state.filterSeries) return false;

    if (q) {
      const haystack = [
        s.id,
        s.ev,
        s.megnevezes,
        s.sorozatNeve,
        s.tipus,
        s.allapot,
        s.katalogusszam,
        s.blokkSorszam,
        s.hely,
        s.megjegyzes
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(q)) return false;
    }

    return true;
  });

  filtered.sort((a, b) => {
    switch (state.sortBy) {
      case 'id-asc':
        return parseIdSequence(a.id) - parseIdSequence(b.id) || String(a.id).localeCompare(String(b.id), 'hu');
      case 'id-desc':
        return parseIdSequence(b.id) - parseIdSequence(a.id) || String(b.id).localeCompare(String(a.id), 'hu');
      case 'ev-asc': {
        const ya = parseInt(a.ev, 10) || 999999;
        const yb = parseInt(b.ev, 10) || 999999;
        return ya - yb || String(a.megnevezes).localeCompare(String(b.megnevezes), 'hu');
      }
      case 'ev-desc': {
        const ya = parseInt(a.ev, 10) || -1;
        const yb = parseInt(b.ev, 10) || -1;
        return yb - ya || String(a.megnevezes).localeCompare(String(b.megnevezes), 'hu');
      }
      case 'nev-asc':
        return String(a.megnevezes || '').localeCompare(String(b.megnevezes || ''), 'hu');
      case 'ertek-desc': {
        const va = Number(a.becsultErtek) || -1;
        const vb = Number(b.becsultErtek) || -1;
        return vb - va;
      }
      case 'modositva-desc':
      default:
        return String(b.modositva || '').localeCompare(String(a.modositva || ''));
    }
  });

  return filtered;
}

// Lazy thumbnail loader
function setupLazyThumbnails(container) {
  if (thumbObserver) {
    thumbObserver.disconnect();
    thumbObserver = null;
  }

  const slots = container.querySelectorAll('.stamp-thumb[data-stamp-uuid]');
  if (slots.length === 0) return;

  const loadSlot = async (slot) => {
    const stampUuid = slot.getAttribute('data-stamp-uuid');
    const stampId = slot.getAttribute('data-stamp-id') || null;
    if (!stampUuid || slot.dataset.loaded === '1') return;
    slot.dataset.loaded = '1';

    if (thumbUrlCache.has(stampUuid)) {
      const cachedUrl = thumbUrlCache.get(stampUuid);
      if (cachedUrl) {
        renderThumbImg(slot, cachedUrl);
      }
      return;
    }

    try {
      const blob = await getThumbnailBlob(stampUuid, stampId);
      if (!blob) {
        thumbUrlCache.set(stampUuid, null);
        return;
      }
      const url = URL.createObjectURL(blob);
      thumbUrlCache.set(stampUuid, url);
      if (slot.isConnected) {
        renderThumbImg(slot, url);
      }
    } catch {
      // Keep clean placeholder if blob fails
    }
  };

  if ('IntersectionObserver' in window) {
    thumbObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            thumbObserver?.unobserve(entry.target);
            loadSlot(entry.target);
          }
        }
      },
      { rootMargin: '200px 0px' }
    );

    slots.forEach((slot) => thumbObserver.observe(slot));
  } else {
    slots.forEach((slot) => loadSlot(slot));
  }
}

function renderThumbImg(slot, url) {
  slot.innerHTML = '';
  const img = document.createElement('img');
  img.src = url;
  img.alt = '';
  img.loading = 'lazy';
  slot.appendChild(img);
}

// Render List & Series Views
function renderListView() {
  populateSelectOptions();
  updateBackupReminderBanner();

  const filtered = getFilteredAndSortedStamps();
  const totalPieces = filtered.reduce((acc, s) => acc + (Number(s.db) || 1), 0);
  $('list-subtitle').textContent = `${formatNumber(filtered.length)} tétel · ${formatNumber(totalPieces)} db`;

  const hasFilters = Boolean(
    state.search.trim() || state.filterType || state.filterCondition || state.filterSeries
  );
  $('active-filters-bar').hidden = !hasFilters;
  if (hasFilters) {
    $('active-filters-text').textContent = `Szűrt találat: ${formatNumber(filtered.length)} tétel`;
  }

  $('mode-items-btn').classList.toggle('is-active', state.listMode === 'items');
  $('mode-items-btn').setAttribute('aria-selected', String(state.listMode === 'items'));
  $('mode-series-btn').classList.toggle('is-active', state.listMode === 'series');
  $('mode-series-btn').setAttribute('aria-selected', String(state.listMode === 'series'));

  const listContainer = $('stamp-list-container');
  const seriesContainer = $('series-list-container');
  const emptyState = $('empty-state');

  if (filtered.length === 0) {
    listContainer.innerHTML = '';
    seriesContainer.innerHTML = '';
    listContainer.hidden = true;
    seriesContainer.hidden = true;
    emptyState.hidden = false;

    if (state.stamps.length === 0) {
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
    return;
  }

  emptyState.hidden = true;

  if (state.listMode === 'items') {
    seriesContainer.hidden = true;
    listContainer.hidden = false;
    renderItemsGrid(listContainer, filtered);
  } else {
    listContainer.hidden = true;
    seriesContainer.hidden = false;
    renderSeriesGroups(seriesContainer, filtered);
  }
}

function renderItemsGrid(container, stamps) {
  container.innerHTML = stamps
    .map((s) => {
      const metaParts = [];
      if (s.sorozatNeve) metaParts.push(s.sorozatNeve);
      if (s.tipus) metaParts.push(s.tipus);
      if (s.allapot) metaParts.push(s.allapot);
      metaParts.push(`${s.db || 1} db`);

      const valueText = formatCurrency(s.becsultErtek);
      const idYearParts = [
        `<span class="mono-id">${escapeHtml(s.id)}</span>`,
        s.ev ? `<span class="tabular">${escapeHtml(s.ev)}</span>` : '',
        s.katalogusszam ? `<span>${escapeHtml(s.katalogusszam)}</span>` : ''
      ]
        .filter(Boolean)
        .join('<span>·</span>');

      return `
        <button type="button" class="stamp-card" data-open-id="${escapeHtml(s.id)}">
          <div class="stamp-thumb" data-stamp-uuid="${escapeHtml(s.uuid || s.id)}" data-stamp-id="${escapeHtml(s.id)}">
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
            <h3 class="stamp-card-title">${escapeHtml(s.megnevezes)}</h3>
            <div class="stamp-card-meta">${escapeHtml(metaParts.join(' · '))}</div>
          </div>
        </button>
      `;
    })
    .join('');

  setupLazyThumbnails(container);
}

function renderSeriesGroups(container, stamps) {
  /** @type {Map<string, Array<Record<string, any>>>} */
  const groups = new Map();
  const UNGROUPED_KEY = '__NO_SERIES__';

  for (const s of stamps) {
    const key = String(s.sorozatNeve || '').trim() || UNGROUPED_KEY;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }

  const keys = Array.from(groups.keys()).sort((a, b) => {
    if (a === UNGROUPED_KEY) return 1;
    if (b === UNGROUPED_KEY) return -1;
    return a.localeCompare(b, 'hu');
  });

  container.innerHTML = keys
    .map((key) => {
      const items = groups.get(key) || [];
      const totalDb = items.reduce((acc, s) => acc + (Number(s.db) || 1), 0);
      const isOpen = state.expandedSeries.has(key) || keys.length === 1;
      const displayName = key === UNGROUPED_KEY ? 'Sorozat nélküli tételek' : key;

      const years = items
        .map((i) => parseInt(i.ev, 10))
        .filter((y) => !Number.isNaN(y));
      const yearSpan =
        years.length > 0
          ? Math.min(...years) === Math.max(...years)
            ? `${Math.min(...years)}`
            : `${Math.min(...years)}–${Math.max(...years)}`
          : '';

      const metaLine = [
        `${formatNumber(items.length)} tétel`,
        `${formatNumber(totalDb)} db`,
        yearSpan
      ]
        .filter(Boolean)
        .join(' · ');

      const rowsHtml = items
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
        .join('');

      const quickAddBtn =
        key !== UNGROUPED_KEY
          ? `<button type="button" class="btn btn-secondary btn-compact series-quick-add" data-add-series="${escapeHtml(key)}">+ Új tétel ehhez a sorozathoz</button>`
          : '';

      return `
        <div class="series-group ${isOpen ? 'is-open' : ''}">
          <button
            type="button"
            class="series-group-header"
            data-toggle-series="${escapeHtml(key)}"
            aria-expanded="${isOpen ? 'true' : 'false'}"
          >
            <div>
              <div class="series-group-title">${escapeHtml(displayName)}</div>
              <div class="series-group-meta">${escapeHtml(metaLine)}</div>
            </div>
            <svg class="series-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <path d="m6 9 6 6 6-6"/>
            </svg>
          </button>
          <div class="series-group-items" ${isOpen ? '' : 'hidden'}>
            ${rowsHtml}
            ${quickAddBtn}
          </div>
        </div>
      `;
    })
    .join('');
}

// Form Management
function resetFormImagesState() {
  if (state.frontPreviewUrl) URL.revokeObjectURL(state.frontPreviewUrl);
  if (state.backPreviewUrl) URL.revokeObjectURL(state.backPreviewUrl);
  state.frontAction = 'keep';
  state.frontBlob = null;
  state.frontPreviewUrl = null;
  state.backAction = 'keep';
  state.backBlob = null;
  state.backPreviewUrl = null;

  $('front-camera-input').value = '';
  $('front-file-input').value = '';
  $('back-camera-input').value = '';
  $('back-file-input').value = '';

  updatePhotoSlotUI('front', null, '');
  updatePhotoSlotUI('back', null, '');
}

function updatePhotoSlotUI(side, url, metaText) {
  const img = /** @type {HTMLImageElement} */ ($(`${side}-preview-img`));
  const placeholder = $(`${side}-preview-placeholder`);
  const removeBtn = $(`${side}-remove-btn`);
  const metaEl = $(`${side}-photo-meta`);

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
}

async function openNewStampForm(prefill = null) {
  populateSelectOptions();
  resetFormImagesState();

  state.editingId = null;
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
  tipusSelect.value = prefill?.tipus && hasOption(tipusSelect, prefill.tipus)
    ? prefill.tipus
    : state.settings.types[0] || DEFAULT_TYPES[0];

  const allapotSelect = /** @type {HTMLSelectElement} */ ($('field-allapot'));
  allapotSelect.value = prefill?.allapot && hasOption(allapotSelect, prefill.allapot)
    ? prefill.allapot
    : state.settings.conditions[0] || DEFAULT_CONDITIONS[0];

  $('field-katalogusszam').value = prefill?.katalogusszam || '';
  $('field-blokkSorszam').value = prefill?.blokkSorszam || '';
  $('field-hely').value = prefill?.hely || '';
  $('field-becsultErtek').value =
    prefill?.becsultErtek !== null && prefill?.becsultErtek !== undefined ? String(prefill.becsultErtek) : '';
  $('field-megjegyzes').value = prefill?.megjegyzes || '';

  setActiveView('form');
}

function hasOption(selectEl, value) {
  return Array.from(selectEl.options).some((opt) => opt.value === value);
}

async function openEditStampForm(stampId) {
  const stamp = state.stamps.find((s) => s.id === stampId);
  if (!stamp) return;

  populateSelectOptions();
  resetFormImagesState();

  state.editingId = stamp.id;
  state.editingCreatedAt = stamp.letrehozva || null;
  state.formDirty = false;

  $('heading-form').textContent = 'Bélyeg szerkesztése';
  $('form-id-display').textContent = stamp.id;

  $('field-megnevezes').value = stamp.megnevezes || '';
  $('field-ev').value = stamp.ev || '';
  $('field-db').value = String(stamp.db || 1);
  $('field-sorozatNeve').value = stamp.sorozatNeve || '';
  $('field-tipus').value = stamp.tipus || state.settings.types[0];
  $('field-allapot').value = stamp.allapot || state.settings.conditions[0];
  $('field-katalogusszam').value = stamp.katalogusszam || '';
  $('field-blokkSorszam').value = stamp.blokkSorszam || '';
  $('field-hely').value = stamp.hely || '';
  $('field-becsultErtek').value =
    stamp.becsultErtek !== null && stamp.becsultErtek !== undefined ? String(stamp.becsultErtek) : '';
  $('field-megjegyzes').value = stamp.megjegyzes || '';

  setActiveView('form');

  try {
    const imgs = await getImagesForStamp(stamp.uuid, stamp.id);
    if (imgs.front && imgs.front.blob) {
      state.frontPreviewUrl = URL.createObjectURL(imgs.front.blob);
      const kb = Math.round(imgs.front.blob.size / 1024);
      updatePhotoSlotUI('front', state.frontPreviewUrl, `Mentett kép · ${kb} KB`);
    }
    if (imgs.back && imgs.back.blob) {
      state.backPreviewUrl = URL.createObjectURL(imgs.back.blob);
      const kb = Math.round(imgs.back.blob.size / 1024);
      updatePhotoSlotUI('back', state.backPreviewUrl, `Mentett kép · ${kb} KB`);
    }
  } catch {
    // ignore image load issue
  }
}

async function handlePhotoSelected(side, file) {
  if (!file) return;
  try {
    showToast('Kép feldolgozása…');
    const { blob, width, height } = await resizeImageToJpeg(file, 800, 0.8);
    const kb = Math.max(1, Math.round(blob.size / 1024));
    const url = URL.createObjectURL(blob);

    if (side === 'front') {
      if (state.frontPreviewUrl) URL.revokeObjectURL(state.frontPreviewUrl);
      state.frontAction = 'set';
      state.frontBlob = blob;
      state.frontPreviewUrl = url;
    } else {
      if (state.backPreviewUrl) URL.revokeObjectURL(state.backPreviewUrl);
      state.backAction = 'set';
      state.backBlob = blob;
      state.backPreviewUrl = url;
    }

    state.formDirty = true;
    updatePhotoSlotUI(side, url, `${width}×${height} px · ${kb} KB`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Nem sikerült feldolgozni a képet.');
  }
}

function removeFormPhoto(side) {
  if (side === 'front') {
    if (state.frontPreviewUrl) URL.revokeObjectURL(state.frontPreviewUrl);
    state.frontAction = 'delete';
    state.frontBlob = null;
    state.frontPreviewUrl = null;
    $('front-camera-input').value = '';
    $('front-file-input').value = '';
  } else {
    if (state.backPreviewUrl) URL.revokeObjectURL(state.backPreviewUrl);
    state.backAction = 'delete';
    state.backBlob = null;
    state.backPreviewUrl = null;
    $('back-camera-input').value = '';
    $('back-file-input').value = '';
  }
  state.formDirty = true;
  updatePhotoSlotUI(side, null, '');
}

async function handleFormSubmit(e) {
  e.preventDefault();

  const megnevezes = $('field-megnevezes').value.trim();
  if (!megnevezes) {
    showToast('Add meg a bélyeg megnevezését!');
    $('field-megnevezes').focus();
    return;
  }

  const saveBtn = /** @type {HTMLButtonElement} */ ($('form-save-btn'));
  saveBtn.disabled = true;

  try {
    const rawVal = $('field-becsultErtek').value.trim();
    const stampPayload = {
      id: state.editingId || undefined,
      letrehozva: state.editingCreatedAt || undefined,
      ev: $('field-ev').value.trim(),
      megnevezes,
      sorozatNeve: $('field-sorozatNeve').value.trim(),
      tipus: $('field-tipus').value,
      allapot: $('field-allapot').value,
      db: Math.max(1, parseInt($('field-db').value, 10) || 1),
      katalogusszam: $('field-katalogusszam').value.trim(),
      blokkSorszam: $('field-blokkSorszam').value.trim(),
      hely: $('field-hely').value.trim(),
      becsultErtek: rawVal === '' ? null : Number(rawVal),
      megjegyzes: $('field-megjegyzes').value.trim()
    };

    const saved = await saveStampWithImages(stampPayload, {
      frontAction: state.frontAction,
      frontBlob: state.frontBlob,
      backAction: state.backAction,
      backBlob: state.backBlob
    });

    invalidateThumbCache(saved.uuid || saved.id);
    state.formDirty = false;
    resetFormImagesState();
    await reloadStamps();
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

function closeDetailModal() {
  $('detail-modal').hidden = true;
  state.detailStampId = null;
  cleanupDetailUrls();
}

async function openDetailModal(stampId) {
  const stamp = state.stamps.find((s) => s.id === stampId);
  if (!stamp) return;

  cleanupDetailUrls();
  state.detailStampId = stamp.id;

  $('detail-id').textContent = stamp.id;
  $('detail-title').textContent = stamp.megnevezes;

  const detailBody = $('detail-body');
  detailBody.innerHTML = '<p class="muted-text">Adatok betöltése…</p>';
  $('detail-modal').hidden = false;

  const imgs = await getImagesForStamp(stamp.uuid, stamp.id);
  const photoBlocks = [];

  if (imgs.front && imgs.front.blob) {
    const url = URL.createObjectURL(imgs.front.blob);
    state.detailObjectUrls.push(url);
    photoBlocks.push(`
      <button type="button" class="detail-photo-btn" data-zoom-url="${url}">
        <img src="${url}" alt="${escapeHtml(stamp.megnevezes)} előlap" />
        <span class="detail-photo-caption">Előlap (koppints a nagyításhoz)</span>
      </button>
    `);
  }

  if (imgs.back && imgs.back.blob) {
    const url = URL.createObjectURL(imgs.back.blob);
    state.detailObjectUrls.push(url);
    photoBlocks.push(`
      <button type="button" class="detail-photo-btn" data-zoom-url="${url}">
        <img src="${url}" alt="${escapeHtml(stamp.megnevezes)} hátoldal" />
        <span class="detail-photo-caption">Hátoldal (koppints a nagyításhoz)</span>
      </button>
    `);
  }

  const photosHtml = photoBlocks.length > 0 ? `<div class="detail-photos">${photoBlocks.join('')}</div>` : '';

  const fields = [
    { label: 'Év', value: stamp.ev || '—' },
    { label: 'Darabszám', value: `${formatNumber(stamp.db || 1)} db` },
    { label: 'Sorozat neve', value: stamp.sorozatNeve || '—', full: true },
    { label: 'Típus', value: stamp.tipus || '—' },
    { label: 'Állapot', value: stamp.allapot || '—' },
    { label: 'Katalógusszám', value: stamp.katalogusszam || '—' },
    { label: 'Blokk sorszám', value: stamp.blokkSorszam || '—' },
    { label: 'Tárolási hely', value: stamp.hely || '—' },
    { label: 'Becsült érték', value: formatCurrency(stamp.becsultErtek) || '—' },
    { label: 'Megjegyzés', value: stamp.megjegyzes || '—', full: true },
    { label: 'Létrehozva', value: formatDateTime(stamp.letrehozva) },
    { label: 'Módosítva', value: formatDateTime(stamp.modositva) },
    { label: 'UUID', value: stamp.uuid || '—', full: true }
  ];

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
    </div>
  `;

  detailBody.innerHTML = photosHtml + kvHtml;
}

// Summary View
async function renderSummaryView() {
  const stamps = state.stamps;
  const totalRecords = stamps.length;
  let totalPieces = 0;
  let mintPieces = 0; // postatiszta
  let usedPieces = 0; // pecsétes
  let totalValue = 0;
  const seriesSet = new Set();

  /** @type {Map<string, { records: number, pieces: number }>} */
  const byCondition = new Map();
  /** @type {Map<string, { records: number, pieces: number }>} */
  const byType = new Map();

  for (const s of stamps) {
    const qty = Math.max(1, Number(s.db) || 1);
    totalPieces += qty;

    const cond = String(s.allapot || 'egyéb').trim();
    const condNorm = cond.toLowerCase();
    if (condNorm === 'postatiszta') mintPieces += qty;
    if (condNorm === 'pecsétes' || condNorm === 'pecsetes') usedPieces += qty;

    const cEntry = byCondition.get(cond) || { records: 0, pieces: 0 };
    cEntry.records += 1;
    cEntry.pieces += qty;
    byCondition.set(cond, cEntry);

    const typ = String(s.tipus || 'egyéb').trim();
    const tEntry = byType.get(typ) || { records: 0, pieces: 0 };
    tEntry.records += 1;
    tEntry.pieces += qty;
    byType.set(typ, tEntry);

    if (s.sorozatNeve && String(s.sorozatNeve).trim()) {
      seriesSet.add(String(s.sorozatNeve).trim());
    }

    if (s.becsultErtek !== null && s.becsultErtek !== undefined && !Number.isNaN(Number(s.becsultErtek))) {
      totalValue += Number(s.becsultErtek);
    }
  }

  let stampsWithImagesCount = 0;
  try {
    const imgs = await getAllImages();
    const refs = new Set(imgs.map((i) => i.stampUuid || i.stampId));
    stampsWithImagesCount = refs.size;
  } catch {
    stampsWithImagesCount = 0;
  }

  $('summary-kpis').innerHTML = `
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

  $('summary-secondary').innerHTML = `
    <div class="secondary-kpi-item">Sorozatok száma: <strong>${formatNumber(seriesSet.size)}</strong></div>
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

  const breakdownsEl = $('summary-breakdowns');
  breakdownsEl.innerHTML =
    renderBreakdownCard('Megoszlás állapot szerint', byCondition) +
    renderBreakdownCard('Megoszlás típus szerint', byType);
  breakdownsEl.querySelectorAll('.progress-fill[data-pct]').forEach((el) => {
    const pct = Number(el.getAttribute('data-pct')) || 0;
    /** @type {HTMLElement} */ (el).style.width = `${Math.max(0, Math.min(100, pct))}%`;
  });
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

  updatePwaInstallUI();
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

  if (state.isInstalled) {
    topBtn.hidden = true;
    settingsBtn.hidden = true;
    iosBtn.hidden = true;
    installedNote.hidden = false;
    return;
  }

  installedNote.hidden = true;

  if (state.deferredInstallPrompt) {
    topBtn.hidden = false;
    settingsBtn.hidden = false;
    iosBtn.hidden = true;
  } else if (state.isIOS) {
    topBtn.hidden = false;
    settingsBtn.hidden = true;
    iosBtn.hidden = false;
  } else {
    topBtn.hidden = true;
    settingsBtn.hidden = true;
    iosBtn.hidden = true;
  }
}

async function triggerPwaInstall() {
  if (state.deferredInstallPrompt) {
    await state.deferredInstallPrompt.prompt();
    const choice = await state.deferredInstallPrompt.userChoice;
    if (choice && choice.outcome === 'accepted') {
      state.isInstalled = true;
      state.deferredInstallPrompt = null;
      updatePwaInstallUI();
      showToast('Az alkalmazás telepítése elindult.');
    }
  } else if (state.isIOS) {
    $('ios-modal').hidden = false;
  }
}

async function runExport({ includeCsv, includeZip }) {
  try {
    showToast('Mentés előkészítése…');
    const res = await exportCollection({ includeCsv, includeZip });
    updateBackupReminderBanner();
    if (state.activeView === 'settings') {
      renderSettingsView();
    }

    if (includeCsv && includeZip) {
      if (res.imageCount > 0) {
        showToast(`Mentve: ${res.csvCount} tétel (CSV) és ${res.imageCount} kép (ZIP).`);
      } else {
        showToast(`Mentve: ${res.csvCount} tétel (CSV). Kép még nincs a gyűjteményben.`);
      }
    } else if (includeCsv) {
      showToast(`CSV mentve (${res.csvCount} tétel).`);
    } else {
      showToast(res.imageCount > 0 ? `Képek ZIP mentve (${res.imageCount} kép).` : 'Nincs menthető kép.');
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Hiba történt az exportálás során.');
  }
}

async function runImport() {
  const csvInput = /** @type {HTMLInputElement} */ ($('import-csv-input'));
  const zipInput = /** @type {HTMLInputElement} */ ($('import-zip-input'));
  const csvFile = csvInput.files && csvInput.files[0] ? csvInput.files[0] : null;
  const zipFile = zipInput.files && zipInput.files[0] ? zipInput.files[0] : null;

  if (!csvFile && !zipFile) {
    showToast('Válassz legalább egy CSV vagy egy ZIP fájlt!');
    return;
  }

  try {
    validateCsvFileSize(csvFile);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'A CSV fájl túl nagy.');
    return;
  }

  const modeEl = /** @type {HTMLInputElement | null} */ (
    document.querySelector('input[name="import-mode"]:checked')
  );
  const replaceAll = modeEl ? modeEl.value === 'replace' : false;

  if (replaceAll) {
    const ok = await askConfirmation(
      'A teljes csere törli az összes jelenleg tárolt bélyeget és képet az importálás előtt. Biztosan folytatod?',
      'Teljes csere',
      'Adatok lecserélése'
    );
    if (!ok) return;
  }

  const btn = /** @type {HTMLButtonElement} */ ($('import-run-btn'));
  btn.disabled = true;

  try {
    showToast('Importálás folyamatban…');
    const result = await importCollection({ csvFile, zipFile, replaceAll });
    clearAllThumbCache();
    csvInput.value = '';
    zipInput.value = '';
    await reloadStamps();
    if (state.activeView === 'settings') renderSettingsView();
    showToast(`Import kész: ${result.importedCount} tétel, ${result.imageCount} kép.`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Sikertelen importálás.');
  } finally {
    btn.disabled = false;
  }
}

async function reloadStamps() {
  state.stamps = await getAllStamps();
  updateBackupReminderBanner();
  if (state.activeView === 'list') {
    renderListView();
  } else if (state.activeView === 'summary') {
    renderSummaryView();
  }
}

function updateOnlineStatus() {
  $('offline-indicator').hidden = navigator.onLine;
}

function bindEvents() {
  // Bottom Nav & Top New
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

  // Search, Filters & Sort
  const searchInput = /** @type {HTMLInputElement} */ ($('search-input'));
  searchInput.addEventListener('input', () => {
    state.search = searchInput.value;
    $('search-clear-btn').hidden = !state.search;
    renderListView();
  });

  $('search-clear-btn').addEventListener('click', () => {
    state.search = '';
    searchInput.value = '';
    $('search-clear-btn').hidden = true;
    renderListView();
    searchInput.focus();
  });

  $('filter-type').addEventListener('change', (e) => {
    state.filterType = /** @type {HTMLSelectElement} */ (e.target).value;
    renderListView();
  });

  $('filter-condition').addEventListener('change', (e) => {
    state.filterCondition = /** @type {HTMLSelectElement} */ (e.target).value;
    renderListView();
  });

  $('filter-series').addEventListener('change', (e) => {
    state.filterSeries = /** @type {HTMLSelectElement} */ (e.target).value;
    renderListView();
  });

  $('sort-select').addEventListener('change', (e) => {
    state.sortBy = /** @type {HTMLSelectElement} */ (e.target).value;
    renderListView();
  });

  $('reset-filters-btn').addEventListener('click', resetAllFilters);

  // List Mode Segmented Control
  $('mode-items-btn').addEventListener('click', () => {
    state.listMode = 'items';
    renderListView();
  });

  $('mode-series-btn').addEventListener('click', () => {
    state.listMode = 'series';
    renderListView();
  });

  // Delegated clicks inside list & series views
  $('stamp-list-container').addEventListener('click', (e) => {
    const card = /** @type {HTMLElement | null} */ (e.target).closest('[data-open-id]');
    if (card) {
      openDetailModal(card.getAttribute('data-open-id'));
    }
  });

  $('series-list-container').addEventListener('click', (e) => {
    const target = /** @type {HTMLElement} */ (e.target);

    const toggleBtn = target.closest('[data-toggle-series]');
    if (toggleBtn) {
      const key = toggleBtn.getAttribute('data-toggle-series');
      if (state.expandedSeries.has(key)) {
        state.expandedSeries.delete(key);
      } else {
        state.expandedSeries.add(key);
      }
      renderListView();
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
  });
  $('db-plus-btn').addEventListener('click', () => {
    const input = /** @type {HTMLInputElement} */ ($('field-db'));
    const val = Math.max(1, (parseInt(input.value, 10) || 1) + 1);
    input.value = String(val);
  });

  // Form submit, dirty tracking & cancel
  const stampForm = $('stamp-form');
  stampForm.addEventListener('input', () => {
    state.formDirty = true;
  });
  stampForm.addEventListener('change', () => {
    state.formDirty = true;
  });
  stampForm.addEventListener('submit', handleFormSubmit);
  const cancelForm = () => {
    state.formDirty = false;
    resetFormImagesState();
    setActiveView('list');
  };
  $('form-cancel-btn').addEventListener('click', cancelForm);
  $('form-cancel-top-btn').addEventListener('click', cancelForm);

  // Detail modal actions
  $('detail-close-btn').addEventListener('click', closeDetailModal);
  $('detail-modal').addEventListener('click', (e) => {
    if (e.target === $('detail-modal')) {
      closeDetailModal();
      return;
    }
    const zoomBtn = /** @type {HTMLElement} */ (e.target).closest('[data-zoom-url]');
    if (zoomBtn) {
      const url = zoomBtn.getAttribute('data-zoom-url');
      if (url) {
        /** @type {HTMLImageElement} */ ($('lightbox-img')).src = url;
        $('lightbox-modal').hidden = false;
      }
    }
  });

  $('detail-edit-btn').addEventListener('click', () => {
    const id = state.detailStampId;
    closeDetailModal();
    if (id) openEditStampForm(id);
  });

  $('detail-copy-btn').addEventListener('click', () => {
    const id = state.detailStampId;
    const source = state.stamps.find((s) => s.id === id);
    closeDetailModal();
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
        hely: source.hely,
        becsultErtek: source.becsultErtek,
        megjegyzes: source.megjegyzes
      });
      showToast('Adatok átmásolva új tételként.');
    }
  });

  $('detail-delete-btn').addEventListener('click', async () => {
    const id = state.detailStampId;
    const stamp = state.stamps.find((s) => s.id === id);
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
      closeDetailModal();
      await reloadStamps();
      showToast(`Törölve: ${id}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Nem sikerült törölni a tételt.');
    }
  });

  // Confirmation modal
  $('confirm-cancel-btn').addEventListener('click', () => closeConfirm(false));
  $('confirm-ok-btn').addEventListener('click', () => closeConfirm(true));
  $('confirm-modal').addEventListener('click', (e) => {
    if (e.target === $('confirm-modal')) closeConfirm(false);
  });

  // Lightbox
  $('lightbox-close-btn').addEventListener('click', () => {
    $('lightbox-modal').hidden = true;
    $('lightbox-img').removeAttribute('src');
  });
  $('lightbox-modal').addEventListener('click', (e) => {
    if (e.target === $('lightbox-modal')) {
      $('lightbox-modal').hidden = true;
      $('lightbox-img').removeAttribute('src');
    }
  });

  // Settings Export & Import
  $('export-all-btn').addEventListener('click', () => runExport({ includeCsv: true, includeZip: true }));
  $('export-csv-btn').addEventListener('click', () => runExport({ includeCsv: true, includeZip: false }));
  $('export-zip-btn').addEventListener('click', () => runExport({ includeCsv: false, includeZip: true }));
  $('import-run-btn').addEventListener('click', runImport);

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

  // PWA Install & Update events
  $('top-install-btn').addEventListener('click', triggerPwaInstall);
  $('settings-install-btn').addEventListener('click', triggerPwaInstall);
  $('check-updates-btn').addEventListener('click', checkForUpdatesManually);
  $('update-apply-btn').addEventListener('click', applyWaitingUpdate);
  $('settings-ios-guide-btn').addEventListener('click', () => {
    $('ios-modal').hidden = false;
  });
  $('ios-close-btn').addEventListener('click', () => {
    $('ios-modal').hidden = true;
  });
  $('ios-modal').addEventListener('click', (e) => {
    if (e.target === $('ios-modal')) $('ios-modal').hidden = true;
  });

  // Escape closes modals
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('lightbox-modal').hidden) {
      $('lightbox-modal').hidden = true;
      $('lightbox-img').removeAttribute('src');
    } else if (!$('confirm-modal').hidden) {
      closeConfirm(false);
    } else if (!$('ios-modal').hidden) {
      $('ios-modal').hidden = true;
    } else if (!$('detail-modal').hidden) {
      closeDetailModal();
    }
  });

  window.addEventListener('online', updateOnlineStatus);
  window.addEventListener('offline', updateOnlineStatus);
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
  renderListView();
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
  state.isInstalled =
    window.matchMedia('(display-mode: standalone)').matches ||
    /** @type {any} */ (window.navigator).standalone === true;

  const ua = window.navigator.userAgent.toLowerCase();
  state.isIOS = /iphone|ipad|ipod/.test(ua);

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    updatePwaInstallUI();
  });

  window.addEventListener('appinstalled', () => {
    state.isInstalled = true;
    state.deferredInstallPrompt = null;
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

        // Check on startup
        registration.update().catch(() => {});

        // Check when returning to foreground
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible' && state.swRegistration) {
            state.swRegistration.update().catch(() => {});
          }
        });

        // Check every 30 minutes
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
    await reloadStamps();
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Hiba az adatbázis inicializálásakor.');
  }
}

bootstrap();
