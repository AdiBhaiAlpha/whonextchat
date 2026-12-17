# WhoNext Chat

Anonymous random stranger chat. Plain HTML/CSS/JS front end + one Vercel serverless function (`api/[...path].js`). No build step, no `.env` files.

## Flow
Visit site -> Start chatting -> wait for match -> chat (text + images) -> Next.

## Deploy (Vercel Hobby)
1. Create a free Firebase project -> Build -> Realtime Database -> Create database (any region, locked mode is fine if you use a secret).
2. Open `api/_lib/config.js` and set:
   - `FIREBASE_DB_URL` = your database URL (e.g. `https://xxxx-default-rtdb.firebaseio.com`)
   - `FIREBASE_SECRET` = Project settings -> Service accounts -> Database secrets (keeps the DB private). Leave empty only if rules allow public read/write.
3. Push this folder to a **private** GitHub repo and import it in Vercel (Framework: Other). Deploy.

Without `FIREBASE_DB_URL` the app uses in-memory storage. That is fine for `vercel dev` / local tests but unreliable on Vercel, because serverless instances do not share memory.

## Where things are
- Admin login: `/admin/login` (credentials in `api/_lib/config.js`), dashboard: `/admin`
- ImgBB key: `api/_lib/config.js`. Images are uploaded server-side only; the key is never sent to browsers.
- Ban checks run on every chat request by device ID (stored in browser localStorage + cookie) and IP address.
- Logo / favicon: `public/logo.svg`, `public/favicon.svg`
- Developer info: `public/about.html`, `public/terms.html`, photo `public/assets/chitron.jpg`

## Notes
- Keep the repository private: the admin password, token secret and ImgBB key are hardcoded as requested.
- Device bans stop casual evasion only; a user who clears browser data gets a new device ID (IP bans still apply).
- Chats are deleted when both users leave. Reported chats keep the last 40 messages in the report for review.
