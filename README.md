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

## Architecture (Firebase coordination + Ably transport)
Two layers, each doing what it is good at:

- **Firebase Realtime Database** (hardcoded config in `api/_lib/config.js`,
  everything under the `whonext` namespace) is the coordination/persistence
  layer: online presence + count, the matchmaking queue and room records,
  bans, reports, settings (announcement/maintenance/images/external toggle),
  and admin login lockout. Matching is server-authoritative with an
  ETag compare-and-swap queue claim, so two people can never be matched to
  the same partner; the previous partner is avoided while others are online.
- **Ably** is the realtime transport: once paired, both browsers join a
  `wn-room-<id>` channel and messages flow there directly (ordered delivery,
  history catch-up). Serverless functions only sign Ably tokens
  (primary key, then fallback) and proxy image uploads to ImgBB.
  NOTE: this Ably account uses MAU pricing, which rejects SDK v2 — the
  browser loads `@ably/pubsub-device` v3 (`createClient`). This Ably version
  also does not match `wn-*` capability patterns, so user tokens use `"*"`.

Short-window rate-limit counters are the only ephemeral in-process state.

### Firebase rules (required)
Server REST access needs read/write on the `whonext` subtree. A ready-to-paste
document is in **`firebase.rules.json`** (repo root). In the Firebase console →
Realtime Database → Rules:

- **Merge, don't blindly replace:** add the `"whonext": { ".read": true, ".write": true }`
  branch inside the top-level `"rules"` object, keeping any existing Lumora
  paths/rules intact. The file's root `".read": false, ".write": false` is the
  safe default only if your current rules are already the locked template.
- Then click **Publish**. Verify in the Data tab that the selected instance is
  `lumora-ltd-default-rtdb.firebaseio.com` (the databaseURL in config).

Tradeoff: open subtree rules mean anyone who knows the database URL can
read/write under `/whonext` (including report evidence). For a locked-down
setup instead, keep rules fully closed and set `FIREBASE_SECRET` in
`api/_lib/config.js` to a legacy database secret (secret access bypasses rules).

(Or set `FIREBASE_SECRET` in `api/_lib/config.js` to a legacy database
secret.) Until rules allow it, the deployed API returns errors on
config/match/admin routes — the static pages still load.

If `databaseURL` is emptied, the server falls back to in-memory storage for
**local development/tests only**. Production config always carries the URL.

## Deploy (Vercel)
1. Set the Firebase rules above (or the database secret).
2. Push to a **private** GitHub repo **or** deploy the folder directly with the CLI.
3. From a copy of this folder (without `.git`/`.vercel`):
   `vercel deploy --prod --yes` — the folder name becomes the project name
   (folder `whonextchat-test` → `https://whonextchat-test.vercel.app`).

**Deployment status:** `whonextchat-test` is the live production project
(previously deployed; redeploy after Firebase rules are set). The older
`whonextchat.vercel.app` still runs pre-Ably code and is not Git-connected.

## Local development & tests
- `npm test` — 13 tests (handler integration over local HTTP in Firebase
  in-memory local mode, matchmaking pair/cleanup/online count, a live-RTDB
  probe that skips if rules are closed, token signing for both Ably keys,
  keyboard flows against a fake Ably, IRC bridge protocol). Live two-client
  Ably pairing/chat was verified separately: pairing ~2s, delivery ~95ms
  median, leave detection ~160ms.
- Or run `vercel dev` (local emulator).

## Where things are
- Admin login: `/admin/login`, dashboard: `/admin`. Credentials are in
  `api/_lib/config.js` as the base64 blob `ADMIN_CREDS_B64`
  (`admin_user=...&admin_pass=...`, decoded at runtime). Login lockout is
  stored in Firebase; sessions are signed tokens (12 h).
- Firebase config, Ably keys, ImgBB key, token secret: `api/_lib/config.js`
  (server-only; browsers never receive Firebase or Ably secrets).
- Online count: served from Firebase presence (`/api/config` → `online`,
  heartbeats while searching/chatting) and shown on the home page and the
  searching screen. Admin stats use the same count.
- Ban checks run on token/config/match requests by device ID (browser
  localStorage + cookie) and IP. Bans persist in Firebase.
- Logo / favicon: `public/logo.svg`, `public/favicon.svg`
- Developer info: `public/about.html`, `public/terms.html`, photo `public/assets/chitron.jpg`

## Keyboard shortcuts (no mouse needed)
- `Space` / `Enter` (while not typing) — jump to the message box and start writing.
- `Esc` **twice within 2 seconds** — find a new stranger (Next). One press only
  arms it ("Esc again…" + a clickable `sure?` button next to Next in the
  composer); if 2 seconds pass, it cancels.
- `N` twice — same as Esc twice.
- Stranger has left: a single `Esc` / `Space` / `Enter` starts a new search.
- While searching: `Esc` cancels back to the start screen.
- `R` — report dialog. `?` — shortcuts help. `Enter` while typing sends.
- Desktop layout: brand centered in the header, status + Report at the right,
  Next/`sure?` in the composer before the image icon.

## Reliability & safety behaviour
- **Matching:** atomic queue claim in Firebase; queue entries heartbeat while
  searching and expire stale; previous partner avoided while others are
  online. After Next, the client only ever uses the room Firebase currently
  has for it — never a previous one.
- **Messaging:** Ably room channels (ordered), client message ids (`cid`)
  de-duplicated (own echo/history overlap renders once), local transcript
  kept for report evidence.
- **Lifecycle:** partner contact loss is detected via Ably room presence in
  ~160ms, and via Firebase user records on the next match poll.
- **Rate limits:** token requests, match joins, uploads, reports and admin
  login lockout (counters are short-window and per-instance by design).
- **Reports:** stored in Firebase with the last 40 messages of evidence;
  set-by-id de-duplicates retried submits. Admins can resolve/dismiss/
  reopen, ban by device and/or IP (temporary or permanent), delete a report,
  and toggle maintenance, images, announcement and the external fallback —
  all persisted in Firebase (survives cold starts, consistent across instances).
- **Images:** client shrinks to ≤1280px JPEG; server checks type vs magic
  bytes, 3MB decoded limit, rate limit, ImgBB-hosted URLs only.
- **Bot check (optional):** Cloudflare Turnstile gates match-join when
  `TURNSTILE_SITEKEY`/`TURNSTILE_SECRET` are set in config.

## External community fallback ("always someone to talk to")
If no WhoNext user pairs within `EXT.WAIT_MS` (default 12s), the browser may
connect via a WebSocket IRC gateway (`public/assets/ircbridge.js`), privately
message a present channel member, and treat them as the partner only if they
reply. Investigated and rejected: Matrix guest registration (retired Jan
2025), XMPP BOSH registration (captcha/invite-only on public servers), and
public Kiwi/Libera gateways (origin allowlists only their own domains —
run your own `webircgateway` and allowlist your domain, then set
`EXT.IRC_WS_URL`/`EXT.IRC_CHANNEL` in config and enable it in the dashboard).
Images are unavailable in bridge chats; bridge reports go to Firebase too.

## Notes
- Keep the repository private: admin credentials, Firebase/Ably keys, token
  secret and the ImgBB key are hardcoded as requested.
- Device bans stop casual evasion only (IP bans still apply).
- Chats themselves are not stored in Firebase — only room metadata,
  presence timestamps, and report evidence (last 40 messages).
