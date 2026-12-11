# STAMP-PWA-001 — Android PWA telepítési folyamat javítása

- **Repository:** `felhosip-web/stamps-catalog`
- **Célág:** `main`
- **Kiindulási GitHub `main` HEAD SHA:** `445b0fef557378ebb7f6892bcbbf476e78358d1b`
- **Git állapot:** `NO_GIT` (a futtató munkakönyvtárban nem található `.git`, ezért commit és push nem történt)
- **Minősítés:** **`NEEDS REVIEW`** *(a teljes automatizált tesztmátrix, a Chromium CDP manifest/Service Worker audit és a Playwright-emuláció hiba nélkül lefutott, azonban fizikai Android készüléken futó valós Chrome WebAPK-telepítés ebben a konténerben nem tesztelhető)*

---

## 1. Előzetes diagnosztika eredménye (módosítás előtt)

A kiindulási `dist/` build és statikus kiszolgálás (`/stamps-catalog/` alútvonalon és gyökérből) Playwright Chromium + Chrome DevTools Protocol (`Page.getAppManifest`, `Page.getInstallabilityErrors`) és PNG fejléc-ellenőrzéssel az alábbiakat mutatta ki:

1. **Forrás `manifest.json` és ikonfájlok:**
   - `icons/icon-192.png` (`192×192`, `image/png`, 1753 B) — érvényes PNG.
   - `icons/icon-512.png` (`512×512`, `image/png`, 5903 B) — érvényes PNG.
   - `icons/icon-maskable-512.png` (`512×512`, `image/png`, 4757 B, külön `purpose: "maskable"` bejegyzés) — érvényes PNG.
   - `icons/apple-touch-icon.png` (`180×180`, `image/png`, 1211 B) — érvényes PNG.
   - `icons/icon.svg` (534 B) — érvényes SVG.
2. **Valódi build/manifest hiba (`dist/` kimenetben!):**
   - Bár a `vite.config.ts` átmásolta a `manifest.json` és az `icons/*` fájlokat a `dist/` gyökerébe, a Vite HTML asset-feldolgozója a `dist/index.html` `<link rel="manifest" href="./manifest.json" />` hivatkozását átírta `./assets/manifest-Dhbual7B.json`-ra.
   - A Web App Manifest specifikáció szerint a manifestben szereplő relatív URL-ek (`start_url`, `scope`, `icons[].src`) **a manifest saját URL-jéhez képest** oldódnak fel. Emiatt Chromiumban:
     - `startUrl` és `scope` értéke `http://.../stamps-catalog/assets/` lett (nem fedte le a `/stamps-catalog/` alkalmazásgyökeret);
     - a manifest mindhárom PNG ikonja (`./icons/icon-192.png`, `./icons/icon-512.png`, `./icons/icon-maskable-512.png`) `.../assets/icons/*.png` címre oldódott fel, ami **3 db `404 Not Found` hibát** okozott oldalbetöltéskor;
     - a `"id": "./"` mező az origin gyökerére (`http://.../`) oldódott fel a tényleges alkalmazásgyökér (`/stamps-catalog/`) helyett.
3. **Service Worker:**
   - A `./service-worker.js` regisztrációja (`updateViaCache: 'none'`), aktiválódása (`activated`), scope-ja (`http://.../stamps-catalog/`) és átirányításmentes (`200 OK`, `redirected: false`) kiszolgálása rendben működött.
   - Lokális `http://127.0.0.1` (Secure Context) alatt tesztelve; valós publikus HTTPS + GitHub Pages deploy környezetben csak push után ellenőrizhető.
4. **UI fallback hiba (`app.js`):**
   - `updatePwaInstallUI()` elrejtette a `#top-install-btn` és `#settings-install-btn` gombokat, ha sem `state.deferredInstallPrompt`, sem `state.isIOS` nem volt igaz. Androidon vagy más böngészőben `beforeinstallprompt` hiányában így minden telepítési opció eltűnt.
   - Emellett `triggerPwaInstall()` elutasított (`dismissed`) válasz esetén nem törölte az egyszer használható `deferredInstallPrompt` referenciát.

---

## 2. Azonosított gyökérokok

1. **Produkciós manifest-útvonal törés (`vite.config.ts` + `manifest.json`):** A Vite `./assets/manifest-*.json` alá mozgatta a manifestet a `dist/index.html`-ben, ami elrontotta a `start_url`, `scope` és `icons[].src` relatív feloldását (404-es ikonok, hibás scope — ez önmagában meggátolja Android Chrome-on a `beforeinstallprompt` és a natív WebAPK-telepítés feltételeit), míg az `"id": "./"` az origin gyökerére kötötte az alkalmazásazonosítót.
2. **Hiányzó Android és általános fallback UX (`app.js`, `index.html`):** `beforeinstallprompt` nélküli nem-iOS böngészőkben a telepítési vezérlők teljesen rejtve maradtak, és elutasított natív prompt után az esemény nem került kiürítésre.

---

## 3. Módosított és hozzáadott fájlok

- **`pwa-install.js`** *(új modul)*: Tiszta, függőségmentes PWA-telepítési állapot- és segédmodul:
  - Feature detection az elsődleges ellenőrzéshez (`isStandaloneDisplayMode` a `(display-mode: standalone)` + `navigator.standalone` alapján, `canUseNativeInstallPrompt` a `typeof deferredPrompt.prompt === 'function'` alapján).
  - Minimális platform-különbségtétel (`detectInstallPlatform`: `ios` / `android` / `other`) kizárólag a megfelelő manuális telepítési lépések szövegének kiválasztásához.
  - Közös állapotgép (`computePwaInstallUiState`) és kattintás-kezelő (`executeInstallTrigger`), amely `.prompt()`-ot kizárólag érvényes eltárolt `beforeinstallprompt` esemény esetén hív, egyszeri használat után elengedve az eseményt.
  - Közös útmutató-tartalom (`getInstallGuideContent`) iOS, Android és egyéb böngészők számára.
- **`vite.config.ts`**: Build végén (`closeBundle`) a `dist/index.html` manifest hivatkozását visszaállítja `./manifest.json`-ra, és törli a duplikált `dist/assets/manifest-*.json` fájlt az `APP_SHELL` összeállítása előtt.
- **`manifest.json`**: Eltávolítva az `"id": "./"` mező, így az `id` minden deploy útvonalon (`/` és `/stamps-catalog/` is) a szabvány szerint pontosan a feloldott `start_url`-lel egyezik meg.
- **`service-worker.js`**: A fejlesztői `APP_SHELL` lista kiegészítve a `./pwa-install.js` fájllal.
- **`index.html` & `style.css`**: A meglévő `#ios-modal` dialógus közös telepítési útmutató-modálként történő általánosítása (`#install-guide-intro`, `#install-guide-steps`, `#install-guide-note`, `.install-guide-note` CSS-osztállyal, inline stílus nélkül, CSP-kompatibilisen).
- **`app.js`**: Integrálva a `pwa-install.js`; frissítve az `initPwa()` (beleértve a `display-mode: standalone` futásidejű `change` figyelését és `appinstalled` alatti nyitott útmutató-bezárást), az `updatePwaInstallUI()`, a `triggerPwaInstall()` és a közös DOM-alapú `renderInstallGuideModal()` / `openInstallGuideModal()` / `closeInstallGuideModal()`.
- **`tests/stamp_pwa_001_install.test.mjs`** *(új tesztfájl)*: Mind a 8 kért telepítési forgatókönyv egység- és állapotgép-tesztje, valamint a `dist/` manifest/ikon ellenőrzés és headless Chromium Playwright E2E-verifikáció.

---

## 4. Fallback működés összefoglalása

- **Ha telepített / standalone módban fut (`display-mode: standalone` vagy iOS `navigator.standalone === true`):** `#top-install-btn`, `#settings-install-btn` és `#settings-ios-guide-btn` rejtve marad, `#pwa-installed-note` látható.
- **Ha érkezett érvényes `beforeinstallprompt`:** `#top-install-btn` („Telepítés”) és `#settings-install-btn` („Telepítés a kezdőképernyőre”) látható; kattintásra `prompt()` hívódik. `accepted` esetén telepített állapotra vált; `dismissed` esetén a felhasznált esemény törlődik, hamis sikerüzenet nem jelenik meg, és a telepítési lehetőség fallback útmutatóként elérhető marad. Késve érkező `beforeinstallprompt` azonnal frissíti a felületet.
- **Androidon `beforeinstallprompt` nélkül:** Mind a fejlécben (`#top-install-btn`), mind a Beállításokban (`#settings-install-btn`) látható marad a telepítés gomb; kattintásra a közös, akadálymentes modál nyílik meg a Chrome hárompontos (`⋮`) menü -> **„Alkalmazás telepítése”** (ha elérhető) / **„Hozzáadás a kezdőképernyőhöz”** lépésekkel és a böngészőverziótól/állapottól függő eltérésre figyelmeztető megjegyzéssel.
- **iOS-en:** A meglévő Safari útmutató (`#settings-ios-guide-btn` és `#top-install-btn`) változatlanul ugyanazzal a közös modállal működik.
- **Egyéb / nem támogatott böngészőkben:** `.prompt()` nem hívódik, hamis sikerüzenet nincs, kattintásra érthető általános útmutató jelenik meg.

---

## 5. Lefutatott ellenőrzések és pontos eredményeik

| Parancs / Ellenőrzés | Eredmény | Részletek |
| --- | --- | --- |
| `npm run lint` (`tsc --noEmit`) | **PASS** | 0 típus- és szintaxishiba |
| `npm run build` (`vite build`) | **PASS** | `dist/index.html` megtartja a `href="./manifest.json"` linket, nincs `assets/manifest-*.json` |
| `node --test tests/*.test.mjs` | **PASS** | **14 tesztfájl / 22 Node subtest-csoport mind sikeres** (köztük `tests/stamp_pwa_001_install.test.mjs` mind a 8 PWA-forgatókönyve, `PWA-09` dist ellenőrzés és `PWA-10` headless Chromium Playwright E2E `/stamps-catalog/` alatt: 0 db 404, CDP manifest hiba nélkül, SW `activated`, 320 px szélességen 0 horizontális túlcsordulás, Escape + fókusz-visszaállítás, standalone/iOS/desktop fallback) |
| `bun audit` | **PASS** | `No vulnerabilities found (checked 66 packages)` |

---

## 6. Fizikai Android teszt és ismert korlátok

- **Fizikai Android készüléken futtatott teszt:** **NEM FUTTATOTT (`NOT RUN`)** — ebben a környezetben csak headless Chromium áll rendelkezésre, valós Android Chrome + Play Services / WebAPK telepítési csővezeték nem érhető el.
- **Git korlát:** A munkakönyvtárban nincs `.git` (`NO_GIT`), ezért Git ág létrehozása, commit és push nem történt.
- **További ellenőrizendő pont élesben:** A GitHub Pages (`https://felhosip-web.github.io/stamps-catalog/`) éles HTTPS deployja után javasolt fizikai Android Chrome-mal megnyitni az oldalt, és ellenőrizni, hogy a javított `./manifest.json` útvonalnak köszönhetően már a natív „Alkalmazás telepítése” / `beforeinstallprompt` is hibátlanul aktiválódik-e.
