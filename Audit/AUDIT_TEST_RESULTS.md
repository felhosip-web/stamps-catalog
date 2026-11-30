# Teszteredmények (`AUDIT_TEST_RESULTS.md`)

Ez a dokumentum rögzíti az audit során ténylegesen lefuttatott parancsokat, azok pontos kilépési kódjait, az automatizált Node.js szimulációs tesztek eredményeit, valamint a vizsgálati környezet korlátai miatt nem futtatható böngészős területeket.

---

## 1. Statikus és build ellenőrzések (valós futtatás)

| Ellenőrzés | Parancs | Kilépési kód | Eredmény | Megjegyzés |
|---|---|---:|---|---|
| Git állapot és commit ellenőrzés | `git status; git branch --show-current; git rev-parse HEAD` | 128 | **N/A (nem git repó)** | A munkakönyvtárban nincs `.git` mappa; `commit SHA` nem állapítható meg helyben. |
| TypeScript / JSDoc típusellenőrzés | `npm run lint` (`tsc --noEmit`) | `0` | **PASS** | Hiba nélkül lefutott az összes JS/TS fájlra. |
| Vite build ellenőrzés | `npm run build` (`vite build`) | `0` | **PASS** | 8 modul sikeresen fordítva (`dist/` kimenet); a GitHub Pages azonban a gyökér statikus fájljait használja (`pages.yml`). |
| JSON séma/szintaxis ellenőrzés | `node -e "JSON.parse(...)"` (`manifest.json`, `package.json`, `metadata.json`, `tsconfig.json`) | `0` | **PASS** | Mind a 4 JSON fájl érvényes. |
| DOM XSS és naplózás statikus vizsgálat | `grep -rnE "innerHTML\|outerHTML\|eval\|console\." ...` | `0` | **PASS** | 0 db `console.*`, `eval`, `document.write`; minden `innerHTML` `escapeHtml()`-t használ. |
| Ikonkészlet ellenőrzés | `file icons/*` | `0` | **PASS** | `apple-touch-icon.png` (180×180), `icon-192.png` (192×192), `icon-512.png` (512×512), `icon-maskable-512.png` (512×512), `icon.svg` érvényesek. |

---

## 2. Automatizált funkcionális és adatintegritási tesztek (Node.js v22.23.5 + tranzakcionális IDB szimulátor)

**Környezeti pontosítás:** Mivel a vizsgálati konténerben nincs telepített Chromium/Playwright/headless böngésző, a 16 tesztesetet egy külön ideiglenes tesztfutóval (`/tmp/stamps_audit_runner.mjs`, futtatás után törölve) hajtottuk végre, amely a valódi `db.js` és `export.js` modulokat valamint a `node_modules/fflate` modult futtatta egy tranzakcionális, visszagörgetést és `ConstraintError`-t is támogató in-memory IndexedDB és `localStorage` szimulátor felett.

A teljes futtató kilépési kódja: **`RUNNER_EXIT=0`**.

| Teszt ID | Forgatókönyv (a követelménylista alapján) | Státusz | Tényleges megfigyelés / Mérés |
|---|---|---|---|
| **T01** | Új bélyeg mentése két fényképpel | **PASS** | `B0001` ID és 36 karakteres `uuid` generálódott, elő- és hátlap atomi tranzakcióban mentve. |
| **T02** | Meglévő bélyeg módosítása | **PASS** | `id`, `uuid`, `letrehozva` megmaradt, `front` megőrizve, `back` törölve. |
| **T03** | Bélyeg másolása új azonosítóval | **PASS** | Új `B0002` és eltérő `uuid` generálódott. |
| **T04** | Bélyeg törlése képekkel együtt | **PASS** | Rekord és képek törölve; törölt `B0001` nem került újrahasznosításra (`nextId=B0003`). |
| **T05** | Teljes export (CSV + ZIP) és visszaimport (`replaceAll`) | **PASS** | UTF-8 BOM + `;`, `id` + `uuid`, `{id}.jpg` ZIP-fájlnév; teljes visszaállítás sikeres. |
| **T06** | CSV és ZIP külön-külön történő importálása | **PASS** | CSV rekordok létrehozva, utólagos ZIP-ből `B0010` képe és bélyegképe sikeresen párosult. |
| **T07** | Összefésülés azonos UUID-val | **PASS** | Eltérő CSV `id` (`B0999`) ellenére az azonos `uuid` frissítette a meglévő `B0010` rekordot. |
| **T08** | Összefésülés eltérő UUID-val, azonos megjelenített ID-val | **PASS (Hiba igazolva!)** | `thumbByNewUuid=false, detailFallbackFound=true, oldOrphanPresent=true` — **igazolta a `STAMP-P0-001` hibát** (eltűnő listakép + elárvult régi kép). |
| **T09** | Hibás CSV importálása | **PASS (Hiba igazolva!)** | Ismeretlen fejléc üres listát adott (nem törölt); érvénytelen számok `1`/`null`-ra estek vissza; lezáratlan idézőjel összevonta a sorokat (`brokenQuoteRows=2`, `STAMP-P0-006`). |
| **T10** | Sérült ZIP importálása | **PASS** | `fflate.unzipSync` hibát dobott a sérült bájtsorra (az import megszakadt adatvesztés nélkül). |
| **T11** | Megszakított import tranzakció (`replaceAll: true`) | **PASS** | Szimulált `QuotaExceededError` mellett a `clear()` és a `put()` atomikusan visszagörgetődött (`before=3, after=3`). |
| **T12 / T12b** | Duplikált azonosítók és ütköző UUID-k kezelése | **PASS (Kockázat igazolva)** | Duplikált `B0500` esetén a 2. sor csendben felülírta az 1.-t; azonos `uuid` (`T12b`) esetén a 2. sor összeolvadt a `B0600` rekordba. |
| **T13** | Üres gyűjtemény kezelése | **PASS** | Üres CSV fejléccel exportálódott, emlékeztető `false`. |
| **T14** | Nagyobb gyűjtemény (500 tétel, 1000 × 40 KB kép) | **PASS (Node mérés)** | Node-ban: `import=37ms`, `exportCsv+Zip=353ms`, `csvBytes=76320`, `zipMB=39.15`. *(Valós mobil RAM-korlátot lásd `STAMP-P0-002`.)* |
| **T15** | Alkalmazás/adatbázis verzióváltás (`v1 -> v2` migráció) | **PASS** | `openDB()` hozzárendelte az `uuid`-kat és átkulcsolta a képeket `${uuid}_front`/`_back` formára (`migratedStamps=2, migratedImgs=2`). |

---

## 3. Nem futtatható tesztterületek (és okuk)

Az alábbi területek a konténerizált környezetben **nem voltak futtathatók**, ezért az értékelésük kizárólag forráskód-elemzésen alapul:

1. **Valós böngészőmotoros UI / DOM tesztek (`app.js`):** Nincs telepített Chromium/Playwright/jsdom, így az űrlap-események, a `IntersectionObserver` lusta betöltés, a modális ablakok, valamint a böngésző `Canvas.toBlob()` és `createImageBitmap()` tényleges EXIF-forgatása nem futott élő DOM-ban.
2. **Valós mobil kamera (`capture="environment"`) és fájl-letöltő (`<a download>`) viselkedés:** Android Chrome és Brave böngészőben a dupla CSV+ZIP letöltés böngészőoldali blokkolása és az `1500 ms`-os `revokeObjectURL` határérték csak valós eszközön ellenőrizhető.
3. **Service Worker életciklus és offline újratöltés (`service-worker.js`):** A Service Worker telepítése, a `SKIP_WAITING` üzenetváltás, a `controllerchange` esemény, az `updatefound` toast viselkedése nyitott űrlap mellett és a GitHub Pages alútvonalas cache-elés valós HTTPS/localhost böngészőkörnyezetet igényel.
4. **Valós `navigator.storage.persist()` és kvótaválasz:** Böngészőspecifikus engedélyezési heurisztika függvénye, Node.js-ben nem tesztelhető.
