// Central configuration. Hardcoded by design (no .env files in this project).
// This file only runs on the server (Vercel Functions) and is never sent to browsers.
// Keep the repository PRIVATE because secrets live here.
// NOTE: the values below are intentionally kept exactly as the owner requested.
// Do not move them to environment variables. (The Ably keys are the exception the
// owner added later: Firebase was removed and Ably is now the realtime layer.)
const crypto = require('crypto');
// Admin credentials: hardcoded, but stored ONLY as a fully base64-encoded
// "name=value&name=value" string (admin_user=...&admin_pass=...). The plaintext
// username/password never appear in source; they are decoded into server
// memory at load time below.
const ADMIN_CREDS_B64 = 'YWRtaW5fdXNlcj1jaGl0cm9uJmFkbWluX3Bhc3M9MjQ0ODc2Ng==';
const _creds = {};
Buffer.from(ADMIN_CREDS_B64, 'base64').toString('utf8').split('&').forEach(p => {
  const i = p.indexOf('=');
  if (i > 0) _creds[p.slice(0, i)] = p.slice(i + 1);
});
module.exports = {
  ADMIN_CREDS_B64,
  ADMIN_USER: _creds.admin_user,
  ADMIN_PASS: _creds.admin_pass,
  TOKEN_SECRET: 'wn-7f3a9c2e51b84d06a1e9c37d5b20f48e-chitron-admin',
  SESSION_HOURS: 12,

  // ImgBB image hosting (chat images are uploaded server-side, never from the browser)
  IMGBB_KEY: '74c731b16019f9f3bb556165d892f269',

  // Ably realtime (matching presence, room channels, admin/ban broadcasts).
  // Format: "appId.keyId:keySecret". The FALLBACK key is used automatically if
  // signing/exchange with the primary key fails. Keys never leave the server:
  // browsers receive short-lived signed token requests only.
  ABLY_KEY: 'mR-CMg.f9HoiA:Ks-J6xMuXbkVb6_HEUhk3dWhTgljYbCCLXJAMg6vpdo',
  ABLY_KEY_FALLBACK: 'mR-CMg.dpq4_w:pErYpwGUaWqLCvs--S81j3KGDQla_uVNIIyJK_kAJuc',

  // Cloudflare Turnstile (optional bot protection). Leave BOTH empty to disable.
  // To enable: create a widget at dash.cloudflare.com > Turnstile, then paste the
  // site key here (served to browsers) and the secret key here (server-only).
  TURNSTILE_SITEKEY: '',
  TURNSTILE_SECRET: '',

  // External community fallback ("always someone to talk to").
  // If no WhoNext user pairs within WAIT_MS, the browser may connect (via a
  // WebSocket IRC gateway) to IRC_CHANNEL and privately message a volunteer
  // member of that public channel who replies. The connection lives in the
  // browser tab, so it works with Vercel static hosting, but the gateway must
  // allowlist this site's origin. Public gateways (KiwiIRC, Libera webchat)
  // only allowlist their own domains, so point IRC_WS_URL at a gateway you
  // control (see README) or one that allows your origin. Leave empty = the
  // bridge can never connect. Admins can also toggle it from the dashboard
  // (cfg.ext), which overrides ENABLED_DEFAULT.
  EXT: {
    ENABLED_DEFAULT: false,
    IRC_WS_URL: '', // e.g. 'wss://irc.example.org/webirc/websocket/'
    IRC_CHANNEL: '#libera-chat',
    WAIT_MS: 12000
  },

  // Hardcoded operational limits (not secrets). NOTE: counters/bans/reports are
  // kept in a per-instance TEMPORARY datastore (see api/[...path].js) by owner
  // decision — there is intentionally no persistent database anymore.
  LIMITS: {
    TOKEN_PER_MIN_IP: 60,
    TOKEN_PER_MIN_UID: 30,
    UPLOAD_PER_MIN: 6, // per user
    REPORT_PER_HOUR_DEV: 6,
    IMAGE_MAX_BYTES: 3000000 // decoded, after client-side shrink
  },

  // Used by the token signer; not a secret.
  _randomNonce: () => crypto.randomBytes(16).toString('hex')
};
