# StreamVault

StreamVault is a full-stack cinema and series streaming web application built with React, TypeScript, Tailwind CSS, Express, `hls.js`, and a Telegram-powered storage backend.

## Features
- **Cinema Home Experience**: Auto-rotating featured hero banner, horizontal scrollable rows (`Continue Watching`, `Latest Uploads`, `Top 10 Today`, `Weekly Top 10`, `IMDb Top Rated`, `By Year`, `By Genre`), and Netflix-style ranked overlays.
- **Adaptive Streaming Player**: Supports `.m3u8` HLS streams via `hls.js`, direct Telegram media streams (`/api/tg/stream/:id` with HTTP `Range` seeking), `localStorage` + account watch history sync, and VLC deep-link playback.
- **User Accounts & Watchlist**: Email/Password accounts with per-user saved watchlists and playback progress synced through the Telegram backend.
- **Admin Console (`/admin-secret` -> `/admin/dashboard`)**: Rate-limited server-side passcode authentication (`ADMIN_SECRET` via `scrypt`), Telegram account/channel linking, direct chunked video & thumbnail uploads to Telegram, featured toggles, and live SSE catalog broadcasts.

## Environment Variables
Copy `.env.example` to `.env` if running locally and configure:
- `ADMIN_SECRET`: Server-side admin passcode for `/admin-secret`. If unset on first run, `/admin-secret` presents a one-time setup form.
- `TELEGRAM_BACKEND_URL`: URL of the Python FastAPI + Telethon backend (`http://127.0.0.1:8000` by default).
- `TELEGRAM_SERVICE_KEY`: Optional shared secret (`X-Service-Key`) matching the Python backend.

## Setup & Run
1. Install dependencies:
   ```bash
   npm install --legacy-peer-deps
   ```
2. Start the development server (Express + Vite on port `3000`):
   ```bash
   npm run dev
   ```
3. Build for production:
   ```bash
   npm run build
   ```
