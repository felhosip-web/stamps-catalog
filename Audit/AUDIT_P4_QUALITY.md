# P4 – Teljesítmény, kódminőség és karbantarthatóság audit

Ez a dokumentum a listázási teljesítményt, az IndexedDB lekérdezési hatékonyságot, a moduláris felépítést, a hibakezelést és a külső függőségeket vizsgálja.

---

## 1. Pozitív architekturális tulajdonságok

- **Lusta képbetöltés (`app.js:442-497`):** A bélyegképek `IntersectionObserver`-rel, `200px` előtöltési margóval töltődnek be, így a kezdőnézet megnyitásakor nem olvasódik be feleslegesen az összes kép.
- **Tiszta szétválasztás az adat- és export-rétegnél:** A `db.js` (762 sor) kizárólag az IndexedDB és `localStorage` műveleteket, az `export.js` (411 sor) kizárólag a CSV/ZIP konverziót, a `version.js` (2 sor) pedig a verzióhelyőrzőt tartalmazza.
- **JSDoc típusannotációk és `tsc --noEmit` ellenőrzés:** A vanilla JS modulokat `allowJs: true` mellett a `tsconfig.json` segítségével típusellenőrzi a rendszer (`npm run lint` sikeres).

---

## 2. Feltárt problémák és javítási lehetőségek

### STAMP-P4-001 — Teljes DOM- és `<select>`-újraépítés minden keresési billentyűleütésre; virtualizáció hiánya
- **Besorolás:** Bizonyított teljesítményprobléma
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `app.js:291-373`, `app.js:509-605`, `app.js:1353-1358`
- **Részletes leírás:**
  Minden egyes karakter beírásakor a `#search-input` mezőbe (`app.js:1354-1357`):
  1. Lefut a `renderListView()`, amely először meghívja a `populateSelectOptions()` függvényt (`app.js:510`), újra felépítve 5 legördülő/datalist elem összes `<option>` gyermekét.
  2. Újraszámolja az összes szűrést, sorbarendezést (`localeCompare` hívásokkal), majd **minden** egyező tételhez újra legenerálja a teljes `innerHTML` kártyalistát (`app.js:570-605`), majd lekapcsolja és újra létrehozza az `IntersectionObserver`-t (`app.js:443-493`).
  3. Nincs `debounce` (pl. 150–200 ms) és nincs lapozás/virtualizáció.
- **Reprodukálhatóság:** 1000–3000 bélyegnél mobiltelefonon gyors gépelés közben észlelhető akadozás.
- **Következmény:** Lassuló keresés és akadozó görgetés nagyobb (1000+ tételes) gyűjteménynél.
- **Javasolt javítási irány:**
  - `populateSelectOptions()` csak adatváltozáskor (`reloadStamps` / beállításváltás) fusson, ne minden keresési eseménykor.
  - 150–200 ms-os debounce a keresőmezőn.
  - Opcionális „Továbbiak betöltése” lapozás (pl. 100-as blokkokban) vagy DOM-újrahasznosítás nagy listáknál.
- **Tesztelési javaslat:** 1500 rekord generálása után gépelési/újrarenderelési idő mérése Chrome Performance panelen.

---

### STAMP-P4-002 — Monolitikus `app.js` (1955 sor) és korlátozott egységtesztelhetőség
- **Besorolás:** Karbantarthatósági megfigyelés
- **Súlyosság:** **LOW**
- **Érintett fájlok és sorok:** `app.js:1-1955`
- **Részletes leírás:**
  Az `app.js` egyetlen fájlban kezeli az alkalmazásállapotot, a képátméretezést, a szűrést/rendezést, a lista/sorozat/összesítő/beállítások DOM-sablonjait, a modális ablakokat, az eseménykötést és a PWA frissítéskezelést. A `resizeImageToJpeg`, a statisztikai aggregálás (`renderSummaryView`) és a szűrő/rendező függvények közvetlenül DOM-elemekhez vannak kötve, ami megnehezíti a különálló egységtesztelést.
- **Reprodukálhatóság:** Forráskód-áttekintéssel igazolható.
- **Következmény:** Nehezebb regressziós tesztelés és magasabb módosítási kockázat az UI-rétegben.
- **Javasolt javítási irány:** Későbbi lépésben a tiszta üzleti logika (szűrés/rendezés, összesítő számítás, képméretező segédek) és az UI-nézetek külön ES modulokba bontása (`filters.js`, `summary.js`, `media.js`, `pwa.js`).
- **Tesztelési javaslat:** Moduláris bontás után tiszta függvények Node.js egységtesztelése.

---

### STAMP-P4-003 — Függőségek állapota: duplikált `fflate` forrás és `typescript ^7.0.2`
- **Besorolás:** Információs megállapítás
- **Súlyosság:** **INFO**
- **Érintett fájlok és sorok:** `package.json:13-22`, `export.js:9`
- **Részletes leírás:**
  1. A `package.json` tartalmazza az `fflate` `^0.8.3` csomagot (és a `vite` `^8.3.0`-t), ugyanakkor a futó alkalmazás az `export.js:9` sorban `https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/browser.js` URL-ről (eltérő alverzió) tölti be az `fflate`-et.
  2. A `devDependencies` között `"typescript": "^7.0.2"` szerepel, amely jelenleg rendben lefut a `tsc --noEmit` parancsnál, de verziófrissítésnél figyelmet igényel.
- **Reprodukálhatóság:** Fájl-összevetéssel igazolható.
- **Következmény:** Verzióeltérés a fejlesztői/tesztkörnyezet és a futásidejű CDN között.
- **Javasolt javítási irány:** A `node_modules/fflate` helyi böngészőmoduljának közvetlen bemásolása/használata a projektben (így a verzió egységes és offline is elérhető).
- **Tesztelési javaslat:** Egységesített helyi `fflate` modul betöltésének ellenőrzése offline módban.
