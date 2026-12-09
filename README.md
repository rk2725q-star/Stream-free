# StreamVault

StreamVault is a full-stack cinema and series streaming web application built with React, TypeScript, Tailwind CSS, Express, `hls.js`, and **100% Serverless Direct Telegram Storage (`gramjs`)** designed to deploy cleanly on **Vercel** with zero external database or Railway server needed.

## Features
- **Cinema Home Experience**: Auto-rotating featured hero banner, horizontal scrollable rows (`Continue Watching`, `Latest Uploads`, `Top 10 Today`, `Weekly Top 10`, `IMDb Top Rated`, `By Year`, `By Genre`), and Netflix-style ranked overlays.
- **Adaptive URL Streaming**: Supports `.m3u8` HLS streams via `hls.js`, `.mp4` streams, embeds, `localStorage` + account watch history sync, and VLC deep-link playback.
- **Direct Telegram Storage (Zero Railway)**: Catalog metadata, user profiles/watchlists/history, and uploaded thumbnails are stored directly in your Telegram Saved Messages or Private Channel using `gramjs` inside Vercel Serverless Functions (`api/index.ts`).
- **Admin Console (`/admin-secret` -> `/admin/dashboard`)**: Rate-limited server-side passcode authentication (`ADMIN_SECRET` via `scrypt`), Telegram account linking, channel selector, thumbnail upload to Telegram, and URL-based movie & multi-season series publishing.

## Vercel Environment Variables
Add these in **Vercel → Project Settings → Environment Variables** (never commit them to git):
- `TELEGRAM_API_ID`
- `TELEGRAM_API_HASH`
- `TELEGRAM_SESSION_STRING` (generated via Admin Dashboard Phone OTP login or any Telethon/GramJS `StringSession`)
- `STORAGE_CHANNEL_ID` (optional — leave unset or `auto` to auto-create and reuse a private `StreamVault Private Storage` channel, or set a specific `-100xxxxxxxxxx` channel ID / `me`)
- `ADMIN_SECRET` (your Admin console password, min 8 chars)
- `SESSION_SECRET` (random 32+ char signing secret)

## Local Development
```bash
npm install --legacy-peer-deps
npm run dev
```
