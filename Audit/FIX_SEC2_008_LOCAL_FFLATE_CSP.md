# STAMPS-CATALOG – STAMP-SEC2-008: `fflate` helyi, verziórögzített betöltése és Content Security Policy bevezetése

## 1. Cél és előzmény

A `Audit/AUDIT_SECURITY_FINAL.md` záróaudit által azonosított két külső támadási felületi / ellátási lánc kockázat megszüntetése:
1. **`RES-SEC-001`**: A ZIP Web Worker (`zip-worker.js`) és az export modul (`export.js`) az `fflate` könyvtárat külső `https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/browser.js` CDN-ről, SRI-ellenőrzés nélkül és offline első használatot akadályozó módon töltötte be (miközben a `package.json` lokálisan `^0.8.3`-at telepített).
2. **`RES-SEC-002`**: Az `index.html` nem tartalmazott `<meta http-equiv="Content-Security-Policy">` védelmi szabályt.

*(Megjegyzés: a záróaudit harmadik `MEDIUM` megállapítása, `RES-REL-001` – a `db.js` `tx.oncomplete`-beli `localStorage.setItem` hibavédelme – kifejezetten e feladat körén kívül maradt.)*

---

## 2. Módosított és létrehozott fájlok

| Fájl | Változtatás összefoglalása |
| :--- | :--- |
| `package.json` | Az `fflate` függőség pontos verziórögzítése (`"fflate": "0.8.3"`, `^` tartomány eltávolítva). |
| `bun.lock` | `bun install`-lal újragenerálva a pontos `"fflate": "0.8.3"` specifikációval és SHA-512 integritással (`fflate@0.8.3`). |
| `zip-worker.js` | Külső CDN URL és `loadWorkerFflate()` teljes eltávolítása; statikus ES module import (`import { Unzip, UnzipPassThrough, UnzipInflate } from 'fflate';`). |
| `export.js` | Külső `cdn.jsdelivr.net` import teljes eltávolítása; statikus `import * as fflateNamespace from 'fflate'` és `import { zipSync } from 'fflate'`; a `loadFflate()` a helyi bundle-ölt névteret adja vissza hálózati kérés nélkül, a `new Worker(new URL('./zip-worker.js', import.meta.url), { type: 'module' })` változatlan maradt. |
| `app.js` | Az egyetlen HTML-sablonos inline `style="width: ${pct}%"` attribútum kiváltva `data-pct` + JS CSSOM (`element.style.width`) értékadással (`renderSummaryView`), így a CSP-ben nem szükséges `'unsafe-inline'`. |
| `index.html` | Szigorú `<meta http-equiv="Content-Security-Policy">` meta-tag hozzáadva a `<head>` szekcióba. |
| `service-worker.js` | A `cdn.jsdelivr.net` eltávolítva a `fetch` whitelistből; kizárólag az azonos originű erőforrások és Google Fonts CSS/betűkészletek gyorsítótárazódnak. |
| `vite.config.ts` | `build.assetsInlineLimit: 0` beállítva (az `icon.svg` nem inline `data:image/svg+xml`-ként, hanem önálló `./assets/icon-*.svg` fájlként kerül `dist/`-be), ellenőrzés hogy a `dist/assets/zip-worker-*.js` elkészült, a `dist/service-worker.js` `APP_SHELL` listája automatikusan tartalmazza az összes buildelt `./assets/*` állományt (beleértve a Worker bundle-t), valamint `APP_VERSION` behelyettesítés `version.js`-be és `service-worker.js`-be. |
| `.github/workflows/pages.yml` | A nyers forrásmásolás helyett `bun install --frozen-lockfile`, `APP_VERSION=... npm run build`, `dist/` másolás `_site/`-ba, a Worker bundle (`_site/assets/zip-worker-*.js`) meglétének és a `cdn.jsdelivr.net` mentességének CI-ellenőrzése. |
| `tests/sec2_002_worker.test.mjs` | A `W01` teszt elavult `cdn.jsdelivr.net` string-ellenőrzése frissítve a CDN-mentesség és a helyi statikus `'fflate'` import ellenőrzésére (a 8/8 tesztszám és minden biztonsági vizsgálat megtartásával). |
| `tests/sec2_008_local_fflate_csp.test.mjs` | Új, 10 pontból álló ellenőrző tesztcsomag a verziórögzítés, a tényleges Vite `dist/` Worker bundle, a CSP, az inline-mentesség, a SW/Pages igazítás és a Worker ZIP biztonsági invariánsok vizsgálatára. |
| `Audit/FIX_SEC2_008_LOCAL_FFLATE_CSP.md` | Jelen dokumentáció. |

---

## 3. Rögzített `fflate` verzió és csomagkezelés

- **Rögzített verzió:** `0.8.3` (pontos verzió, tartományképző prefix nélkül).
- **`package.json`:** `"dependencies": { "fflate": "0.8.3", ... }`
- **`bun.lock`:** `"fflate": "0.8.3"` workspace dependency + `"fflate@0.8.3"` bejegyzés (`sha512-tbZNuJrLwGUp3zshBtdy4W+ORxZuIh8a5ilyIEQDC5rY1f3U20JMry0Ll3WBzU58EZKsEuJFXhb5gwv8CsPvgA==`).
- **`node_modules/fflate/package.json`:** `"version": "0.8.3"`.
- **Futásidejű egyezés:** Mind a Vite production build (`dist/assets/index-*.js` és `dist/assets/zip-worker-*.js`), mind a `node_modules/fflate` alatti Node ESM tesztek ugyanazt a `0.8.3` verziót használják. A `TerminableUnzipPassThrough` és `TerminableUnzipInflate` továbbra is megőrzi a DoS-megszakítási viselkedést `fflate@0.8.3` mellett.

---

## 4. Content Security Policy (CSP) és hostingkorlátok

### Alkalmazott teljes CSP (`index.html`)

```html
<meta
  http-equiv="Content-Security-Policy"
  content="default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'"
/>
```

### Direktívánkénti indoklás (az alkalmazás valós erőforrásai és `dist/` build alapján)

| Direktíva | Érték | Indoklás / Kompatibilitás |
| :--- | :--- | :--- |
| `default-src` | `'self'` | Alapértelmezett tiltás minden nem azonos originű erőforrásra (`*` és általános `https:` nélkül). |
| `script-src` | `'self'` | Kizárólag saját originű module scriptek (`./assets/index-*.js` prod módban, `./app.js` / `/@vite/client` dev módban). Nincs `'unsafe-inline'`, nincs `'unsafe-eval'`, nincs külső JS CDN. |
| `worker-src` | `'self'` | A Vite által előállított helyi ES modul Worker (`new Worker(new URL('./zip-worker.js', import.meta.url), { type: 'module' })` → `./assets/zip-worker-*.js`) és a Service Worker azonos originen fut; nincs `blob:` Worker fallback és nincs külső Worker betöltés. |
| `style-src` | `'self' https://fonts.googleapis.com` | Saját stíluslap (`./assets/index-*.css` / `./style.css`) + Google Fonts CSS (`fonts.googleapis.com`). Az `app.js` egyetlen inline `style="..."` attribútumát eltávolítottuk, ezért **nem szükséges `'unsafe-inline'`**. |
| `font-src` | `'self' https://fonts.gstatic.com` | Saját betűk és Google Fonts `.woff2` állományok. |
| `img-src` | `'self' data: blob:` | Helyi statikus SVG/PNG ikonok (`./icons/*`, `./assets/icon-*.svg`), bélyegképek és előnézetek `URL.createObjectURL(...)` (`blob:`), valamint szükség szerinti `data:` képerőforrások (`<img src>` / `<canvas>` kompatibilitás). |
| `connect-src` | `'self'` | Az oldal JS-kódja kizárólag saját originnel kommunikálhat; nincs külső API vagy CDN `fetch`/`XHR` hívás. *(Megjegyzés: IndexedDB és fájl/kamera `<input type="file">` műveletek nem generálnak külső hálózati kérést, a Blob letöltések pedig `<a download>` + `blob:` URL-en futnak.)* |
| `manifest-src` | `'self'` | A `./manifest.json` / `./assets/manifest-*.json` betöltése. |
| `object-src` | `'none'` | Pluginok (`<object>`, `<embed>`, `<applet>`) teljes tiltása. |
| `base-uri` | `'self'` | `<base>` URI-manipuláció megakadályozása. |
| `form-action` | `'self'` | Űrlapok célpontjának korlátozása saját originre. |

### Hostingkorlátok (GitHub Pages + `<meta>` CSP)

1. **`frame-ancestors` és HTTP válaszfejlécek:** A GitHub Pages statikus tárhely nem teszi lehetővé egyedi HTTP válaszfejlécek (`Content-Security-Policy`, `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`) beállítását. A W3C CSP specifikáció alapján a `frame-ancestors` (valamint `report-uri` / `sandbox`) **`<meta http-equiv="Content-Security-Policy">` elemen belül figyelmen kívül marad a böngészőkben**, ezért szándékosan nem szerepel a `<meta>` tartalmában, és clickjacking elleni HTTP fejléc-védelem nem érvényesíthető pusztán GitHub Pages statikus kiszolgálással (ehhez Cloudflare/reverse proxy szükséges).
2. **`upgrade-insecure-requests` / SRI HTTP szinten:** A GitHub Pages kényszeríti a HTTPS-t, a külső Google Fonts stílus/betű viszont továbbra is külső originről érkezik (`https://fonts.googleapis.com` / `fonts.gstatic.com`), offline esetben pedig a Service Worker gyorsítótára vagy a `style.css` lokális rendszerbetű-fallbackje lép életbe.

---

## 5. Build, Worker és PWA / GitHub Pages működés

1. **Vite Worker bundle (`npm run build`):**
   - A Vite (Rolldown) az `export.js` `new Worker(new URL('./zip-worker.js', import.meta.url), { type: 'module' })` hívását automatikusan felismeri és külön ES modul chunkba fordítja: `dist/assets/zip-worker-<hash>.js` (`22.37 kB`).
   - Ebbe a Worker chunkba teljes egészében befordulnak az `fflate@0.8.3` használt dekóderei (`Unzip`, `UnzipPassThrough`, `UnzipInflate`) valamint az összes `SEC2` ZIP-védelmi logika; sem a főszálas bundle-ben (`dist/assets/index-<hash>.js`), sem a Worker bundle-ben nem marad külső CDN hivatkozás vagy `fflate` bare import.
2. **Nincs főszálas ZIP-dekódolás vagy szinkron fallback:**
   - Az `export.js` főszála csak az export (`zipSync`) és a Worker lifecycle koordinálását végzi; ZIP import kizárólag a `zip-worker.js` Worker-szálon fut, a `Worker` hiánya vagy indítási hibája azonnal megszakítja az importot.
3. **Service Worker (`service-worker.js` → `dist/service-worker.js`) és GitHub Pages (`.github/workflows/pages.yml`):**
   - A `vite.config.ts` `closeBundle` pluginja a ténylegesen legyártott `dist/assets/*` fájlokat (köztük `dist/assets/zip-worker-*.js`, `index-*.js`, `index-*.css`, `icon-*.svg`, `manifest-*.json`) beírja a `dist/service-worker.js` `APP_SHELL` elő-gyorsítótárába, és a `.github/workflows/pages.yml` a buildelt `dist/` tartalmát deployolja `_site/`-ként.
   - Ennek eredményeként telepített PWA és felépült Service Worker cache esetén az alkalmazás **teljesen offline képes első/későbbi ZIP importot és exportot futtatni külső CDN nélkül**.
4. **ZIP-biztonsági invariánsok:** Mind a 14 meglévő korlát és védelem (100 MiB tömörített, 5000 entry, 150 MiB összméret, 20 MiB entry, 10 MiB kép, 8 KiB szelet, 256 KiB ablak, streaming könyvtár/metaadat-mérés, magic byte, path traversal / ütközésvédelem, `worker.terminate()`, atomikus IndexedDB írás validálás után, nulla főszálas fallback) változatlanul érvényben maradt.

---

## 6. Tesztparancsok, eredmények és kilépési kódok

| Ellenőrzés / Tesztcsomag | Parancs | Eredmény | Kilépési kód |
| :--- | :--- | :--- | :---: |
| TypeScript ellenőrzés | `npm run lint` (`tsc --noEmit`) | Sikeres, 0 hiba | `0` |
| Production Vite build | `npm run build` (`vite build`) | Sikeres (`dist/assets/zip-worker-BfcP3YOt.js` 22.37 kB, `index-BBS0-OBC.js` 74.60 kB) | `0` |
| Csomag-sebezhetőség audit | `bun audit` | 0 sebezhetőség (66 csomag ellenőrizve) | `0` |
| P0 Adatintegritás | `node tests/p0_data_integrity.test.mjs` | **15/15 PASS** | `0` |
| SEC2-001 ID validálás | `node tests/sec2_001_id_validation.test.mjs` | **10/10 PASS** | `0` |
| SEC2-002 ZIP DoS korlátok | `node tests/sec2_002_zip_dos.test.mjs` | **15/15 PASS** | `0` |
| SEC2-002 Worker izoláció | `node tests/sec2_002_worker.test.mjs` | **8/8 PASS** | `0` |
| SEC2-003 CSV formula védelem | `node tests/sec2_003_csv_formula_injection.test.mjs` | **12/12 PASS** | `0` |
| SEC2-004 Magic byte + formátum | `node tests/sec2_004_image_magic_bytes.test.mjs` | **26/26 PASS** | `0` |
| SEC2-005 CSV parser + méret | `node tests/sec2_005_csv_import_hardening.test.mjs` | **25/25 PASS** | `0` |
| SEC2-006 ZIP útvonal + ütközés | `node tests/sec2_006_zip_path_collision.test.mjs` | **35/35 PASS** | `0` |
| SEC2-007 CSV fejléc prototype | `node tests/sec2_007_csv_header_prototype.test.mjs` | **10/10 PASS** | `0` |
| SEC2-008 Helyi `fflate` + CSP | `node tests/sec2_008_local_fflate_csp.test.mjs` | **10/10 PASS** | `0` |

**Összesített regressziós teszteredmény:** **166/166 teszt sikeres** (`10/10` új SEC2-008 + `156/156` korábbi regressziós teszt).

*(Megjegyzés: a tesztek Node `v22.23.5` + `node:worker_threads` Web Worker adapter és tranzakcionális IndexedDB mock alatt, valamint valódi `vite build` kimeneten futottak; valós Chromium vagy Android eszközön történő böngészőfuttatás ebben a környezetben nem történt.)*

---

## 7. Nyitott kockázatok és korlátok

1. **`frame-ancestors` és HTTP biztonsági fejlécek hiánya GitHub Pages alatt:** A `<meta>` CSP nem érvényesíti a `frame-ancestors`-t; ehhez HTTP fejléc-konfigurációt támogató tárhely vagy proxy réteg szükséges.
2. **Google Fonts külső hálózati hivatkozás (`style-src` / `font-src`):** Az `index.html` továbbra is betölti a Google Fonts CSS-t és betűkészletet (ha teljes hálózati izoláció a cél, a WOFF2 fájlok jövőben lokálisan is beemelhetők `'self'` alá; offline állapotban a CSS lokális rendszerbetű-készletre esik vissza).
3. **Feladat körén kívüli fennmaradó tételek az előző auditból:** A `RES-REL-001` (`db.js` `tx.oncomplete` `localStorage.setItem` hibavédelme), valamint a `LOW` kategóriás megállapítások (`RES-DATA-001` főszálas `zipSync` nagy gyűjteménynél, `RES-OPS-001`, `RES-PWA-001`, `RES-PRIV-001`) külön karbantartási körbe tartoznak.
