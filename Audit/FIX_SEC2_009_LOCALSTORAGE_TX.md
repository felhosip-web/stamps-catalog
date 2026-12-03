# STAMPS-CATALOG – STAMP-SEC2-009: IndexedDB tranzakció utáni `localStorage` hibakezelés (`RES-REL-001`)

## 1. Kiváltó ok és előzmény

- **Kiinduló GitHub `main` HEAD SHA:** `0a0da250c623f08c9aa7d0677a2a677bc8f92430`
- **Előzményi megállapítás:** `Audit/AUDIT_SECURITY_FINAL.md` – **`RES-REL-001` (MEDIUM)**
- **Hiba gyökéroka:** A `db.js` IndexedDB írási tranzakcióinak (`saveStampWithImages`, `deleteStampWithImages`, `importBatchInTransaction`) `tx.oncomplete` callbackjei a sikeres IndexedDB commit **után** védetlen `localStorage.setItem()` hívást hajtottak végre a `recordDataChange()` / `saveMeta()` függvényeken keresztül (továbbá a `saveSettings()` és `recordExportSuccess()` is védetlenül írt a `localStorage`-ba).
- **Következmény javítás előtt:** Ha a `localStorage` kivételt dobott (`QuotaExceededError`, `SecurityError`, korlátozott privát böngészés vagy elérhetetlen `globalThis.localStorage`), a `tx.oncomplete` végrehajtása megszakadt a `resolve(...)` hívás előtt, így a külső Promise **örökre függőben (pending) maradt** vagy kezeletlen kivételt okozott, miközben az IndexedDB-adatok valójában már commitódtak (vagy az exportálási folyamat hamis hibát jelzett).

---

## 2. Vizsgált és érintett függvények / hívási lánc

Teljes átvizsgálás történt a `db.js`, `app.js` és `export.js` fájlokban (`localStorage` kizárólag a `db.js`-ben szerepel, `app.js` és `export.js` közvetlenül nem hívja):

| Fájl | Függvény / útvonal | Szerep / módosítás |
| :--- | :--- | :--- |
| `db.js` | `classifyStorageError()`, `safeLogStorageWarning()`, `recordStorageFailure()` | Központosított kivétel-osztályozás (`QuotaExceededError`, `SecurityError`, `StorageError`), diagnosztikai állapotkövetés és kivételbiztos `console.warn` naplózás PII nélkül. |
| `db.js` | `getStorageHandle()`, `safeLocalStorageGet()`, `safeLocalStorageSet()` | Védett hozzáférés akkor is, ha maga a `globalThis.localStorage` getter dob kivételt vagy hiányzik, illetve ha `getItem` / `setItem` / `JSON.parse` hibázik. |
| `db.js` | `getSettings()`, `saveSettings()` | `inMemorySettings` munkamenet-fallback és normál/hibás esetek szétválasztása. |
| `db.js` | `getMeta()`, `saveMeta()`, `recordDataChange()`, `recordExportSuccess()` | `inMemoryMeta` munkamenet-fallback; `metaWriteFailed` esetén a `getMeta()` a friss memóriabeli állapotot adja vissza (megelőzve a elavult `localStorage`-adatok visszaolvasását). |
| `db.js` | `saveStampWithImages()`, `deleteStampWithImages()`, `importBatchInTransaction()` | Mindhárom `tx.oncomplete` callback `try/catch` védelmet kapott és feltétel nélkül hívja a `resolve(...)`-ot az IDB commit után; a valódi IDB `tx.onerror` / `tx.onabort` továbbra is `reject(...)`-tel zár. |
| `db.js` | `getStorageDiagnostics()`, `resetStorageDiagnosticsForTests()` | Csak biztonságos aggregált hibaflag-eket és műveletnevet ad vissza (érzékeny bélyegadatok nélkül). |
| `app.js` | `handleFormSubmit()`, `detail-delete-btn`, `runImport()`, `runExport()`, `renderSettingsView()`, `updateBackupReminderBanner()` | Változatlan maradt; a `db.js` feloldásának és pontos `getMeta()` / `getSettings()` visszatérésének köszönhetően nem jelenít meg hamis mentési/törlési/export hibát vagy elavult „naprakész” emlékeztető állapotot. |
| `export.js` | `exportCollection()`, `importCollection()` | Változatlan maradt (`SEC2-008` kód érintetlen); az export sikeresen befejeződik a `recordExportSuccess()` nem-dobó működése mellett. |

*(Megjegyzés: a `SEC2-008` módosított állományai – `package.json`, `bun.lock`, `zip-worker.js`, `index.html`, `service-worker.js`, `vite.config.ts`, `.github/workflows/pages.yml`, `tests/sec2_008_local_fflate_csp.test.mjs` – nem lettek módosítva.)*

---

## 3. A javítás pontos működése

1. **IDB commit és `localStorage` hibák szétválasztása:**
   - Mindhárom tranzakció (`saveStampWithImages`, `deleteStampWithImages`, `importBatchInTransaction`) `tx.oncomplete` ágában a metaadat-frissítés (`recordDataChange` / `saveMeta`) `try { ... } catch (metaErr) { recordStorageFailure(...); }` blokkba került, és a `resolve(...)` mindig lefut.
   - Ha az IndexedDB maga szakad meg (`tx.abort()`, ütköző UUID/ID) vagy írási hibát kap (`tx.onerror`), az írás továbbra is visszagörget és a Promise hibával elutasít (`reject`).
2. **Elavult (stale) `localStorage` visszaolvasásának megelőzése:**
   - Ha `localStorage.setItem(META_KEY, ...)` hibázik (`QuotaExceededError` / `SecurityError`), előfordulhat, hogy a `localStorage`-ban még a *korábbi* (pl. export utáni `hasChangesSinceExport: false`) állapot maradt bent.
   - Ezért `saveMeta()` és `saveSettings()` először frissíti a memóriabeli `inMemoryMeta` / `inMemorySettings` példányt, majd megkísérli a `safeLocalStorageSet` írást. Sikertelen írás esetén `storageDiagnostics.metaWriteFailed` / `settingsWriteFailed = true` állapota jelzi a `getMeta()` / `getSettings()` számára, hogy a munkameneten belül az `inMemoryMeta` / `inMemorySettings` a hiteles állapot. Ha a következő `localStorage.setItem()` újra sikerül, a hibaflag törlődik és a szinkron helyreáll.
3. **Adatvédelem a diagnosztikában:**
   - A `safeLogStorageWarning()` kizárólag a művelet nevét, a kulcsnevet (`belyegtar_meta_v1` / `belyegtar_settings_v1`) és az osztályozott hibatípust (`QuotaExceededError` / `SecurityError` / `StorageError`) írja ki – **soha nem naplóz bélyegrekordot, megnevezést, megjegyzést, értéket vagy képblobot**, és `console.warn` dobása esetén is kivételmentes marad.

---

## 4. `localStorage` és IndexedDB szerepének elválasztása

- **IndexedDB (`BelyegtarDB`, `stamps` és `images` object store):** az összes bélyegrekord és képblob egyetlen hiteles, tranzakciós és tartós forrása.
- **`localStorage` (`belyegtar_meta_v1`, `belyegtar_settings_v1`):** kizárólag gyorsítótár / kiegészítő UI-állapot tároló (`maxSeq` magas vízjel, utolsó export időbélyeg, biztonsági mentési emlékeztető napok és testreszabott típus/állapot listák). Hibája nem érvényteleníti és nem blokkolja az IndexedDB műveleteket.

---

## 5. Adatbázis-séma és migráció

- **Sémaváltozás / migráció:** **Nem történt sémamódosítás (`DB_VERSION = 2` változatlan maradt).**
- **Indoklás:** Az alkalmazás azonosító-generálása (`previewNextId()`, `saveStampWithImages()`, `importBatchInTransaction()`) már eleve beolvassa az IndexedDB `stamps` tároló összes kulcsát (`getAllKeys()` / `getAll()`), és a `Math.max(getMeta().maxSeq, idbMaxSeq)` alapján határozza meg a következő sorszámot. Így teljesen blokkolt vagy üres `localStorage` melletti oldal-újratöltés után is ütközésmentesen rekonstruálódik az aktuális rekordokból származó `maxSeq` felesleges sémaemelési és migrációs kockázat nélkül.

---

## 6. Tesztparancsok, eredmények és kilépési kódok

Minden ellenőrzés `exit code 0`-val futott le:

| Ellenőrzés / Tesztcsomag | Parancs | Eredmény | Kilépési kód |
| :--- | :--- | :--- | :---: |
| TypeScript ellenőrzés | `npm run lint` (`tsc --noEmit`) | Sikeres, 0 hiba | `0` |
| Production Vite build | `npm run build` (`vite build`) | Sikeres (`dist/assets/zip-worker-BfcP3YOt.js` 22.37 kB, `index-DMtQr2V5.js` 76.91 kB) | `0` |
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
| **SEC2-009 `localStorage` hibatűrés** | `node tests/sec2_009_localstorage_transaction.test.mjs` | **14/14 PASS** | `0` |

**Összesített teszteredmény:** **180/180 teszt sikeres** (`14/14` új SEC2-009 + `166/166` korábbi regressziós teszt).

---

## 7. Fennmaradó kockázatok és tesztelési korlátok

1. **Környezeti tesztelési korlát:** A tesztek Node `v22.23.5` futtatókörnyezetben, tranzakcionális IndexedDB-szimulációval és valódi `DOMException` (`QuotaExceededError`, `SecurityError`) + blokkolt `localStorage` getter injektálással futottak. Valós Chromium / Android / Safari privát böngészési környezetben manuális vagy E2E futtatás ebben a munkamenetben nem történt.
2. **Újratöltés tartósan írásképtelen `localStorage` mellett:** Ha a `localStorage` egyidejűleg írásképtelen ÉS a felhasználó bezárja/újratölti az oldalt, az IndexedDB-ben tárolt bélyegrekordok és képek megmaradnak és a meglévő rekordokból a `maxSeq` visszaáll, viszont az azóta végzett egyéni UI-beállítások (`types`, `conditions`, `reminderDays`), az export-emlékeztető legutóbbi időbélyege, valamint egy esetlegesen törölt legmagasabb azonosító (`maxSeq` a jelenlegi ID-k fölött) a munkamenet végével nem perzisztálódik.
