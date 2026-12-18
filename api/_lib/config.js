// Central configuration. Hardcoded by design (no .env files in this project).
// This file only runs on the server (Vercel Functions) and is never sent to browsers.
// Keep the repository PRIVATE because secrets live here.
// NOTE: the values below are intentionally kept exactly as the owner requested.
// Do not move them to environment variables.
module.exports = {
  ADMIN_USER: 'chitron',
  ADMIN_PASS: '2448766',
  TOKEN_SECRET: 'wn-7f3a9c2e51b84d06a1e9c37d5b20f48e-chitron-admin',
  SESSION_HOURS: 12,

  // ImgBB image hosting (chat images are uploaded server-side, never from the browser)
  IMGBB_KEY: '74c731b16019f9f3bb556165d892f269',

  // Persistent storage: Firebase Realtime Database REST endpoint (free Spark plan).
  // Paste your database URL, e.g. 'https://whonext-xxxxx-default-rtdb.firebaseio.com'
  // Optional FIREBASE_SECRET = legacy database secret (Project settings > Service accounts > Database secrets).
  // REQUIRED in production: on Vercel the app now fails loudly (503) instead of silently
  // using per-instance in-memory storage, which cannot work across serverless instances.
  // In-memory storage is only used for local development/tests (not on Vercel production).
  FIREBASE_DB_URL: '',
  FIREBASE_SECRET: '',

  // Cloudflare Turnstile (optional bot protection). Leave BOTH empty to disable.
  // To enable: create a widget at dash.cloudflare.com > Turnstile, then paste the
  // site key here (served to browsers) and the secret key here (server-only).
  TURNSTILE_SITEKEY: '',
  TURNSTILE_SECRET: '',

  // External community fallback ("always someone to talk to").
  // If no WhoNext user matches within WAIT_MS, the browser may connect (via a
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

  // Hardcoded operational limits (not secrets).
  LIMITS: {
    QUEUE_TTL_MS: 20000, // queue entry considered fresh
    USER_STALE_MS: 35000, // partner heartbeat older than this = left
    ROOM_END_GRACE_MS: 300000, // ended rooms kept this long, then wiped
    REPORT_RETENTION_DAYS: 90, // report evidence retention
    SEND_PER_10S: 20, // per user
    JOIN_PER_MIN_IP: 30,
    JOIN_PER_MIN_DEV: 12,
    UPLOAD_PER_MIN: 6, // per user
    REPORT_PER_HOUR_DEV: 6,
    IMAGE_MAX_BYTES: 3000000 // decoded, after client-side shrink
  }
};
