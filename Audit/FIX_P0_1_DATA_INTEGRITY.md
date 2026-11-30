# STAMPS-CATALOG – P0-1 Adatintegritási javítás (STAMP-P0-001 & STAMP-P0-003)

## 1. Cél és érintett megállapítások

- **STAMP-P0-001**: CSV-import és összefésülés során eltérő `uuid`-val, de azonos megjelenített `id`-val (pl. `B0001`) érkező rekordok kezelése során a korábbi kód felülírta a meglévő rekord stabil `uuid`-ját az importált UUID-ra. Ennek következményeként a régi `${oldUuid}_front` / `${oldUuid}_back` képek árván maradtak, a lista nézet thumbnail lekérdezése eltűnt, és a ZIP-export duplikált vagy hibás `stampId`-alapú felülírásokhoz vezethetett.
- **STAMP-P0-003**: A tranzakción belüli `byUuid` térkép nem tisztította/szinkronizálta következetesen az átírt vagy újrafelhasznált rekordok korábbi UUID-bejegyzéseit, és hiányzott a kereszt-rekord ID/UUID ütközések (`matchedByUuid.id !== matchedById.id`) atomikus elutasítása.
- **`getThumbnailBlob()`**: Kizárólag `${stampUuid}_front` és `${stampUuid}_back` kulcsokat keresett, nem kezelve sem a `stampUuid` indexet, sem a biztonságos `stampId` fallback-et.

## 2. Elvégzett módosítások

### `db.js`
1. **`importBatchInTransaction(items, options)`**:
   - **Stabil UUID megőrzése (`STAMP-P0-001`)**: Megjelenített `id` egyezés (`existingById`) esetén megőrzi a meglévő rekord stabil `uuid` értékét (`matchedByUuid.uuid` -> `existingById.uuid` -> `incomingUuid || generateUuid()`).
   - **Kereszt-rekord ütközés elutasítása**: Ha az érkező sor `uuid`-ja egy létező A rekordra mutat (`matchedByUuid`), az `id`-ja pedig egy *másik* létező B rekordra (`matchedById.id !== matchedByUuid.id`), a tranzakció `tx.abort()`-tal és egyértelmű magyar hibaüzenettel azonnal megszakad, visszagörgetve az összes addigi változtatást (még `replaceAll: true` esetén is).
   - **Konzisztens `byId` és `byUuid` térképek (`STAMP-P0-003`)**: Minden rekordírás előtt törli a `byUuid`-ból a korábbi vagy ugyanarra a `record.id`-ra mutató elavult UUID-bejegyzéseket, fenntartva az 1:1 megfeleltetést a teljes tranzakció alatt.
   - **Elő- és hátoldali képek független, atomikus kezelése**: A tranzakción belül aszinkron `await` szünet nélkül beolvassa a meglévő `images` rekordokat is. Hiányzó importált oldal esetén a meglévő kép érintetlen marad (vagy az azonos `(id, side)`-hoz tartozó, más aktív rekordhoz nem kötődő árva/legacy kulcs migrációra kerül a kanonikus `${uuid}_${side}` kulcsra); megadott importált oldal esetén frissíti a kanonikus `${uuid}_${side}` kulcsot és eltávolítja az ahhoz az oldalhoz tartozó régi/árva duplikátumokat, anélkül hogy más aktív bélyeg képeit érintené.
   - **Teljes tranzakciós visszagörgetés**: Bármely kivétel vagy IndexedDB írási hiba `abortWith()` útján megszakítja a tranzakciót, a `customAbortError` hibaüzenet elvesztése nélkül.
2. **`getThumbnailBlob(stampUuid, stampId = null)`**:
   - Először `${stampUuid}_front`, majd `${stampUuid}_back`, majd a `stampUuid` index alapján keres.
   - Ha nincs találat, biztonságos `stampId` fallback-et futtat (a kapott `stampId` alapján vagy a `stamps` store `uuid` indexéből feloldva), amely szigorúan kizár minden olyan jelöltet, amelynek `stampUuid`-ja egy másik létező bélyeghez tartozik. Hiányzó kép esetén tisztán `null`-t ad vissza.

### `export.js`
1. **`exportImagesZipBlob()`**:
   - Kétlépcsős priorizálás: először az aktív bélyegek `stampUuid`-jához kötött képeket írja `${displayId}.jpg` / `${displayId}_h.jpg` néven; másodlagosan csak akkor enged `stampId`-alapú fallback-et, ha a `stampId` létező rekordhoz tartozik, nem foglalt aktív UUID-képpel, és maga a kép sem tartozik másik aktív bélyeghez (megakadályozva, hogy elárvult vagy elavult rekord felülírjon egy aktív fotót).
2. **`importCollection()`**:
   - Az elő- (`frontBlob`) és hátoldali (`backBlob`) képek párosítása a CSV rekord `uuid` és `id` kulcsai között függetlenül történik (pl. `uuid.jpg` + `B0001_h.jpg` kombinációban sem veszik el egyik oldal sem), UUID elsőbbséggel és mindkét kulcs `attachedKeys` megjelölésével.

### `app.js`
1. A kártyák `.stamp-thumb` elemén megjelenik a `data-stamp-id="${escapeHtml(s.id)}"` attribútum, és a `setupLazyThumbnails()` átadja a `getThumbnailBlob(stampUuid, stampId)` hívásnak. A UI megjelenítése változatlan maradt.

### `tests/p0_data_integrity.test.mjs`
- 15 célzott automatizált regressziós teszt (`T01`–`T15`) Node ESM környezetben, tranzakciós (pillanatfelvétel-visszagörgetést végző) IndexedDB teszthámban és helyi `fflate` modullal, amelyek a valódi `stamps` és `images` rekordokat, `Blob` bájttartalmakat, részleges hiba-visszagörgetést és teljes export-import körutakat ellenőrzik.

## 3. Teszt- és ellenőrzési eredmények

- `node tests/p0_data_integrity.test.mjs` → **15/15 PASS**, exit code `0`
- `npm run lint` (`tsc --noEmit`) → **PASS**, exit code `0`
- `npm run build` (`vite build`) → **PASS**, exit code `0`

## 4. Környezeti megjegyzés (Git / PR)

A munkakönyvtárban nem található `.git` tároló (`git status`: `fatal: not a git repository`) és GitHub CLI (`gh`) sem érhető el ebben a sandbox környezetben, ezért külön javítóbranch létrehozása, commit készítése és PR nyitása a GitHub-on közvetlenül ebből a környezetből nem hajtható végre.
