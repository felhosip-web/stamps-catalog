# STAMPS-CATALOG (Bélyegtár) – Összesített Audit Jelentés

## 1. Általános projektállapot

A **Bélyegtár** (`felhosip-web/stamps-catalog`) egy magyar nyelvű, mobilra optimalizált, offline-képes Progresszív Webalkalmazás (PWA), amely szerver és kötelező build lépés nélkül, natív ES modulokra (`index.html`, `style.css`, `app.js`, `db.js`, `export.js`, `version.js`, `service-worker.js`, `manifest.json`), IndexedDB tárolásra és GitHub Actions alapú statikus közzétételre (`.github/workflows/pages.yml`) épül.

Az alaparchitektúra erős adatvédelmi és adatmegőrzési alapokon nyugszik: a bélyegrekordok és fénykép-Blobok egyetlen atomi IndexedDB tranzakcióban íródnak, az alkalmazás minden adatot kizárólag helyben tárol, zero telemetriával rendelkezik, és az `escapeHtml()` következetes használata miatt az alapvető XSS elleni védelem magas szintű.

Ugyanakkor az audit több olyan **magas (HIGH)** és **közepes (MEDIUM)** kockázatot tárt fel — különösen az eltérő UUID-jű, de azonos `B0001`-típusú megjelenített azonosítójú CSV-összefésülésnél, a nagy mennyiségű fénykép egyidejű memóriabeli ZIP-kezelésénél, a Service Worker gyorsítótár-kezelésénél és a 800 px-es képfelbontás filatéliai korlátainál —, amelyek hosszabb távon, nagyobb gyűjtemény vagy eszközök közötti visszatöltés során adatvesztéshez, elárvult képekhez vagy mobilböngészős összeomláshoz vezethetnek.

---

## 2. Auditált környezet és forrásazonosító

- **Repository:** `felhosip-web/stamps-catalog`
- **Vizsgált branch:** N/A (a vizsgált munkakönyvtárban nem található `.git` metaadat; `git status` és `git rev-parse HEAD` eredménye: `fatal: not a git repository`)
- **Auditált commit SHA:** N/A (helyi exportált / AI Studio munkakönyvtár-pillanatkép, 2026-11-30)
- **Vizsgálati környezet:**
  - Operációs rendszer: Linux (konténerizált Node.js környezet)
  - Node.js: `v22.23.5`, npm: `10.9.9`
  - Statikus ellenőrzők: TypeScript `tsc --noEmit` (`lint_applet`), Vite `8.4.0` (`vite build`)
  - Tesztfutási környezet: Node.js ES modul tesztfuttató tranzakcionális in-memory IndexedDB és `localStorage` szimulátorral, valamint a `node_modules/fflate` modullal (valós böngészőmotor / Chromium / mobilkamera nem állt rendelkezésre a környezetben).
- **Auditált fájlok (19 db forrás-, konfigurációs és asset-fájl, az `icons/` 5 ikonjával együtt):**
  - `index.html` (631 sor)
  - `style.css` (1502 sor)
  - `app.js` (1955 sor)
  - `db.js` (762 sor)
  - `export.js` (411 sor)
  - `service-worker.js` (99 sor)
  - `version.js` (2 sor)
  - `manifest.json` (34 sor)
  - `package.json` (29 sor)
  - `vite.config.ts` (41 sor)
  - `tsconfig.json` (29 sor)
  - `metadata.json` (7 sor)
  - `.github/workflows/pages.yml` (56 sor)
  - `README.md` (62 sor)
  - `LICENSE` (5 sor)
  - `icons/icon.svg`, `icons/icon-192.png`, `icons/icon-512.png`, `icons/icon-maskable-512.png`, `icons/apple-touch-icon.png`

---

## 3. Összesített eredmények súlyosság szerint

| Súlyosság | Darabszám | Érintett területek |
|---|---:|---|
| **CRITICAL** | **0** | — |
| **HIGH** | **2** | P0 (adatintegritás, memóriakorlát nagy ZIP export/importnál) |
| **MEDIUM** | **14** | P0 (4), P1 (1), P2 (2), P3 (3), P4 (1), Security (3) |
| **LOW** | **8** | P0 (1), P1 (2), P2 (1), P3 (2), P4 (1), Security (1) |
| **INFO** | **3** | P1 (1), P2 (1), P4 (1) |
| **Összesen** | **27** | Teljes kódbázis |

*Megjegyzés a tesztekről:* A statikus ellenőrzések (`npm run lint`, `npm run build`, JSON-érvényesség) és a 16 szimulált Node.js funkcionális/adatintegritási forgatókönyv mind sikeresen lefutott (kilépési kód: 0). A **T08** teszt kísérletileg igazolta a **STAMP-P0-001** jelű hibát (elárvult kép és eltűnő lista-bélyegkép eltérő UUID-jű `id`-egyezésnél). A böngészőfüggő területek (valós Chrome/Brave kamera, valós Service Worker cache-életciklus, `navigator.storage.persist()`) kódellenőrzéssel kerültek értékelésre, nem élő böngészőben.

---

## 4. Kritikus és magas kockázatú problémák összefoglalója

1. **`STAMP-P0-001` [HIGH – Bizonyított hiba]:** Eltérő `uuid`-val, de meglévő megjelenített `id`-val (pl. `B0001`) érkező CSV-összefésüléskor az új `uuid` felülírja a rekord UUID-ját, miközben a régi képek `${oldUuid}_front`/`${oldUuid}_back` kulccsal az `images` store-ban ragadnak. A listanézeti `getThumbnailBlob()` kizárólag az új `uuid` alapján keres (`db.js:560-578`), így a listakép eltűnik, míg az elárvult régi kép tovább él és torzíthatja az összképszámot (`app.js:1065`) és a ZIP-exportot (`export.js:142-148`).
2. **`STAMP-P0-002` [HIGH – Potenciális kockázat nagyobb gyűjteménynél]:** Az `exportImagesZipBlob()` (`export.js:127-159`) és az `importCollection()` (`export.js:337-369`) egyszerre, szinkron módon tartja a teljes képgyűjteményt és a ZIP-archívumot többszörösen a RAM-ban (`fflate.zipSync` / `unzipSync`), valamint a kétlépcsős export letöltést `350 ms` eltéréssel és `1500 ms`-os `revokeObjectURL` időzítővel indítja (`export.js:108-111, 188-192`). Ez 1000+ bélyegfotónál mobiltelefonon böngészőfül-összeomlást (OOM) vagy letöltés-blokkolást okozhat.

---

## 5. Végső értékelés

Az alkalmazás **saját használatra már jelen állapotában is jól használható kisebb és közepes méretű gyűjteményeknél** (néhány száz tételig), és kiemelkedően jó az atomi tranzakciós alapja valamint az XSS elleni védelme. Mielőtt azonban nagyobb (500–2000+ tételes) vagy több eszköz között szinkronizált/összefésült gyűjteményt bíznál rá elsődleges nyilvántartásként, érdemes elvégezni a P0-ás UUID/kép-párosítási javítást, a `STAMP-P3-001`/`002` Service Worker javításokat, valamint a képméret-beállítás (`800 px` → választható `1200–1600 px`) bővítését.
