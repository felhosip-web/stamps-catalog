# P3 – PWA, Service Worker és offline működés audit

Ez a dokumentum a Service Worker életciklust, a cache-stratégiákat, a frissítéskezelést, a GitHub Pages útvonalakat, a manifestet és a `navigator.storage.persist()` működését értékeli.

---

## 1. Ellenőrzött pozitívumok

- **Relatív útvonalak GitHub Pages-hez (`manifest.json:2,6,7,15-31`, `index.html:24-26,35,628`, `service-worker.js:3-17`):** Minden útvonal `./` kezdetű relatív hivatkozás, így alútvonalon (`https://<user>.github.io/stamps-catalog/`) is hibátlanul feloldódik.
- **Biztonságos PWA frissítési ciklus (`service-worker.js:1,18-50`, `app.js:1729-1935`):**
  - `updateViaCache: 'none'` beállítva (`app.js:1911`).
  - Automatikus `skipWaiting()` tiltva telepítéskor; csak felhasználói kattintásra (`SKIP_WAITING`) aktiválódik (`service-worker.js:30-31`).
  - `hadController` őr (`app.js:1889-1895`) megakadályozza a fölösleges újratöltést az első látogatáskor.
  - Nyitott/módosított űrlapnál (`isFormOpenOrDirty()`) nem tölt újra automatikusan (`app.js:1898-1902`), és a toast látható marad.
  - Kézi „Frissítések keresése” gomb és `version.js`-alapú verziókijelzés működik (`app.js:1799-1847`).
- **`navigator.storage.persist()` (`db.js:154-181`):** Indításkor meghívja, ellenőrzi a támogatottságot, lekérdezi a kvótahasználatot, és `try/catch`-sel védi a korlátozott környezeteket.
- **Manifest és ikonok (`manifest.json`, `icons/`):** Érvényes `192×192`, `512×512`, `maskable 512×512`, `180×180` Apple Touch Icon és SVG ikon; `standalone` megjelenítési mód.

---

## 2. Feltárt problémák

### STAMP-P3-001 — `service-worker.js` `install` eseménye `Promise.allSettled`-et használ `Promise.all` helyett
- **Besorolás:** Bizonyított hiba
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `service-worker.js:19-26`
- **Részletes leírás:**
  ```js
  return Promise.allSettled(
    APP_SHELL.map((url) => cache.add(new Request(url, { cache: 'reload' })))
  );
  ```
  Mivel az `APP_SHELL` összes eleme helyi statikus erőforrás (`index.html`, `app.js`, `db.js`, `export.js`, `version.js`, `style.css`, ikonok), a `Promise.allSettled` használata miatt akkor is sikeresnek minősül az `install`, ha hálózati hiba miatt egy vagy több kritikus JS/CSS fájl letöltése meghiúsult. Aktiváláskor a régi cache törlődik (`service-worker.js:39-48`), így az alkalmazás hiányos offline cache-sel maradhat.
- **Reprodukálhatóság:** Szimulálható az egyik JS-fájl hálózati blokkolásával SW telepítés közben.
- **Következmény:** Részleges offline gyorsítótár miatti működésképtelenség internet nélkül.
- **Javasolt javítási irány:** A kritikus alkalmazásfájloknál `Promise.all` használata, hogy hiba esetén az `install` megszakadjon és az előző működő verzió aktív maradjon.
- **Tesztelési javaslat:** DevTools Offline / Request Blocking teszt a Service Worker frissítése közben.

---

### STAMP-P3-002 — Hibás offline navigációs fallback (`caches.match('./index.html') || caches.match('./')`)
- **Besorolás:** Bizonyított hiba
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `service-worker.js:69`
- **Részletes leírás:**
  ```js
  .catch(() => caches.match('./index.html') || caches.match('./'))
  ```
  A `caches.match('./index.html')` egy **Promise** objektumot ad vissza, amely JavaScriptben mindig truthy érték. Emiatt a `|| caches.match('./')` ág **halott kód**, sosem fut le akkor sem, ha a `./index.html` nem található a gyorsítótárban, miközben a `./` kulcs igen.
- **Reprodukálhatóság:** Kódvizsgálattal és Promise kiértékeléssel 100%-ban igazolható.
- **Következmény:** Ha a `./index.html` kulcs hiányzik a cache-ből, offline navigációkor `undefined` válasz adódik vissza a `./` tartalék helyett.
- **Javasolt javítási irány:** `.catch(() => caches.match('./index.html').then((r) => r || caches.match('./')))`.
- **Tesztelési javaslat:** Egységteszt/DevTools Cache Storage ellenőrzés törölt `./index.html` bejegyzéssel.

---

### STAMP-P3-003 — Az `fflate` CDN-ről töltődik, nincs előre gyorsítótárazva (első offline ZIP export/import sikertelen)
- **Besorolás:** Bizonyított architekturális hiányosság
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `export.js:9, 17-28`, `service-worker.js:3-17, 76-81`
- **Részletes leírás:**
  A `service-worker.js` csak futásidőben (`fetch`) gyorsítótárazza a `cdn.jsdelivr.net` kéréseket (`service-worker.js:76-81`). Ha a felhasználó telepíti a PWA-t, de még nem használt ZIP exportot/importot online módban, akkor offline állapotban a ZIP-kezelés nem működik (ezt a hibát az `export.js:22` üzenete jelzi, de a funkció kiesik).
- **Reprodukálhatóság:** Friss PWA telepítés után azonnal repülőgép-üzemmódban ZIP exportot indítva reprodukálható.
- **Következmény:** Offline állapotban nem készíthető képeket tartalmazó biztonsági mentés, ha korábban még nem töltődött le a CDN-script.
- **Javasolt javítási irány:** Az `fflate` böngészős ES modul fájljának (amely már benne van a `package.json`-ban is) helyi elhelyezése (pl. `./vendor/fflate.js`) és felvétele az `APP_SHELL` listába.
- **Tesztelési javaslat:** Friss SW telepítés után közvetlen offline ZIP export tesztelése.

---

### STAMP-P3-004 — Eltérés a `vite build` (`dist/`) kimenete és a `service-worker.js` `APP_SHELL` között
- **Besorolás:** Bizonyított konfigurációs eltérés
- **Súlyosság:** **LOW**
- **Érintett fájlok és sorok:** `package.json:8`, `vite.config.ts:12-33`, `service-worker.js:3-17`, `.github/workflows/pages.yml:32-35`
- **Részletes leírás:**
  A `.github/workflows/pages.yml` közvetlenül a statikus gyökérfájlokat (`_site/`) másolja és deployolja — ebben a módban a `service-worker.js` `APP_SHELL` listája 100%-osan pontos. Ha viszont bárki az `npm run build` (`vite build`) által létrehozott `dist/` könyvtárat próbálná élesíteni, a Vite a JS/CSS fájlokat `dist/assets/index-*.js` és `.css` alá kötegeli, így a `service-worker.js` által kért `./app.js`, `./db.js`, `./export.js`, `./style.css` fájlok 404-es hibával hiányoznának a `dist/`-ből.
- **Reprodukálhatóság:** `npm run build` után `ls dist/` paranccsal ellenőrzött (`dist/`-ben csak `index.html`, `assets/`, `icons/`, `manifest.json`, `service-worker.js`, `version.js` van).
- **Következmény:** Félreértés vagy hibás SW cache, ha valaki a `dist/` mappát teszi közzé a statikus gyökér helyett.
- **Javasolt javítási irány:** Dokumentálni a `README.md`-ben, hogy a GitHub Pages közvetlenül a build nélküli fájlokat publikálja (`pages.yml`), vagy ha Vite buildre állna át a projekt, a `service-worker.js` pre-cache listáját is a buildhez kell igazítani.
- **Tesztelési javaslat:** `npm run build` kimenet összevetése a `pages.yml` `_site/` tartalmával.

---

### STAMP-P3-005 — Stale-while-revalidate háttérfrissítés `event.waitUntil` nélkül és `undefined` visszatérési ág
- **Besorolás:** Bizonyított kisebb hiba
- **Súlyosság:** **LOW**
- **Érintett fájlok és sorok:** `service-worker.js:84-97`
- **Részletes leírás:**
  1. Cache-találat esetén a `fetchPromise` (`service-worker.js:85-93`) a háttérben fut tovább, de nincs `event.waitUntil(fetchPromise)`-hoz kötve, így a mobilböngésző a válasz visszaadása után leállíthatja a Service Workert, mielőtt a cache frissítése befejeződne.
  2. Cache-hiány + hálózati hiba esetén `.catch(() => cached)` `undefined`-dal oldódik fel, ami `Response` típusú visszatérési értéket váró `respondWith`-ban `TypeError`-t okoz.
- **Reprodukálhatóság:** Nem gyorsítótárazott alerőforrás offline lekérésekor.
- **Következmény:** Háttér-cache frissítés néha félbemaradhat mobilon; konzolhiba offline cache-miss esetén.
- **Javasolt javítási irány:** `event.waitUntil(fetchPromise)` használata, valamint `.catch()` ágban csak akkor adjuk vissza a `cached`-et, ha az létezik, különben engedjük a szabványos `Response.error()` / hálózati hibát.
- **Tesztelési javaslat:** DevTools Network + Cache Storage teszt erőforrás módosításával.
