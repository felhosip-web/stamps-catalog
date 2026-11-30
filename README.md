# Bélyegtár — Bélyeggyűjtemény-nyilvántartó

Offline működő, mobilra optimalizált magyar nyelvű bélyeggyűjtemény-nyilvántartó webalkalmazás (PWA). Nem igényel szervert, adatbázis-telepítést vagy build lépést — sima HTML, CSS és natív ES modul alapú JavaScript fájlokból áll, így közvetlenül futtatható **GitHub Pages** tárhelyről is.

---

## Fő funkciók

- **Teljesen offline működés (IndexedDB + Service Worker):** A tételek (`stamps`) és a hozzájuk tartozó fényképek (`images`) helyben, a böngésző IndexedDB adatbázisában, egyetlen atomi tranzakcióban mentődnek. Indításkor az alkalmazás kéri az állandó, védett tárhelyet (`navigator.storage.persist()`).
- **Automatikus azonosítók:** Új tétel felvitelekor az azonosító automatikusan és növekvő sorrendben képződik (`B0001`, `B0002`, …), kézzel nem írható felül.
- **Képfeldolgozás böngészőben:** Az új vagy szerkesztett bélyegről közvetlenül készíthető **Fotó** (előlap és opcionálisan hátoldal is) vagy választható kép a galériából. A rendszer mentés előtt HTML5 `<canvas>` segítségével automatikusan legfeljebb **800 px** hosszabb oldalra és **JPEG 0.8** minőségre méretezi a képeket.
- **Gyors sorozatfelvétel:** A **„Másolás új tételként”** gombbal egy meglévő bélyeg adatai (év, sorozat, típus, állapot, hely stb.) egyetlen érintéssel átvehetők új tételbe, friss automatikus azonosítóval.
- **Keresés, szűrés és sorozat nézet:** Lusta betöltésű bélyegképek, azonnali szöveges keresés, szűrés típus, állapot és sorozat szerint, többféle rendezés, valamint **Sorozat nézet** a közös `sorozatNeve` szerinti csoportosítással és darabszámmal.
- **Összesítő statisztika:** Összes darabszám, tételek száma, postatiszta és pecsétes darabszám, becsült összérték, állapot és típus szerinti bontás.
- **Testreszabható listák:** A **Beállítások** fülön szabadon bővíthetők vagy törölhetők a típusok és az állapotok.
- **Automatikus világos / sötét téma:** Követi a készülék rendszerbeállítását.

---

## Használat

1. **Új bélyeg rögzítése:** Koppints az alsó menü **Új** gombjára (vagy a fejléc **+ Új tétel** gombra). Készíts képet a **Fotó** gombbal (és igény szerint a **Hátoldal fotó** gombbal), töltsd ki a megnevezést és a további adatokat, majd nyomj a **Mentés** gombra.
2. **Megtekintés, szerkesztés, másolás, törlés:** A **Lista** nézetben bármelyik kártyára koppintva megnyílik a bélyeg adatlapja. A fotók koppintással teljes képernyőre nagyíthatók. Innen indítható a **Szerkesztés**, a **Másolás új tételként** és a megerősítéshez kötött **Törlés**.
3. **Sorozat nézet:** A **Lista** fül jobb felső sarkában válts a **Sorozatok** nézetre. A tételek a `sorozatNeve` mező alapján csoportosítva jelennek meg; a csoporton belül közvetlenül is felvehetsz új bélyeget ugyanabba a sorozatba.
4. **Összesítő:** Az alsó menü **Összesítő** pontja mutatja az összesített darabszámokat, az állapotok és típusok megoszlását, valamint a becsült összértéket.

---

## Biztonsági mentés és visszatöltés (Export / Import)

Mivel az adatok a telefon vagy számítógép böngészőjében tárolódnak, rendszeres biztonsági mentés javasolt (különösen készülékcsere vagy böngészőadatok törlése előtt).

- **Mentés (Export):** A **Beállítások → Exportálás** részben indítható a **Teljes mentés (CSV + Képek ZIP)**, illetve külön a **Csak CSV** és a **Csak képek ZIP**.
  - A CSV fájl **UTF-8 BOM** kódolással és **pontosvesszővel (`;`)** készül, így Microsoft Excelben és LibreOffice Calc-ban is ékezethelyesen megnyitható, és tartalmazza a megjelenített `id` (`B0001`) mellett az egyedi `uuid` mezőt is.
  - A képek ZIP archívumban készülnek (`fflate` segítségével), `B0001.jpg` (hátoldal esetén `B0001_h.jpg`) fájlnévvel; visszatöltéskor az `uuid` alapján, annak hiányában pedig a `B0001` azonosító alapján párosítja a rendszer a képeket.
- **Mentési emlékeztető:** Ha a beállított időszaknál (alapértelmezés szerint **7 nap**, a **Beállításokban** módosítható: 7, 14, 30 nap vagy kikapcsolható) régebben történt az utolsó exportálás és volt adatváltozás, az alkalmazás tetején figyelmeztető sáv jelenik meg a **Mentés most** gombbal.
- **Visszatöltés (Import):** A **Beállítások → Importálás** részben válaszd ki a `.csv` fájlt és opcionálisan a képeket tartalmazó `.zip` archívumot. Választhatsz **Összefésülés** (meglévő azonosítók frissítése) vagy **Teljes csere** között.

---

## Telepítés kezdőképernyőre (PWA)

Az alkalmazás telepíthető önálló mobilalkalmazásként, és telepítés után internetkapcsolat nélkül is megnyitható:

### Android (Chrome / Edge / Brave)
1. Nyisd meg az oldalt a böngészőben.
2. Ha megjelenik a fejlécben vagy a **Beállításokban** a **Telepítés** / **Telepítés a kezdőképernyőre** gomb, koppints rá és hagyd jóvá.
3. Ennek hiányában a böngésző jobb felső menüjéből (`⋮`) válaszd az **Alkalmazás telepítése** vagy **Hozzáadás a kezdőképernyőhöz** opciót.

### iPhone / iPad (Safari)
1. Nyisd meg az oldalt **Safari** böngészőben (iOS-en a PWA telepítés csak Safariból érhető el).
2. Koppints az alsó (vagy felső) eszköztáron a **Megosztás** ikonra (négyzet felfelé mutató nyíllal).
3. Görgess le, és válaszd a **Főképernyőhöz adás** pontot, majd erősítsd meg a **Hozzáadás** gombbal.

---

## Közzététel GitHub Pages-en

1. Töltsd fel a projekt fájljait (beleértve a `.github/workflows/pages.yml` munkafolyamatot is) a GitHub repositoryba.
2. A GitHub repository **Settings → Pages** menüjében állítsd a **Build and deployment → Source** mezőt **GitHub Actions** értékre.
3. Minden `main` (vagy `master`) branchre történő pushkor a `pages.yml` workflow automatikusan összeállítja a statikus fájlokat, behelyettesíti a verziószámot (`__APP_VERSION__`) a `version.js` és `service-worker.js` fájlokban, majd közzéteszi az oldalt a `https://<felhasznalo>.github.io/<repo>/` címen.
