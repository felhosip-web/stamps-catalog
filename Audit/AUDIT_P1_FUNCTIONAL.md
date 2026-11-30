# P1 – Funkcionális helyesség audit

Ez a dokumentum a bélyegnyilvántartási funkciók (felvétel, szerkesztés, másolás, sorozatok, szűrés, rendezés, összesítő statisztikák, testreszabható listák) vizsgálatát rögzíti.

---

## 1. Működő, ellenőrzött területek

- **Bélyegfelvétel és szerkesztés (`app.js:737-922`):** A kötelező `megnevezes` mező validálva van (`app.js:876-881`), a `saveBtn.disabled = true` véd a dupla kattintás ellen (`app.js:884`), szerkesztéskor a törölt egyedi típusok/állapotok is megmaradnak a `populateSelectOptions()` összefésülése miatt (`app.js:292-297`).
- **Másolás új tételként (`app.js:1496-1516`):** Átemeli az adatokat, friss automatikus `Bxxxx` azonosítóval és új `uuid`-val (`T03`).
- **Sorozat nézet (`app.js:607-695`):** Helyesen csoportosít `sorozatNeve` alapján, kiszámítja a tételszámot, darabszámot, év-tartományt, és a sorozat nélküli tételeket a lista végére rendezi.
- **Keresés, szűrés, rendezés (`app.js:375-439`):** Összes releváns mezőben keres (ID, év, név, sorozat, típus, állapot, katalógus, blokk, hely, megjegyzés), a magyar ábécé szerinti rendezés (`localeCompare(..., 'hu')`) megfelelő.

---

## 2. Feltárt problémák és korlátok

### STAMP-P1-001 — Az Összesítő „Fényképpel ellátva” mutatója elárvult képek miatt túlszámolhat és feleslegesen olvas be minden képet
- **Besorolás:** Bizonyított hiba (összekapcsolódik a `STAMP-P0-001`-gyel)
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `app.js:1062-1069`
- **Részletes leírás:**
  ```js
  const imgs = await getAllImages();
  const refs = new Set(imgs.map((i) => i.stampUuid || i.stampId));
  stampsWithImagesCount = refs.size;
  ```
  1. A függvény nem szűri a képeket az aktív `state.stamps` rekordok halmazára. Ha léteznek elárvult kép-rekordok az `images` store-ban (pl. `STAMP-P0-001` miatt), `stampsWithImagesCount` akár nagyobb is lehet `totalRecords`-nál (pl. `2 / 1 tétel`).
  2. `getAllImages()` az összes tárolt kép Blob-ját kiolvassa az IndexedDB-ből pusztán azért, hogy összeszámolja, hány tételhez van fotó.
- **Reprodukálhatóság:** Reprodukálható elárvult kép jelenlétében (`T08` utáni állapot).
- **Következmény:** Pontatlan statisztika és lassuló Összesítő nézet nagy képgyűjteménynél.
- **Javasolt javítási irány:** Csak a kulcsok/indexek lekérdezése (`getAllKeys()` vagy kurzor Blob nélkül), és metszetképzés az aktív `state.stamps` UUID/ID halmazával.
- **Tesztelési javaslat:** Teszt elárvult kép mellett az Összesítő nézet megnyitásával.

---

### STAMP-P1-002 — Mentetlen űrlap elhagyása az alsó navigációval figyelmeztetés nélkül elveszíti a bevitt adatokat
- **Besorolás:** Bizonyított UX hiba
- **Súlyosság:** **LOW**
- **Érintett fájlok és sorok:** `app.js:1330-1341`, `app.js:737-774`, `app.js:1458-1471`
- **Részletes leírás:**
  Az alkalmazás pontosan követi a `state.formDirty` állapotot (`app.js:1458-1463`) a PWA frissítéskori újratöltés megakadályozására (`isFormOpenOrDirty()`). Viszont ha a felhasználó szerkesztés közben véletlenül megérinti az alsó navigáció `Lista`, `Összesítő`, `Beállítások` vagy `Új` gombját (`app.js:1330-1338`), illetve a fejléc `+ Új tétel` gombját (`app.js:1341`), az alkalmazás megerősítés nélkül elhagyja az űrlapot (az `Új` gomb pedig azonnal törli a képeket is a `resetFormImagesState()`-tel).
- **Reprodukálhatóság:** 100%-ban reprodukálható mobil kijelzőn.
- **Következmény:** Véletlen érintés esetén elvesznek a begépelt adatok és az előkészített fotók mentés előtt.
- **Javasolt javítási irány:** Ha `state.activeView === 'form' && state.formDirty`, kérjünk megerősítést az `askConfirmation()` dialógussal nézetváltás előtt.
- **Tesztelési javaslat:** Manuális vagy E2E teszt módosított űrlapból történő navigációra.

---

### STAMP-P1-003 — Nincs duplikátum-figyelmeztetés új tételnél, és kis-/nagybetű-érzékeny a ZIP fájlnév-párosítás
- **Besorolás:** Bizonyított funkcionális hiányosság
- **Súlyosság:** **LOW**
- **Érintett fájlok és sorok:** `app.js:873-922`, `export.js:355, 383`, `db.js:708`
- **Részletes leírás:**
  1. Új tétel rögzítésekor nincs ellenőrzés arra, hogy azonos `megnevezes` + `ev` + `katalogusszam` (vagy `allapot`) már szerepel-e a gyűjteményben.
  2. ZIP-only vagy CSV+ZIP importnál az `imageMap.get(id)` és `byUuid.get(key) || byId.get(key)` pontos kis-/nagybetű-egyezést vár: ha egy felhasználó kézzel `b0001.jpg` néven teszi a képet a ZIP-be, az nem párosul a `B0001` tételhez.
- **Reprodukálhatóság:** Reprodukálható `b0001.jpg` nevű ZIP fájllal.
- **Következmény:** Nem várt kimaradó képek kézzel összeállított ZIP visszatöltésnél; véletlen dupla tételrögzítés.
- **Javasolt javítási irány:** Importáláskor kisbetűs/nagybetű-független (`toUpperCase()`) `id` keresési tartalékág hozzáadása; új felvételnél opcionális, nem-blokkoló figyelmeztetés lehetséges duplikátumra.
- **Tesztelési javaslat:** `b0001.jpg` és `B0001_H.JPG` fájlnevekkel végzett ZIP-import teszt.

---

### STAMP-P1-004 — Állapot-KPI kulcsszófüggés és tételszintű becsült érték
- **Besorolás:** Tervezési sajátosság (INFO)
- **Súlyosság:** **INFO**
- **Érintett fájlok és sorok:** `app.js:1032-1035`, `app.js:1057-1059`
- **Részletes leírás:**
  1. A „Postatiszta” és „Pecsétes” KPI kártyák pontosan a `'postatiszta'` és `'pecsétes'`/`'pecsetes'` szövegekre illeszkednek (`app.js:1039-1040`). Ha a felhasználó a Beállításokban átnevezi ezeket (pl. `'postatiszta (MNH)'`), azok nem jelennek meg ezekben a kártyákban (a bontási listában továbbra is helyesen szerepelnek).
  2. A `becsultErtek` összegzése (`app.js:1058`) tételszinten történik (nem szorozza meg `db`-vel), így a mező az adott rekord teljes értékét jelenti, nem darabárat.
- **Reprodukálhatóság:** Kódvizsgálattal igazolható.
- **Következmény:** Eltérő elvárás esetén félreértelmezhető statisztika több darabos tételeknél.
- **Javasolt javítási irány:** A feliratoknál érdemes egyértelműsíteni („Tétel becsült összértéke (Ft)”).
- **Tesztelési javaslat:** Nincs külön tesztigény.
