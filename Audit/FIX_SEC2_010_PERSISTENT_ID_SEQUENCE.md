# STAMPS-CATALOG – STAMP-SEC2-010: Tartós, monoton növekvő bélyegazonosító-sorszám IndexedDB-ben

## 1. Kiindulási állapot és cél

- **Repository:** `felhosip-web/stamps-catalog` (célág: `main`)
- **Kiinduló és ellenőrzött GitHub `main` HEAD SHA:** `943cd73d8e38cd491e6bef11d7a7eed417a10605`
- **Megoldott adatkonzisztencia-probléma:** Korábban a `maxSeq` sorszám-vízjel tartósítása kizárólag a `localStorage`-ban (`belyegtar_meta_v1`) történt. Ha a `localStorage` írása hibára futott vagy törlődött, majd a legmagasabb azonosítójú bélyeg (pl. `B0002`) törlésre került és az alkalmazás újraindult, az IndexedDB-ben csak a `B0001` maradt, ezért a következő mentés újra kioszthatta a már korábban létezett `B0002` azonosítót.
- **Cél:** Az IndexedDB legyen a sorszámkezelés egyetlen hiteles forrása, a `maxSeq` vízjel legyen tartós és szigorúan monoton növekvő (törlés, `replaceAll` import, újraindítás és `localStorage`-hiba esetén se csökkenjen és ne használjon újra korábbi azonosítót).

---

## 2. Módosított és új fájlok

| Fájl | Változtatás összefoglalása |
| :--- | :--- |
| `db.js` | `DB_VERSION` emelve `2 -> 3` értékre; új `meta` object store (`keyPath: 'key'`, `key: 'sequence'`, `maxSeq`) létrehozása és `v1->v3` / `v2->v3` migráció; `openDB()` `onblocked` / `onversionchange` / `onclose` kezelése és `closeDB()` exportálása; `previewNextId()`, `saveStampWithImages()`, `deleteStampWithImages()`, `importBatchInTransaction()` és `getSequenceWatermark()` átállítása szigorúan IndexedDB-alapú, atomi tranzakciós `maxSeq` kezelésre; `Number.MAX_SAFE_INTEGER` (`MAX_SAFE_SEQUENCE`) határvédelem és biztonságos `parseIdSequence()` / `isValidStampId()` / `formatIdFromSequence()`. |
| `tests/sec2_009_localstorage_transaction.test.mjs` | A 7. teszt `replaceAll` utáni ellenőrzése igazítva az új `SEC2-010` monoton vízjel-szabályhoz (`sessionMeta.maxSeq === 3`, `previewNextId() === 'B0004'`), miközben a `localStorage` hiba alatti `hasChangesSinceExport === true` és atomikus csere ellenőrzése változatlanul aktív maradt. |
| `tests/sec2_010_persistent_id_sequence.test.mjs` | Új, 15 pontból álló regressziós tesztcsomag valódi `readwrite` tranzakciós sorosítást, `versionchange`/`blocked` eseményt és `v1->v3` / `v2->v3` migrációt szimuláló IndexedDB-harnesszel. |
| `Audit/FIX_SEC2_010_PERSISTENT_ID_SEQUENCE.md` | Jelen audit- és javítási dokumentáció. |

*(A `app.js`, `export.js`, `zip-worker.js`, `service-worker.js`, `index.html`, `vite.config.ts` és a korábbi P0 + SEC2-001..008 védelmek érintetlenek maradtak.)*

---

## 3. Adatbázisséma-változás és migráció

- **Előtte:** `DB_VERSION = 2` (`stamps`, `images` tárolók).
- **Utána:** `DB_VERSION = 3` (`stamps`, `images`, `meta` tárolók).
- **Új `meta` object store:**
  - `keyPath: 'key'`
  - Sorszám-vízjel rekord: `{ key: 'sequence', maxSeq: <biztonságos nemnegatív egész>, updatedAt: <ISO timestamp> }`.
- **Migráció (`openDB()` -> `request.onupgradeneeded`):**
  1. **`oldVersion === 0` (friss telepítés):** Létrehozza a `stamps`, `images` és `meta` tárolókat, majd beírja a kezdeti `{ key: 'sequence', maxSeq: 0, updatedAt }` rekordot ugyanabban a `versionchange` tranzakcióban.
  2. **`oldVersion === 1` (`1 -> 3`) és `oldVersion === 2` (`2 -> 3`):**
     - Létrehozza a `meta` tárolót (és `oldVersion < 2` esetén elvégzi a meglévő `uuid` / `stampUuid` migrációt is).
     - Végigolvassa a meglévő `stamps` tároló összes rekordját, a `parseIdSequence(stamp.id)` segítségével meghatározza a legnagyobb érvényes sorszámot (`computedMax`).
     - A hibás, nem numerikus vagy biztonságos egészhatáron kívüli rekordazonosítók `0`-t adnak vissza, így **nem dobnak kivételt és nem okoznak adatvesztést**; a meglévő bélyegrekordok és képblobok érintetlenül megmaradnak.
     - Kiolvassa a `meta` esetleges meglévő értékét és `Math.max(existingSeq, computedMax)` értékkel írja be a `{ key: 'sequence', maxSeq, updatedAt }` rekordot ugyanazon `versionchange` tranzakción belül. Bármilyen hiba esetén `tx.abort()` hívódik.
  3. **Többlapos kapcsolatkezelés (`blocked` és `versionchange`):**
     - Minden megnyitott kapcsolaton `db.onversionchange` lezárja a régi kapcsolatot (`db.close()`) és nullázza a `dbPromise`-t, `db.onclose` szintén nullázza a `dbPromise`-t.
     - `request.onblocked` diagnosztikai figyelmeztetést naplóz érzékeny adat nélkül, amíg a másik kapcsolat le nem záródik.

---

## 4. Tranzakciós sorszámkiosztás és szélső esetek

1. **Egyetlen tranzakció (`saveStampWithImages`):**
   - Új rekordnál (`!stampData.id`) és meglévő frissítésénél egyaránt `[stamps, images, meta]` `readwrite` tranzakció nyílik.
   - Ezen az egy tranzakción belül beolvasódik a `meta` (`sequence`) rekord és a `stamps` kulcskészlet (`getAllKeys()`), majd `Math.max(metaSeq, stampsMaxSeq)` alapján a `nextSafeSequence()` növeli a vízjelet (`+1`, ütközésmentességi `Set`-ellenőrzéssel).
   - A növelt `maxSeq` visszaírása a `meta` tárolóba, valamint a bélyegrekord és képblobok `put()` műveletei ugyanabban a `readwrite` tranzakcióban futnak.
   - Tranzakciós `abort()` vagy kéréshiba (`onerror`) esetén a `meta.maxSeq`, `stamps` és `images` atomikusan visszagörget; a `tx.oncomplete` nem fut le.
2. **Párhuzamos mentések:**
   - Külön előzetes `readonly` lekérdezés nincs; párhuzamos `Promise.all([saveStampWithImages(...), ...])` hívások az IndexedDB `readwrite` zárolási sorosításával egymás után futnak le, így minden párhuzamos mentés garantáltan egyedi, egymást követő azonosítót kap.
3. **`previewNextId()`:**
   - `readonly` tranzakcióban kizárólag a `stamps` kulcsokból és a `meta` tárolóból számol (`localStorage`-t sosem olvas sorszámhoz); nem növeli a vízjelet.
4. **Törlés (`deleteStampWithImages`):**
   - A `meta` tároló `maxSeq` értékét soha nem csökkenti (szükség esetén legfeljebb `Math.max(currentSeq, parseIdSequence(stampId))` értékre emeli).
5. **Import (`importBatchInTransaction` – CSV és ZIP):**
   - Mind normál, mind `replaceAll: true` módban **először** beolvassa a `meta` (`sequence`) rekordot és a meglévő `stamps` rekordokat, kiszámítja a `historicalMaxSeq`-et, és csak ezután hajtja végre (`replaceAll` esetén) a `stampsStore.clear()` / `imagesStore.clear()` hívásokat (a `meta` tárolót sosem törli).
   - Az importált érvényes ID-k és automatikusan kiosztott ID-k alapján `finalMaxSeq = Math.max(historicalMaxSeq, maxNum)` kizárólag növekedhet, majd a ciklus végén ugyanabban a `readwrite` tranzakcióban kerül a `meta` tárolóba.
   - Érvénytelen ID, ütköző UUID/ID, hibás CSV/ZIP vagy tranzakciós abort esetén a rekordok és a `maxSeq` is érintetlenül megmaradnak.
6. **Biztonságos egészhatár és formátum:**
   - `B0001` megjelenítési formátum változatlan (4 számjegyes balról nullával feltöltés 9999-ig, felette természetes bővítés).
   - `parseIdSequence()` és `isValidStampId()` kezeli a vezető nullákat (`B00009` → `9`), a nem numerikus/hibás értékeket (`0` / `false`), és elutasítja a `Number.MAX_SAFE_INTEGER` (`9007199254740991`) feletti értékeket.
   - `nextSafeSequence()` és `formatIdFromSequence()` explicit hibával elutasítja a `MAX_SAFE_SEQUENCE` túllépését túlcsordulás és ütközés helyett.

---

## 5. Ellenőrzések és teszteredmények

Minden ellenőrzés `exit code 0`-val sikeresen lefutott:

| Ellenőrzés / Tesztcsomag | Parancs | Eredmény | Kilépési kód |
| :--- | :--- | :--- | :---: |
| TypeScript ellenőrzés | `npm run lint` (`tsc --noEmit`) | Sikeres, 0 hiba | `0` |
| Production Vite build | `npm run build` (`vite build`) | Sikeres (`dist/assets/index-YN1qcdgo.js` 80.22 kB, `zip-worker-BfcP3YOt.js` 22.37 kB) | `0` |
| Csomag-sebezhetőség audit | `bun audit` | 0 sebezhetőség (66 csomag) | `0` |
| P0 Adatintegritás | `node tests/p0_data_integrity.test.mjs` | **15/15 PASS** | `0` |
| SEC2-001 ID validálás | `node tests/sec2_001_id_validation.test.mjs` | **10/10 PASS** | `0` |
| SEC2-002 Worker izoláció | `node tests/sec2_002_worker.test.mjs` | **8/8 PASS** | `0` |
| SEC2-002 ZIP DoS korlátok | `node tests/sec2_002_zip_dos.test.mjs` | **15/15 PASS** | `0` |
| SEC2-003 CSV formula védelem | `node tests/sec2_003_csv_formula_injection.test.mjs` | **12/12 PASS** | `0` |
| SEC2-004 Magic byte + formátum | `node tests/sec2_004_image_magic_bytes.test.mjs` | **26/26 PASS** | `0` |
| SEC2-005 CSV parser + méret | `node tests/sec2_005_csv_import_hardening.test.mjs` | **25/25 PASS** | `0` |
| SEC2-006 ZIP útvonal + ütközés | `node tests/sec2_006_zip_path_collision.test.mjs` | **35/35 PASS** | `0` |
| SEC2-007 CSV fejléc prototype | `node tests/sec2_007_csv_header_prototype.test.mjs` | **10/10 PASS** | `0` |
| SEC2-008 Helyi `fflate` + CSP | `node tests/sec2_008_local_fflate_csp.test.mjs` | **10/10 PASS** | `0` |
| SEC2-009 `localStorage` hibatűrés | `node tests/sec2_009_localstorage_transaction.test.mjs` | **14/14 PASS** | `0` |
| **SEC2-010 Tartós ID sorszám** | `node tests/sec2_010_persistent_id_sequence.test.mjs` | **15/15 PASS** | `0` |

**Összesített teszteredmény:** **195/195 teszt sikeres** (`15/15` új SEC2-010 + `180/180` meglévő regressziós teszt).

---

## 6. Ismert korlátozások és nyitott kockázatok

1. **Böngészős/Android futtatás hiánya:** A tesztek Node `v22.23.5` környezetben, tranzakcionális IndexedDB- és `node:worker_threads` Web Worker szimulációval futottak; valós Chromium vagy Android böngészős E2E futtatás ebben a munkamenetben nem történt.
2. **Böngészőadatok teljes törlése:** Ha a felhasználó vagy a rendszer teljesen törli az alkalmazás IndexedDB adatbázisát (webhelyadatok ürítése), a `meta` tároló is törlődik vele együtt; ha ezután korábbi CSV/ZIP mentést importál vissza, a vízjel a visszaimportált legnagyobb érvényes azonosítóig áll helyre (tombstone-előzmény nélküli architekturális hatókör miatt).
3. **`Number.MAX_SAFE_INTEGER` korlát:** A `9007199254740991` elérése után új automatikus sorszám nem osztható ki (explicit hibával elutasít), meglévő rekordok szerkesztése viszont zavartalan marad.
4. **Git-hozzáférés hiánya:** A munkakörnyezetben nincs `.git` repository, ezért helyi commit vagy GitHub push nem történt.
