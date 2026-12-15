import express, { type Request, type Response } from 'express';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { createStreamVaultApp } from './serverApp.js';

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

async function startServer(): Promise<void> {
  const app = await createStreamVaultApp();

  app.get('/f/:code', (req: Request, res: Response, next) => {
    const ua = String(req.headers['user-agent'] || '');
    const accept = String(req.headers.accept || '');
    const isMediaClient =
      /VLC|LibVLC|Lavf|ffmpeg|ExoPlayer|mpv|Kodi|MXPlayer|Dalvik|GStreamer|NSPlayer/i.test(ua) ||
      (!accept.includes('text/html') && !accept.includes('*/*'));
    if (isMediaClient && req.params.code) {
      res.redirect(302, `/api/files/stream/${encodeURIComponent(req.params.code)}`);
      return;
    }
    next();
  });

  if (!IS_PROD) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`StreamVault server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start StreamVault server:', err);
  process.exit(1);
});
