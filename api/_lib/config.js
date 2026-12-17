// Central configuration. Hardcoded by design (no .env files in this project).
// This file only runs on the server (Vercel Functions) and is never sent to browsers.
// Keep the repository PRIVATE because secrets live here.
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
  // Leave FIREBASE_DB_URL empty to use in-memory storage (local testing only).
  FIREBASE_DB_URL: '',
  FIREBASE_SECRET: ''
};
