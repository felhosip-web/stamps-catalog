# STAMP-SECURITY-001 — Gemini API hardening

## Scope
- Protect `POST /api/gemini/identify-stamp` with a server-side application access token.
- Apply process-local IP attempt throttling, a daily token quota, request spacing and a single-flight limit.
- Keep the Gemini provider key server-side.
- Keep Colnect inactive operationally: do not configure `COLNECT_API_KEY` and do not invoke Colnect search/probe routes. The Colnect client remains in the repository for possible future reactivation.

## Required deployment configuration
Set these Railway service variables:
- `GEMINI_API_KEY`: Google Gemini API key.
- `BELYEGTAR_ACCESS_TOKEN`: a unique base64url secret of 32–256 characters. Allowed characters: A–Z, a–z, 0–9, underscore and hyphen. Do not reuse the Gemini API key.
- `GEMINI_PROVIDER_TIMEOUT_MS`: optional provider deadline in milliseconds, 10,000–120,000; default 60,000.
- `GEMINI_MIN_INTERVAL_MS`: optional request spacing; default 10,000 ms.

Generate a compatible token locally:
```sh
python -c "import secrets; print(secrets.token_urlsafe(48))"
```

The browser prompts for the application token on the first recognition request. It is held only in page memory, never in localStorage or sessionStorage, and is sent in the `X-App-Token` header. Reloading the page clears it.

## Server-side controls
- Server and client tokens must match `^[A-Za-z0-9_-]{32,256}$`; malformed server configuration fails closed with HTTP 503 and malformed client tokens receive HTTP 401.
- Token comparison uses `timingSafeEqual`.
- Per-process IP ceiling: 5 authenticated request attempts per rolling 60-second window. Malformed or aborted bodies count toward this abuse-prevention ceiling.
- Per-token daily ceiling: 30 admitted provider requests per UTC day. Oversized, timed-out, malformed-JSON and invalid-image requests do not consume this quota.
- Minimum interval between admitted Gemini requests: 10 seconds by default. Colnect uses an independent pacing timestamp.
- Maximum concurrent Gemini recognition requests: 1. The slot is acquired only after the complete body and images are validated, immediately before provider work, and released when the SDK promise settles.
- Request bodies are limited to 12 MiB. Uploads have a 30-second socket inactivity timeout. Authentication and IP attempt throttling run before JSON parsing.
- Gemini Interactions API calls receive a per-call `timeout_ms` deadline (default 60 seconds; configurable up to 120 seconds). The server does not use a local `Promise.race` to free the slot while provider work may still be active.
- Client-supplied forwarding headers are not used to derive the IP; the socket peer address is used.

## Important limitations
- IP and daily counters, Gemini request spacing and the single-flight counter are process-local in-memory controls. They reset on process restart and are not globally consistent across multiple Railway instances. These are abuse/cost barriers, not billing-grade quotas.
- The socket peer IP may be the reverse proxy address in some hosting configurations. If so, the IP ceiling may apply to all clients behind that proxy. Do not trust arbitrary `X-Forwarded-For` values without configuring Express proxy trust to the known hosting proxy.
- A 30/day application quota cannot cap costs caused by another leaked Google key. Configure API key restrictions and provider-side quotas/budget alerts in Google Cloud/AI Studio.
- The browser access token is a shared bearer secret. Anyone who obtains it can use the recognition API within the configured limits. Rotate it immediately if exposed.
- Image validation currently uses MIME/magic-byte and byte-size checks. Full decoder-level validation and pixel-count limits remain a follow-up.
- Transient upstream 5xx/network errors retain the bounded retry (maximum two attempts). Explicit timeout/abort errors are not retried automatically because the upstream billing outcome may be uncertain.

## Colnect
Colnect is not part of the active workflow. Keep `COLNECT_API_KEY` unset and do not call the Colnect probe, search, item or image endpoints. The integration source is retained but no paid API use is required by this branch.

## Verification status
- Changes are isolated on `security/gemini-api-hardening`; `main` is not modified.
- Automated tests and GitHub Actions must pass on the final branch HEAD before merge.
- Regression coverage includes provider timeout recovery, slow-body concurrency isolation, malformed token rejection and oversized-body rejection.
- Manual Android Chrome verification remains required: token prompt, successful recognition, reload clearing the token, invalid-token rejection, and absence of the token from browser storage and logs.
