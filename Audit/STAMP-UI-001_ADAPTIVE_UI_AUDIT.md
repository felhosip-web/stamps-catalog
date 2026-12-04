# STAMP-UI-001 — Adaptive Mobile / Tablet / Desktop Interface Audit (1. fázis)

**Típus:** Kizárólagos architekturális és UI-audit (READ-ONLY)  
**Célalkalmazás:** Bélyegtár (`felhosip-web/stamps-catalog`)  
**Dátum:** 2026-12-03  
**Auditminősítés:** **NEEDS REVIEW** *(részleges reszponzív alapok léteznek, de valódi adaptív desktop munkaterület, biztonságos keskeny mobil tördelés, egységes ≥ 44 px-es érintési célfelületek, billentyűzet/fókuszkezelés és nagy gyűjteményhez szükséges darabolt/progresszív renderelés nélkül a többfelületű átalakítás előtt áttervezést igényel)*

---

## 1. Repository, branch és vizsgált GitHub HEAD SHA

| Adat | Érték |
|---|---|
| Repository | `felhosip-web/stamps-catalog` |
| Célág | `main` |
| Ellenőrzött élő GitHub `main` HEAD SHA | `7076cb1387b6a8b26cb90cc167a53549b1aaa7c1` *(SEC2-010 lezáró állapot)* |
| Helyi munkakörnyezet | Önálló munkapéldány (`.git` könyvtár nélkül) |
| Audit hatóköre | Kizárólagos olvasás (`index.html`, `style.css`, `app.js`, `db.js`, `manifest.json`, `service-worker.js`, `vite.config.ts`) — **egyetlen forrásfájl sem került módosításra** |

---

## 2. A jelenlegi frontend-architektúra összefoglalása

### 2.1 Technológiák, modulstruktúra és build

- **Nincs külső UI-keretrendszer** (nincs React, Vue, Tailwind, Zustand stb.). A felület tiszta, keretrendszermentes webes szabványokra épül:
  - `index.html` (635 sor): egyetlen alkalmazás-váz (`<div id="app" class="app-shell">`), szemantikus `<header>`, `<main>`, `<section class="view">`, `<nav class="bottom-nav">` és modál-rétegek.
  - `style.css` (1502 sor): kézzel írt natív CSS egyéni tulajdonságokkal (`:root` világos és `@media (prefers-color-scheme: dark)` sötét témával), `@media (prefers-reduced-motion: reduce)` támogatással és 3 darab `min-width` törésponttal (`640px`, `768px`, `1040px`).
  - `app.js` (1968 sor): Vanilla JS ES modul, egyetlen központi `state` objektummal (`app.js:29-68`), közvetlen DOM-manipulációval (`document.getElementById`, HTML-sablonos `innerHTML` renderelés + eseménydelegálás).
  - `db.js` (1602+ sor): IndexedDB `BelyegtarDB` (`DB_VERSION = 3`, `stamps`, `images`, `meta` store-okkal) és `localStorage` fallback/diagnosztika.
  - `export.js` és `zip-worker.js`: CSV/ZIP import-export és dedikált Web Worker (`fflate` helyi csomagból).
  - `manifest.json` + `service-worker.js` + `vite.config.ts`: teljes offline PWA-támogatás (`./` relatív útvonalak, GitHub Pages-kompatibilis Vite build).

### 2.2 Biztonsági keretfeltételek (CSP és XSS)

- Az `index.html:6-9` szigorú Content Security Policy fejlécet érvényesít:
  - `style-src 'self' https://fonts.googleapis.com` → **minden inline `style="..."` attribútum tilos a HTML-ben és a dinamikus HTML-sablonokban** (az `app.js:1137-1140` ezt helyesen, JS-ből történő `el.style.width` CSSOM-értékadással kerüli ki).
  - `script-src 'self'`, `worker-src 'self'`, `img-src 'self' data: blob:`.
- Az `app.js:82-89` `escapeHtml()` függvénnyel véd az XSS ellen a kártyák, sorozatlisták, modálok és opciólisták generálásakor.

### 2.3 Nézetek, navigáció és modálok

1. **Nézetek (`index.html:86-536`, `app.js:242-270`):** négy `<section class="view">` elem `hidden` attribútummal kapcsolva (`#view-list`, `#view-form`, `#view-summary`, `#view-settings`).
2. **Globális navigáció (`index.html:43-68, 539-567`):**
   - Felül ragadós `.top-bar` (48 px magas): logó + cím + `#offline-indicator` + `#top-install-btn` + `#top-new-btn`.
   - Alul rögzített `.bottom-nav` (58 px + safe-area): 4 gomb (`Lista`, `Új`, `Összesítő`, `Beállítások`).
3. **Modálok és értesítések (`index.html:571-630`):**
   - `#detail-modal` (mobilon alulról felúszó bottom sheet `.sheet-handle` fogantyúval; 640 px felett középre igazított dialógus);
   - `#confirm-modal` (megerősítő alertdialog);
   - `#ios-modal` (iOS Safari A2HS telepítési útmutató);
   - `#lightbox-modal` (teljes képernyős nagyított képnéző);
   - `#toast` és `#update-toast`.

---

## 3. A mobil-, tablet- és desktopfelület jelenlegi állapota

### 3.1 Mobilnézet (Android böngésző és telepített PWA, 320–639 px)

- **Erősségek:** A felület egyértelműen mobil-első tervezésű: egyoszlopos űrlap (`style.css:819-823`), alul rögzített `.bottom-nav`, alsó lapként (`align-items: flex-end`) nyíló `#detail-modal`, `15px`-os beviteli betűméret (elkerüli az iOS Safari automatikus zoomját), valamint kliensoldali Canvas alapú max. 800 px-es JPEG képátméretezés külön kamera (`capture="environment"`) és galéria bemenettel (`index.html:227, 231, 255, 259`).
- **Hiányosságok:**
  - A `manifest.json:9` `"orientation": "portrait-primary"` beállítása **álló módra kényszeríti a telepített Android PWA-t**, akadályozva a fekvő mobilos képnézegetést és az összehajtható/tablet eszközök használatát.
  - A `viewport-fit=cover` (`index.html:5`) mellett csak a `safe-area-inset-bottom` van kezelve; a felső kamerasziget/állapotsor (`safe-area-inset-top`) és a fekvő módú oldalsó kivágások (`safe-area-inset-left/right`) hiányoznak.
  - Több gyakori vezérlő **44×44 px alatti érintési célfelületet** ad (`.btn-compact`: `36px`, `.segmented-btn`: `36px`, `.icon-clear-btn`: `40px`, `.radio-row`: `38px` és `18px` belső rádiógomb).
  - Keskeny kijelzőkön (`320–360 px`) a hosszú magyar feliratok (`white-space: nowrap`) és a `flex-wrap` nélküli sorok (`.top-bar-inner`, `.section-header`, `.inline-add-form`, `.update-toast-text`, `.file-input`) vízszintes túlcsordulást vagy zsúfolt gombsort okozhatnak.

### 3.2 Tabletnézet (640–1023 px és 1024 px fekvő)

- **Erősségek:** 640 px felett 2 oszlopos fotó- és űrlaprács (`style.css:1411-1431`), 768 px felett 2 oszlopos `.stamp-grid`, 4 oszlopos `.kpi-grid` és 2 oszlopos összesítő/beállítás kártyapár (`style.css:1448-1466`).
- **Hiányosságok:**
  - `768 px`-nél a `.filters-grid` rögtön **4 egyenlő oszlopra** ugrik (`style.css:1449-1451`), ami 768 px szélességen kb. 175 px-es `<select>` mezőket eredményez — hosszabb sorozat- és rendezési opciók szövege csonkolódik.
  - **Kritikus törésponti rés (1024 px):** A harmadik töréspont `1040px`-nél van (`style.css:1468`), így egy tipikus **1024×768-as fekvő tablet** épp lemarad a 3 oszlopos nézetről (`1024 < 1040`) és megreked 2 oszlopban, teljes szélességre szétnyújtott alsó mobilnavigációval (4 ikon ~1000 px széles sávon szétszórva).
  - Fekvő telefonokon és alacsony tabletablakokban (`orientation: landscape`, kis viewport-magasság) nincs kompakt fejléc/navigáció-szabály, ezért a felső sáv (48 px) + alsó sáv (58 px) + mentési banner alig hagy függőleges tartalomterületet.

### 3.3 Desktopnézet (1024–1920+ px)

- **Erősségek:** Tiszta tipográfia (`Fraunces`, `Plus Jakarta Sans`, `JetBrains Mono`), jól olvasható kártyahierarchia, középre igazított dialógusok 640 px felett.
- **Hiányosságok:**
  - **Mobilos alsó dokk kényszerítése desktopon:** 1040 px felett a `.bottom-nav` nem alakul át desktop oldalsávvá vagy felső navigációvá, hanem egy `460px` széles, képernyő alján lebegő mobilos dokk marad (`style.css:1473-1483`), ami alul eltakarja a tartalmat (`padding-bottom: 92px`), és ellentmond a desktop ergonómiának.
  - **Merev `max-width: 1120px` és max. 3 oszlop (`style.css:133, 182, 1468-1471`):** 1440–1920 px-es monitorokon a munkaterület ~40%-a üres marad, a `.stamp-grid` sosem lép 4 oszlopra, viszont a beállítási és űrlapkártyák egyetlen hosszú, ~1088 px széles oszlopban terülnek szét.
  - **Egér- és billentyűzettámogatási hiányosságok:**
    - A `:hover` stílusok nincsenek `@media (hover: hover)` alá zárva (érintőképernyőn „beragadó” hover-állapotok keletkezhetnek).
    - A `:focus-visible` globális szabályából (`style.css:267-278`) **kimaradtak** a `.stamp-card`, `.series-group-header`, `.series-row-btn`, `.icon-clear-btn`, `.detail-photo-btn` és `.lightbox-close` elemek!
    - Csak az `Escape` billentyű van kezelve (`app.js:1711-1723`); **nincs fókuszcsapda (focus trap)** a modálokban, bezáráskor a fókusz nem tér vissza a megnyitó elemre, nincs gyorsbillentyű a keresőhöz (`/` vagy `Ctrl/Cmd+K`), és a `role="tablist"` szegmentált vezérlő (`index.html:92-111`) nem kezeli a nyílbillentyűket.
  - **Desktop fotófeltöltés UX (`index.html:220-264`):** Asztali gépen is megjelenik az okostelefonos „Fotó” (`capture="environment"`) és „Galéria” kettős gomb, pedig desktopon a drag-and-drop vagy egységes fájlválasztó + opcionális webkamera logikusabb.

---

## 4. Konkrét problémák fájlnévvel és sorszámmal

| Kategória | Fájl és pontos sor | Megfigyelt probléma és hatás |
|---|---|---|
| **PWA orientáció-zárolás** | `manifest.json:9` | `"orientation": "portrait-primary"` megakadályozza az automatikus fekvő elrendezést telepített Android PWA-ban és tableteken. |
| **Safe-area hiányosságok** | `index.html:5`, `style.css:121-141, 179-185, 1353-1365` | A `top-bar` (`121`), `main-content` oldalsó paddingje (`184`) és a `.lightbox-close` (`1354-1356`) nem használ `env(safe-area-inset-top/left/right)` értéket; fekvő módban a kamerasziget/szenzorsáv belelóghat a gombokba. |
| **Kisebb érintési célok (< 44 px)** | `style.css:280-284`, `373-375`, `422-436`, `1040-1053` | `.btn-compact` (`min-height: 36px`), `.segmented-btn` (`36px`), `.icon-clear-btn` (`40×40px`), `.radio-row` (`38px`) a `pointer: coarse` érintőkijelzőkön a WCAG/Material 44–48 px-es ajánlása alatt maradnak. |
| **Keskeny mobil túlcsordulás (320–360 px)** | `style.css:132-169`, `216-222`, `254`, `1028-1031`, `1077-1080`, `1402-1404`; `index.html:49-65, 433-442, 484-500` | `.top-bar-inner` (`no wrap`), `.section-header` (`no wrap`), `.inline-add-form` (`no wrap`, hiányzó `min-width: 0` az inputon), `.btn { white-space: nowrap }` hosszú címkékkel (`Teljes mentés (CSV + Képek ZIP)`, `Másolás új tételként`), `.update-toast-text { white-space: nowrap }`, valamint `.file-input` túl hosszú fájlnévvel 320 px-en szétfeszítheti a konténert. |
| **Tablet törésponti rés és zsúfolt szűrők** | `style.css:1448-1492` | `768px`-nél a 4 oszlopos `.filters-grid` elvágja a `<select>` szövegeket; a `1040px`-es határ kizárja a `1024×768`-as tableteket a 3 oszlopos rácsból. |
| **Desktop navigáció és térkihasználás** | `style.css:133, 182, 1468-1491`, `index.html:539-567` | A mobil `.bottom-nav` desktopon lebegő alsó dobozként marad meg; nincs oldalsávos (sidebar/rail) navigáció; a `1120px`-es korlát és az 1 oszlopos `settings-stack` nem használja ki a 1280–1920 px-es képernyőket. |
| **Hiányzó fókuszjelzések** | `style.css:267-278, 468-484, 587-601, 640-655, 1236-1245, 1353-1365` | A `.stamp-card`, `.series-group-header`, `.series-row-btn`, `.icon-clear-btn`, `.detail-photo-btn`, `.lightbox-close` nem kap `:focus-visible` körvonalat (a `.stamp-card` gombként szerepel a listában, így billentyűzettel gyakorlatilag láthatatlan a kijelölés). |
| **Hiányzó modál fókuszcsapda és fókusz-visszaadás** | `app.js:126-144, 938-1017, 1500-1586, 1700-1723` | Csak a `confirm-modal` ad fókuszt a megerősítő gombra (`133`), sem a `#detail-modal`, sem az `#ios-modal`, sem a `#lightbox-modal` nem zárja be a `Tab`-ot a modálon belül, és bezáráskor a fókusz elveszik a dokumentumban. |
| **Kártyaszöveg csonkolás desktopon** | `style.css:554-571` | `.stamp-card-title` és `.stamp-card-meta` minden nézetméreten egysoros `white-space: nowrap; text-overflow: ellipsis`, még széles kártyákon is. |
| **Teljes lista szinkron DOM újraépítése** | `app.js:570-611, 613-701, 1367-1371` | `renderItemsGrid()` és `renderSeriesGroups()` az **összes** szűrt tétel HTML-jét egyszerre állítja elő és írja a DOM-ba minden keresés-karakternél (`input` eseményen nincs debounce/darabolás, nincs lapozás és nincs virtualizáció). |
| **Összes kép Blob beolvasása számláláshoz** | `app.js:1065-1067` (`db.js:1181-1189`) | `renderSummaryView()` meghívja a teljes `getAllImages()` lekérdezést (minden bináris kép-Blob memóriába olvasásával), kizárólag a fényképes tételek számának (`refs.size`) meghatározásához. |
| **Korlátlan bélyegkép-gyorsítótár** | `app.js:70-71, 457-475` | A `thumbUrlCache` `Map` memóriában tart minden egyszer betöltött `ObjectURL`-t felső korlát/LRU nélkül az oldal bezárásáig. |
| **Statikus `state.isIOS` UA-detektálás** | `app.js:1886-1887` | Jelenleg csak a Safari A2HS súgóra korlátozódik (helyes), de a reszponzív logikában tilos UA-sniffingre támaszkodni. |

---

## 5. A reszponzív átalakításhoz szükséges komponensek és stílusok

### 5.1 Alkalmazásváz és adaptív navigáció (`.app-shell`, `.app-nav`)
- **Mobil és tablet álló (`< 1024px`):** megtartja a jól bevált alsó tab-navigációt (`.bottom-nav`) teljes `safe-area-inset-bottom` / `left` / `right` kezeléssel, és kiegészül egy keskeny-kijelzős `.top-bar` tördelési/tömörítési szabállyal.
- **Desktop (`>= 1024px` / `1280px`):** `.app-shell` kétoszlopos CSS Grid elrendezésre válthat (`grid-template-columns: var(--nav-rail-w) minmax(0, 1fr)`), ahol ugyanaz a `<nav>` elem (`.bottom-nav` → adaptív `.app-nav`) bal oldali tartós navigációs sávvá / sínné alakul (`position: sticky; top: 0; height: 100dvh`), a fő tartalomtól függetlenül, és eltűnik az alsó lebegő doboz.

### 5.2 Toolbar, kereső és szűrők (`.toolbar`, `.filters-grid`)
- Mobilon (< 640 px) marad 2 oszlopos szűrőrács + védő `min-width: 0` és tördelhető `.active-filters-bar`.
- Tableten (768–1023 px) **2×2-es** szűrőrács (`.filters-grid`) ajánlott a 4 oszlop helyett, hogy a sorozat- és rendezési szövegek ne csonkolódjanak; 4 oszlopos egyvonalas szűrősor csak **`>= 1024px`** (vagy oldalsáv esetén `>= 1280px`) felett nyíljon meg.
- Desktopon kereső + szűrők egyetlen rugalmas sávba rendezhetők (`flex`/`grid` `minmax`), opcionálisan gyorsbillentyűvel (`/` vagy `Ctrl/Cmd+K`) fókuszálható keresőmezővel.

### 5.3 Gyűjtemény-rács és nagy lista kezelése (`.stamp-grid`, `.series-list`)
- Progresszív megjelenítés vagy ablakozott/lapozott renderelés (pl. kezdeti 60–100 kártyás blokk + `IntersectionObserver` alapú „Továbbiak betöltése” / automatikus bővítés), hogy több ezer tétel esetén se épüljön fel egyszerre 2000+ DOM-elem.
- Kártyaszöveg adaptáció: mobilon `1` soros csonkolás a kompakt magassághoz; tableten és desktopon `-webkit-line-clamp: 2` támogatás `.stamp-card-title`-re, valamint `object-fit` / képméret arányos növelése szélesebb kártyán (76 px → 84–92 px).
- `.series-list`: desktopon (`>= 1024px`) kétoszlopos belső tételrács (`.series-group-items`) a sorozaton belüli hosszú lista helyett.

### 5.4 Bélyeg űrlap (`#view-form`, `.stamp-form`) és kamera/galéria réteg
- Desktopon (`>= 1024px`) kétoszlopos munkaterület: bal oldalon az űrlap mezői (`.form-grid`), jobb oldalon (ragadós `sticky`) a fotókártya (`.photo-grid`), alul egyértelmű akciósorral.
- Interakciós réteg (`@media (pointer: coarse)` vs `(hover: hover) and (pointer: fine)`):
  - Érintőeszközön a „Fotó” (kamera) és „Galéria” kiemelt, ≥ 44 px-es gombokként maradnak.
  - Asztali egér-billentyűzet környezetben megjelenhet húzd-és-ejtsd (drag & drop) zóna a `.photo-preview-box`-on belül, valamint kevésbé tolakodó másodlagos kamera gomb.

### 5.5 Részletező nézet (`#detail-modal`) és Beállítások (`#view-settings`)
- `#detail-modal`: mobilon alulról felúszó bottom sheet (`max-height: 90dvh`), fekvő telefonon kompakt (`94dvh`), tableten/desktopon szélesebb kétoszlopos dialógus (`.modal-sheet` `max-width: 820px`, bal oldalon fotók, jobb oldalon metaadat-rács), teljes fókuszcsapdával és fókusz-visszaadással.
- `#view-settings`: desktopon strukturált kétoszlopos grid (Exportálás + Importálás egymás mellett, alatta Típusok + Állapotok, majd Alkalmazás és tárhely), maximális sorhossz (`max-width: 65ch`) betartásával a súgószövegeknél.

### 5.6 Interakciós, érintési és akadálymentességi (a11y) CSS-réteg
- `@media (pointer: coarse)` alatt minden `.btn-compact`, `.segmented-btn`, `.icon-clear-btn`, `.radio-row` és eltávolító gomb legalább `44px` magas legyen; a gombok közti távolság min. `8px`.
- `@media (hover: hover)` körbevesz minden `:hover` szabályt, megakadályozva a mobilon beragadó kiemelést.
- Egységes `:focus-visible` gyűjtőszabály minden interaktív elemre (`.stamp-card`, `.series-group-header`, `.series-row-btn`, `.icon-clear-btn`, `.detail-photo-btn`, `.lightbox-close` bevonásával).

---

## 6. Javasolt töréspontok és azok indoklása

| Töréspont / Media Query | Célzott eszközosztály | Elrendezési és UX indoklás |
|---|---|---|
| `< 480px` *(és `max-width: 360px` védősáv)* | Keskeny telefonok (320–360 px) és normál telefonok álló módban | `.top-bar` tömörítés (kisebb padding, ikon + rövid szöveg / tördelés engedélyezése), `.section-header` tördelés, `.inline-add-form` és `.button-row` biztonságos tördelése (nincs `white-space: nowrap` túlcsordulás). |
| `min-width: 640px` | Nagy telefonok fekvőben, kis tabletek | 2 oszlopos fotó- és űrlapmező-rács, 2 oszlopos importmezők, középre igazított modál (`sheet-handle` elrejtése), form gombok természetes szélességgel. |
| `min-width: 768px` | Tablet álló nézet (iPad, Android 8–11") | 2 oszlopos `.stamp-grid`, **2×2-es** `.filters-grid` (nem 4 oszlopos, hogy olvasható maradjon!), 4 oszlopos KPI-rács, 2 oszlopos bontási és lista-beállítási kártyák. |
| **`min-width: 1024px`** *(kiváltja a hibás `1040px`-et!)* | **Tablet fekvő (`1024×768`)** és kompakt laptopok | Javítja a jelenlegi `1040px` rést: 3 oszlopos `.stamp-grid`, 4 oszlopos egysoros `.filters-grid`, átállás **bal oldali összecsukott/keskeny navigációs sávra** (`.bottom-nav` eltűnik alulról), kétoszlopos `#detail-modal` tartalom és kétoszlopos `#view-form`. |
| `min-width: 1280px` | Standard laptop és asztali monitor | Kibővített bal oldali navigációs sáv (ikon + felirat, ~220 px), tágabb tartalomkonténer (`max-width: 1320px`), kétoszlopos `#view-settings` kártyák. |
| `min-width: 1536px` | Széles asztali kijelzők (FHD / QHD / 4K) | `max-width: 1480px` belső konténer és **4 oszlopos** `.stamp-grid` + 3–4 oszlopos `.series-group-items`, felesleges üres margók nélkül. |
| `(orientation: landscape) and (max-height: 500px)` | Fekvő okostelefon | Kompakt fejléc (`42px`), kompakt alsó sáv (`48px`), modál `max-height: 94dvh`, egyetlen vízszintes tartalomgörgetés. |
| `(pointer: coarse)` / `(hover: hover)` | Érintés vs egér képességérzékelés | Érintésnél garantált `>= 44 px` célfelületek (hibrid laptop/tablet esetén is); egérnél tiszta hover visszajelzés ragadós touch-állapot nélkül. |

---

## 7. Teljesítmény- és adatbiztonsági kockázatok

### 7.1 DOM és renderelési teljesítmény (magas kockázat nagy gyűjteménynél)
- **Lapozás / virtualizáció hiánya (`app.js:570-611, 613-701`):** 1 000–5 000 bélyeg esetén a `renderItemsGrid` egy lépésben ennyi `<button class="stamp-card">` elemet generál és illeszt be `innerHTML`-lel, minden keresés-karakternél (`app.js:1367-1371`).
  - *Javasolt megoldás:* Keresőmezőnél rövid (`120–150 ms`) debounce vagy `requestAnimationFrame` ütemezés + **progresszív darabolt renderelés / virtualizált ablakozás** (pl. 80 elem / szakasz + sentinel `IntersectionObserver` a lista alján), változatlan `state.stamps` adatkészlet mellett.
- **`getAllImages()` teljes beolvasása (`app.js:1065-1067`):** A statisztikai nézet megnyitásakor minden tárolt kép Blob-ot kiolvas az IndexedDB-ből csak az egyedi bélyeg-azonosítók megszámlálásához.
  - *Javasolt megoldás (sémamódosítás nélkül):* A `db.js`-ben egy könnyűsúlyú, csak kulcsot/indexet olvasó segédfüggvény (pl. `openCursor()` vagy `getAllKeys()` a `stampUuid`/`stampId` mezőkre Blob-ok másolása nélkül) drasztikusan csökkenti a memóriacsúcsot gyengébb telefonokon.
- **`thumbUrlCache` memóriakorlát (`app.js:70-71, 457-475`):** Hosszú görgetésnél korlátlan számú `blob:` URL marad lefoglalva.
  - *Javasolt megoldás:* Egyszerű LRU felső korlát (pl. max. 150–200 aktív `ObjectURL`, a legrégebbiek `URL.revokeObjectURL` felszabadításával, ha már nincsenek a DOM-ban).

### 7.2 Átméretezés (`resize` / `orientationchange`) és egyetlen igazságforrás
- **Kockázat:** Ha a 2. fázisban a nézetváltás (mobil vs desktop) külön adatlekérdezést vagy újrainicializálást indítana el, az lassulást, görgetési pozíció-vesztést és űrlap-állapot (unsaved `state.formDirty`) elvesztést okozhat.
- **Kötelező elv:**
  - Az IndexedDB és a `state` **egyetlen közös adatréteg** marad (tilos külön mobil/desktop adatkezelés!).
  - Ablakátméretezés vagy képernyőforgatás során **tilos** `getAllStamps()`-ot, `getImagesForStamp()`-ot hívni vagy `thumbUrlCache`-t üríteni; a rácsoszlopok váltását 100%-ban CSS Grid végzi.

### 7.3 Adatbiztonság, CSP és integritás
- **CSP (`index.html:6-9`):** A `style-src 'self'` szigorúan megmarad; új CSS-változók, rácsosztályok, animációk kizárólag a `style.css` fájlban jelenhetnek meg, **semmilyen inline `style="..."` attribútum nem kerülhet a HTML-be**.
- **XSS-védelem:** Bármely új UI-komponens (pl. szűrőcímke, sorozatfejléc, oldalbetöltő gomb) kizárólag `escapeHtml()` vagy `textContent` használatával épülhet.
- **Sérthetetlen rétegek:** A `db.js` `DB_VERSION = 3` sémája, a `meta.maxSeq` monoton vízjel (`SEC2-010`), a `localStorage` kivételtűrése (`SEC2-009`), valamint az `export.js` / `zip-worker.js` CSV/ZIP import-export és biztonsági korlátok (`SEC2-001`–`SEC2-008`) teljesen érintetlenek maradnak.

---

## 8. Javasolt, kis lépésekre bontott megvalósítási terv (2. fázis)

A beavatkozásokat 5 kis, külön-külön ellenőrizhető lépésben célszerű elvégezni:

1. **2A lépés — Mobil PWA orientáció, safe-area és keskeny kijelzők javítása (`manifest.json`, `style.css`):**
   - `manifest.json:9` `"orientation"` eltávolítása vagy `"any"` beállítása.
   - `env(safe-area-inset-top/left/right)` hozzáadása `.top-bar`, `.main-content`, `.lightbox-close` és `.bottom-nav` sávokhoz.
   - 320–360 px védőszabályok (`flex-wrap`, `min-width: 0`, hosszú gombcímkék tördelhetősége), `@media (pointer: coarse)` 44 px-es érintési célok, `@media (hover: hover)` elkülönítés, hiányzó `:focus-visible` szelektorok pótlása.
2. **2B lépés — Töréspontok és valódi adaptív desktop navigáció (`style.css`, minimális `index.html` konténer-rendezés):**
   - Töréspontok áthangolása (`640px`, `768px`, `1024px`, `1280px`, `1536px` + fekvő mobil `max-height: 500px`).
   - `.app-shell` + `.app-nav` adaptív váltása: `< 1024px` alul rögzített tab-sáv, `>= 1024px` bal oldali ragadós navigációs sín/oldalsáv.
   - `.filters-grid` javítása (`768px`-en 2×2, `>= 1024px`-en 4 oszlop), `.stamp-grid` 1→2→3→4 oszlop, kétoszlopos desktop `#view-form` és `#view-settings`.
3. **2C lépés — Modál fókuszcsapda, billentyűzet-kezelés és desktop drag-and-drop (`app.js`, `style.css`):**
   - Egységes modálkezelő (`trapFocus`, nyitás előtti elem fókuszának visszaadása bezáráskor) `#detail-modal`, `#confirm-modal`, `#ios-modal`, `#lightbox-modal` esetére.
   - Nyílbillentyűk a `role="tablist"` szegmentált vezérlőben + `/` billentyű a kereső fókuszálására.
   - Desktopon (`(hover: hover) and (pointer: fine)`) drag-and-drop képbeillesztés támogatása a `.photo-preview-box` mezőkön (ugyanazzal a `handlePhotoSelected()` feldolgozással).
4. **2D lépés — Nagy gyűjtemény teljesítményoptimalizálása (`app.js`, opcionális kulcs-számláló `db.js`-ben séma nélkül):**
   - Progresszív / ablakozott kártyamegjelenítés (kezdeti adag + `IntersectionObserver` alapú folyamatos betöltés) a `renderItemsGrid` és `renderSeriesGroups` függvényekben.
   - Keresés `input` enyhe debounce (pl. 120 ms), `thumbUrlCache` LRU korlát, és könnyűsúlyú képszámlálás `renderSummaryView()`-ban.
5. **2E lépés — Végső regressziós és vizuális ellenőrzés:**
   - `npm run lint`, `npm run build` és a meglévő automatizált biztonsági/adatintegritási tesztcsomag teljes futtatása, plusz manuális/böngészős többméretű ellenőrzés.

---

## 9. Tesztelési terv (Android, tablet, desktop)

### 9.1 Android (Chrome + telepített PWA)
- **Nézetméretek:** `320×568`, `360×800`, `412×915` álló és fekvő (`800×360`, `915×412`).
- **Ellenőrzendő pontok:**
  - Nincs vízszintes görgetősáv (`document.documentElement.scrollWidth <= window.innerWidth`) egyik nézetben sem (`#view-list`, `#view-form`, `#view-summary`, `#view-settings`, hosszú sorozat- és fájlnév esetén sem).
  - Telepített PWA elfordul álló és fekvő módba (`manifest.json`), notch/safe-area mellett a fejléc, az alsó menü és a lightbox bezárógombja teljes egészében elérhető.
  - Minden érintési cél ≥ 44×44 px (`btn-compact`, `segmented-btn`, `icon-clear-btn`, `radio-row`).
  - Kamera (`capture="environment"`) és Galéria képfeltöltés hibátlanul átméretezi és menti az előlapot/hátlapot; virtuális billentyűzet felugrásakor az aktív input és a Mentés gomb elérhető marad.

### 9.2 Tablet (Android / iPadOS álló és fekvő)
- **Nézetméretek:** `768×1024` (álló) és `1024×768` (fekvő), `820×1180`.
- **Ellenőrzendő pontok:**
  - `768px` állóban a 4 szűrő 2×2 rácsban jelenik meg olvasható címkékkel; a kártyák 2 oszloposak.
  - `1024×768` fekvőben aktiválódik a 3 oszlopos rács és a bal oldali navigációs sáv; nincs elnyújtott alsó mobil-dokk.
  - Érintés + külső billentyűzet hibrid használatánál a `pointer: coarse` érintési méretek aktívak maradnak.

### 9.3 Desktop böngésző (Chrome / Firefox / Edge / Safari)
- **Nézetméretek:** `1024×768`, `1280×800`, `1440×900`, `1920×1080`.
- **Ellenőrzendő pontok:**
  - Bal oldali navigációs sáv működése, 3–4 oszlopos kártyarács, kétoszlopos `#view-form` és `#view-settings`, kétoszlopos `#detail-modal`.
  - Teljes billentyűzetes bejárás egér nélkül: minden kártyán, sorozatsoron, törlőgombon és lightbox bezárón látható `:focus-visible` körvonal; `Tab`/`Shift+Tab` modálon belül marad; `Escape` bezárja a legfelső modált és visszaadja a fókuszt a megnyitó elemnek.
  - Drag-and-drop képbetöltés desktopon; nincs beragadó `:hover` hatás érintőképernyőn.

### 9.4 Teljesítmény-, állapotmegőrzési és biztonsági regressziós teszt
- **Terhelési próba:** 1 500 szintetikus bélyeg + képek betöltése → gyors keresés, nézetváltás és görgetés (nincs >50 ms-os UI-akadás, memóriahasználat stabil).
- **Átméretezés / elforgatás állapotpróba:** Részben kitöltött `#view-form` (`formDirty = true`) és szűrt lista mellett ablakátméretezés 360 px ↔ 1440 px között → **0 IndexedDB újraletöltés**, az űrlap mezői és a kiválasztott fotóelőnézetek megmaradnak.
- **Automatizált ellenőrzés:** `npm run lint`, `npm run build` (CSP és Worker bundle érvényességgel), valamint a teljes meglévő Node biztonsági és adatintegritási tesztkészlet (`tests/*.test.mjs`, 195 teszt) hibátlan lefutása.

---

## 10. Összegző besorolás és technikai bontás

### Auditminősítés: **NEEDS REVIEW**
A meglévő alkalmazás tiszta Vanilla ES modul felépítése és CSS-változó rendszere kiváló alapot ad keretrendszermentes, egyetlen kódbázisú adaptív átalakításhoz, azonban a következő 4 ok miatt a jelenlegi felület nem tekinthető kész többeszközös (mobil/tablet/desktop) megoldásnak:
1. A desktopnézet lényegében egy nagyított mobil-layout lebegő alsó navigációval, `1040px`-es töréspont-réssel (kizárva a `1024px`-es fekvő tableteket) és kihasználatlan képernyőfelülettel.
2. A mobil PWA `manifest.json:9` `"portrait-primary"` zárolása, a hiányzó oldalsó/felső `safe-area` védelem, a `< 44 px`-es kompakt vezérlők és a `320–360 px`-es tördelési hiányosságok rontják a keskeny és fekvő mobilos használhatóságot.
3. A `renderItemsGrid` / `renderSeriesGroups` minden műveletnél az egész gyűjteményt egyben írja a DOM-ba (nincs progresszív betöltés/virtualizáció), a `renderSummaryView` pedig az összes kép-Blob-ot betölti pusztán a darabszámhoz.
4. A billentyűzet- és fókuszkezelés (hiányzó `:focus-visible` több kattintható elemen, modális fókuszcsapda és fókusz-visszaadás hiánya) akadálymentességi hiányosságot okoz desktopon.

---

### A) Mi valósítható meg kizárólag CSS-sel *(+ 1 soros manifest PWA-konfiguráció)*
- `manifest.json:9`: `"orientation": "portrait-primary"` feloldása fekvő támogatáshoz *(konfigurációs fájl, nem JS)*.
- `style.css` töréspontok finomhangolása (`1040px` → `1024px`, plusz `1280px`, `1536px`, `(orientation: landscape) and (max-height: 500px)`).
- `.app-shell` + `.bottom-nav` átalakítása desktopon bal oldali navigációs sávvá (`grid` + `position: sticky`), JS nézetváltó kód módosítása nélkül (mivel a `.nav-btn` gombok már a meglévő `<nav>` elemen belül vannak!).
- `env(safe-area-inset-top/left/right/bottom)` teljes körű hozzáadása a fejléc, fő tartalom, navigáció és lightbox elemeihez.
- Keskeny mobil (`320–360 px`) túlcsordulás-védelmek (`flex-wrap`, `min-width: 0`, `button` szövegtördelés engedélyezése keskeny nézeten).
- `@media (pointer: coarse)` szabályokkal ≥ 44 px-es érintési célfelületek biztosítása; `@media (hover: hover)` a ragadós érintéses hover elkerülésére.
- Kártyák (`1→2→3→4` oszlop), szűrők (`768px`-en 2×2, `1024px` felett 4 oszlop), kétoszlopos desktop `#view-form` és `#view-settings`, valamint kétoszlopos `#detail-modal` és kártyaszöveg 2 soros clamp (`-webkit-line-clamp: 2`).
- Hiányzó `:focus-visible` körvonalak pótlása a meglévő `.stamp-card`, `.series-group-header`, `.series-row-btn`, `.icon-clear-btn`, `.detail-photo-btn`, `.lightbox-close` elemeken.

### B) Hol szükséges JavaScript
- **Progresszív / darabolt listamegjelenítés (`app.js`):** a `renderItemsGrid()` és `renderSeriesGroups()` átalakítása szakaszos (pl. 80 tétel / adag + `IntersectionObserver`) megjelenítésre és rövid keresési debounce-ra, hogy több ezer bélyegnél se fagyjon meg a fő szál.
- **Memóriatakarékos képszámlálás (`db.js` + `app.js`):** könnyűsúlyú kulcs/kurzor alapú számláló a `renderSummaryView()` `getAllImages()` hívása helyett, valamint LRU felső korlát a `thumbUrlCache` `Map`-re.
- **Modális fókuszcsapda és fókusz-visszaadás (`app.js`):** `Tab`/`Shift+Tab` csapdázása nyitott modálokban és a fókusz visszaállítása a megnyitó elemre bezáráskor.
- **Desktop billentyűzet- és fókusz-ergonómia (`app.js`):** nyílbillentyű-navigáció a `role="tablist"` szegmentált váltóban, opcionális `/` kereső-gyorsbillentyű, valamint drag-and-drop eseménykezelő a `.photo-preview-box` zónákon.
- **Képességérzékelés JS-ből (csak ha szükséges):** `window.matchMedia('(pointer: fine) and (hover: hover)')` kizárólag opcionális UI-szöveg/drag-drop hint vagy lapméret-beállítás céljára — **soha nem UA-detektálással, és adatlekérdezés nélkül `resize`-kor**.

### C) Mely meglévő komponenseket kell átalakítani
1. `manifest.json`: `"orientation"` mező.
2. `index.html`: minimális strukturális rendezés a `.app-shell` kétoszlopos desktop sávjához (ha `.top-bar` és `.bottom-nav` sorrendje vagy ARIA szerepe ezt igényli) és esetleges lista-végjelző konténer a progresszív betöltéshez — CSP-s `style=""` attribútumok nélkül.
3. `style.css`: töréspontok, adaptív `.app-shell`/`.app-nav`, `pointer: coarse` / `hover: hover` rétegek, safe-area kiegészítések, keskeny-mobil tördelés, kétoszlopos desktop űrlap/beállítás/detail nézetek, `:focus-visible` kiegészítések.
4. `app.js`: progresszív kártya-/sorozatrenderelés, keresési debounce, `thumbUrlCache` LRU korlát, modális fókuszkezelés, tablist nyílbillentyűk, fotó drag-and-drop.
5. `db.js` *(opcionális, séma érintése nélkül)*: egyetlen új, csak olvasható segédfüggvény (`countStampsWithImages` / kulcsbejárás) a `renderSummaryView()` `getAllImages()` kiváltására.

### D) Milyen sorrendben célszerű megvalósítani
1. **Első kör (CSS + Manifest alapbiztonság):** `manifest.json` orientáció feloldása + `safe-area` + keskeny mobil (320–360 px) tördelési javítások + `pointer: coarse` 44 px-es célfelületek + hiányzó `:focus-visible` stílusok.
2. **Második kör (Töréspontok és Desktop Layout):** `1024px`/`1280px`/`1536px` töréspontok + bal oldali desktop navigációs sáv + kétoszlopos `#view-form`, `#view-settings` és `#detail-modal` CSS-átalakítása.
3. **Harmadik kör (JS akadálymentesség és desktop kényelem):** modális fókuszcsapda + fókusz-visszaadás + `tablist` nyílbillentyűk + desktop drag-and-drop fotófeltöltés.
4. **Negyedik kör (Teljesítmény-optimalizálás):** progresszív/darabolt listarenderelés, kereső debounce, `thumbUrlCache` LRU korlát, `renderSummaryView()` Blob-mentes képszámlálása.
5. **Ötödik kör (Verifikáció):** `npm run lint`, `npm run build`, meglévő 195 teszt futtatása és teljes Android/tablet/desktop tesztterv végigvitele.
