# P0 – Kritikus adatbiztonság és adatvesztési audit

Ez a dokumentum az adatbázis-szerkezet, tranzakciókezelés, azonosítóképzés, migráció és export/import folyamatok adatbiztonsági vizsgálatát tartalmazza.

---

## 1. Pozitív alapok (ellenőrzött, működő garanciák)

- **Atomikus IndexedDB tranzakciók:**
  - `saveStampWithImages` (`db.js:323-428`) egyetlen `['stamps', 'images']` `readwrite` tranzakcióban menti a rekordot és mindkét oldal képét.
  - `deleteStampWithImages` (`db.js:435-484`) egyetlen tranzakcióban törli a rekordot és a kapcsolódó képeket (`stampUuid` és `stampId` indexek alapján is).
  - `importBatchInTransaction` (`db.js:599-761`) egyetlen tranzakcióban végzi a `clear()` (teljes csere esetén) és a `put()` műveleteket; hiba vagy `tx.abort()` esetén a teljes korábbi gyűjtemény érintetlenül visszagörgetődik (igazolva: `T11`).
- **Monotonikus azonosítók:** Új tétel mentésekor a `readwrite` tranzakción belül olvassa a meglévő kulcsokat és a `meta.maxSeq` értéket (`db.js:389-398`), így törölt tétel azonosítója nem kerül újrahasznosításra (`T04`).
- **Adatbázis v1 → v2 migráció:** `openDB()` (`db.js:90-130`) tranzakción belül ad `uuid`-t a régi rekordoknak és áthelyezi a képeket `${uuid}_front` / `${uuid}_back` kulcsra (`T15`).

---

## 2. Feltárt problémák és kockázatok

### STAMP-P0-001 — Elárvult képek és eltűnő lista-bélyegkép eltérő UUID-jű, de azonos `id`-jű CSV összefésülésnél
- **Besorolás:** Bizonyított hiba (`T08` teszt reprodukálta)
- **Súlyosság:** **HIGH**
- **Érintett fájlok és sorok:** `db.js:643-693`, `db.js:560-578`, `app.js:460`, `app.js:589`, `export.js:140-149`
- **Részletes leírás:**
  Ha a helyi adatbázisban létezik egy tétel (pl. `id: "B0010"`, `uuid: "UUID-OLD"`) hozzá tartozó képpel (`id: "UUID-OLD_front"`), és a felhasználó **Összefésülés (`replaceAll: false`)** módban olyan CSV-t (vagy CSV+ZIP párost) importál, amelyben azonos `id` (`B0010`), de **eltérő** `uuid` (`UUID-NEW`) szerepel:
  1. `db.js:646-655` nem találja `byUuid`-ben az új UUID-t, majd `existingById` alapján megtalálja `B0010`-et, de az új rekordot `uuid: "UUID-NEW"` értékkel írja felül (`stampsStore.put(record)`).
  2. A régi `${UUID-OLD}_front` és `${UUID-OLD}_back` képek **nem törlődnek és nem migrálódnak át** az új UUID alá (különösen CSV-only importnál vagy csak előlapot tartalmazó ZIP-nél).
  3. A listanézet `getThumbnailBlob(stampUuid)` (`db.js:560-578`) kizárólag `${stampUuid}_front` / `${stampUuid}_back` kulcsokat kérdez le, `stampId` fallback nélkül. Emiatt a lista kártyáján **eltűnik a bélyegkép**, miközben a részletes nézetben (`getImagesForStamp`, `db.js:537-543`) látszik.
  4. A hátramaradt elárvult kép `exportImagesZipBlob()` (`export.js:142-148`) során `img.stampId` miatt ugyanarra a `${displayId}.jpg` névre ütközhet a friss képpel, és az iterációs sorrendtől függően a régi kép felülírhatja az újat a ZIP-ben.
- **Reprodukálhatóság:** 100%-ban reprodukálható (`T08` teszt: `thumbByNewUuid=false, detailFallbackFound=true, oldOrphanPresent=true`).
- **Következmény:** Eltűnő bélyegképek a listában, felesleges tárhelyfoglalás elárvult Blobokkal, valamint hibás/régi kép kikerülése jövőbeli ZIP exportba.
- **Javasolt javítási irány:**
  - `id`-egyezés alapú felülíráskor vagy tartsuk meg a meglévő rekord `uuid`-ját (vagy ha az új `uuid` átvétele a cél, ugyanabban a tranzakcióban migráljuk át/töröljük a régi `oldUuid`-hoz kötött `images` rekordokat az új `uuid` alá).
  - `getThumbnailBlob()` egészüljön ki `stampId` index alapú fallbackkel (vagy kapja meg a `stampId`-t is).
- **Tesztelési javaslat:** Külön regressziós teszt CSV-only és CSV+ZIP összefésülésre azonos `id`, eltérő `uuid` esettel (`T08`), majd a ZIP-export visszaellenőrzése.

---

### STAMP-P0-002 — Teljes memóriabeli ZIP feldolgozás és letöltési időzítési korlát nagy gyűjteményeknél
- **Besorolás:** Potenciális kockázat / architekturális korlát
- **Súlyosság:** **HIGH**
- **Érintett fájlok és sorok:** `export.js:100-112`, `export.js:127-159`, `export.js:180-192`, `export.js:337-369`
- **Részletes leírás:**
  1. `exportImagesZipBlob()` (`export.js:128-158`) egyszerre betölti az összes kép rekordot (`getAllImages()`), mindegyikből `Uint8Array`-t képez a `files` objektumban, majd `fflate.zipSync(files, { level: 0 })` hívással egy második teljes másolatot hoz létre, majd ebből `new Blob([zipped])` készül. Ez egyszerre **2–3× teljes gyűjteményi képméretnyi** RAM-ot foglal.
  2. `importCollection()` (`export.js:339-340`) a teljes ZIP-et `Uint8Array`-ba olvassa, majd szinkron `fflate.unzipSync(buf)`-fal kicsomagolja az összes fájlt a memóriába, mielőtt az IndexedDB tranzakció elindulna.
  3. `exportCollection()` (`export.js:180-192`) két külön fájlt tölt le `350 ms` szünettel; mobil böngészők (különösen Android Chrome / iOS Safari) többes letöltés elleni védelme az aszinkron `await` + `setTimeout` után blokkolhatja a második (ZIP) letöltést. A `triggerDownload` (`export.js:108-111`) `1500 ms` után visszavonja az Object URL-t, ami lassabb telefonon nagy (100+ MB) ZIP indításakor kockázatos.
- **Reprodukálhatóság:** 1000–2000+ db nagyobb felbontású képnél, alacsonyabb memóriájú (3–4 GB RAM) mobilokon reprodukálható.
- **Következmény:** Böngészőfül összeomlása (OOM) nagy mentés/visszaállítás közben, illetve csendben elmaradó ZIP letöltés mobil eszközön.
- **Javasolt javítási irány:**
  - Használjunk streamelt / aszinkron ZIP építést (`fflate.Zip` streaming vagy darabolt export), importnál pedig darabolt kicsomagolást és több rövid vagy jól méretezett IDB tranzakciót (előzetes validáció után, vagy OPFS/stream alapú összeállítást).
  - A „Teljes mentés” esetén adjunk külön megjelenített kézi letöltési linket is a sikertelen/blokkolt második letöltés esetére, vagy csomagoljuk a CSV-t is ugyanabba a ZIP-be opcionális „egyetlen archívum” módban (hiszen `importCollection` már eleve támogatja a ZIP-ben lévő CSV-t a `export.js:347-350` sorokban!).
  - Növeljük a `revokeObjectURL` késleltetést (pl. 30–60 másodperc).
- **Tesztelési javaslat:** 1000+ képet (150–300 MB ZIP) tartalmazó terheléses teszt valós Android Chrome böngészőben.

---

### STAMP-P0-003 — Elavult `byUuid` leképezés és néma duplikált-ID felülírás batch importáláskor
- **Besorolás:** Bizonyított hiba
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `db.js:643-680`
- **Részletes leírás:**
  1. Ha az `importBatchInTransaction` során egy sor meglévő `id`-ra (`existingById`) illeszkedik, de új `uuid`-val felülírja azt (`db.js:655`), `byUuid.set(record.uuid, record)` lefut, viszont a korábbi `existingById.uuid` kulcs **nem törlődik a `byUuid` Mapből**. Ha ugyanabban a CSV-ben egy későbbi sor a régi `uuid`-ra hivatkozik, `matchedByUuid` még megtalálja a már lecserélt rekordot, és felülírja az előző sort.
  2. Ha egy CSV két sorában azonos `id` szerepel eltérő `uuid`-val (pl. kézi szerkesztés vagy hibás egyesítés miatt), az `importBatchInTransaction` figyelmeztetés nélkül felülírja az első sort a másodikkal (`T12`).
- **Reprodukálhatóság:** Reprodukálható kézzel szerkesztett/összemásolt CSV-vel.
- **Következmény:** Váratlan adatsor-felülírás vagy rekordvesztés összetett CSV-összefésüléskor.
- **Javasolt javítási irány:** `byUuid.delete(existingById.uuid)` hívása UUID-cserekor, valamint duplikált `id` / `uuid` ütközések előzetes észlelése és felhasználói figyelmeztetése import előtt.
- **Tesztelési javaslat:** Egységteszt két ütköző sorral ugyanabban a CSV-ben (ID-ütközés és lánc-UUID-csere).

---

### STAMP-P0-004 — Hiányzó `onblocked` kezelés az `openDB()` adatbázis-megnyitáskor
- **Besorolás:** Bizonyított hiányosság
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `db.js:49-149`
- **Részletes leírás:**
  Az `openDB()` beállítja az `onupgradeneeded`, `onsuccess` és `onerror` eseményeket, valamint a megnyitott példányon a `db.onversionchange`-t (`db.js:135-138`), azonban a `request.onblocked` eseménykezelő hiányzik. Ha egy fülben nyitva maradt régi kapcsolat nem záródik be időben (vagy böngésző felfüggesztette), a `request` végtelenül függőben marad és a Promise sosem teljesül.
- **Reprodukálhatóság:** Két nyitott fül esetén jövőbeli `DB_VERSION` emelésnél reprodukálható.
- **Következmény:** Az alkalmazás betöltőképernyőn/üres listán ragad hibaüzenet nélkül verzióemeléskor.
- **Javasolt javítási irány:** `request.onblocked` eseménykezelő és/vagy időtúllépés hozzáadása érthető magyar figyelmeztetéssel („Zárd be a többi nyitott Bélyegtár lapot!”).
- **Tesztelési javaslat:** Szimulált kétfülű IndexedDB verzióemelési teszt.

---

### STAMP-P0-005 — `localStorage` íráshibák kezeletlensége `tx.oncomplete`-ben (`saveMeta` / `saveSettings`)
- **Besorolás:** Bizonyított hiányosság
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `db.js:211-219`, `db.js:246-248`, `db.js:421-424`, `db.js:741-754`
- **Részletes leírás:**
  Míg a `getSettings()` és `getMeta()` `try/catch`-be van fogva, a `saveSettings()` (`db.js:217`) és `saveMeta()` (`db.js:247`) közvetlenül hívja a `localStorage.setItem()`-et. Ha a `localStorage` megtelt vagy korlátozott (`QuotaExceededError` / `SecurityError`), a `tx.oncomplete` belsejében futó `recordDataChange()` / `saveMeta()` kivételt dob, így a `resolve()` nem fut le, miközben az IndexedDB tranzakció már véglegesült.
- **Reprodukálhatóság:** Reprodukálható `localStorage` kvótatelítés vagy szigorú privát mód szimulálásával.
- **Következmény:** Hamis hibaüzenet vagy elmaradó UI-frissítés sikeres mentés/import után.
- **Javasolt javítási irány:** `saveMeta` és `saveSettings` védelme `try/catch` blokkal (vagy a `maxSeq` metaadat áthelyezése egy dedikált IndexedDB `meta` store-ba).
- **Tesztelési javaslat:** `localStorage.setItem` hibát dobó mock teszt mentéskor és importáláskor.

---

### STAMP-P0-006 — Sérült képfájlok és lezáratlan CSV-idézőjelek csendes elfogadása importáláskor
- **Besorolás:** Bizonyított hiba (`T09` igazolta)
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `export.js:221-262`, `export.js:352-368`
- **Részletes leírás:**
  1. `parseCsvRows()` (`export.js:224-236`) nem ellenőrzi, hogy a fájl végére `inQuotes === true` maradt-e. Egy lezáratlan idézőjel miatt a CSV összes további sora egyetlen cellába olvad be hibaüzenet nélkül (`T09`: 3 soros hibás CSV-ből 2 sor lett).
  2. ZIP importnál (`export.js:352-360`) bármilyen nem üres `.jpg`/`.png`/`.webp` fájl dekódolás vagy magic-byte ellenőrzés nélkül `Blob`-ként az IndexedDB-be kerül; egy sérült kép csak későbbi megnyitáskor derül ki.
- **Reprodukálhatóság:** Reprodukálható egy lezáratlan idézőjeles CSV-vel vagy szöveges fájlt `.jpg`-ként tartalmazó ZIP-pel.
- **Következmény:** Csendes adat-összeolvadás CSV-importnál vagy sérült képek bevitele a gyűjteménybe.
- **Javasolt javítási irány:** Lezáratlan idézőjel figyelése és hiba jelzése (vagy legalább figyelmeztetés); importált képek magic-byte (`FFD8FF` / `89504E47` / `52494646`) ellenőrzése.
- **Tesztelési javaslat:** Hibás idézőjelű CSV és hamis `.jpg` bájtsorozat importálási tesztje.

---

### STAMP-P0-007 — Mentési állapotjelző (`recordExportSuccess`) inkonzisztenciája
- **Besorolás:** Bizonyított hiányosság
- **Súlyosság:** **LOW**
- **Érintett fájlok és sorok:** `export.js:180-197`
- **Részletes leírás:**
  `recordExportSuccess()` kizárólag `if (includeCsv)` feltétellel hívódik meg (`export.js:195-197`). Ha a felhasználó „Csak képek ZIP” mentést indít, az utolsó mentés állapota nem frissül; fordítva, ha „Teljes mentés” közben a böngésző blokkolja a ZIP letöltést, a rendszer mégis naprakésznek jelöli a mentést.
- **Reprodukálhatóság:** Kódvizsgálattal igazolható.
- **Következmény:** Téves biztonságérzet a mentési emlékeztető kapcsán, ha a ZIP letöltés elmaradt.
- **Javasolt javítási irány:** Külön dátum nyilvántartása a CSV és a ZIP mentéshez, illetve tájékoztató visszajelzés.
- **Tesztelési javaslat:** Egységteszt `exportCollection({ includeCsv: false, includeZip: true })` hívásra.
