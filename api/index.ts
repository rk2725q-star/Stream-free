import type { Express, Request, Response } from 'express';
import { createStreamVaultApp } from '../serverApp.js';

let appPromise: Promise<Express> | null = null;

function getApp(): Promise<Express> {
  if (!appPromise) {
    appPromise = createStreamVaultApp();
  }
  return appPromise;
}

export default async function handler(req: Request, res: Response): Promise<void> {
  const app = await getApp();
  app(req, res);
}
