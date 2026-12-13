# StreamVault Custom Torrent Bridge (HTTP Streaming + Auto Telegram Vault)

Self-hosted BitTorrent-to-HTTP `206 Partial Content` streaming engine + **Automatic Telegram Vault Archival Bridge** with no 2 GB file limit. Works seamlessly across Browser Player, VLC (Mobile, PC, Android TV), and Direct Download.

- **Instant Stream:** Starts streaming immediately over HTTP `206 Range` (even 5 GB–20 GB movies).
- **Telegram Vault Auto-Archive Bridge:** When a torrent finishes downloading (`<= 1.95 GB`, configurable via `MAX_TELEGRAM_GB`), the bridge automatically uploads it straight to your **Telegram Vault** channel and calls `/api/torrent-engine/archived` so StreamVault streams permanently from Telegram thereafter.
- **1-Click Credential Sync:** When you connect your Engine URL inside **StreamVault Admin Console**, your linked Telegram credentials sync automatically to the bridge over HTTPS.

## Free Option A — Run on Your Own Windows / Linux PC ($0 Forever)
1. Install dependencies & start the engine:
   ```bash
   cd torrent-engine
   npm install
   npm start
   ```
2. Expose it over HTTPS using free Cloudflare Quick Tunnel (no account required):
   ```bash
   npx cloudflared tunnel --url http://localhost:8787
   ```
3. Copy the `https://....trycloudflare.com` URL and paste it in **Admin Console → Custom Torrent Engine** (or set `TORRENT_ENGINE_URL` in Vercel).

## Free Option B — 24/7 Cloud Hosting ($0/mo Oracle Cloud Always-Free ARM VM)
Deploy with Docker on an **Oracle Cloud Always-Free ARM VM** (4 OCPU, 24 GB RAM, 200 GB disk) or any low-cost VPS:
```bash
docker build -t streamvault-torrent-engine .
docker run -d --restart=always -p 8787:8787 \
  -e TORRENT_ENGINE_SECRET="your-random-secret" \
  -e MAX_CACHE_GB="25" \
  --name sv-torrent streamvault-torrent-engine
```
Put HTTPS in front (Cloudflare Tunnel or Caddy/Nginx reverse proxy) and set `TORRENT_ENGINE_URL` + `TORRENT_ENGINE_SECRET` in Vercel or Admin Console.

## Free Option C — 100% Serverless Telegram Vault (Zero VM / Zero PC Needed)
If you do not want to run any server or PC:
1. Send or forward any movie/episode file (up to 2 GB; 4 GB with Telegram Premium) into your connected **StreamVault Private Storage** Telegram channel (or convert torrents using a Telegram Leech Bot and forward to the channel).
2. In **My Storage** or **Admin Console**, click **Pick from Telegram Vault** — StreamVault streams it directly from Telegram with HTTP `206 Range` seeking in Browser, VLC (Mobile/PC/TV), and Direct Download.
