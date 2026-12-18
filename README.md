# WhoNext Chat

Anonymous random stranger chat. Plain HTML/CSS/JS front end + Vercel serverless
functions (`api/`). No build step, **no `.env` files** — all configuration
(including secrets) is hardcoded in `api/_lib/config.js` by owner decision, so
**keep this repository private**.

## Flow
Visit site → Start chatting → wait for a match → chat (text + images) → Next.
If no WhoNext user pairs within a configurable wait, an optional
external-community fallback can connect you with a volunteer from a public
chat network (see below). The user journey does not change.

## Architecture (Ably realtime + temporary serverless datastore)
There is **no persistent database** (owner decision). Realtime transport runs
directly between browsers and Ably; the serverless functions only sign Ably
tokens, proxy image uploads to ImgBB, and serve config/admin from a
**temporary per-instance in-memory datastore**. Temp data (bans, reports,
settings, rate-limit counters) may be lost on cold starts and can differ
between concurrent serverless instances. Reports are additionally published
to the Ably `wn-admin` channel so the dashboard can recover recent ones from
Ably history (retention is limited by your Ably plan).

- **Matching:** browsers join the `wn-lobby` Ably presence channel. Pairing is
  deterministic over the presence member list (sorted ids, consecutive pairs,
  lower id initiates — `public/assets/pairing.js`); the initiator creates a
  `wn-room-<id>` channel and offers it; the partner accepts by joining.
  Presence signals leaving instantly. No server match state exists.
  Robustness details (from two-client live testing): offers are recovered
  from lobby history if the target's subscription attached late; pairing is
  re-checked every 2 s while searching; offer cooldowns expire with a
  scheduled retry; the previous partner is avoided while others are online
  (Next means someone new), with a short 4 s offer timeout so a dead/ghost
  presence costs at most one quick cycle. Measured: pairing ~2 s,
  message delivery ~95 ms median, leave detection ~160 ms.
- **Messaging:** room channels on Ably (ordered delivery, history catch-up on
  join). Every message carries a client id (`cid`); the client renders its own
  message once and ignores the Ably echo by cid, so retries/echoes never
  duplicate. The client keeps a local transcript for report evidence.
- **Tokens:** `POST /api/ably-token` signs an Ably token request server-side
  (primary key, automatic fallback key if the browser reports auth failure).
  Ably keys never reach browsers. NOTE: this Ably version does not match
  `wn-*` capability patterns for publish, so user tokens use channel `"*"`
  with subscribe/publish/presence/history; server-side publishes use explicit
  channel capabilities with an identified client.
- **Routing:** exact-path function files (`api/config.js`, `api/chat/upload.js`,
  `api/admin/login.js`, …) delegate to one shared handler (`api/_lib/handler.js`).
  A single catch-all `api/[...path].js` was tested on Vercel and only matched
  single-segment paths (`/api/admin/login` 404'd at the edge), hence per-route files.

## Deploy (Vercel)
1. Push to a **private** GitHub repo **or** deploy the folder directly with the CLI.
2. No Firebase/database setup is needed anymore. Ably keys are hardcoded in
   `api/_lib/config.js` (`ABLY_KEY`, `ABLY_KEY_FALLBACK`); admin credentials are
   hardcoded there too, stored only as a base64 `name=value` blob
   (`ADMIN_CREDS_B64`) and decoded in server memory at load.
3. From a copy of this folder (without `.git`/`.vercel`):
   `vercel deploy --prod --yes` — the folder name becomes the project name
   (folder `whonextchat-test` → `https://whonextchat-test.vercel.app`).

**Deployment status:** the `whonextchat-test` project is live on Vercel
(production). The older `whonextchat.vercel.app` still runs the pre-Ably code
and is **not** connected to the GitHub repo — use `whonextchat-test` going forward.

## Local development & tests
- `npm test` — 12 tests (handler integration over local HTTP with Ably
  publish/history disabled, token-signature verification against both keys,
  pairing unit tests, IRC bridge protocol, keyboard flows against a fake
  Ably). Live Ably exchange was verified separately against the real keys and
  against the deployed token endpoint. The image happy-path calls the real
  ImgBB API and is not exercised by automated tests.

## Where things are
- Admin login: `/admin/login`, dashboard: `/admin`. Credentials are in
  `api/_lib/config.js` as the base64 blob `ADMIN_CREDS_B64`
  (`admin_user=...&admin_pass=...`, decoded at runtime). Login is
  rate-limited/locked per IP in the temp datastore; sessions are signed
  tokens (12 h).
- Ably keys, ImgBB key, token secret: `api/_lib/config.js` (server-only).
  Images are uploaded server-side only; clients then publish the ImgBB URL
  to the room channel.
- Ban checks run on token/config requests by device ID (browser
  localStorage + cookie) and IP. Bans live in the temp datastore (per
  instance) and are also broadcast to the `wn-bans` Ably channel as a record.
- Logo / favicon: `public/logo.svg`, `public/favicon.svg`
- Developer info: `public/about.html`, `public/terms.html`, photo `public/assets/chitron.jpg`

## Keyboard shortcuts (no mouse needed)
- `Space` / `Enter` (while not typing) — jump to the message box and start writing.
- `Esc` **twice within 2 seconds** — find a new stranger (Next). One press only
  arms it ("Esc again to find a new stranger" in the status pill, plus a
  clickable `sure?` button next to Next in the composer); if 2 seconds pass,
  it cancels.
  Pressing `Esc` while typing first leaves the text box.
- `N` twice — same as Esc twice.
- Stranger has left: a single `Esc` / `Space` / `Enter` starts a new search.
- While searching: `Esc` cancels back to the start screen.
- `R` — report dialog. `?` — shortcuts help. `Enter` while typing sends.

## Reliability & safety behaviour
- **Lifecycle:** pairing uses presence, so a closed tab frees the partner
  immediately; offers time out after 8 s and re-pair. After Next, the client
  only ever renders the room Ably currently has for it — never a previous one.
- **Rate limits (temp datastore):** token requests per IP/uid, uploads,
  reports, admin login lockout. Counters are per-instance by design (see above).
- **Reports & retention:** the client's local transcript (last 40 messages)
  is sent with the report; reports are kept in the temp datastore and in
  Ably `wn-admin` history (plan-limited retention). One report id per submit
  (client-generated) is de-duplicated server-side. Admins can
  resolve/dismiss/reopen, ban by device and/or IP (temporary or permanent),
  delete a report, and toggle maintenance, image sharing, announcements and
  the external fallback. Ban changes apply instantly on the instance that
  set them and are published to `wn-bans` as a record.
- **Images:** client shrinks to ≤1280 px JPEG; the server additionally checks
  data-URL type vs file signature (magic bytes), enforces a 3 MB decoded
  limit, rate-limits, and only accepts ImgBB `i.ibb.co` URLs.
- **Bot check (optional):** Cloudflare Turnstile is wired into token issuance
  but disabled until you create a widget and paste its site key + secret into
  `api/_lib/config.js` (`TURNSTILE_SITEKEY` / `TURNSTILE_SECRET`).

## External community fallback ("always someone to talk to")
Goal: when no WhoNext user is available, pair the visitor with a willing
participant of another public chat network, in the same UI.

What was investigated (December 2026):
- **Matrix (matrix.org):** guest registration retired Jan 2025 — not usable anonymously.
- **XMPP BOSH (e.g. jabber.de):** endpoint works from browsers (CORS `*`), but
  registration is invitation/captcha-only — no automated anonymous accounts.
- **IRC via public WebSocket gateways (KiwiIRC, Libera webchat):** gateways
  only allowlist their own webchat origins by design.

What is implemented: a browser-side IRC bridge (`public/assets/ircbridge.js`)
over a WebSocket IRC gateway. It joins a configured public channel, privately
messages a present member, and only treats that member as the partner if they
reply (opt-in). It stays **off** until configured:

1. Run a KiwiIRC `webircgateway` upstream to your chosen IRC network and
   allowlist your WhoNext origin — or use any gateway that allows your domain.
2. In `api/_lib/config.js` set `EXT.IRC_WS_URL` and `EXT.IRC_CHANNEL`.
3. Enable "External community fallback" in the admin dashboard or set
   `EXT.ENABLED_DEFAULT: true`. After `EXT.WAIT_MS` (default 12 s) without a
   pair, a community guest is tried; a real WhoNext pair arriving meanwhile
   takes over. Images are unavailable in bridge chats.

## Notes
- Keep the repository private: admin credentials, Ably keys, token secret and
  the ImgBB key are hardcoded as requested. The admin credentials appear in
  source only as the base64 blob `ADMIN_CREDS_B64`.
- Device bans stop casual evasion only; a user who clears browser data gets a
  new device ID (IP bans still apply). Temp-datastore bans do not survive
  cold starts — re-apply after a cold start if needed.
- Chats are not stored server-side at all; only report evidence (last 40
  messages, from the reporter's client transcript) is retained, subject to
  the temp datastore / Ably history retention above.
