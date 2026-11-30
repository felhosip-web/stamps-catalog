# Biztonsági célvizsgálat – CSV és ZIP feldolgozás (`AUDIT_SECURITY_2.md`)

**Projekt:** Bélyegtár (`felhosip-web/stamps-catalog`)  
**Audit típusa:** Read-only biztonsági célvizsgálat (CSV & ZIP feldolgozás, Path Traversal, Injection, DoS, fájltípus-kezelés)  
**Vizsgált fájlok:** `export.js` (411 sor), `db.js` (762 sor), `app.js` (1955 sor)  
**Dátum:** 2026-11-30

---

## 1. Vezetői összefoglaló

Az alkalmazás böngészőben, szerver nélkül fut, és minden gyűjteményi adatot helyben (`IndexedDB` és `localStorage`) tárol. Ennek köszönhetően **a klasszikus szerveroldali fájlrendszer-felülírás (szerveroldali Path Traversal) nem értelmezhető**, és a DOM-ba írt CSV-adatok XSS elleni védelme az `escapeHtml()` következetes használata miatt megfelelő.

Ugyanakkor a részletes forráskód-elemzés és a Node.js-ben elvégzett célzott tesztek **több valós, bizonyított biztonsági rést és hiányosságot** tártak fel a CSV és ZIP feldolgozásban:

1. **Kifelé irányuló Zip Slip (`../../evil.jpg`)** importált `id` mező validálatlansága miatt (`STAMP-SEC2-001` – **HIGH**).
2. **ZIP-bomba / szinkron memóriakimerítés (DoS)** korlátlan `fflate.unzipSync()` hívással (`STAMP-SEC2-002` – **MEDIUM**).
3. **CSV Formula Injection (képletinjekció)** exportáláskor (`STAMP-SEC2-003` – **MEDIUM**).
4. **Fájltípus-hamisítás és korrupt média** magic-byte / dekódolás nélküli elfogadása ZIP importnál (`STAMP-SEC2-004` – **MEDIUM**).
5. **Lezáratlan idézőjel alapú CSV szerkezeti injekció / sor-összeolvasztás** (`STAMP-SEC2-005` – **MEDIUM**).
6. **Bejövő ZIP Path Traversal / Windows `\` elválasztó és fájlnév-ütközés** (`STAMP-SEC2-006` – **LOW**).
7. **Prototípus-lánc keresési hiba (`HEADER_TO_FIELD['constructor']`)** CSV fejléc-feldolgozásnál (`STAMP-SEC2-007` – **LOW**).

---

## 2. Részletes megállapítások

### STAMP-SEC2-001 — Kifelé irányuló Zip Slip (`../../evil.jpg`) érvénytelenített `id` nélküli CSV-import utáni ZIP-exportkor
- **Besorolás:** Bizonyított hiba (Node.js PoC-kal igazolva)
- **Súlyosság:** **HIGH**
- **Érintett fájlok és sorok:** `db.js:644, 658`, `export.js:142-148`, `export.js:380-386`
- **Részletes leírás:**
  Bár a felületen létrehozott tételek `id` mezője szigorúan `B0001` formátumú (`formatIdFromSequence`), CSV importáláskor a `db.js:644` sor (`let id = String(item.record.id || '').trim();`) **semmilyen formátum- vagy karakterellenőrzést nem végez**.
  Ha egy importált CSV-ben az `id` oszlop értéke `../../evil` (vagy pl. `subdir/B0001`), és az import a képet az `uuid` alapján párosítja (`export.js:380-382`), akkor az `id` érték `"../../evil"` marad az IndexedDB-ben.
  Amikor a felhasználó később ZIP exportot készít (`exportImagesZipBlob`, `export.js:142-148`):
  ```js
  const displayId = (img.stampUuid && uuidToId.get(img.stampUuid)) || img.stampId;
  ...
  const fileName = isBack ? `${displayId}_h.jpg` : `${displayId}.jpg`;
  files[fileName] = new Uint8Array(buffer);
  ```
  A generált ZIP archívumba szó szerint **`../../evil.jpg`** nevű bejegyzés kerül (Zip Slip payload).
- **Reprodukálhatóság:** Igazolva Node teszttel (`OUTBOUND_ZIP_KEYS: [ '../../evil.jpg' ]`).
- **Lehetséges következmény:** Ha a generált ZIP archívumot a felhasználó vagy egy külső eszköz/szkript fájlrendszerre csomagolja ki (pl. sebezhető kicsomagolóval asztali gépen vagy automatizmusban), a `../../` szegmensek könyvtárátugrást (Path Traversal / Zip Slip) okozhatnak.
- **Javasolt javítási irány:**
  - CSV importnál szigorú `id` szanálás/validálás (csak biztonságos alfanumerikus/kötőjeles/aláhúzásos karakterek engedélyezése, vagy kötelező `^B\d+$` minta, egyéb esetben új automatikus `Bxxxx` ID generálása).
  - Exportnál (`exportImagesZipBlob`) a `fileName` képzése előtt kötelező szűrés: `/`, `\`, `..` és kontrollkarakterek eltávolítása vagy elutasítása (`path.basename` jellegű szanálás).
- **Tesztelési javaslat:** Teszt `id: "../../evil"` + érvényes `uuid` importjára és az exportált ZIP fájlnévlistájának ellenőrzésére (`/` és `..` tilalma).

---

### STAMP-SEC2-002 — ZIP-bomba és szinkron erőforrás-kimerítés (DoS) az `fflate.unzipSync` hívásnál
- **Besorolás:** Potenciális kockázat / architekturális hiányosság
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `export.js:338-341`
- **Részletes leírás:**
  ```js
  const buf = new Uint8Array(await zipFile.arrayBuffer());
  const entries = fflate.unzipSync(buf);
  ```
  Az `unzipSync` a teljes feltöltött ZIP-fájlt **egyetlen szinkron műveletben, a fő UI szálon** bontja ki anélkül, hogy bármilyen korlátot alkalmazna:
  - nincs maximális tömörített fájlméret,
  - nincs `filter` opció az `unzipSync`-ben (így a nem képfájlokat — pl. egy több száz MB-os `.bin` vagy `.txt` fájlt a ZIP-ben — **teljes egészében kitömöríti** a memóriába, mielőtt az `export.js:352-353` kiszűrné),
  - nincs egyedi vagy összesített kitömörített bájtkorlát, sem bejegyzésszám-korlát.
- **Reprodukálhatóság:** Kicsi, nagy kitömörítési arányú (pl. 100 KB → 1 GB nullbájt) ZIP fájl kiválasztásával azonnal reprodukálható.
- **Lehetséges következmény:** A böngészőfül lefagyása vagy összeomlása (`Out of Memory`), főleg mobiltelefonon.
- **Javasolt javítási irány:**
  - `fflate.unzipSync(buf, { filter: (file) => ... })` használata, ahol előzetesen csak engedélyezett kiterjesztések (`.jpg`, `.jpeg`, `.png`, `.webp`, `.csv`) és max. egyedi/összesített `originalSize` (pl. max. 25 MB/kép, max. 500 MB összméret, max. 10 000 fájl) engedélyezett, illetve aszinkron `fflate.unzip` alkalmazása.
- **Tesztelési javaslat:** Szimulált ZIP-bomba vagy túlméretezett dummy bejegyzés elutasításának ellenőrzése.

---

### STAMP-SEC2-003 — CSV Formula Injection (képletinjekció / DDE) exportáláskor
- **Besorolás:** Bizonyított hiba (Node.js kimenettel igazolva)
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `export.js:48-90`
- **Részletes leírás:**
  Az `escapeCsvCell()` (`export.js:48-55`) kizárólag a `;`, `"`, `\n`, `\r` karakterek miatt idézőjelez, és nem semlegesíti a táblázatkezelőkben képletindítónak számító kezdőkaraktereket (`=`, `+`, `-`, `@`, `\t`, `\r`).
  A Node teszt igazolta, hogy `=HYPERLINK("http://x.test","click")`, `@SUM(1,2)` és `+1+1` értékek változtatás nélkül (vagy idézőjelbe téve, amit az Excel/LibreOffice szintén képletként futtat) kerülnek az exportált CSV-be:
  `B0001;u1;;"=HYPERLINK(""http://x.test"",""click"")";@SUM(1,2);...;+1+1;;`
- **Reprodukálhatóság:** 100%-ban reprodukálható (`T_CSV_FORMULA`).
- **Lehetséges következmény:** Idegen/megosztott CSV visszaimportálása és újbóli exportálása után Excelben vagy LibreOffice Calc-ban megnyitva képletvégrehajtás vagy külső adatszivárogtató `HYPERLINK` aktiválódhat. *(Megjegyzés: webes DOM-ban XSS nem történik, mert `app.js` mindenhol `escapeHtml()`-t használ.)*
- **Javasolt javítási irány:**
  Exportáláskor a `^[=+\-@\t\r]` mintára illeszkedő szöveges mezők (a negatív számokat tartalmazó tisztán numerikus `becsultErtek` kivételével) lássanak el `'` (vagy vezető szóköz/tab nélküli aposztróf) előtagot, vagy kapjanak egyértelmű konfigurálható védelmet; importkor figyelni kell az esetleges `'` előtag helyes visszaolvasására.
- **Tesztelési javaslat:** `=1+1`, `+cmd|...`, `@SUM` mezők exportjának ellenőrzése LibreOffice Calc-ban és roundtrip visszatöltés tesztelése.

---

### STAMP-SEC2-004 — Fájltípus-hamisítás és korrupt/nem-kép tartalmak ellenőrizetlen tárolása ZIP importkor
- **Besorolás:** Bizonyított hiányosság
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `export.js:352-360`
- **Részletes leírás:**
  ZIP importáláskor a rendszer kizárólag a fájlnév kiterjesztésére (`.jpg`, `.jpeg`, `.png`, `.webp`) hagyatkozik:
  ```js
  const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
  const blob = new Blob([bytes], { type: mime });
  ```
  - **Pozitívum:** Az `.svg` nincs az engedélyezett kiterjesztések között, és a MIME típus is kényszerített, valamint a megjelenítés `<img src="blob:...">` elemen keresztül történik (`app.js:502, 724, 965`), így böngészőben SVG/HTML script-futás (Stored XSS) közvetlenül **nem** következik be.
  - **Hiányosság:** Tetszőleges szöveges, HTML vagy sérült bináris fájl `.jpg` néven gond nélkül bekerül az IndexedDB `images` store-ba, és a UI-ban hibás/törött képként jelenik meg.
- **Reprodukálhatóság:** Tetszőleges nem-kép tartalmú `B0001.jpg` ZIP-be csomagolásával reprodukálható.
- **Lehetséges következmény:** Adatbázis-szennyezés hibás/hamis Blobokkal, képmegjelenítési hibák, esetleges későbbi ZIP exportba való továbbörökítés.
- **Javasolt javítási irány:** Minimális magic-byte fejléc-ellenőrzés (`FF D8 FF` JPEG, `89 50 4E 47 0D 0A 1A 0A` PNG, `RIFF....WEBP` WebP) minden importált képnél, és hibás tartalom esetén tételszintű figyelmeztetés/elutasítás.
- **Tesztelési javaslat:** HTML/szöveg tartalmú `B0001.jpg` elutasításának tesztelése.

---

### STAMP-SEC2-005 — Lezáratlan idézőjel miatti CSV-sorösszevonás és ellenőrizetlen `csvFile` méret
- **Besorolás:** Bizonyított hiba (Node.js teszttel igazolva)
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `export.js:205-262`, `export.js:330-332, 348`
- **Részletes leírás:**
  A `parseCsvRows()` állapotgépe (`inQuotes`) nem jelez hibát, ha a bemenet végére érve `inQuotes === true` marad. Egyetlen hibás vagy szándékosan elhagyott `"` karakter miatt az összes következő rekord beleolvad az adott cellába (`megnevezes` vagy `megjegyzes`), és teljesen torzítja a visszaállítást (Node teszt: 3 sorból 1 rekord lett, amelyben a 2. és 3. sor szövege is benne ragadt). Emellett a `csvFile.text()` méretkorlát nélkül olvas be bármekkora fájlt.
- **Reprodukálhatóság:** 100%-ban reprodukálható egyetlen lezáratlan `"` karakterrel.
- **Lehetséges következmény:** Hibás import során több tétel észrevétlenül egyetlen eltorzult rekordba olvad, vagy felülír egy meglévőt.
- **Javasolt javítási irány:** A ciklus után ellenőrizni az `if (inQuotes)` állapotot és érthető formátumhibát dobni; észszerű méretkorlát (pl. 50 MB) bevezetése a CSV fájlra.
- **Tesztelési javaslat:** Lezáratlan idézőjeles CSV elutasításának tesztelése.

---

### STAMP-SEC2-006 — Bejövő ZIP útvonalkezelés: könyvtár-ütközés, Windows `\` elválasztó és `__MACOSX` mappa
- **Besorolás:** Bizonyított hiányosság
- **Súlyosság:** **LOW**
- **Érintett fájlok és sorok:** `export.js:342-356`, `export.js:361-368`
- **Részletes leírás:**
  1. `const baseName = rawPath.split('/').pop() || rawPath;` (`export.js:344`) levágja a `/` előtti útvonalat. Bár az IndexedDB miatt nincs fájlrendszeri Path Traversal, ha egy ZIP egyszerre tartalmaz `B0001.jpg` és `evil/../B0001.jpg` vagy `backup/B0001.jpg` fájlokat, az utolsó bejegyzés figyelmeztetés nélkül felülírja a korábbit az `imageMap`-ben.
  2. Windows rendszeren létrehozott, `\` elválasztót használó ZIP bejegyzés (`photos\B0001.jpg`) esetén a `split('/')` nem vágja le a mappanevet, így `stampId` = `"photos\\B0001"` lesz (Node teszt igazolta), ami nem illeszkedik a `B0001` rekordhoz.
  3. Könyvtárbejegyzések (`rawPath.endsWith('/')`) és `__MACOSX/` alatti esetleges nem `._` kezdetű fájlok (pl. ott elhelyezett `.csv`) nincsenek expliciten kizárva.
- **Reprodukálhatóság:** Igazolva `photos\B0001.jpg` teszttel.
- **Lehetséges következmény:** Sikertelen képpárosítás Windowsos ZIP-eknél, vagy néma képfelülírás azonos nevű almappás fájloknál.
- **Javasolt javítási irány:** `rawPath.endsWith('/') || rawPath.startsWith('__MACOSX/')` kihagyása, `split(/[\\/]/)` használata, és duplikált `baseName` ütközések naplózása/jelzése.
- **Tesztelési javaslat:** `photos\B0001.jpg` és duplikált `a/B0001.jpg` + `b/B0001.jpg` ZIP-tesztek.

---

### STAMP-SEC2-007 — `Object.prototype` ütközés (`HEADER_TO_FIELD['constructor']`) CSV fejléc-feldolgozásnál
- **Besorolás:** Bizonyított logikai hiba (Node.js teszttel igazolva)
- **Súlyosság:** **LOW**
- **Érintett fájlok és sorok:** `export.js:264-312`
- **Részletes leírás:**
  A `HEADER_TO_FIELD` egy sima objektumliterál (`{ id: 'id', ... }`), így örökli az `Object.prototype` kulcsait. Bár az `normalizeHeader()` eltávolítja a `_` karaktereket (így a `__proto__` kulcsból `proto` lesz) és kisbetűsít (`toString` → `tostring`), a **`constructor`** szó pontosan **`"constructor"`** marad!
  Emiatt ha egy CSV fejlécében `constructor` oszlop szerepel, `HEADER_TO_FIELD['constructor']` visszaadja a beépített `Object` konstruktorfüggvényt (truthy), majd a `rec[field] = ...` sor létrehoz egy `rec["function Object() { [native code] }"]` mezőt (Node teszt igazolta).
- **Reprodukálhatóság:** 100%-ban reprodukálható `constructor;megnevezes` fejlécű CSV-vel.
- **Lehetséges következmény:** Prototípus-szennyezést (Prototype Pollution) közvetlenül nem okoz (`rec` saját kulcsára ír), de hibás/nem várt mezőnév keletkezik az objektumban; ugyanez a védelmi hiány vonatkozik az `exportImagesZipBlob()` `const files = {}` objektumára is (`export.js:138`).
- **Javasolt javítási irány:** `HEADER_TO_FIELD` definiálása `Object.create(null)` vagy `new Map(...)` használatával, illetve `Object.hasOwn(HEADER_TO_FIELD, norm)` alkalmazása; `files` helyett `Object.create(null)` az `exportImagesZipBlob`-ban.
- **Tesztelési javaslat:** CSV import teszt `constructor`, `toString`, `__proto__` fejlécoszlopokkal.

---

## 3. Ellenőrzött, biztonságos területek (nem sebezhető)

1. **CSV / ZIP alapú Stored XSS a DOM-ban:** Minden importált szöveges mező (`id`, `uuid`, `megnevezes`, `sorozatNeve`, `tipus`, `allapot`, `katalogusszam`, `blokkSorszam`, `hely`, `megjegyzes`) `escapeHtml()`-en vagy `textContent` / `.value` értékadáson keresztül kerül a DOM-ba. `innerHTML` injekció nem lehetséges (`app.js:77-84, 570-699, 980-1015`).
2. **ReDoS a CSV-elemzőben és fájlnév-illesztésben:** A `parseCsvRows()` karakterszintű véges állapotgép (`O(n)`), nincs benne katasztrofális visszalépéses (backtracking) reguláris kifejezés (`export.js:221-254`).
3. **Ismeretlen ZIP-képek tárolásának tiltása:** A CSV rekordhoz vagy meglévő bélyeghez nem illeszkedő `imageKey` bejegyzéseket a `db.js:709` (`if (!targetStamp) continue;`) eldobja, így tetszőleges idegen fájlok nem írhatók be az `images` store-ba.
4. **Hálózati adatszivárgás kizárása:** A CSV és ZIP feldolgozás teljes egészében kliensoldalon fut; egyetlen feldolgozott adat sem kerül elküldésre külső szerverre vagy konzolnaplóba.

---

## 4. Összegző prioritási javaslat (CSV & ZIP keményítés)

1. **Azonnali (P0/HIGH):** CSV importáláskor az `id` mező szigorú validálása (`^B\d+$` vagy biztonságos karakterkészlet) és ZIP exportkor a `displayId` kötelező fájlnév-szanálása (`STAMP-SEC2-001` – kifelé irányuló Zip Slip kizárása).
2. **Rövid távú (MEDIUM):** `fflate.unzipSync` korlátozása `filter`-rel és összméret/bejegyzésszám-limittel (`STAMP-SEC2-002`); kép magic-byte ellenőrzés (`STAMP-SEC2-004`); lezáratlan CSV idézőjel hibára futtatása (`STAMP-SEC2-005`); CSV képletinjekció semlegesítése (`STAMP-SEC2-003`).
3. **Karbantartási (LOW):** Windows `\` útvonalak és `__MACOSX/` kezelése (`STAMP-SEC2-006`), valamint `Map` / `Object.hasOwn` használata a `HEADER_TO_FIELD` táblában (`STAMP-SEC2-007`).
