# Prioritás szerinti javítási terv (`AUDIT_RECOMMENDATIONS.md`)

Az alábbi fejlesztési terv az audit során feltárt megállapítások biztonságos, egymásra épülő sorrendű javítását javasolja. Az audit szabályai szerint **egyetlen lépés sem került még módosításra**.

---

## Összefoglaló sorrendiség és függőségek

1. **1. fázis (P0 – Adatintegritás és veszteségmentes import/export):** Minden más előtt javítandó, mert a meglévő képek/rekordok konzisztenciáját és a biztonsági mentések megbízhatóságát érinti.
2. **2. fázis (P3 & Security – Offline megbízhatóság és támadási felület csökkentése):** A Service Worker hibák és a lokális `fflate` beemelése közvetlenül támogatja a P0-ás megbízható exportot/importot is.
3. **3. fázis (P1 & P2 – Filatéliai képminőség, memóriahasználat és UX):** A `800 px` feletti felbontás bevezetése és az Object URL LRU-kezelés.
4. **4. fázis (P4 – Teljesítmény és kód-karbantarthatóság):** Keresésoptimalizálás és modulokra bontás.

---

## P0 – Kritikus adatbiztonság (Azonnali prioritás)

| Lépés | Kapcsolódó ID | Javasolt fejlesztési feladat | Függőség |
|---|---|---|---|
| **P0-1** | `STAMP-P0-001`, `STAMP-P0-003`, `STAMP-P1-001` | **Import UUID/ID-összeütközés és elárvult képek javítása:** A `db.js` `importBatchInTransaction()` függvényében meglévő `id` + eltérő `uuid` esetén vagy őrizzük meg a meglévő `uuid`-t, vagy ugyanabban a tranzakcióban migráljuk/töröljük a régi `${oldUuid}_front`/`_back` képeket, és töröljük a régi kulcsot a `byUuid` Mapből. A `getThumbnailBlob()` kapjon `stampId` fallbacket, az Összesítő pedig csak az aktív bélyegek képeit számolja (Blobok beolvasása nélkül). | Nincs (önálló, elsőként ajánlott lépés) |
| **P0-2** | `STAMP-P0-004`, `STAMP-P0-005` | **DB `onblocked` és `localStorage` hibavédelem:** Az `openDB()` kapjon `onblocked` visszajelzést, a `saveMeta`/`saveSettings` kapjon `try/catch` védelmet (hosszabb távon a `maxSeq` tárolása IDB-ben). | Nincs |
| **P0-3** | `STAMP-P0-006`, `STAMP-SEC-003`, `STAMP-P1-003` | **Import-validáció megerősítése:** `parseCsvRows()` jelezze a lezáratlan idézőjeleket; `importCollection()` ellenőrizze a kép magic-byte fejléceket, a ZIP-ben korlátozza a maximális méretet/fájlszámot, kezelje a `\` útvonalakat és a kis-/nagybetűs `b0001.jpg` neveket; jelezze a CSV-ben lévő duplikált ID sorokat. | Nincs |
| **P0-4** | `STAMP-P0-002`, `STAMP-P0-007` | **Nagy gyűjtemény ZIP-export és mobil letöltés javítása:** Átállás streamelt/aszinkron `fflate.Zip` összeállításra, CSV+ZIP egyetlen opcionális archívumba csomagolása mobilon (vagy külön letöltőgombok), a `revokeObjectURL` késleltetés növelése 30–60 mp-re, és külön export-státusz a ZIP mentéshez. | Érdemes a **P3-2** (lokális `fflate`) után vagy azzal együtt végezni |

---

## P1 / P3 / Security – Offline megbízhatóság és biztonság

| Lépés | Kapcsolódó ID | Javasolt fejlesztési feladat | Függőség |
|---|---|---|---|
| **P3-1** | `STAMP-P3-001`, `STAMP-P3-002`, `STAMP-P3-005` | **Service Worker javítások (`service-worker.js`):** `Promise.all` használata az `install`-ban; `.then((r) => r || caches.match('./'))` javítás az offline navigációnál; `event.waitUntil(fetchPromise)` és biztonságos `catch` a `fetch` eseményben. | Nincs |
| **P3-2** | `STAMP-P3-003`, `STAMP-SEC-001`, `STAMP-P4-003` | **`fflate` helyi beemelése:** A `node_modules/fflate/esm/browser.js` bemásolása pl. `./vendor/fflate.js` alá, felvétele a `service-worker.js` `APP_SHELL`-be és a `pages.yml` másolásba. Ezzel az `export.js` 100%-ban offline működik az első perctől, és megszűnik az SRI nélküli külső JS-betöltés. | Alapja a **P0-4**-nek |
| **SEC-1** | `STAMP-SEC-002`, `STAMP-SEC-004` | **CSV képletinjekció-védelem és CSP:** `escapeCsvCell` védje a `=`, `+`, `-`, `@` kezdetű nem-numerikus cellákat; szigorú CSP meta-tag az `index.html`-be. | **P3-2** után tisztább a CSP (`script-src 'self'`) |

---

## P2 – Képfelbontás és memóriaoptimalizálás

| Lépés | Kapcsolódó ID | Javasolt fejlesztési feladat | Függőség |
|---|---|---|---|
| **P2-1** | `STAMP-P2-001` | **Választható képfelbontás a Beállításokban:** `800 px` (takarékos) / `1400 px` (ajánlott filatéliai részletesség) / `1800 px` (archív) opció bevezetése `0.82–0.85` JPEG minőséggel. | Nincs |
| **P2-2** | `STAMP-P2-002`, `STAMP-P2-003`, `STAMP-P2-004` | **Thumbnail LRU cache és `input.value` ürítés:** `thumbUrlCache` korlátozása pl. 120 elemre `URL.revokeObjectURL()`-lel; `input.value = ''` a fájlkezelőben; nagy fotóknál `createImageBitmap` előméretezés vizsgálata. | Nincs |

---

## P1 / P4 – UX, teljesítmény és karbantarthatóság

| Lépés | Kapcsolódó ID | Javasolt fejlesztési feladat | Függőség |
|---|---|---|---|
| **P1-1** | `STAMP-P1-002`, `STAMP-P1-003`, `STAMP-P1-004` | **Mentetlen űrlap védelme és duplikátum-jelzés:** Navigáció előtti megerősítés `state.formDirty === true` esetén; nem-blokkoló figyelmeztetés hasonló létező bélyegnél. | Nincs |
| **P4-1** | `STAMP-P4-001`, `STAMP-P4-002`, `STAMP-P3-004` | **Keresés optimalizálása és modulbontás:** `populateSelectOptions()` leválasztása a keresésről, 150 ms debounce, lapozás nagy listáknál; hosszú távon az `app.js` több ES modulra bontása, valamint a `README.md`-ben a build nélküli GitHub Pages vs. `npm run build` szerepének tisztázása. | Ajánlott a P0–P3 javítások után elvégezni |
