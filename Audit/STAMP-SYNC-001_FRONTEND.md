# STAMP-SYNC-001 — Távoli katalógus szinkronizáció, frontend alapozás

## Cél
A frontend előkészítése a későbbi Railway API + Cloudflare R2 alapú távoli katalógushoz úgy, hogy a jelenlegi IndexedDB/offline működés változatlan maradjon.

## Megvalósított frontend elemek
- Új „Távoli katalógus” beállítási kártya és egyetlen Sync gomb.
- Első kattintáskor hozzáférési token bekérése a kártyán belül.
- Token validáció: URL-safe karakterek, 32–256 karakter.
- Token kizárólag az aktuális oldal JavaScript-memóriájában marad; nincs localStorage/sessionStorage/IndexedDB tárolás.
- A token Bearer Authorization fejlécben kerül a same-origin API-hoz.
- 401/403 esetén a kliens törli a memóriában tartott tokent.
- Hálózati hiba esetén a helyi alkalmazás működését nem érinti.
- Frontend API-szerződés:
  - GET /api/catalog-sync/status
  - POST /api/catalog-sync/run
- A még nem létező backend 404 válasza egyértelmű „szerveroldali rész még nincs telepítve” állapotként jelenik meg; nem jelez hamis sikert.
- A kliensmodul bekerült a PWA app shell cache-be.

## Fontos biztonsági határ
A Cloudflare R2 Access Key ID és Secret Access Key nem kerülhet a böngészőbe. Ezek kizárólag Railway környezeti változókban lesznek. A frontend token külön alkalmazás-hozzáférési token (CATALOG_SYNC_ACCESS_TOKEN), nem R2 hitelesítő adat és nem a Gemini API kulcs.

## Korlátozás ebben a PR-ben
Ez frontend-alapozó PR. A szerveroldali R2 integráció, a manifest/SQLite/JSON formátum, a képek és indexek szinkronizációja, valamint a valódi induláskori távoli állapotellenőrzés a következő backend fejlesztési egység része.

A token memóriabeli tárolása miatt teljes oldal-újratöltés után a kliens helyi módban indul, és a Sync gombbal kér ismét tokent. Ez szándékos: nem tárolunk tartósan hozzáférési titkot a böngészőben.

## Tesztek
- SYNC-FE-01: token formátum és hossz
- SYNC-FE-02: Bearer fejléc, no-store, same-origin
- SYNC-FE-03: hiányzó backend nem jelez hamis sikert
- SYNC-FE-04: 401 után token törlése
- SYNC-FE-05: hálózati hiba kezelése

## Következő fázis
A Railway backend implementálja és dokumentálja a fenti API-szerződést, a szerveroldali token hitelesítést és a Cloudflare R2 hozzáférést. A sync endpoint csak teljesen validált és checksum-ellenőrzött állapotot tehet aktívvá.
