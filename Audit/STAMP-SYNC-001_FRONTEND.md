# STAMP-SYNC-001 — Távoli katalógus szinkronizáció, frontend alapozás

## Cél
A frontend előkészítése a későbbi Railway API + Cloudflare R2 alapú távoli katalógushoz úgy, hogy a meglévő IndexedDB/offline működés változatlan maradjon.

## Megvalósított frontend elemek
- Új „Távoli katalógus” beállítási kártya és egyetlen Sync gomb.
- Első használatkor hozzáférési token bekérése a kártyán belül.
- Token validáció: URL-safe karakterek, 32–256 karakter.
- Token kizárólag az aktuális oldal JavaScript-memóriájában marad; nincs localStorage/sessionStorage.
- A token Bearer Authorization fejlécben kerül a same-origin API-hoz.
- 401/403 esetén a kliens törli a memóriában tartott tokent.
- Hálózati hiba esetén a helyi alkalmazás működését nem érinti.

## Statikus tárhely védelme
A Sync gomb minden tokenbekérés és minden hitelesített kérés előtt egy hitelesítés nélküli GET /api/catalog-sync/status képességellenőrzést végez.
- 404 vagy nem JSON válasz esetén a kliens nem kéri be és nem küldi el a tokent.
- 401/403 azt jelzi, hogy a backend végpont létezik, de hitelesítést kér; ezután jelenhet meg a tokenmező.
- A próbakérés soha nem tartalmaz Authorization fejlécet.
- Ez megakadályozza, hogy GitHub Pages vagy más statikus tárhelyre a felhasználó később kiadott sync tokenje elküldésre kerüljön.

## Frontend API-szerződés
- GET /api/catalog-sync/status — hitelesítés nélküli képességellenőrzés, 401/403 válasz megengedett.
- POST /api/catalog-sync/run — hitelesített szinkronizáció.
- A még nem létező backend 404 válasza nem jelenik meg sikeres szinkronizációként.

## Válaszkezelés
- A 2xx válasznak érvényes JSON objektumnak kell lennie.
- Hibás JSON, üres válasz vagy nem objektum JSON 2xx válasz esetén a kliens hibát jelez, nem sikert.
- Nem sikeres HTTP-válasz esetén a szerver hibakódját használja, ha érvényes JSON-ban érkezett.

## Fontos biztonsági határ
A Cloudflare R2 Access Key ID és Secret Access Key nem kerülhet a böngészőbe. Ezek kizárólag Railway környezeti változókban lesznek. A frontend token külön alkalmazás-hozzáférési token (CATALOG_SYNC_ACCESS_TOKEN), nem R2 hitelesítő adat és nem a Gemini API-kulcs.

## Korlátozás ebben a PR-ben
Ez kizárólag frontend-alapozó PR. A szerveroldali API, R2 integráció, manifest/SQLite/JSON tárolási modell és valódi szinkronizáció külön backend PR-ben készül. A token oldal-újratöltés után újra bekérendő; ez szándékos, mert nem tároljuk tartósan a böngészőben.

## Tesztek
- SYNC-FE-01: token formátum és hossz
- SYNC-FE-02: Bearer fejléc, no-store, same-origin
- SYNC-FE-03: hiányzó backend nem jelez hamis sikert
- SYNC-FE-04: 401 után token törlése
- SYNC-FE-05: hálózati hiba kezelése
- SYNC-FE-06: hibás 2xx JSON elutasítása
- SYNC-FE-07: statikus tárhely képességellenőrzése Authorization nélkül
- SYNC-FE-08: hitelesítést igénylő API felismerése
- SYNC-FE-09: nem JSON statikus fallback elutasítása

## Következő fázis
A Railway backend implementálja és dokumentálja a fenti API-szerződést, a szerveroldali token hitelesítést és a Cloudflare R2 hozzáférést. A sync endpoint csak teljesen validált és checksum-ellenőrzött állapotot tehet aktívvá.
