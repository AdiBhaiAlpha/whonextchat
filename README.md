# WhoNext Chat

Anonymous random stranger chat. Plain HTML/CSS/JS front end + one Vercel serverless
function (`api/[...path].js`). No build step, **no `.env` files** — all configuration
(including secrets) is hardcoded in `api/_lib/config.js` by owner decision, so
**keep this repository private**.

## Flow
Visit site → Start chatting → wait for a match → chat (text + images) → Next.
If no WhoNext user is available for a while, an optional external-community
fallback can connect you with a volunteer from a public chat network
(see "External community fallback" below). The user journey does not change.

## Deploy (Vercel)
1. Create a free Firebase project → Build → Realtime Database → Create database.
   The app talks to it over the REST API from the serverless function only.
2. Open `api/_lib/config.js` and set:
   - `FIREBASE_DB_URL` = your database URL (e.g. `https://xxxx-default-rtdb.firebaseio.com`)
   - `FIREBASE_SECRET` = Project settings → Service accounts → Database secrets
     (keeps the database private; strongly recommended).
3. Push this folder to a **private** GitHub repo and import it in Vercel
   (Framework: Other). Deploy.

**Production storage rule:** `FIREBASE_DB_URL` is empty in this repo right now.
Deployed without it, every API route returns `503` ("Server storage is not
configured") instead of silently falling back to in-memory storage. That is
deliberate: serverless instances do not share memory, so an in-memory fallback
makes matching quietly break in production. In-memory storage is used **only**
for local development/tests outside Vercel production. Set the Firebase URL
before deploying.

**Deployment status of this snapshot:** the code is tested locally (below), but
it has **not** been deployed or verified on Vercel by the maintainers of this
snapshot. `vercel build` could not run because the CLI could not retrieve
project settings for the existing `.vercel` link. Before going live: fix/link
the Vercel project (`vercel link` or remove `.vercel` and re-import), deploy a
**preview**, then smoke-test matching between two browsers, image upload,
reports, bans and admin login on the preview URL.

## Local development & tests
- `npm test` — 17 integration tests against the real API handler over local
  HTTP (matching incl. 20 concurrent joins, simultaneous Next, message
  dedupe/ordering, partner/queue staleness, rate limits, report + ban + unban,
  admin lockout, maintenance/settings, image validation, external reports,
  Turnstile gating, IRC bridge protocol, and the production-storage guard).
  No Firebase or internet needed. Note: the valid-image happy path calls the
  real ImgBB API and is therefore not exercised by the automated tests.
- Or run `vercel dev` (local emulator; in-memory storage is allowed there only).

## Where things are
- Admin login: `/admin/login` (credentials in `api/_lib/config.js`), dashboard: `/admin`.
  Login is rate-limited/locked per IP in Firebase; sessions are signed tokens (12 h).
- ImgBB key, admin credentials, token secret: `api/_lib/config.js` (server-only,
  never sent to browsers). Images are uploaded server-side only.
- Ban checks run on every chat request by device ID (browser localStorage +
  cookie) and IP address.
- Logo / favicon: `public/logo.svg`, `public/favicon.svg`
- Developer info: `public/about.html`, `public/terms.html`, photo `public/assets/chitron.jpg`

## Reliability & safety behaviour
- **Atomic matching:** a queue entry is claimed with a Firebase ETag
  compare-and-swap, so two people can never be matched to the same partner and
  simultaneous Start/Next clicks cannot create duplicate rooms. Rooms are
  published with a multi-path update; losers of a race clean up after themselves.
- **Lifecycle cleanup:** queue entries expire after 20 s, a vanished partner
  ends the room after ~35 s without a heartbeat, and ended rooms (with their
  messages and dedupe records) are wiped once both users leave or after a
  5-minute grace period. After Next, the server only ever serves the room it
  currently has for you — never a previous one.
- **Messaging:** cursor-based polling (`after` = last message id), client-side
  de-duplication, server-side idempotency keys per message (`cid`) so retried
  sends are acknowledged but not duplicated, adaptive poll backoff, drafts are
  restored if a send fails.
- **Rate limits (stored in Firebase, so they hold across instances):** sends,
  joins per IP/device, uploads, reports, admin login lockout.
- **Reports & retention:** report evidence (last 40 messages) is kept for
  review for up to 90 days (`REPORT_RETENTION_DAYS` in config), then dropped
  automatically in small batches. One open report per reporter per room.
  Admins can resolve/dismiss/reopen, ban by device and/or IP (temporary or
  permanent), delete a report and its evidence, and toggle maintenance,
  image sharing, announcements and the external fallback. Ban changes take
  effect on other serverless instances within ~10 s (short read cache).
- **Images:** client shrinks to ≤1280 px JPEG; the server additionally checks
  the data-URL type against the actual file signature (magic bytes), enforces
  a 3 MB decoded limit, rate-limits, and only accepts ImgBB `i.ibb.co` URLs.
- **Bot check (optional):** Cloudflare Turnstile is wired up but disabled
  until you create a widget and paste its site key + secret into
  `api/_lib/config.js` (`TURNSTILE_SITEKEY` / `TURNSTILE_SECRET`). When a
  secret is configured, joins without a valid token are rejected.

## External community fallback ("always someone to talk to")
Goal: when no WhoNext user is available, pair the visitor with a willing
participant of another public chat network, in the same UI.

What was investigated (December 2026):
- **Matrix (matrix.org):** guest registration was retired in January 2025 and
  signup goes through account registration (MAS) — not usable anonymously.
- **XMPP BOSH (e.g. jabber.de):** the BOSH endpoint works from browsers
  (CORS `*`), but in-band registration is invitation/captcha-only
  ("Public registration with captcha"), so an automated anonymous bridge
  cannot create accounts there.
- **IRC via public WebSocket gateways (KiwiIRC, Libera webchat):** reachable,
  but gateways only allowlist their own webchat origins by design; a foreign
  origin is rejected.

What is implemented: a browser-side IRC bridge (`public/assets/ircbridge.js`)
that uses a WebSocket IRC gateway. It joins a configured public channel, sees
who is present, privately messages one member with an explanation, and only
treats that member as the chat partner if they reply (opt-in). The socket
lives in the browser tab, so it works with Vercel static hosting and needs no
server-side persistence. It stays **off** until configured:

1. Run a KiwiIRC `webircgateway` (one small binary) upstream to your chosen
   IRC network, and allowlist your WhoNext origin, e.g.
   `[allowed_origins] https://your-domain.vercel.app = *` — or use any gateway
   that already allowlists your domain. See the KiwiIRC webircgateway docs.
2. In `api/_lib/config.js` set `EXT.IRC_WS_URL` (e.g.
   `wss://irc.example.org/webirc/websocket/`) and `EXT.IRC_CHANNEL`.
3. In the admin dashboard (Site settings) enable
   "External community fallback", or set `EXT.ENABLED_DEFAULT: true`.

After `EXT.WAIT_MS` (default 12 s) without a WhoNext match, the visitor is
offered a community guest; a real WhoNext match arriving meanwhile takes
over. Images are unavailable in bridge chats; reports from bridge chats are
stored as external reports with their evidence for admin review (device/IP
bans still apply to the WhoNext side; the external nick is recorded).
Until step 1–3 are done, the feature is dormant and matching behaves exactly
as before.

## Notes
- Keep the repository private: the admin password, token secret and ImgBB key
  are hardcoded as requested.
- Device bans stop casual evasion only; a user who clears browser data gets a
  new device ID (IP bans still apply).
- Chats are deleted when both users leave. Reported chats keep the last 40
  messages in the report for review (max 90 days).
- Firebase rules: with `FIREBASE_SECRET` set the REST calls are fully
  authorized. Without a secret your database rules must explicitly allow the
  paths the API uses (`u/`, `q/`, `r/`, `m/`, `c/`, `rep/`, `ban/`, `cfg/`,
  `rl/`, `lg/`, `repby/`) — a locked-down "secret only" setup is recommended.
