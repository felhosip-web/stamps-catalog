# FIX_STAMP_UI_001_2A — Mobil PWA alapok, safe-area és keskeny kijelzős javítások

**Repository:** `felhosip-web/stamps-catalog`  
**Célág:** `main`  
**Kiindulási GitHub `main` HEAD SHA (feladatkiírás szerint):** `7076cb1387b6a8b26cb90cc167a53549b1aaa7c1` *(a munka kezdetekor az élő GitHub `main` HEAD a 2A előtti audit-commiton állt: `45dd825ce1917aeacc37ed29dc59833987d7ab84`)*  
**Kapcsolódó audit:** `Audit/STAMP-UI-001_ADAPTIVE_UI_AUDIT.md`  
**Helyi Git-állapot:** Ebben a munkakörnyezetben nincs `.git` könyvtár; helyi commit vagy push nem történt.

---

## 1. Ténylegesen módosított és létrehozott fájlok

| Fájl | Státusz | Megjegyzés |
|---|---|---|
| `manifest.json` | Módosítva | `"orientation": "portrait-primary"` eltávolítva; minden más beállítás változatlan. |
| `style.css` | Módosítva | Safe-area, 320–360 px tördelési/overflow javítások, `@media (pointer: coarse)` érintési célok, `@media (hover: hover)` elkülönítés, hiányzó `:focus-visible` stílusok. |
| `Audit/FIX_STAMP_UI_001_2A.md` | Létrehozva | 2A fázis zárójelentése. |

**Érintetlen forrásfájlok:** `index.html`, `app.js`, `db.js`, `export.js`, `zip-worker.js`, `service-worker.js`, `vite.config.ts`, `package.json`, valamint az összes meglévő tesztfájl változatlan maradt. Az IndexedDB séma (`DB_VERSION = 3`), a `meta.maxSeq` vízjel, a `localStorage` hibakezelés, a CSV/ZIP import-export és a CSP szabályok érintetlenek.

---

## 2. Változtatások technikai leírása

### 2.1 PWA-orientáció (`manifest.json`)
- Eltávolításra került a `"orientation": "portrait-primary"` beállítás, így a telepített Android PWA szabadon követi az eszköz álló és fekvő tájolását.

### 2.2 Safe-area védelem (`style.css`)
- **`.top-bar`:** `min-height: calc(var(--top-bar-h) + env(safe-area-inset-top, 0px))` valamint `padding-top/left/right` kiegészítés az állapotsor és oldalsó kijelzőkivágások védelmére. A `.top-bar-inner` `min-height: var(--top-bar-h)` értékkel rugalmasan bővül keskeny kijelzős tördeléskor.
- **`.main-content`:** bal és jobb oldali padding `calc(16px + env(safe-area-inset-left/right, 0px))`, valamint az alsó padding minden törésponton megőrzi az `env(safe-area-inset-bottom, 0px)` korrekciót.
- **`.bottom-nav`:** `min-height: calc(var(--bottom-nav-h) + env(safe-area-inset-bottom, 0px))` és bal/jobb `env(safe-area-inset-left/right, 0px)` padding, 4 egyenlő `minmax(0, 1fr)` oszloppal.
- **Modálok és `.lightbox-backdrop` / `.lightbox-close`:** a `.lightbox-backdrop`, `.modal-backdrop`, `.modal-center`, `.modal-header`, `.modal-body`, `.modal-footer` és `.toast` elemen a meglévő értékek megőrzésével `calc(... + env(safe-area-inset-*, 0px))` védelem került be. A `.lightbox-close` pozíciója (`top`, `right`) és a `.lightbox-img` `max-height` korlátja is figyelembe veszi a safe-area kivágásokat. Rövid fekvő képernyőkön (`800×360`) a `.modal-header` és `.modal-footer` `flex-shrink: 0`-t, a `.modal-body` pedig `flex: 1 1 auto; min-height: 0`-t kapott.

### 2.3 Keskeny mobilnézet (320–360 px, `style.css`)
- **CSS Grid belső túlcsordulás megszüntetése:** az egyoszlopos CSS Grid rácsok (`.stamp-grid`, `.photo-grid`, `.form-grid`, `.breakdown-grid`, `.settings-two-col`) `1fr` helyett `minmax(0, 1fr)` sávot kaptak, valamint a `.stamp-card`, `.form-card`, `.settings-card`, `.photo-slot` és `.form-field` elemekre `min-width: 0` került. Ez szüntette meg azt a hibát, hogy hosszú bélyegcímekkel a `<button class="stamp-card">` `601 px`-re feszítette ki a `320–412 px`-es mobilos elrendezést.
- **Célzott `flex-wrap` és `min-width: 0` javítások:**
  - `.top-bar-inner` és `.top-bar-actions` (`flex-wrap: wrap`, `min-width: 0`, `overflow: hidden; text-overflow: ellipsis` a címen);
  - `.section-header` (`flex-wrap: wrap`, `min-width: 0`);
  - `.inline-add-form` (`flex-wrap: wrap`, `.input { flex: 1 1 130px; min-width: 0; }`);
  - `.update-toast` / `.update-toast-text` (`flex-wrap: wrap`, `white-space: normal`);
  - `.file-picker-box` / `.file-input` (`min-width: 0; overflow: hidden; text-overflow: ellipsis`);
  - `.button-row .btn`, `.modal-footer .btn`, `.series-quick-add` (`white-space: normal; max-width: 100%`), valamint `.editable-list-item span` (`min-width: 0; overflow-wrap: anywhere`), `.breakdown-row-top` és `.stamp-card-top` / `.stamp-card-id-year` tördelhetősége;
  - `@media (max-width: 380px)` tömörített oldalsó paddingek.

### 2.4 Érintési célfelületek (`@media (pointer: coarse)`, `style.css`)
- Érintőeszközökön (`pointer: coarse`) legalább `44 × 44 px`-es célfelületet biztosítanak: `.btn-compact`, `.segmented-btn`, `.icon-clear-btn` (megfelelő `.search-input` jobb paddinggel), `.radio-row` (`20×20 px` rádió bemenettel és `8 px` sorközzel), `.link-btn`.
- Asztali, egérrel vezérelt környezetben (`pointer: fine`) a `.btn-compact` továbbra is `36 px` magas maradt.

### 2.5 Hover-elkülönítés és fókuszjelzések (`style.css`)
- Minden meglévő `:hover` szabály (`.btn-primary`, `.btn-secondary`, `.btn-ghost`, `.stamp-card`, `.series-group-header`, `.series-row-btn`, `.icon-close-btn`) `@media (hover: hover)` blokkba került, elkerülve a beragadó hover állapotokat érintőkijelzőn.
- Pótolva lettek a `:focus-visible` körvonalak a `.stamp-card`, `.series-row-btn`, `.detail-photo-btn`, `.photo-trigger-btn:has(input:focus-visible)` elemeken a meglévő szabály kiegészítésével, a `.series-group-header` és `.icon-clear-btn` belső `outline-offset: -2px` kerettel (vágás nélkül), valamint a sötét lightboxon nagy kontrasztú fehér körvonallal a `.lightbox-close:focus-visible` elemen.

---

## 3. Lint, build és automatizált tesztek eredménye

| Ellenőrzés | Parancs | Kilépési kód | Eredmény |
|---|---|---|---|
| TypeScript lint | `npm run lint` (`tsc --noEmit`) | `0` | Sikeres, 0 hiba |
| Production build | `npm run build` (`vite build`) | `0` | Sikeres (`dist/assets/index-*.css` 25.11 kB, Worker és manifest bemásolva) |
| Meglévő tesztcsomag | `node --test tests/*.test.mjs` | `0` | **12/12 fájl, 195/195 teszt sikeres (0 hiba)** |

Részletes tesztfájlonkénti bontás:
- `p0_data_integrity.test.mjs`: `15/15`
- `sec2_001_id_validation.test.mjs`: `10/10`
- `sec2_002_worker.test.mjs`: `8/8`
- `sec2_002_zip_dos.test.mjs`: `15/15`
- `sec2_003_csv_formula_injection.test.mjs`: `12/12`
- `sec2_004_image_magic_bytes.test.mjs`: `26/26`
- `sec2_005_csv_import_hardening.test.mjs`: `25/25`
- `sec2_006_zip_path_collision.test.mjs`: `35/35`
- `sec2_007_csv_header_prototype.test.mjs`: `10/10`
- `sec2_008_local_fflate_csp.test.mjs`: `10/10`
- `sec2_009_localstorage_transaction.test.mjs`: `14/14`
- `sec2_010_persistent_id_sequence.test.mjs`: `15/15`
- **Összesen:** **195/195 sikeres teszt**.

---

## 4. Vizuális és reszponzív ellenőrzés

- **Környezet:** Helyi Vite preview szerver (`vite preview`, `dist/` production build) + Playwright Chromium Headless Shell (`hasTouch: true, isMobile: true` mobilos méreteknél; `hasTouch: false` `1280×800` desktop ellenőrzéshez).
- **Valódi eszköz korlát:** Fizikai Android okostelefonon futó Chrome böngészős vagy valódi Android OS-re telepített PWA-teszt ebben a szerverkörnyezetben nem állt rendelkezésre — ez itt **nem** lett elvégezve.

Ellenőrzött nézetméretek és mért eredmények (`#view-list` tételek + kényszerített offline/install/emlékeztető banner + törlés gomb, `#view-list` sorozatok, `#view-form`, `#view-summary`, `#view-settings` + `#update-toast` + iOS gomb, `#detail-modal`, `#lightbox-modal`):

| Nézetméret | Vízszintes túlcsordulás (`scrollWidth <= innerWidth`) | Érintési célok (`pointer: coarse`) | Fejléc / alsó navigáció takarás | Lightbox bezárógomb (`44×44 px`) |
|---|---|---|---|---|
| `320 × 568` | Nincs (`320 / 320 px` minden nézetben) | Minden ellenőrzött elem `>= 44 px` | Nem takar (`topCoversBanner: false`) | Nézetablakon belül (`264..308, 12..56`) |
| `360 × 800` | Nincs (`360 / 360 px` minden nézetben) | Minden ellenőrzött elem `>= 44 px` | Nem takar | Nézetablakon belül (`304..348, 12..56`) |
| `412 × 915` | Nincs (`412 / 412 px` minden nézetben) | Minden ellenőrzött elem `>= 44 px` | Nem takar | Nézetablakon belül (`356..400, 12..56`) |
| `800 × 360` | Nincs (`800 / 800 px` minden nézetben) | Minden ellenőrzött elem `>= 44 px` | Nem takar | Nézetablakon belül (`744..788, 12..56`) |
| `915 × 412` | Nincs (`915 / 915 px` minden nézetben) | Minden ellenőrzött elem `>= 44 px` | Nem takar | Nézetablakon belül (`859..903, 12..56`) |
| `1280 × 800` (`pointer: fine`) | Nincs | `#top-new-btn`: `36 px` magas (desktop sűrűség megőrizve) | — | — |

---

## 5. Fennmaradó teendők / nyitott pontok

- Valódi Android eszközön történő fizikai ellenőrzés (notch/kivágás `env(safe-area-inset-*)` tényleges hardveres értékeivel és telepített WebAPK elforgatással) ajánlott a kiadás előtt.
- A 2B–2D fázisokba tartozó feladatok (1024/1280/1536 px töréspontok és desktop oldalsávos navigáció, modális fókuszcsapda/billentyűzet-navigáció, nagy gyűjtemény progresszív listarenderelése) szándékosan nem képezték részét ennek a 2A fázisnak.
