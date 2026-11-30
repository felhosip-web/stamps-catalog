# P2 – Fényképek és médiakezelés audit

Ez a dokumentum a kamera- és galériakezelést, a kliensoldali képméretezést, a minőségi szempontokat, az EXIF-orientációt és a memória-életciklust értékeli.

---

## 1. Ellenőrzött pozitívumok

- **Kamera és galéria támogatás (`index.html:223, 227, 251, 255`):** Mind az előlaphoz, mind az opcionális hátoldalhoz külön elérhető a közvetlen kamera (`accept="image/*" capture="environment"`) és a galériából való tallózás (`accept="image/*"`).
- **Átlátszóság-kezelés (`app.js:213-214`):** JPEG konverzió előtt fehér hátteret rajzol a Canvasra, így átlátszó PNG-k nem feketednek be.
- **EXIF és adatvédelem (`app.js:169-179, 218-226`):** Modern mobilböngészőkben a `createImageBitmap(file)` alapértelmezett `imageOrientation: 'from-image'` viselkedése helyesen forgatja be a fényképet, a `canvas.toBlob('image/jpeg', 0.8)` pedig automatikusan eltávolítja a fölösleges EXIF metaadatokat (pl. GPS koordinátákat), a `bitmap.close()` (`app.js:231`) pedig felszabadítja a bitmap memóriát.
- **Előnézet és adatlap Object URL felszabadítás (`app.js:698-700, 835-844, 925-936`):** Az űrlap előnézeti URL-jei és a részletes nézet URL-jei szabályosan visszavonásra kerülnek (`URL.revokeObjectURL`).

---

## 2. Feltárt problémák és szakmai értékelés

### STAMP-P2-001 — A 800 px-es maximális képméret nem elegendő a bélyegek részletes filatéliai vizsgálatához
- **Besorolás:** Tartományi / tervezési korlát (kifejezett audit-kérdés alapján értékelve)
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `app.js:163`, `app.js:830`, `index.html:204`
- **Részletes leírás:**
  A `resizeImageToJpeg(file, 800, 0.8)` (`app.js:163, 830`) a hosszabb oldalt maximum 800 pixelre csökkenti 0.8-as JPEG minőséggel.
  - **Előny:** Rendkívül kicsi fájlméret (~60–150 KB/kép), gyors IndexedDB írás és kompakt ZIP mentés.
  - **Szakmai korlát:** Egy átlagos ~25×30 mm-es postabélyeg telefonos fotózásnál a keret kb. 60–75%-át tölti ki, vagyis a tényleges bélyegképre csak **~480–600 px** jut (~16–20 px/mm). Nagyításban (Lightbox) ez elmosódást okoz az alábbi kritikus filatéliai részleteknél:
    - fogazati hibák, rövid vagy hiányzó fogak, fogazatszám-különbségek,
    - bélyegző-lenyomatok pontos dátuma és postahivatali településneve,
    - lemezhibák, finom metszeti vonalak, felülnyomások és mikroírások,
    - hátoldalon a falcnyomok, elvékonyodások és gumihibák.
- **Reprodukálhatóság:** Minden kisméretű, sűrű részletű bélyeg fotózásánál jelentkezik.
- **Következmény:** A későbbi nagyításos vizsgálathoz (katalógus-beazonosítás, állapotbecslés) újra elő kell venni a fizikai albumot, mert a 800 px-es digitális másolat nem elég éles.
- **Javasolt javítási irány:**
  A Beállításokban választható maximális felbontás bevezetése (pl. **800 px – Takarékos**, **1400 px – Ajánlott**, **1800 px – Részletes**, JPEG 0.82–0.85 minőséggel), és alapértelmezettként legalább **1200–1400 px** javasolt (~180–350 KB/kép, ami 1000 tételnél is kényelmesen elfér modern telefonokon).
- **Tesztelési javaslat:** Valós bélyegfotó összehasonlítása 800 px vs 1400 px mellett, bélyegződátum olvashatóságának ellenőrzésével.

---

### STAMP-P2-002 — Korlátlanul növekvő `thumbUrlCache` (Object URL-ek nem szabadulnak fel munkamenet közben)
- **Besorolás:** Bizonyított hiba
- **Súlyosság:** **MEDIUM**
- **Érintett fájlok és sorok:** `app.js:66`, `app.js:141-155`, `app.js:451-474`
- **Részletes leírás:**
  A listanézet `thumbUrlCache` Mapje minden betöltött bélyegképhez létrehoz egy `URL.createObjectURL(blob)` hivatkozást, amely a böngészőben a teljes munkamenet végéig lefoglalva marad (kivéve egyedi mentés/törlés vagy teljes import esetén). 1000+ bélyegen való végiggörgetés 1000+ aktív Object URL-t tart nyitva feleslegesen.
- **Reprodukálhatóság:** Nagy lista végiggörgetésével reprodukálható.
- **Következmény:** Növekvő memóriaterhelés hosszabb böngészési munkamenetekben, különösen mobilon.
- **Javasolt javítási irány:** Egyszerű LRU (pl. max. 100–150 elemű) gyorsítótár bevezetése, amely a kiszoruló elemeknél azonnal hívja az `URL.revokeObjectURL()`-t.
- **Tesztelési javaslat:** 500 elemű lista görgetése során `thumbUrlCache.size` korlátjának ellenőrzése.

---

### STAMP-P2-003 — Fájlbeviteli mező (`input.value`) nem ürül ki képfeldolgozási hiba után
- **Besorolás:** Bizonyított UX hiba
- **Súlyosság:** **LOW**
- **Érintett fájlok és sorok:** `app.js:826-851`, `app.js:1438-1453`
- **Részletes leírás:**
  Ha a felhasználó kiválaszt egy képfájlt, és a `resizeImageToJpeg()` hibát dob (vagy a felhasználó ugyanazt a fájlt szeretné újra kiválasztani), az `<input type="file">` `.value` tulajdonsága nem nullázódik le, így ugyanarra a fájlra nem indul el újra a `change` esemény.
- **Reprodukálhatóság:** Reprodukálható sérült vagy nem támogatott képfájl kiválasztásával.
- **Következmény:** Ugyanaz a fájl nem választható ki ismét az űrlap újranyitása nélkül.
- **Javasolt javítási irány:** `input.value = ''` a `change` eseménykezelőben, a `File` referencia kinyerése után.
- **Tesztelési javaslat:** Sérült kép kiválasztása, majd azonos fájl újbóli kiválasztásának tesztelése.

---

### STAMP-P2-004 — Nagy megapixeles kameraképek teljes felbontású dekódolása átméretezés előtt
- **Besorolás:** Architekturális megfigyelés (INFO)
- **Súlyosság:** **INFO**
- **Érintett fájlok és sorok:** `app.js:169-203`
- **Részletes leírás:**
  `createImageBitmap(file)` a teljes nyers felbontásban dekódolja a kameraképet (pl. egy 48 MP-es mobilfotónál ~8000×6000×4 bájt ≈ **192 MB** RGBA pixelpuffer), mielőtt a `canvas.drawImage` átméretezné. A `finally` ágban a `bitmap.close()` azonnal felszabadítja, de gyengébb Android eszközökön a pillanatnyi csúcsterhelés magas lehet.
- **Reprodukálhatóság:** 48–50 MP-es Android kamerafotók feldolgozásakor.
- **Következmény:** Rövid memóriacsúcs két egymás utáni nagy felbontású fotó gyors feldolgozásánál.
- **Javasolt javítási irány:** Ha a kép nagy és a böngésző támogatja a `createImageBitmap(file, { resizeWidth, resizeQuality })` opciót, használható kétlépcsős/nativ előméretezés (külön figyelve az EXIF orientációra).
- **Tesztelési javaslat:** 48 MP-es tesztfotó feldolgozásának memória-profilozása Android Chrome DevToolsban.
