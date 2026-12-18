// Central configuration. Hardcoded by design (no .env files in this project).
// This file only runs on the server (Vercel Functions) and is never sent to browsers.
// Keep the repository PRIVATE because secrets live here.
// NOTE: the values below are intentionally kept exactly as the owner requested.
// Do not move them to environment variables. The FIREBASE object below is the
// SINGLE SOURCE OF TRUTH for Firebase in this repo (owner-provided web config,
// verbatim) — no other database URL exists anywhere in the codebase. Ably's
// rest.ably.io endpoints are the only exception (realtime transport only).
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

  // For Firebase JS SDK v7.20.0 and later, measurementId is optional
  // Firebase Realtime Database — coordination/persistence layer (online
  // presence, matchmaking queue/rooms, bans, reports, settings), under the
  // `whonext` namespace so it never collides with the owner's other apps on
  // this project. Hardcoded by owner decision. Access is via REST from the
  // server only; the console rules must allow read/write on the whonext
  // subtree (or set FIREBASE_SECRET to a database secret). If databaseURL is
  // emptied, the server falls back to in-memory storage for LOCAL DEV ONLY —
  // production deployments always carry the URL above.
  FIREBASE: {
    apiKey: 'AIzaSyAReYSB7h9BnzDft55nBJRHUfomlnD-V-A',
    authDomain: 'lumora-ltd.firebaseapp.com',
    databaseURL: 'https://lumora-ltd-default-rtdb.firebaseio.com',
    projectId: 'lumora-ltd',
    storageBucket: 'lumora-ltd.firebasestorage.app',
    messagingSenderId: '802192997514',
    appId: '1:802192997514:web:0afdddb171e4fdbbcc4173',
    measurementId: 'G-QPJ1SPHKDB'
  },
  FIREBASE_NS: 'whonext',
  FIREBASE_SECRET: '', // optional legacy database secret (Project settings > Service accounts > Database secrets)

  // Ably realtime (room channels for messages).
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

  // Hardcoded operational limits (not secrets). NOTE: bans/reports/settings/
  // presence/matchmaking persist in Firebase (above); only these short-window
  // rate-limit counters are kept in a per-instance temporary datastore.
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
