# Biztonsági audit (`AUDIT_SECURITY.md`)

Ez a dokumentum a kliensoldali biztonságot, a CSV/ZIP feldolgozás támadási felületét, az XSS elleni védelmet, a külső hálózati kapcsolatokat és az adatvédelmet értékeli.

---

## 1. Ellenőrzött erős biztonsági pontok

- **XSS és HTML injection védelem (`app.js:77-84` és minden `innerHTML` hely):** Minden felhasználói adat (bélyegnév, sorozat, megjegyzés, típus, állapot, ID, UUID) `escapeHtml()` függvényen halad át beillesztés előtt. A dinamikus képek `URL.createObjectURL(blob)` alapú biztonságos `blob:` URL-t kapnak. Sem `eval()`, sem `new Function()`, sem `document.write()` nincs a kódbázisban.
- **Helyi adatmaradás és naplózásmentesség:** Nincs backend API, nincs telemetria, nincs analitika, és egyetlen `console.log/warn/error` hívás sem szerepel a kódban — gyűjteményi adatok nem szivárognak ki konzolra vagy szerverre.
- **OS-szintű Path Traversal elleni védelem (`export.js:344`):** A ZIP bejegyzések nem fájlrendszerre, hanem egy in-memory `Map`-be és IndexedDB kulcsokba kerülnek (`${uuid}_front`), így a `../` útvonalak nem tudnak fájlrendszert manipulálni.
- **EXIF metaadatok eltávolítása (`app.js:204-226`):** A `<canvas>` újrarenderelés törli a fotók GPS- és eszközadatait mentés előtt.

---

## 2. Biztonsági megállapítások

### STAMP-SEC-001 — Külső CDN (`fflate`) betöltése Subresource Integrity (SRI) nélkül
- **Besorolás:** Potenciális ellátásilánc-kockázat
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `export.js:9, 19`, `service-worker.js:76-81`
- **Részletes leírás:**
  Az `export.js` dinamikus `import(/* @vite-ignore */ FFLATE_CDN_URL)` hívással külső szkriptet (`https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/browser.js`) futtat az alkalmazás originjében. Dinamikus ES modul `import()` közvetlenül nem ellenőriz SRI hash-t. Bár a verzió rögzített (`0.8.2`), egy CDN-kompromittálás esetén a betöltött kód teljes hozzáférést kapna a helyi IndexedDB-hez és `localStorage`-hoz.
  *(Megjegyzés: Az `index.html:28-33` Google Fonts hivatkozása szintén külső kérés, amely online állapotban IP/User-Agent metaadatot küld a Google betűtípus-szervereinek, de nem futtat kódot.)*
- **Reprodukálhatóság:** Kódvizsgálattal igazolható.
- **Következmény:** Harmadik féltől származó kód futtatási kockázata CDN-kompromittálás esetén, valamint külső hálózati függőség ZIP használatához.
- **Javasolt javítási irány:** Az `fflate` önálló ESM böngészőfájljának helyi tárolása a repositoryban (pl. `./vendor/fflate.min.js`) és importálása relatív útvonallal.
- **Tesztelési javaslat:** Hálózati monitorozás (DevTools Network) ellenőrzése annak igazolására, hogy export/import közben ne történjen külső hálózati kérés.

---

### STAMP-SEC-002 — CSV Formula Injection (képletinjekció) védelem hiánya exportáláskor
- **Besorolás:** Bizonyított sebezhetőség külső CSV-k importja/újramentése esetén
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `export.js:48-55`
- **Részletes leírás:**
  `escapeCsvCell()` csak a `;`, `"`, `\n`, `\r` karaktereket idézőjelezi. Ha egy bélyeg megnevezése, megjegyzése vagy sorozatneve `=`, `+`, `-`, `@`, `\t` vagy `\r` karakterrel kezdődik (pl. külső forrásból importált CSV-ben), és a felhasználó az exportált `.csv` fájlt Microsoft Excelben vagy LibreOffice Calc-ban megnyitja, a táblázatkezelő képletként értelmezheti a cellát.
- **Reprodukálhatóság:** Reprodukálható `=1+1` vagy `=HYPERLINK(...)` kezdetű mező exportálásával és Excel/Calc megnyitásával.
- **Következmény:** Képletvégrehajtás vagy megtévesztő hivatkozások megjelenése a táblázatkezelőben (saját használatú adatnál alacsonyabb, külső CSV átvételekor magasabb kockázat).
- **Javasolt javítási irány:** Exportáláskor `^[=+\-@\t\r]` kezdetű szöveges cellák előtagolása `'` (aposztróf) karakterrel vagy biztonságos kezeléssel — ügyelve arra, hogy az `importCollection` visszaolvasásnál az esetleges előtagot szükség esetén kezelje, és a tiszta negatív számok (ha vannak) ne sérüljenek.
- **Tesztelési javaslat:** `=CMD()` és `+1` értékű cellák export-import körforgásának tesztelése LibreOffice Calc-ban.

---

### STAMP-SEC-003 — ZIP-bomba (erőforrás-kimerítés) elleni védelem hiánya `unzipSync` hívásnál
- **Besorolás:** Potenciális DoS / böngészőösszeomlás-kockázat
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `export.js:338-341`
- **Részletes leírás:**
  `fflate.unzipSync(buf)` szinkron módon, méret- és bejegyzésszám-korlát nélkül bont ki minden ZIP-elemet. Egy hibás vagy rosszindulatú, erősen tömörített ZIP fájl több gigabájtnyi adatot próbálhat allokálni egyetlen szálon, befagyasztva vagy összeomlasztva a böngészőfület.
- **Reprodukálhatóság:** Kicsi, nagy kitömörített méretű ZIP tesztfájllal reprodukálható.
- **Következmény:** Böngészőfül fagyása vagy memóriahiányos összeomlás hibás/idegen ZIP megnyitásakor.
- **Javasolt javítási irány:** `fflate.unzipSync(buf, { filter: (file) => ... })` használata, ahol korlátozzuk a maximális bejegyzésszámot, az egyedi fájlméretet (pl. max 20 MB/kép), az engedélyezett kiterjesztéseket és az összesített kitömörített méretet.
- **Tesztelési javaslat:** Túlméretezett vagy sok felesleges fájlt tartalmazó ZIP elutasításának tesztelése.

---

### STAMP-SEC-004 — Hiányzó Content Security Policy (CSP) és Windows backslash útvonalkezelés ZIP-ben
- **Besorolás:** Mélységi védelmi (Defense-in-depth) hiányosság
- **Súlyosság:** **LOW**
- **Érintett fájlok és sorok:** `index.html:1-36`, `export.js:344`
- **Részletes leírás:**
  1. Az `index.html` nem definiál `<meta http-equiv="Content-Security-Policy">` szabályt (pl. `default-src 'self'; img-src 'self' blob:; style-src 'self' https://fonts.googleapis.com; ...`), amely extra védelmi réteget adna GitHub Pages statikus tárhelyen.
  2. `export.js:344` (`rawPath.split('/').pop()`) nem kezeli a Windows-stílusú `\` elválasztót (`split(/[\\/]/)`), így Windowsos ZIP-eszközzel almappából csomagolt képek nem illeszkednek (biztonsági kockázata nincs, mivel fájlrendszerre nem ír, csak funkcionális hiba).
- **Reprodukálhatóság:** Kódvizsgálattal igazolható.
- **Következmény:** Kisebb mélységi védelem; Windowsos `\` elválasztós ZIP-ek sikertelen képpárosítása.
- **Javasolt javítási irány:** Szigorú CSP meta-tag bevezetése (különösen, ha az `fflate` is lokális lesz) és `rawPath.split(/[\\/]/).pop()` alkalmazása.
- **Tesztelési javaslat:** CSP ellenőrzése böngészőkonzolban és `images\B0001.jpg` bejegyzésű ZIP tesztelése.
