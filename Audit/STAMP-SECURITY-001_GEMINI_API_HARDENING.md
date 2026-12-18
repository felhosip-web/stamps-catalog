# STAMP-SECURITY-001 — Gemini API hardening

## Scope
- Protect `POST /api/gemini/identify-stamp` with a server-side application access token.
- Add process-local IP throttling, a daily token quota, request spacing and a single-flight limit.
- Keep the Gemini provider key server-side.
- Keep Colnect inactive operationally: do not configure `COLNECT_API_KEY` and do not invoke Colnect search/probe routes. The Colnect client remains in the repository for possible future reactivation.

## Required deployment configuration
Set these Railway service variables before deploying this branch:
- `GEMINI_API_KEY`: existing Google Gemini API key.
- `BELYEGTAR_ACCESS_TOKEN`: a newly generated random secret of at least 32 characters. Do not reuse the Gemini API key. Treat it as a password; share it only with the intended user.
- Optional `GEMINI_MIN_INTERVAL_MS`: defaults to 10000 ms; only use 0 in isolated automated tests.

Generate a token locally, for example:
```sh
python -c "import secrets; print(secrets.token_urlsafe(48))"
```

The browser prompts for the application token on the first recognition request. It is held only in page memory (not localStorage/sessionStorage) and is sent in the `X-App-Token` header. Reloading the page clears it.

## Server-side controls
- Constant-time token comparison using `timingSafeEqual`.
- Missing/short server token fails closed with HTTP 503.
- Missing or invalid client token returns HTTP 401.
- Per-process IP ceiling: 5 accepted requests per rolling 60-second window; each peer's recent timestamps are retained until they expire.
- Per-token daily ceiling: 30 accepted recognition requests per UTC day.
- Minimum interval between accepted Gemini requests: 10 seconds by default; Colnect uses an independent pacing timestamp.
- Maximum concurrent Gemini recognition requests: 1; the slot remains occupied until provider work (including retries) settles, even if the client disconnects.
- JSON body parser is reached only after token verification and quota checks.
- Client-supplied forwarding headers are not used to derive the IP; the socket peer address is used.

## Important limitations
- IP and daily counters, Gemini request spacing, and the single-flight counter are process-local in-memory controls. They reset on process restart and are not globally consistent across multiple Railway instances; two instances can admit requests concurrently and each can independently satisfy its interval. For this single-user deployment these are useful abuse/cost barriers, not billing-grade quotas.
- The socket peer IP may be the reverse proxy address in some hosting configurations. If so, the IP ceiling may apply to all clients behind that proxy. Do not trust arbitrary `X-Forwarded-For` values without configuring Express proxy trust to the known hosting proxy.
- A 30/day application quota cannot cap costs caused by another leaked Google key. Configure API key restrictions and provider-side quotas/budget alerts in Google Cloud/AI Studio.
- The browser access token is a shared bearer secret. Anyone who obtains it can use the recognition API within the configured limits. Rotate it immediately if exposed.
- Image validation currently uses MIME/magic-byte and byte-size checks. Full decoder-level validation and pixel-count limits remain a follow-up; this branch must not be described as providing complete image decoder hardening.
- Gemini transient retry behavior remains as implemented in `gemini-stamp.js`; a timeout can leave uncertainty about whether an upstream request was billed. Review retry policy separately before claiming exactly-once billing.

## Colnect
Colnect is not part of the active workflow. Keep `COLNECT_API_KEY` unset and do not call the Colnect probe, search, item or image endpoints. The integration source is retained but no paid API use is required by this branch.

## Verification status
- Changes are isolated on `security/gemini-api-hardening`; `main` is not modified.
- Automated tests and GitHub Actions must pass on the final branch HEAD before merge.
- Railway deployment must be configured with the two required secrets before the feature can work.
- Manual Android Chrome verification is still required: prompt for token, successful recognition, reload clears token, invalid token rejected, and no token appears in browser storage or logs.
