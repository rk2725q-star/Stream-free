import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import QRCode from 'qrcode';
import { Api, TelegramClient, client as tgClient, errors as tgErrors, helpers, password as tgPassword, sessions as tgSessions } from 'telegram';
import type { StringSession } from 'telegram/sessions/index.js';
import {
  decryptVaultPayload,
  encryptVaultPayload,
  obfuscateKvKey,
} from './vaultCrypto.js';

const PRIVATE_VAULT_KEYS = new Set([
  'streamvault_users',
  'streamvault_admin_config',
  'streamvault_transcoder_config',
  'streamvault_torrent_engine',
]);

function isPrivateVaultKey(key: string): boolean {
  return PRIVATE_VAULT_KEYS.has(key);
}

function normalizePhoneNumber(raw: string): string {
  const cleaned = raw.replace(/[\s\-().]+/g, '').trim();
  if (/^[6-9]\d{9}$/.test(cleaned)) {
    return `+91${cleaned}`;
  }
  const withPlus = cleaned.startsWith('+') ? cleaned : /^\d+$/.test(cleaned) ? `+${cleaned}` : cleaned;
  if (!/^\+\d{7,15}$/.test(withPlus)) {
    throw new Error('Enter a valid phone number with country code (e.g. +919876543210).');
  }
  return withPlus;
}

function describeSentCodeType(codeType: Api.auth.TypeSentCodeType | undefined): {
  viaApp: boolean;
  deliveryMethod: string;
  deliveryHint: string;
} {
  if (codeType instanceof Api.auth.SentCodeTypeApp) {
    return {
      viaApp: true,
      deliveryMethod: 'app',
      deliveryHint: 'OTP sent to your Telegram app! Check the "Telegram" official chat inside your app.',
    };
  }
  if (codeType instanceof Api.auth.SentCodeTypeSms) {
    return {
      viaApp: false,
      deliveryMethod: 'sms',
      deliveryHint: 'OTP sent via SMS to your mobile number.',
    };
  }
  if (codeType instanceof Api.auth.SentCodeTypeFragmentSms) {
    return {
      viaApp: false,
      deliveryMethod: 'fragment',
      deliveryHint: 'OTP sent via Fragment to your anonymous number.',
    };
  }
  if (codeType instanceof Api.auth.SentCodeTypeEmailCode) {
    return {
      viaApp: false,
      deliveryMethod: 'email',
      deliveryHint: 'OTP sent to your Telegram recovery email address (check your email inbox).',
    };
  }
  if (
    codeType instanceof Api.auth.SentCodeTypeCall ||
    codeType instanceof Api.auth.SentCodeTypeFlashCall ||
    codeType instanceof Api.auth.SentCodeTypeMissedCall
  ) {
    return {
      viaApp: false,
      deliveryMethod: 'call',
      deliveryHint: 'Telegram is placing a verification call to your number.',
    };
  }
  if (codeType instanceof Api.auth.SentCodeTypeSetUpEmailRequired) {
    return {
      viaApp: false,
      deliveryMethod: 'setup_email',
      deliveryHint: 'Telegram requested email setup first. Use the "QR / 1-Tap" tab to sign in instantly!',
    };
  }
  return {
    viaApp: false,
    deliveryMethod: 'unknown',
    deliveryHint: 'Verification code requested. Check your Telegram app chat & SMS, or try "Resend (SMS)" / QR Login.',
  };
}

const { CustomFile } = tgClient.uploads;
const { StringSession: StringSessionCtor } = tgSessions;

export interface TelegramAccountUser {
  id: number;
  first_name: string;
  last_name: string;
  phone: string;
  username: string;
}

export interface TelegramLinkStatus {
  apiConfigured: boolean;
  configured: boolean;
  connected: boolean;
  mode: 'bot-api' | 'mtproto' | 'unconfigured';
  sessionRevoked?: boolean;
  botConfigured?: boolean;
  target_chat: string;
  sessionPersistedInEnv: boolean;
  user: TelegramAccountUser | null;
  error?: string;
}

const SESSION_FALLBACK_FILE = process.env.VERCEL
  ? '/tmp/sv_tg_session.txt'
  : path.resolve(process.cwd(), '.tg_session');

const TARGET_FALLBACK_FILE = process.env.VERCEL
  ? '/tmp/sv_tg_target.json'
  : path.resolve(process.cwd(), '.tg_target.json');

const BOT_FALLBACK_FILE = process.env.VERCEL
  ? '/tmp/sv_tg_bot.txt'
  : path.resolve(process.cwd(), '.tg_bot');

function getApiCredentials(): { apiId: number; apiHash: string } | null {
  const rawId = Number(process.env.TELEGRAM_API_ID || '');
  const apiHash = (process.env.TELEGRAM_API_HASH || '').trim();
  if (!Number.isInteger(rawId) || rawId <= 0 || !apiHash) {
    return null;
  }
  return { apiId: rawId, apiHash };
}

function loadInitialBotToken(): string {
  const envToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (envToken) return envToken;
  try {
    if (fs.existsSync(BOT_FALLBACK_FILE)) {
      return fs.readFileSync(BOT_FALLBACK_FILE, 'utf8').trim();
    }
  } catch {
    // Ignore
  }
  return '';
}

function saveFallbackBotToken(token: string): void {
  try {
    fs.writeFileSync(BOT_FALLBACK_FILE, token.trim(), 'utf8');
  } catch {
    // Non-fatal
  }
}

function loadInitialSessionString(): string {
  const envSession = (process.env.TELEGRAM_SESSION_STRING || '').trim();
  if (envSession) return envSession;
  try {
    if (fs.existsSync(SESSION_FALLBACK_FILE)) {
      return fs.readFileSync(SESSION_FALLBACK_FILE, 'utf8').trim();
    }
  } catch {
    // Ignore read errors
  }
  return '';
}

function saveFallbackSessionString(session: string): void {
  try {
    fs.writeFileSync(SESSION_FALLBACK_FILE, session.trim(), 'utf8');
  } catch {
    // Non-fatal on read-only environments
  }
}

function readClientSessionString(client: TelegramClient): string {
  const saved = (client.session as unknown as StringSession).save();
  return typeof saved === 'string' ? saved : '';
}

function loadInitialTargetChat(): string {
  const envTarget = (process.env.STORAGE_CHANNEL_ID || '').trim();
  if (envTarget) return envTarget;
  try {
    if (fs.existsSync(TARGET_FALLBACK_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(TARGET_FALLBACK_FILE, 'utf8')) as {
        target_chat?: string;
      };
      if (parsed.target_chat?.trim()) return parsed.target_chat.trim();
    }
  } catch {
    // Ignore
  }
  return 'auto';
}

function saveFallbackTargetChat(target: string): void {
  try {
    fs.writeFileSync(TARGET_FALLBACK_FILE, JSON.stringify({ target_chat: target }), 'utf8');
  } catch {
    // Non-fatal
  }
}

const AUTO_CHANNEL_TITLE = 'StreamVault Private Storage';

class DirectTelegramStorage {
  private botToken: string = loadInitialBotToken();
  private sessionString: string = loadInitialSessionString();
  private targetChat: string = loadInitialTargetChat();
  private client: TelegramClient | null = null;
  private connectPromise: Promise<TelegramClient> | null = null;
  private autoChannelPeer: Api.TypeInputPeer | null = null;
  private autoChannelId: string | null = null;
  private autoChannelPromise: Promise<Api.TypeInputPeer> | null = null;
  private activeMtprotoOps = 0;
  private idleDisconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionRevoked = false;
  private readonly kvLocks = new Map<string, Promise<unknown>>();

  public hasApiCredentials(): boolean {
    return getApiCredentials() !== null;
  }

  public isValidBotChannelId(target = this.targetChat): boolean {
    const clean = (target || '').trim();
    return Boolean(clean && clean !== 'auto' && clean !== 'me');
  }

  public isBotModeActive(): boolean {
    return Boolean(this.botToken && this.isValidBotChannelId(this.targetChat));
  }

  public isReady(): boolean {
    return this.isBotModeActive() || Boolean(this.sessionString && this.hasApiCredentials());
  }

  public getStorageMode(): 'bot-api' | 'mtproto' | 'unconfigured' {
    if (this.isBotModeActive()) return 'bot-api';
    if (this.sessionString && this.hasApiCredentials()) return 'mtproto';
    return 'unconfigured';
  }

  public getTargetChat(): string {
    if (this.targetChat === 'auto' && this.autoChannelId) {
      return this.autoChannelId;
    }
    return this.targetChat;
  }

  public getSessionString(): string {
    return this.sessionString;
  }

  public getBridgeCredentials(): {
    apiId: number;
    apiHash: string;
    sessionString: string;
    targetChat: string;
  } | null {
    const creds = getApiCredentials();
    if (!creds || !this.sessionString) return null;
    return {
      apiId: creds.apiId,
      apiHash: creds.apiHash,
      sessionString: this.sessionString,
      targetChat: this.getTargetChat(),
    };
  }

  private async botApiRequest<T>(method: string, body?: Record<string, unknown>): Promise<T> {
    if (!this.botToken) {
      throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
    }
    const url = `https://api.telegram.org/bot${this.botToken}/${method}`;
    const res = await fetch(url, {
      method: body ? 'POST' : 'GET',
      ...(body
        ? {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }
        : {}),
      signal: AbortSignal.timeout(12000),
    });
    const json = (await res.json()) as { ok: boolean; result?: T; description?: string };
    if (!res.ok || !json.ok || json.result === undefined) {
      throw new Error(json.description || `Telegram Bot API ${method} failed (HTTP ${res.status}).`);
    }
    return json.result;
  }

  private async botMultipartRequest<T>(method: string, formData: FormData): Promise<T> {
    if (!this.botToken) {
      throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
    }
    const url = `https://api.telegram.org/bot${this.botToken}/${method}`;
    const res = await fetch(url, {
      method: 'POST',
      body: formData,
      signal: AbortSignal.timeout(18000),
    });
    const json = (await res.json()) as { ok: boolean; result?: T; description?: string };
    if (!res.ok || !json.ok || json.result === undefined) {
      throw new Error(json.description || `Telegram Bot API ${method} failed (HTTP ${res.status}).`);
    }
    return json.result;
  }

  private async botDownloadByFileId(fileId: string): Promise<{ buffer: Buffer; filePath: string }> {
    const fileInfo = await this.botApiRequest<{ file_path?: string }>('getFile', { file_id: fileId });
    if (!fileInfo.file_path) {
      throw new Error('Telegram Bot getFile did not return a file_path.');
    }
    const dlUrl = `https://api.telegram.org/file/bot${this.botToken}/${fileInfo.file_path}`;
    const res = await fetch(dlUrl, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) {
      throw new Error(`Unable to download Telegram Bot file (HTTP ${res.status}).`);
    }
    const arr = await res.arrayBuffer();
    return { buffer: Buffer.from(arr), filePath: fileInfo.file_path };
  }

  private getBotVaultBackupPath(): string {
    return path.join(os.tmpdir(), '.sv_bot_vault_backup.json');
  }

  private readBotVaultBackup(): Record<string, unknown> | null {
    try {
      const p = this.getBotVaultBackupPath();
      if (!fs.existsSync(p)) return null;
      const parsed = decryptVaultPayload<unknown>(JSON.parse(fs.readFileSync(p, 'utf8')));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore corrupt backup
    }
    return null;
  }

  private writeBotVaultBackup(vault: Record<string, unknown>): void {
    try {
      fs.writeFileSync(this.getBotVaultBackupPath(), JSON.stringify(encryptVaultPayload(vault)), 'utf8');
    } catch {
      // Non-fatal
    }
  }

  private async botLoadVault(): Promise<{
    vault: Record<string, unknown>;
    pinnedMsgId: number | null;
    pinnedCaption: string;
    pinnedForeign: boolean;
  }> {
    const chatId = this.targetChat.trim();
    const chat = await this.botApiRequest<{
      id: number;
      title?: string;
      pinned_message?: {
        message_id: number;
        caption?: string;
        document?: { file_id: string };
      };
    }>('getChat', { chat_id: chatId });

    const pinned = chat.pinned_message;
    if (!pinned?.document?.file_id) {
      const backup = this.readBotVaultBackup();
      return {
        vault: backup ?? {},
        pinnedMsgId: null,
        pinnedCaption: '',
        pinnedForeign: Boolean(pinned && backup),
      };
    }

    const caption = (pinned.caption || '').trim();
    if (caption !== 'SV_VAULT_V1' && !caption.startsWith('SV_KV:')) {
      // Another message (e.g. a movie post) was pinned by the channel owner; do NOT treat as empty vault!
      const backup = this.readBotVaultBackup();
      return {
        vault: backup ?? {},
        pinnedMsgId: pinned.message_id,
        pinnedCaption: caption,
        pinnedForeign: true,
      };
    }

    const { buffer } = await this.botDownloadByFileId(pinned.document.file_id);
    const parsedRaw = JSON.parse(buffer.toString('utf8')) as unknown;
    const parsed = decryptVaultPayload<unknown>(parsedRaw);

    if (caption === 'SV_VAULT_V1' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const vaultObj = parsed as Record<string, unknown>;
      this.writeBotVaultBackup(vaultObj);
      return {
        vault: vaultObj,
        pinnedMsgId: pinned.message_id,
        pinnedCaption: caption,
        pinnedForeign: false,
      };
    }

    if (caption.startsWith('SV_KV:')) {
      const legacyKey = caption.slice('SV_KV:'.length).trim();
      const vaultObj = legacyKey ? { [legacyKey]: parsed } : {};
      if (legacyKey) this.writeBotVaultBackup(vaultObj);
      return {
        vault: vaultObj,
        pinnedMsgId: pinned.message_id,
        pinnedCaption: caption,
        pinnedForeign: false,
      };
    }

    return { vault: {}, pinnedMsgId: pinned.message_id, pinnedCaption: caption, pinnedForeign: false };
  }

  private async botKvGet<T>(key: string): Promise<{ found: boolean; data: T | null }> {
    const { vault } = await this.botLoadVault();
    const secField = `_sec_${obfuscateKvKey(key)}`;
    if (Object.prototype.hasOwnProperty.call(vault, secField)) {
      return { found: true, data: decryptVaultPayload<T>(vault[secField]) };
    }
    if (Object.prototype.hasOwnProperty.call(vault, key)) {
      return { found: true, data: decryptVaultPayload<T>(vault[key]) };
    }
    return { found: false, data: null };
  }

  private async botKvPut(key: string, data: unknown): Promise<{ messageId: number; bytes: number }> {
    return this.runWithKeyLock('__bot_vault__', async () => {
      const { vault, pinnedMsgId, pinnedCaption, pinnedForeign } = await this.botLoadVault();
      if (pinnedForeign && Object.keys(vault).length === 0) {
        throw new Error(
          'Channel pinned message was changed to a non-vault post and no local backup exists — refusing to overwrite channel vault.',
        );
      }
      const nextVault: Record<string, unknown> = { ...vault };
      if (isPrivateVaultKey(key)) {
        const secField = `_sec_${obfuscateKvKey(key)}`;
        nextVault[secField] = encryptVaultPayload(data);
        delete nextVault[key]; // Remove legacy plaintext copy
      } else {
        nextVault[key] = data;
      }
      this.writeBotVaultBackup(nextVault);
      const jsonBuf = Buffer.from(JSON.stringify(nextVault), 'utf8');
      const formData = new FormData();
      formData.append('chat_id', this.targetChat.trim());
      formData.append('caption', 'SV_VAULT_V1');
      formData.append('disable_notification', 'true');
      formData.append(
        'document',
        new Blob([new Uint8Array(jsonBuf)], { type: 'application/json' }),
        'sv_vault.json',
      );

      const sent = await this.botMultipartRequest<{ message_id: number }>('sendDocument', formData);
      await this.botApiRequest<boolean>('pinChatMessage', {
        chat_id: this.targetChat.trim(),
        message_id: sent.message_id,
        disable_notification: true,
      });

      if (pinnedMsgId && pinnedMsgId !== sent.message_id && pinnedCaption === 'SV_VAULT_V1') {
        await this.botApiRequest<boolean>('deleteMessage', {
          chat_id: this.targetChat.trim(),
          message_id: pinnedMsgId,
        }).catch(() => undefined);
      }

      return { messageId: sent.message_id, bytes: jsonBuf.length };
    });
  }

  public async setBotConfig(botTokenRaw: string, channelIdRaw: string): Promise<TelegramLinkStatus> {
    const cleanToken = botTokenRaw.trim();
    const cleanChannel = channelIdRaw.trim();
    if (!cleanToken || !/^\d{6,15}:[A-Za-z0-9_-]{20,}$/.test(cleanToken)) {
      throw new Error('Invalid Telegram Bot Token format (expected 123456:ABC...).');
    }
    if (!this.isValidBotChannelId(cleanChannel)) {
      throw new Error('Provide your private channel ID (e.g. -1006007888478).');
    }

    const prevToken = this.botToken;
    const prevTarget = this.targetChat;
    this.botToken = cleanToken;
    this.targetChat = cleanChannel;
    try {
      await this.botApiRequest<{ id: number; first_name?: string; username?: string }>('getMe');
      await this.botApiRequest<{ id: number; title?: string }>('getChat', { chat_id: cleanChannel });
      saveFallbackBotToken(cleanToken);
      saveFallbackTargetChat(cleanChannel);
      return await this.getStatus();
    } catch (err) {
      this.botToken = prevToken;
      this.targetChat = prevTarget;
      throw err;
    }
  }

  private async runWithKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.kvLocks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.kvLocks.set(key, next);
    try {
      return await next;
    } finally {
      if (this.kvLocks.get(key) === next) {
        this.kvLocks.delete(key);
      }
    }
  }

  private makeClient(sessionStr: string, useWSS = false): TelegramClient {
    const creds = getApiCredentials();
    if (!creds) {
      throw new Error('TELEGRAM_API_ID and TELEGRAM_API_HASH must be configured in environment variables.');
    }
    const client = new TelegramClient(new StringSessionCtor(sessionStr), creds.apiId, creds.apiHash, {
      connectionRetries: 3,
      retryDelay: 500,
      useWSS,
      deviceModel: 'StreamVault Web',
      systemVersion: 'Linux',
      appVersion: '2.4.0',
      langCode: 'en',
      systemLangCode: 'en-US',
    });
    client.setLogLevel('none' as never);
    return client;
  }

  private scheduleServerlessDisconnect(): void {
    if (!process.env.VERCEL) return;
    if (this.idleDisconnectTimer) {
      clearTimeout(this.idleDisconnectTimer);
    }
    this.idleDisconnectTimer = setTimeout(() => {
      this.idleDisconnectTimer = null;
      if (this.activeMtprotoOps <= 0 && this.client) {
        const c = this.client;
        this.client = null;
        void c.disconnect().catch(() => undefined);
      }
    }, 1200);
  }

  private async getConnectedClient(): Promise<TelegramClient> {
    if (!this.sessionString) {
      throw new Error('TELEGRAM_SESSION_STRING is not configured yet.');
    }
    if (this.idleDisconnectTimer) {
      clearTimeout(this.idleDisconnectTimer);
      this.idleDisconnectTimer = null;
    }
    if (this.client && this.client.connected) {
      return this.client;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = (async () => {
      try {
        const client = this.makeClient(this.sessionString);
        await client.connect();
        const authorized = await client.checkAuthorization();
        if (!authorized) {
          await client.disconnect().catch(() => undefined);
          throw new Error('Telegram session is not authorized or has expired.');
        }
        this.client = client;
        return client;
      } finally {
        this.connectPromise = null;
      }
    })();

    return this.connectPromise;
  }

  private async withReconnectRetry<T>(op: (client: TelegramClient) => Promise<T>): Promise<T> {
    if (this.sessionRevoked) {
      throw new Error(
        'Telegram MTProto session was invalidated across concurrent serverless connections (406 AUTH_KEY_DUPLICATED). Re-link your Telegram session cleanly or use Bot Mode / Docker runtime.',
      );
    }
    this.activeMtprotoOps += 1;
    let lastErr: unknown;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        let usedClient: TelegramClient | null = null;
        try {
          usedClient = await this.getConnectedClient();
          return await op(usedClient);
        } catch (err) {
          lastErr = err;
          const msg = err instanceof Error ? err.message : String(err);
          const isRevoked =
            /AUTH_KEY_DUPLICATED|SESSION_REVOKED|SESSION_EXPIRED|AUTH_KEY_UNREGISTERED|session is not authorized/i.test(
              msg,
            );
          if (isRevoked) {
            this.sessionRevoked = true;
            await this.resetClient();
            throw new Error(
              'Telegram MTProto session collided across concurrent instances (406 AUTH_KEY_DUPLICATED). Re-link Telegram MTProto cleanly once, or switch to Docker / Bot Mode for <=20 MB files.',
            );
          }
          const isTransient =
            /timeout|not connected|disconnect|connection|econnreset|epipe|broken|socket|network/i.test(
              msg,
            ) && !/flood|password/i.test(msg);
          if (!isTransient || attempt === 1) {
            throw err;
          }
          // Only tear down the shared client if it's still the failing instance and no sibling ops are mid-flight
          if (usedClient && this.client === usedClient && this.activeMtprotoOps <= 1) {
            await this.resetClient();
          } else {
            await new Promise((r) => setTimeout(r, 250));
          }
        }
      }
      throw lastErr;
    } finally {
      this.activeMtprotoOps = Math.max(0, this.activeMtprotoOps - 1);
      if (this.activeMtprotoOps === 0) {
        this.scheduleServerlessDisconnect();
      }
    }
  }

  private async resetClient(): Promise<void> {
    this.autoChannelPeer = null;
    this.autoChannelId = null;
    if (this.client) {
      await this.client.disconnect().catch(() => undefined);
      this.client = null;
    }
  }

  private async ensureAutoPrivateChannel(client: TelegramClient): Promise<Api.TypeInputPeer> {
    if (this.autoChannelPeer) {
      return this.autoChannelPeer;
    }
    if (this.autoChannelPromise) {
      return this.autoChannelPromise;
    }

    this.autoChannelPromise = (async () => {
      try {
        const dialogs = await client.getDialogs({ limit: 200 });
        const matching = dialogs.filter(
          (d) => d.isChannel && (d.title || '').trim() === AUTO_CHANNEL_TITLE && d.inputEntity,
        );
        if (matching.length === 1 && matching[0].inputEntity && matching[0].id !== undefined) {
          this.autoChannelPeer = matching[0].inputEntity;
          this.autoChannelId = String(matching[0].id);
          return matching[0].inputEntity;
        }
        if (matching.length > 1) {
          // Pick the channel that holds existing SV_KV catalog/data if duplicates exist
          for (const candidate of matching) {
            if (!candidate.inputEntity || candidate.id === undefined) continue;
            const recent = await client.getMessages(candidate.inputEntity, { limit: 25 }).catch(() => []);
            const hasKv = recent.some(
              (m) => m instanceof Api.Message && (m.message || '').startsWith('SV_KV:'),
            );
            if (hasKv) {
              this.autoChannelPeer = candidate.inputEntity;
              this.autoChannelId = String(candidate.id);
              return candidate.inputEntity;
            }
          }
          const primary = matching[0];
          if (primary?.inputEntity && primary.id !== undefined) {
            this.autoChannelPeer = primary.inputEntity;
            this.autoChannelId = String(primary.id);
            return primary.inputEntity;
          }
        }

        const result = await client.invoke(
          new Api.channels.CreateChannel({
            title: AUTO_CHANNEL_TITLE,
            about: 'StreamVault private catalog, user watchlist, and thumbnail storage',
            broadcast: true,
          }),
        );
        const chats = (result as { chats?: Api.TypeChat[] }).chats ?? [];
        const created = chats.find((c): c is Api.Channel => c instanceof Api.Channel);
        if (!created || created.accessHash === undefined) {
          throw new Error('Failed to create private Telegram storage channel.');
        }

        const peer = new Api.InputPeerChannel({
          channelId: created.id,
          accessHash: created.accessHash,
        });
        this.autoChannelPeer = peer;
        this.autoChannelId = `-100${String(created.id)}`;
        return peer;
      } finally {
        this.autoChannelPromise = null;
      }
    })();

    return this.autoChannelPromise;
  }

  private async resolveTarget(client: TelegramClient, targetRaw = this.targetChat): Promise<string | Api.TypeInputPeer> {
    const val = (targetRaw || 'auto').trim();
    if (!val || val.toLowerCase() === 'auto') {
      return this.ensureAutoPrivateChannel(client);
    }
    if (val.toLowerCase() === 'me') return 'me';
    const parsed = /^-?\d+$/.test(val) ? Number(val) : val;
    try {
      return await client.getInputEntity(parsed);
    } catch {
      await client.getDialogs({ limit: 150 });
      return await client.getInputEntity(parsed);
    }
  }

  public async getStatus(): Promise<TelegramLinkStatus> {
    if (this.isBotModeActive()) {
      try {
        const botMe = await this.botApiRequest<{ id: number; first_name?: string; username?: string }>('getMe');
        await this.botApiRequest<{ id: number; title?: string }>('getChat', {
          chat_id: this.targetChat.trim(),
        });
        return {
          apiConfigured: true,
          configured: true,
          connected: true,
          mode: 'bot-api',
          botConfigured: true,
          target_chat: this.targetChat.trim(),
          sessionPersistedInEnv: Boolean((process.env.TELEGRAM_BOT_TOKEN || '').trim()),
          user: {
            id: botMe.id,
            first_name: botMe.first_name || 'StreamVault Bot',
            last_name: '',
            phone: '',
            username: botMe.username || '',
          },
        };
      } catch (err) {
        return {
          apiConfigured: true,
          configured: true,
          connected: false,
          mode: 'bot-api',
          botConfigured: true,
          target_chat: this.targetChat.trim(),
          sessionPersistedInEnv: Boolean((process.env.TELEGRAM_BOT_TOKEN || '').trim()),
          user: null,
          error: err instanceof Error ? err.message : 'Telegram Bot connection failed',
        };
      }
    }

    const creds = getApiCredentials();
    if (!creds) {
      return {
        apiConfigured: false,
        configured: false,
        connected: false,
        mode: 'unconfigured',
        botConfigured: Boolean(this.botToken),
        target_chat: this.targetChat,
        sessionPersistedInEnv: Boolean((process.env.TELEGRAM_SESSION_STRING || '').trim()),
        user: null,
        error:
          'Add TELEGRAM_BOT_TOKEN + STORAGE_CHANNEL_ID (recommended) or TELEGRAM_API_ID + TELEGRAM_API_HASH in Vercel Environment Variables.',
      };
    }

    if (!this.sessionString) {
      return {
        apiConfigured: true,
        configured: false,
        connected: false,
        mode: 'unconfigured',
        botConfigured: Boolean(this.botToken),
        target_chat: this.targetChat,
        sessionPersistedInEnv: false,
        user: null,
      };
    }

    try {
      const client = await this.getConnectedClient();
      const me = (await client.getMe()) as Api.User;
      if (this.targetChat === 'auto') {
        await this.ensureAutoPrivateChannel(client).catch(() => undefined);
      }
      return {
        apiConfigured: true,
        configured: true,
        connected: true,
        mode: 'mtproto',
        botConfigured: Boolean(this.botToken),
        target_chat: this.getTargetChat(),
        sessionPersistedInEnv: Boolean((process.env.TELEGRAM_SESSION_STRING || '').trim()),
        user: {
          id: Number(me.id),
          first_name: me.firstName || '',
          last_name: me.lastName || '',
          phone: me.phone || '',
          username: me.username || '',
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Telegram connection failed';
      const sessionRevoked = /AUTH_KEY_DUPLICATED|not authorized|expired/i.test(msg);
      return {
        apiConfigured: true,
        configured: true,
        connected: false,
        mode: 'mtproto',
        sessionRevoked,
        botConfigured: Boolean(this.botToken),
        target_chat: this.targetChat,
        sessionPersistedInEnv: Boolean((process.env.TELEGRAM_SESSION_STRING || '').trim()),
        user: null,
        error: sessionRevoked
          ? `${msg} — MTProto session collided across serverless instances. Switch to Bot Storage (TELEGRAM_BOT_TOKEN + STORAGE_CHANNEL_ID) below for permanent multi-user stability.`
          : msg,
      };
    }
  }

  public async sendCode(phoneRaw: string): Promise<{
    success: boolean;
    phone: string;
    phone_code_hash: string;
    session_string: string;
    via_app: boolean;
    delivery_method: string;
    delivery_hint: string;
  }> {
    const creds = getApiCredentials();
    if (!creds) {
      throw new Error('TELEGRAM_API_ID and TELEGRAM_API_HASH must be configured.');
    }
    const phone = normalizePhoneNumber(phoneRaw);

    let lastErr: unknown;
    for (const useWSS of [false, true]) {
      const client = this.makeClient('', useWSS);
      try {
        await client.connect();
        let sendResult: Api.auth.TypeSentCode;
        try {
          sendResult = await client.invoke(
            new Api.auth.SendCode({
              phoneNumber: phone,
              apiId: creds.apiId,
              apiHash: creds.apiHash,
              settings: new Api.CodeSettings({}),
            }),
          );
        } catch (err: unknown) {
          const errMsg = (err as { errorMessage?: string })?.errorMessage || '';
          if (errMsg === 'AUTH_RESTART') {
            sendResult = await client.invoke(
              new Api.auth.SendCode({
                phoneNumber: phone,
                apiId: creds.apiId,
                apiHash: creds.apiHash,
                settings: new Api.CodeSettings({}),
              }),
            );
          } else {
            throw err;
          }
        }

        if (sendResult instanceof Api.auth.SentCodeSuccess) {
          const savedSession = readClientSessionString(client);
          this.sessionString = savedSession;
          saveFallbackSessionString(savedSession);
          await this.resetClient();
          return {
            success: true,
            phone,
            phone_code_hash: '',
            session_string: savedSession,
            via_app: true,
            delivery_method: 'direct',
            delivery_hint: 'Signed in directly!',
          };
        }

        const delivery = describeSentCodeType(sendResult.type);
        const sessionString = readClientSessionString(client);
        return {
          success: true,
          phone,
          phone_code_hash: sendResult.phoneCodeHash,
          session_string: sessionString,
          via_app: delivery.viaApp,
          delivery_method: delivery.deliveryMethod,
          delivery_hint: delivery.deliveryHint,
        };
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        // Only fallback to WSS on socket/network failure, not Telegram validation/flood errors
        if (/PHONE_NUMBER_INVALID|FLOOD_WAIT|PHONE_NUMBER_BANNED|API_ID_INVALID/i.test(msg)) {
          throw err;
        }
      } finally {
        await client.disconnect().catch(() => undefined);
      }
    }
    throw lastErr;
  }

  public async resendCode(params: {
    phone: string;
    phoneCodeHash: string;
    sessionString: string;
  }): Promise<{
    success: boolean;
    phone_code_hash: string;
    session_string: string;
    via_app: boolean;
    delivery_method: string;
    delivery_hint: string;
  }> {
    const phone = normalizePhoneNumber(params.phone);
    const client = this.makeClient(params.sessionString);
    try {
      await client.connect();
      const resendResult = await client.invoke(
        new Api.auth.ResendCode({
          phoneNumber: phone,
          phoneCodeHash: params.phoneCodeHash,
        }),
      );
      if (resendResult instanceof Api.auth.SentCodeSuccess) {
        const savedSession = readClientSessionString(client);
        this.sessionString = savedSession;
        saveFallbackSessionString(savedSession);
        await this.resetClient();
        return {
          success: true,
          phone_code_hash: '',
          session_string: savedSession,
          via_app: true,
          delivery_method: 'direct',
          delivery_hint: 'Signed in directly!',
        };
      }
      const delivery = describeSentCodeType(resendResult.type);
      return {
        success: true,
        phone_code_hash: resendResult.phoneCodeHash,
        session_string: readClientSessionString(client) || params.sessionString,
        via_app: delivery.viaApp,
        delivery_method: delivery.deliveryMethod,
        delivery_hint: delivery.deliveryHint,
      };
    } finally {
      await client.disconnect().catch(() => undefined);
    }
  }

  public async qrStart(): Promise<{
    login_url: string;
    qr_data_url: string;
    expires: number;
    session_string: string;
  }> {
    const creds = getApiCredentials();
    if (!creds) {
      throw new Error('TELEGRAM_API_ID and TELEGRAM_API_HASH must be configured.');
    }
    const client = this.makeClient('');
    try {
      await client.connect();
      const result = await client.invoke(
        new Api.auth.ExportLoginToken({
          apiId: creds.apiId,
          apiHash: creds.apiHash,
          exceptIds: [],
        }),
      );
      if (!(result instanceof Api.auth.LoginToken)) {
        throw new Error('Telegram did not return a QR login token.');
      }

      const loginUrl = `tg://login?token=${Buffer.from(result.token).toString('base64url')}`;
      const qrDataUrl = await QRCode.toDataURL(loginUrl, {
        width: 240,
        margin: 1,
        color: { dark: '#000000', light: '#ffffff' },
      });
      return {
        login_url: loginUrl,
        qr_data_url: qrDataUrl,
        expires: result.expires,
        session_string: readClientSessionString(client),
      };
    } finally {
      await client.disconnect().catch(() => undefined);
    }
  }

  public async qrPoll(sessionString: string): Promise<{
    status: 'pending' | 'authorized' | 'needs_password';
    login_url?: string;
    qr_data_url?: string;
    expires?: number;
    session_string: string;
  }> {
    const creds = getApiCredentials();
    if (!creds) {
      throw new Error('TELEGRAM_API_ID and TELEGRAM_API_HASH must be configured.');
    }
    const client = this.makeClient(sessionString);
    try {
      await client.connect();
      let result: Api.auth.TypeLoginToken;
      try {
        result = await client.invoke(
          new Api.auth.ExportLoginToken({
            apiId: creds.apiId,
            apiHash: creds.apiHash,
            exceptIds: [],
          }),
        );
      } catch (err: unknown) {
        const errMsg = (err as { errorMessage?: string })?.errorMessage || (err instanceof Error ? err.message : '');
        if (errMsg === 'SESSION_PASSWORD_NEEDED' || errMsg.includes('SESSION_PASSWORD_NEEDED')) {
          return {
            status: 'needs_password',
            session_string: readClientSessionString(client) || sessionString,
          };
        }
        throw err;
      }

      if (result instanceof Api.auth.LoginTokenMigrateTo) {
        await client._switchDC(result.dcId);
        try {
          result = await client.invoke(
            new Api.auth.ImportLoginToken({
              token: result.token,
            }),
          );
        } catch (err: unknown) {
          const errMsg = (err as { errorMessage?: string })?.errorMessage || (err instanceof Error ? err.message : '');
          if (errMsg === 'SESSION_PASSWORD_NEEDED' || errMsg.includes('SESSION_PASSWORD_NEEDED')) {
            return {
              status: 'needs_password',
              session_string: readClientSessionString(client) || sessionString,
            };
          }
          throw err;
        }
      }

      if (result instanceof Api.auth.LoginTokenSuccess) {
        const savedSession = readClientSessionString(client);
        this.sessionString = savedSession;
        this.sessionRevoked = false;
        saveFallbackSessionString(savedSession);
        await this.resetClient();
        return {
          status: 'authorized',
          session_string: savedSession,
        };
      }

      if (!(result instanceof Api.auth.LoginToken)) {
        return {
          status: 'pending',
          session_string: readClientSessionString(client) || sessionString,
        };
      }

      const loginUrl = `tg://login?token=${Buffer.from(result.token).toString('base64url')}`;
      const qrDataUrl = await QRCode.toDataURL(loginUrl, {
        width: 240,
        margin: 1,
        color: { dark: '#000000', light: '#ffffff' },
      });
      return {
        status: 'pending',
        login_url: loginUrl,
        qr_data_url: qrDataUrl,
        expires: result.expires,
        session_string: readClientSessionString(client) || sessionString,
      };
    } finally {
      await client.disconnect().catch(() => undefined);
    }
  }

  public async verifyCode(params: {
    phone: string;
    phoneCodeHash: string;
    code: string;
    sessionString: string;
  }): Promise<{
    success: boolean;
    needs_password: boolean;
    session_string: string;
  }> {
    const phone = normalizePhoneNumber(params.phone);
    const client = this.makeClient(params.sessionString);
    try {
      await client.connect();
      try {
        await client.invoke(
          new Api.auth.SignIn({
            phoneNumber: phone,
            phoneCodeHash: params.phoneCodeHash,
            phoneCode: params.code.trim(),
          }),
        );
      } catch (err: unknown) {
        const errMsg = (err as { errorMessage?: string })?.errorMessage || (err instanceof Error ? err.message : '');
        if (errMsg === 'SESSION_PASSWORD_NEEDED' || errMsg.includes('SESSION_PASSWORD_NEEDED')) {
          return {
            success: true,
            needs_password: true,
            session_string: readClientSessionString(client) || params.sessionString,
          };
        }
        throw err;
      }

      const savedSession = readClientSessionString(client);
      this.sessionString = savedSession;
      this.sessionRevoked = false;
      saveFallbackSessionString(savedSession);
      await this.resetClient();
      return {
        success: true,
        needs_password: false,
        session_string: savedSession,
      };
    } finally {
      await client.disconnect().catch(() => undefined);
    }
  }

  public async verify2fa(params: {
    sessionString: string;
    password: string;
  }): Promise<{ success: boolean; session_string: string }> {
    const client = this.makeClient(params.sessionString);
    try {
      await client.connect();
      const passwordSrpResult = await client.invoke(new Api.account.GetPassword());
      const passwordSrpCheck = await tgPassword.computeCheck(passwordSrpResult, params.password);
      await client.invoke(new Api.auth.CheckPassword({ password: passwordSrpCheck }));

      const savedSession = readClientSessionString(client);
      this.sessionString = savedSession;
      this.sessionRevoked = false;
      saveFallbackSessionString(savedSession);
      await this.resetClient();
      return { success: true, session_string: savedSession };
    } finally {
      await client.disconnect().catch(() => undefined);
    }
  }

  public async setSession(sessionString: string, targetChat?: string): Promise<TelegramAccountUser> {
    const clean = sessionString.trim();
    if (!clean) throw new Error('Empty session_string.');
    const client = this.makeClient(clean);
    try {
      await client.connect();
      const authorized = await client.checkAuthorization();
      if (!authorized) {
        throw new Error('Provided Telegram session_string is not authorized.');
      }
      const me = (await client.getMe()) as Api.User;
      this.sessionString = clean;
      this.sessionRevoked = false;
      saveFallbackSessionString(clean);
      if (targetChat && targetChat.trim()) {
        this.targetChat = targetChat.trim();
        saveFallbackTargetChat(this.targetChat);
      }
      await this.resetClient();
      return {
        id: Number(me.id),
        first_name: me.firstName || '',
        last_name: me.lastName || '',
        phone: me.phone || '',
        username: me.username || '',
      };
    } finally {
      await client.disconnect().catch(() => undefined);
    }
  }

  public async listDialogs(): Promise<Array<{ id: string; title: string; type: string }>> {
    if (this.isBotModeActive()) {
      const chatId = this.targetChat.trim();
      try {
        const chat = await this.botApiRequest<{ id: number; title?: string; type?: string }>('getChat', {
          chat_id: chatId,
        });
        return [{ id: chatId, title: chat.title || 'StreamVault Private Storage', type: chat.type || 'channel' }];
      } catch {
        return [{ id: chatId, title: 'StreamVault Private Storage', type: 'channel' }];
      }
    }
    const client = await this.getConnectedClient();
    const dialogs = await client.getDialogs({ limit: 80 });
    const items: Array<{ id: string; title: string; type: string }> = [
      { id: 'me', title: 'Saved Messages (Private)', type: 'saved' },
    ];
    for (const d of dialogs) {
      if ((d.isChannel || d.isGroup) && d.id !== undefined) {
        items.push({
          id: String(d.id),
          title: d.title || String(d.id),
          type: d.isChannel ? 'channel' : 'group',
        });
      }
    }
    return items;
  }

  public async setTargetChat(nextTarget: string): Promise<string> {
    const clean = (nextTarget || 'auto').trim() || 'auto';
    if (this.botToken && this.isValidBotChannelId(clean)) {
      await this.botApiRequest('getChat', { chat_id: clean });
      this.targetChat = clean;
      saveFallbackTargetChat(clean);
      return clean;
    }
    const client = await this.getConnectedClient();
    await this.resolveTarget(client, clean);
    this.targetChat = clean;
    saveFallbackTargetChat(clean);
    return this.getTargetChat();
  }

  public async switchToAutoPrivateVault(): Promise<string> {
    const client = await this.getConnectedClient();
    await this.ensureAutoPrivateChannel(client);
    this.targetChat = 'auto';
    saveFallbackTargetChat('auto');
    return this.getTargetChat();
  }

  private async findLatestKvMessage(
    client: TelegramClient,
    peer: string | Api.TypeInputPeer,
    markers: string[],
  ): Promise<Api.Message | null> {
    const markerSet = new Set(markers);
    const matches: Api.Message[] = [];

    const recent = await client.getMessages(peer, { limit: 100 });
    for (const m of recent) {
      if (m instanceof Api.Message && m.document && markerSet.has((m.message || '').trim())) {
        matches.push(m);
      }
    }

    if (matches.length === 0) {
      for (const marker of markers) {
        const searched = await client.getMessages(peer, { search: marker, limit: 25 }).catch(() => []);
        for (const m of searched) {
          if (m instanceof Api.Message && m.document && (m.message || '').trim() === marker) {
            matches.push(m);
          }
        }
      }
    }

    // Paginate deeper into channel history (up to ~600 msgs) so high movie volume never hides catalog JSON
    if (matches.length === 0 && recent.length >= 100) {
      let offsetId = recent[recent.length - 1]?.id || 0;
      for (let page = 0; page < 5 && offsetId > 0; page += 1) {
        const older = await client.getMessages(peer, { limit: 100, offsetId }).catch(() => []);
        if (!older.length) break;
        for (const m of older) {
          if (m instanceof Api.Message && m.document && markerSet.has((m.message || '').trim())) {
            matches.push(m);
          }
        }
        if (matches.length > 0) break;
        const nextOffset = older[older.length - 1]?.id || 0;
        if (!nextOffset || nextOffset >= offsetId) break;
        offsetId = nextOffset;
      }
    }

    if (matches.length === 0) return null;
    matches.sort((a, b) => b.id - a.id);
    return matches[0];
  }

  public async kvGet<T>(key: string): Promise<{ found: boolean; data: T | null }> {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(key)) {
      throw new Error('Invalid KV key.');
    }
    if (this.isBotModeActive()) {
      return this.botKvGet<T>(key);
    }
    return this.runWithKeyLock(key, async () => {
      return this.withReconnectRetry(async (client) => {
        const isPriv = isPrivateVaultKey(key);
        const secMarker = `SV_SEC:${obfuscateKvKey(key)}`;
        const legacyMarker = `SV_KV:${key}`;
        const markers = isPriv ? [secMarker, legacyMarker] : [legacyMarker];

        let foundMsg: Api.Message | null = null;
        if (isPriv) {
          const userVaultChat = (process.env.USER_VAULT_CHANNEL_ID || '').trim() || 'me';
          const privPeer = userVaultChat === 'me' ? 'me' : await this.resolveTarget(client, userVaultChat);
          foundMsg = await this.findLatestKvMessage(client, privPeer, markers);
        }

        if (!foundMsg) {
          const target = await this.resolveTarget(client);
          foundMsg = await this.findLatestKvMessage(client, target, markers);
        }

        if (!foundMsg) {
          return { found: false, data: null };
        }

        const downloaded = await client.downloadMedia(foundMsg, {});
        if (!Buffer.isBuffer(downloaded)) {
          return { found: false, data: null };
        }

        const parsedRaw = JSON.parse(downloaded.toString('utf8')) as unknown;
        return { found: true, data: decryptVaultPayload<T>(parsedRaw) };
      });
    });
  }

  public async kvPut(key: string, data: unknown): Promise<{ messageId: number; bytes: number }> {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(key)) {
      throw new Error('Invalid KV key.');
    }
    if (this.isBotModeActive()) {
      return this.botKvPut(key, data);
    }
    return this.runWithKeyLock(key, async () => {
      return this.withReconnectRetry(async (client) => {
        const isPriv = isPrivateVaultKey(key);
        const privChat = (process.env.USER_VAULT_CHANNEL_ID || '').trim() || 'me';
        const peer = isPriv
          ? privChat === 'me'
            ? 'me'
            : await this.resolveTarget(client, privChat)
          : await this.resolveTarget(client);

        const marker = isPriv ? `SV_SEC:${obfuscateKvKey(key)}` : `SV_KV:${key}`;
        const fileName = isPriv ? `sv_sec_${obfuscateKvKey(key)}.bin` : `sv_kv_${key}.json`;
        const payloadToStore = isPriv ? encryptVaultPayload(data) : data;
        const jsonBuf = Buffer.from(JSON.stringify(payloadToStore), 'utf8');

        const sent = await client.sendFile(peer, {
          file: new CustomFile(fileName, jsonBuf.length, '', jsonBuf),
          caption: marker,
          forceDocument: true,
          attributes: [new Api.DocumentAttributeFilename({ fileName })],
        });

        try {
          const recent = await client.getMessages(peer, { limit: 80 });
          const older = await client.getMessages(peer, { search: marker, limit: 25 }).catch(() => []);
          const existingList = [...recent, ...older].filter(
            (m): m is Api.Message =>
              m instanceof Api.Message &&
              m.id < sent.id &&
              Boolean(m.document) &&
              (m.message || '').trim() === marker,
          );
          existingList.sort((a, b) => b.id - a.id);
          // Keep the previous 1 backup snapshot (msg #0 below sent.id) and prune only older snapshots
          const toPrune = Array.from(new Set(existingList.slice(1).map((m) => m.id)));
          if (toPrune.length > 0) {
            await client.deleteMessages(peer, toPrune, { revoke: true });
          }

          // For private encrypted keys, also delete any legacy unencrypted copies from the main channel
          if (isPriv) {
            const channelTarget = await this.resolveTarget(client);
            const legacyMarker = `SV_KV:${key}`;
            const legacyMsgs = await client.getMessages(channelTarget, { search: legacyMarker, limit: 25 }).catch(() => []);
            const legacyIds = legacyMsgs
              .filter(
                (m): m is Api.Message =>
                  m instanceof Api.Message && Boolean(m.document) && (m.message || '').trim() === legacyMarker,
              )
              .map((m) => m.id);
            if (legacyIds.length > 0) {
              await client.deleteMessages(channelTarget, legacyIds, { revoke: true }).catch(() => undefined);
            }
          }
        } catch {
          // Non-fatal cleanup; kvGet always sorts by highest msg.id
        }

        return { messageId: sent.id, bytes: jsonBuf.length };
      });
    });
  }

  /**
   * Scans the Telegram storage channel directly for uploaded video files (and any archived
   * SV_KV:streamvault_catalog snapshot) so missing catalog entries can be restored.
   */
  public async scanChannelVideosForRecovery(limit = 500): Promise<
    Array<{
      messageId: number;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      dateMs: number;
      streamUrl: string;
      caption: string;
    }>
  > {
    if (!(this.sessionString && this.hasApiCredentials())) {
      return [];
    }
    return this.withReconnectRetry(async (client) => {
      const target = await this.resolveTarget(client);
      const out: Array<{
        messageId: number;
        fileName: string;
        mimeType: string;
        sizeBytes: number;
        dateMs: number;
        streamUrl: string;
        caption: string;
      }> = [];
      let offsetId = 0;
      const pageLimit = Math.min(100, limit);
      for (let fetched = 0; fetched < limit; ) {
        const batch = await client.getMessages(target, {
          limit: pageLimit,
          ...(offsetId > 0 ? { offsetId } : {}),
        });
        if (!batch.length) break;
        fetched += batch.length;
        for (const m of batch) {
          if (!(m instanceof Api.Message) || !m.document) continue;
          const cap = (m.message || '').trim();
          if (cap.startsWith('SV_KV:') || cap.startsWith('SV_SEC:') || cap.startsWith('SV_THUMB:')) {
            continue;
          }
          const info = this.extractDocInfo(m);
          if (!info || (!info.isVideo && info.totalBytes < 5 * 1024 * 1024)) continue;
          out.push({
            messageId: m.id,
            fileName: info.fileName,
            mimeType: info.mimeType,
            sizeBytes: info.totalBytes,
            dateMs: (m.date || Math.floor(Date.now() / 1000)) * 1000,
            streamUrl: `/api/tg/stream/${m.id}`,
            caption: cap,
          });
        }
        const tailId = batch[batch.length - 1]?.id || 0;
        if (!tailId || tailId === offsetId || batch.length < pageLimit) break;
        offsetId = tailId;
      }
      return out;
    });
  }

  public async uploadMedia(
    buffer: Buffer,
    fileName: string,
    mimeType: string,
  ): Promise<{ messageId: number; fileId?: string }> {
    if (this.isBotModeActive()) {
      const formData = new FormData();
      formData.append('chat_id', this.targetChat.trim());
      formData.append('caption', `SV_THUMB:${fileName}`);
      formData.append('disable_notification', 'true');
      formData.append('document', new Blob([new Uint8Array(buffer)], { type: mimeType }), fileName);
      const sent = await this.botMultipartRequest<{
        message_id: number;
        document?: { file_id?: string };
      }>('sendDocument', formData);
      return { messageId: sent.message_id, fileId: sent.document?.file_id };
    }
    void mimeType;
    return this.withReconnectRetry(async (client) => {
      const target = await this.resolveTarget(client);
      const sent = await client.sendFile(target, {
        file: new CustomFile(fileName, buffer.length, '', buffer),
        caption: `SV_THUMB:${fileName}`,
        forceDocument: true,
        attributes: [new Api.DocumentAttributeFilename({ fileName })],
        workers: 1,
      });
      return { messageId: sent.id };
    });
  }

  public async downloadBotFileById(
    fileId: string,
  ): Promise<{ buffer: Buffer; mimeType: string; fileName: string } | null> {
    if (!this.botToken) return null;
    const { buffer, filePath } = await this.botDownloadByFileId(fileId);
    const fileName = path.basename(filePath) || 'thumb.jpg';
    const lower = fileName.toLowerCase();
    const mimeType = lower.endsWith('.png')
      ? 'image/png'
      : lower.endsWith('.webp')
        ? 'image/webp'
        : 'image/jpeg';
    return { buffer, mimeType, fileName };
  }

  public async downloadMediaById(
    messageId: number,
  ): Promise<{ buffer: Buffer; mimeType: string; fileName: string } | null> {
    return this.withReconnectRetry(async (client) => {
      const target = await this.resolveTarget(client);
      const msgs = await client.getMessages(target, { ids: [messageId] });
      const msg = msgs[0];
      if (!msg || !(msg instanceof Api.Message) || (!msg.document && !msg.photo)) {
        return null;
      }

      const media = await client.downloadMedia(msg, {});
      if (!Buffer.isBuffer(media)) {
        return null;
      }

      let mimeType = 'image/jpeg';
      let fileName = `media_${messageId}.jpg`;

      if (msg.document) {
        if (msg.document.mimeType && msg.document.mimeType !== 'application/octet-stream') {
          mimeType = msg.document.mimeType;
        }
        for (const attr of msg.document.attributes) {
          if (attr instanceof Api.DocumentAttributeFilename && attr.fileName) {
            fileName = attr.fileName;
            break;
          }
        }
        if (fileName.toLowerCase().endsWith('.png')) mimeType = 'image/png';
        else if (fileName.toLowerCase().endsWith('.webp')) mimeType = 'image/webp';
        else if (fileName.toLowerCase().endsWith('.jpg') || fileName.toLowerCase().endsWith('.jpeg')) {
          mimeType = 'image/jpeg';
        }
      }

      return { buffer: media, mimeType, fileName };
    });
  }

  private mediaMetaCache = new Map<
    string,
    {
      expiresAt: number;
      totalBytes: number;
      mimeType: string;
      fileName: string;
      isVideo: boolean;
      dateMs: number;
      dcId?: number;
      docIdStr?: string;
      location?: Api.InputDocumentFileLocation;
    }
  >();

  // Aligned 512 KB block LRU cache & in-flight deduplicator for smooth Browser/VLC 4K seeking & fast startup
  private static readonly STREAM_BLOCK_SIZE = 512 * 1024;
  private static readonly STREAM_CACHE_MAX_BLOCKS = process.env.VERCEL ? 80 : 512;
  private streamBlockCache = new Map<string, Buffer>();
  private inFlightStreamBlocks = new Map<string, Promise<Buffer>>();
  private warmedEdgeDocIds = new Set<string>();

  private getCachedStreamBlock(key: string): Buffer | undefined {
    const hit = this.streamBlockCache.get(key);
    if (!hit) return undefined;
    // Refresh LRU order
    this.streamBlockCache.delete(key);
    this.streamBlockCache.set(key, hit);
    return hit;
  }

  private putCachedStreamBlock(key: string, buf: Buffer): void {
    if (buf.length === 0) return;
    if (this.streamBlockCache.has(key)) {
      this.streamBlockCache.delete(key);
    }
    this.streamBlockCache.set(key, buf);
    while (this.streamBlockCache.size > DirectTelegramStorage.STREAM_CACHE_MAX_BLOCKS) {
      const oldest = this.streamBlockCache.keys().next().value;
      if (!oldest) break;
      this.streamBlockCache.delete(oldest);
    }
  }

  private extractDocInfo(msg: Api.Message): {
    totalBytes: number;
    mimeType: string;
    fileName: string;
    isVideo: boolean;
  } | null {
    if (!msg.document) return null;
    const totalBytes = Number(msg.document.size?.toString?.() ?? msg.document.size ?? 0);
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
    let fileName = `telegram_video_${msg.id}.mp4`;
    let isVideoAttr = false;
    for (const attr of msg.document.attributes) {
      if (attr instanceof Api.DocumentAttributeFilename && attr.fileName) {
        fileName = attr.fileName;
      }
      if (attr instanceof Api.DocumentAttributeVideo) {
        isVideoAttr = true;
      }
    }
    const lower = fileName.toLowerCase();
    let mimeType =
      msg.document.mimeType && msg.document.mimeType !== 'application/octet-stream'
        ? msg.document.mimeType
        : 'application/octet-stream';
    if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) mimeType = 'video/mp4';
    else if (lower.endsWith('.mkv')) mimeType = 'video/x-matroska';
    else if (lower.endsWith('.webm')) mimeType = 'video/webm';
    else if (lower.endsWith('.mov')) mimeType = 'video/quicktime';
    else if (lower.endsWith('.avi')) mimeType = 'video/x-msvideo';
    else if (lower.endsWith('.ts') || lower.endsWith('.m2ts')) mimeType = 'video/mp2t';
    else if (lower.endsWith('.png')) mimeType = 'image/png';
    else if (lower.endsWith('.webp')) mimeType = 'image/webp';
    else if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) mimeType = 'image/jpeg';
    else if (lower.endsWith('.pdf')) mimeType = 'application/pdf';
    else if (lower.endsWith('.zip')) mimeType = 'application/zip';
    else if (lower.endsWith('.apk')) mimeType = 'application/vnd.android.package-archive';
    else if (lower.endsWith('.mp3')) mimeType = 'audio/mpeg';
    else if (lower.endsWith('.m4a') || lower.endsWith('.aac')) mimeType = 'audio/mp4';
    else if (lower.endsWith('.wav')) mimeType = 'audio/wav';
    else if (lower.endsWith('.ogg')) mimeType = 'audio/ogg';
    else if (lower.endsWith('.flac')) mimeType = 'audio/flac';
    else if (lower.endsWith('.txt')) mimeType = 'text/plain; charset=utf-8';

    const isVideo =
      isVideoAttr ||
      mimeType.startsWith('video/') ||
      /\.(mp4|mkv|webm|mov|avi|m4v|ts|m2ts|flv)$/i.test(fileName);

    return { totalBytes, mimeType, fileName, isVideo };
  }

  public async inspectMediaById(
    messageId: number,
    chatOverride?: string,
    forceRefresh = false,
  ): Promise<{
    totalBytes: number;
    mimeType: string;
    fileName: string;
    isVideo: boolean;
    dateMs: number;
    dcId?: number;
    docIdStr?: string;
    location?: Api.InputDocumentFileLocation;
  } | null> {
    const cacheKey = `${chatOverride || 'default'}:${messageId}`;
    const cached = !forceRefresh ? this.mediaMetaCache.get(cacheKey) : undefined;
    if (cached && cached.expiresAt > Date.now() && cached.location) {
      return cached;
    }

    return this.withReconnectRetry(async (client) => {
      const target = await this.resolveTarget(client, chatOverride || this.targetChat);
      const msgs = await client.getMessages(target, { ids: [messageId] });
      const msg = msgs[0];
      if (!msg || !(msg instanceof Api.Message)) return null;
      const docInfo = this.extractDocInfo(msg);
      if (!docInfo) return null;
      const dateMs = (msg.date || Math.floor(Date.now() / 1000)) * 1000;

      let dcId: number | undefined;
      let docIdStr: string | undefined;
      let location: Api.InputDocumentFileLocation | undefined;
      if (msg.document instanceof Api.Document) {
        dcId = msg.document.dcId;
        docIdStr = String(msg.document.id?.toString?.() ?? msg.document.id);
        location = new Api.InputDocumentFileLocation({
          id: msg.document.id,
          accessHash: msg.document.accessHash,
          fileReference: msg.document.fileReference,
          thumbSize: '',
        });
      }

      const entry = {
        ...docInfo,
        dateMs,
        ...(dcId !== undefined ? { dcId } : {}),
        ...(docIdStr ? { docIdStr } : {}),
        ...(location ? { location } : {}),
        expiresAt: Date.now() + 10 * 60_000,
      };
      if (this.mediaMetaCache.size > 200) this.mediaMetaCache.clear();
      this.mediaMetaCache.set(cacheKey, entry);

      // Background pre-warm head (2 MB) + tail Cues/moov (3 MB) on persistent runtimes for instant 4K seek
      if (!process.env.VERCEL && entry.isVideo && entry.totalBytes > 4 * 1024 * 1024 && entry.location && entry.dcId !== undefined && entry.docIdStr) {
        this.warmMediaEdgesBackground(messageId, chatOverride, {
          totalBytes: entry.totalBytes,
          dcId: entry.dcId,
          docIdStr: entry.docIdStr,
          location: entry.location,
        });
      }

      return entry;
    });
  }

  private warmMediaEdgesBackground(
    messageId: number,
    chatOverride: string | undefined,
    meta: {
      totalBytes: number;
      dcId: number;
      docIdStr: string;
      location: Api.InputDocumentFileLocation;
    },
  ): void {
    if (this.warmedEdgeDocIds.has(meta.docIdStr)) return;
    if (this.warmedEdgeDocIds.size > 100) this.warmedEdgeDocIds.clear();
    this.warmedEdgeDocIds.add(meta.docIdStr);

    const blockSize = DirectTelegramStorage.STREAM_BLOCK_SIZE;
    const totalBlocks = Math.max(1, Math.ceil(meta.totalBytes / blockSize));
    const edgeIndices = new Set<number>();
    for (let i = 0; i < Math.min(4, totalBlocks); i += 1) edgeIndices.add(i);
    for (let i = Math.max(0, totalBlocks - 6); i < totalBlocks; i += 1) edgeIndices.add(i);

    void this.withReconnectRetry(async (client) => {
      await Promise.all(
        Array.from(edgeIndices).map((idx) =>
          this.fetchAlignedTelegramBlock(client, messageId, chatOverride, { ...meta }, idx).catch(() => undefined),
        ),
      );
    }).catch(() => undefined);
  }

  private async fetchAlignedTelegramBlock(
    client: TelegramClient,
    messageId: number,
    chatOverride: string | undefined,
    meta: {
      dcId: number;
      docIdStr: string;
      location: Api.InputDocumentFileLocation;
    },
    blockIdx: number,
  ): Promise<Buffer> {
    const blockSize = DirectTelegramStorage.STREAM_BLOCK_SIZE;
    const cacheKey = `${meta.docIdStr}:${blockIdx}`;
    const cached = this.getCachedStreamBlock(cacheKey);
    if (cached) return cached;

    const existingFlight = this.inFlightStreamBlocks.get(cacheKey);
    if (existingFlight) return existingFlight;

    const run = (async (): Promise<Buffer> => {
      const offsetBig = helpers.readBigIntFromBuffer(
        helpers.toSignedLittleBuffer(blockIdx * blockSize, 8),
        true,
        false,
      );

      let activeDc = meta.dcId;
      let activeLoc = meta.location;
      let refreshedRef = false;

      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          const sender = await client.getSender(activeDc);
          const result = await client.invokeWithSender(
            new Api.upload.GetFile({
              location: activeLoc,
              offset: offsetBig,
              limit: blockSize,
            }),
            sender,
          );
          if (result instanceof Api.upload.FileCdnRedirect) {
            throw new Error('Telegram CDN redirect is not supported for direct block fetch.');
          }
          const rawBytes = (result as Api.upload.File).bytes;
          const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
          this.putCachedStreamBlock(cacheKey, buf);
          return buf;
        } catch (err) {
          if (err instanceof tgErrors.FileMigrateError) {
            activeDc = err.newDc;
            meta.dcId = err.newDc;
            continue;
          }
          if (err instanceof tgErrors.FloodWaitError) {
            const waitMs = Math.min(4000, Math.max(250, err.seconds * 1000));
            await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }
          const msg = err instanceof Error ? err.message : String(err);
          if (/FILE_REFERENCE_EXPIRED|FILEREF_UPGRADE_NEEDED/i.test(msg) && !refreshedRef) {
            refreshedRef = true;
            const fresh = await this.inspectMediaById(messageId, chatOverride, true);
            if (fresh?.location && fresh.dcId !== undefined) {
              activeLoc = fresh.location;
              activeDc = fresh.dcId;
              meta.location = fresh.location;
              meta.dcId = fresh.dcId;
              continue;
            }
          }
          if (/TIMEOUT|ECONNRESET|ETIMEDOUT|socket|network/i.test(msg) && attempt < 2) {
            await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
            continue;
          }
          throw err;
        }
      }
      throw new Error('Failed to fetch Telegram media block after retries.');
    })();

    this.inFlightStreamBlocks.set(cacheKey, run);
    try {
      return await run;
    } finally {
      if (this.inFlightStreamBlocks.get(cacheKey) === run) {
        this.inFlightStreamBlocks.delete(cacheKey);
      }
    }
  }

  public async streamMediaRange(
    messageId: number,
    start: number,
    end: number,
    onChunk: (chunk: Buffer) => Promise<void> | void,
    chatOverride?: string,
    abortSignal?: { aborted: boolean },
  ): Promise<{ totalBytes: number; mimeType: string; fileName: string } | null> {
    const meta = await this.inspectMediaById(messageId, chatOverride);
    if (!meta) return null;

    const safeStart = Math.max(0, Math.min(start, meta.totalBytes - 1));
    const safeEnd = Math.max(safeStart, Math.min(end, meta.totalBytes - 1));

    // Fast path: aligned 512 KB parallel sliding-window pipelining + RAM LRU cache
    if (meta.location && meta.dcId !== undefined && meta.docIdStr) {
      const blockSize = DirectTelegramStorage.STREAM_BLOCK_SIZE;
      const totalBlocks = Math.max(1, Math.ceil(meta.totalBytes / blockSize));
      const firstBlock = Math.floor(safeStart / blockSize);
      const lastBlock = Math.floor(safeEnd / blockSize);
      const PREFETCH_WINDOW = process.env.VERCEL ? 6 : 10; // Parallel 512 KB pipelined RPCs (5 MB in flight on Node/Docker)
      const PREFETCH_TAIL_BONUS = process.env.VERCEL ? 8 : 14; // +7 MB lookahead ready in LRU cache beyond slice end for zero-stall next Range

      return this.withReconnectRetry(async (client) => {
        const activeMeta = {
          dcId: meta.dcId as number,
          docIdStr: meta.docIdStr as string,
          location: meta.location as Api.InputDocumentFileLocation,
        };

        const inflight = new Map<number, Promise<Buffer>>();
        const scheduleBlock = (idx: number) => {
          if (idx < 0 || idx >= totalBlocks || inflight.has(idx) || abortSignal?.aborted) return;
          const p = this.fetchAlignedTelegramBlock(client, messageId, chatOverride, activeMeta, idx);
          p.catch(() => undefined);
          inflight.set(idx, p);
        };

        const maxPrefetchBlock = Math.min(totalBlocks - 1, lastBlock + PREFETCH_TAIL_BONUS);
        for (let i = firstBlock; i <= Math.min(maxPrefetchBlock, firstBlock + PREFETCH_WINDOW - 1); i += 1) {
          scheduleBlock(i);
        }

        for (let b = firstBlock; b <= lastBlock; b += 1) {
          if (abortSignal?.aborted) break;

          const aheadEnd = Math.min(maxPrefetchBlock, b + PREFETCH_WINDOW - 1);
          for (let p = b + 1; p <= aheadEnd; p += 1) {
            scheduleBlock(p);
          }

          if (!inflight.has(b)) {
            scheduleBlock(b);
          }
          const blockBuf = await inflight.get(b)!;
          inflight.delete(b);

          if (abortSignal?.aborted) break;
          if (blockBuf.length === 0) break;

          const sliceStart = b === firstBlock ? safeStart - b * blockSize : 0;
          const sliceEnd = b === lastBlock ? Math.min(blockBuf.length, safeEnd - b * blockSize + 1) : blockBuf.length;
          if (sliceEnd > sliceStart) {
            await onChunk(blockBuf.subarray(sliceStart, sliceEnd));
          }
        }

        return {
          totalBytes: meta.totalBytes,
          mimeType: meta.mimeType,
          fileName: meta.fileName,
        };
      });
    }

    // Fallback path if message document lacks Api.Document metadata
    return this.withReconnectRetry(async (client) => {
      const target = await this.resolveTarget(client, chatOverride || this.targetChat);
      const msgs = await client.getMessages(target, { ids: [messageId] });
      const msg = msgs[0];
      if (!msg || !(msg instanceof Api.Message) || !msg.document) return null;

      let remaining = safeEnd - safeStart + 1;
      const requestSize = 512 * 1024;
      const chunkLimit = Math.ceil(remaining / requestSize) + 2;
      const bigOffset = helpers.readBigIntFromBuffer(
        helpers.toSignedLittleBuffer(safeStart, 8),
        true,
        false,
      );

      const iter = client.iterDownload({
        file: msg.media,
        offset: bigOffset,
        requestSize,
        chunkSize: requestSize,
        limit: chunkLimit,
      });

      try {
        for await (const raw of iter) {
          if (remaining <= 0 || abortSignal?.aborted) break;
          const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          if (buf.length === 0) break;
          const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
          await onChunk(slice);
          remaining -= slice.length;
          if (remaining <= 0) break;
        }
      } finally {
        await iter.close().catch(() => undefined);
      }

      return {
        totalBytes: meta.totalBytes,
        mimeType: meta.mimeType,
        fileName: meta.fileName,
      };
    });
  }

  public async listRecentVaultVideos(limit = 30): Promise<
    Array<{
      messageId: number;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      dateMs: number;
      tgUrl: string;
      streamUrl: string;
      caption?: string;
    }>
  > {
    if (!this.isReady()) return [];
    return this.withReconnectRetry(async (client) => {
      const target = await this.resolveTarget(client);
      const msgs = await client.getMessages(target, { limit: Math.min(100, Math.max(20, limit * 3)) });
      const results: Array<{
        messageId: number;
        fileName: string;
        mimeType: string;
        sizeBytes: number;
        dateMs: number;
        tgUrl: string;
        streamUrl: string;
        caption?: string;
      }> = [];

      for (const msg of msgs) {
        if (!(msg instanceof Api.Message)) continue;
        const caption = (msg.message || '').trim();
        if (caption.startsWith('SV_KV:') || caption.startsWith('SV_THUMB:')) continue;
        const info = this.extractDocInfo(msg);
        if (!info || !info.isVideo) continue;
        results.push({
          messageId: msg.id,
          fileName: info.fileName,
          mimeType: info.mimeType,
          sizeBytes: info.totalBytes,
          dateMs: (msg.date || Math.floor(Date.now() / 1000)) * 1000,
          tgUrl: `tg://msg/${msg.id}`,
          streamUrl: `/api/tg/stream/${msg.id}`,
          caption: caption || undefined,
        });
        if (results.length >= limit) break;
      }
      return results;
    });
  }

  public async uploadFileToVault(
    localFilePath: string,
    fileName: string,
    mimeType: string,
  ): Promise<{ messageId: number; chatId: string; fileId?: string; sizeBytes: number }> {
    const stat = fs.statSync(localFilePath);
    if (this.sessionString && this.hasApiCredentials()) {
      return this.withReconnectRetry(async (client) => {
        const target = await this.resolveTarget(client);
        const sent = await client.sendFile(target, {
          file: localFilePath,
          caption: `SV_PERM_FILE:${fileName}`,
          forceDocument: true,
          attributes: [new Api.DocumentAttributeFilename({ fileName })],
          workers: 2,
        });
        const chatId = this.targetChat.trim() || 'me';
        return { messageId: sent.id, chatId, sizeBytes: stat.size };
      });
    }

    if (this.isBotModeActive()) {
      if (stat.size > 49 * 1024 * 1024) {
        throw new Error(
          'Bot-only upload limit is 49 MB. Link an MTProto Telegram session in Admin Console for files up to 2 GB.',
        );
      }
      const raw = fs.readFileSync(localFilePath);
      const formData = new FormData();
      formData.append('chat_id', this.targetChat.trim());
      formData.append('caption', `SV_PERM_FILE:${fileName}`);
      formData.append('disable_notification', 'true');
      formData.append('document', new Blob([new Uint8Array(raw)], { type: mimeType }), fileName);
      const sent = await this.botMultipartRequest<{
        message_id: number;
        document?: { file_id?: string };
      }>('sendDocument', formData);
      return {
        messageId: sent.message_id,
        chatId: this.targetChat.trim(),
        fileId: sent.document?.file_id,
        sizeBytes: stat.size,
      };
    }

    throw new Error('Telegram Vault is not connected.');
  }

  public async archivePublicPostToVault(
    tmeUrl: string,
    fallbackName?: string,
  ): Promise<{ messageId: number; chatId: string; fileName: string; mimeType: string; sizeBytes: number; fileId?: string }> {
    const parsed = parseTelegramPostUrl(tmeUrl);
    if (!parsed) {
      throw new Error(
        'Provide a valid Telegram link such as https://t.me/c/2480226145/123 or https://t.me/<channel>/<messageId>.',
      );
    }

    if (this.sessionString && this.hasApiCredentials() && !this.sessionRevoked) {
      try {
        return await this.withReconnectRetry(async (client) => {
          let sourceEntity: string | Api.TypeInputPeer;
          try {
            sourceEntity = await this.resolveTarget(client, parsed.mtprotoPeer);
          } catch {
            throw new Error(
              parsed.isPrivate
                ? `Cannot access private channel ${parsed.mtprotoPeer}. Make sure your connected Telegram account is a member of this channel.`
                : `Cannot find Telegram channel @${parsed.username}.`,
            );
          }

          const msgs = await client.getMessages(sourceEntity, { ids: [parsed.messageId] });
          const src = msgs[0];
          if (!src || !(src instanceof Api.Message) || (!src.document && !src.photo)) {
            throw new Error('No downloadable file, video, or document found on that Telegram message.');
          }

          const target = await this.resolveTarget(client);
          const sameChannel =
            sourceEntity instanceof Api.InputPeerChannel &&
            target instanceof Api.InputPeerChannel &&
            String(sourceEntity.channelId) === String(target.channelId);

          let msgId = parsed.messageId;
          let targetChatId = parsed.isPrivate ? parsed.mtprotoPeer : this.targetChat.trim() || parsed.mtprotoPeer;

          if (!sameChannel) {
            try {
              const forwarded = await client.forwardMessages(target, {
                messages: [parsed.messageId],
                fromPeer: sourceEntity,
                dropAuthor: true,
              });
              const archived = Array.isArray(forwarded) ? forwarded[0] : forwarded;
              if (archived?.id) {
                msgId = archived.id;
                targetChatId = this.targetChat.trim() || parsed.mtprotoPeer;
              }
            } catch (fwdErr) {
              const errMsg = fwdErr instanceof Error ? fwdErr.message : String(fwdErr);
              // If channel restricts forwarding (noforwards), keep direct reference to source channel message
              if (!/CHAT_FORWARDS_RESTRICTED/i.test(errMsg)) {
                throw fwdErr;
              }
              msgId = parsed.messageId;
              targetChatId = parsed.mtprotoPeer;
            }
          } else {
            targetChatId = this.targetChat.trim() || parsed.mtprotoPeer;
          }

          const info = this.extractDocInfo(src);
          if (info) {
            return {
              messageId: msgId,
              chatId: targetChatId,
              fileName: (fallbackName || '').trim() || info.fileName,
              mimeType: info.mimeType,
              sizeBytes: info.totalBytes,
            };
          }

          return {
            messageId: msgId,
            chatId: targetChatId,
            fileName: (fallbackName || '').trim() || `telegram_photo_${msgId}.jpg`,
            mimeType: 'image/jpeg',
            sizeBytes: 0,
          };
        });
      } catch (mtErr) {
        const msg = mtErr instanceof Error ? mtErr.message : String(mtErr);
        const canFallbackToBot =
          this.isBotModeActive() &&
          (/AUTH_KEY_DUPLICATED|SESSION_REVOKED|SESSION_EXPIRED|not authorized|Cannot access private channel/i.test(msg) ||
            this.sessionRevoked);
        if (!canFallbackToBot) {
          throw mtErr;
        }
        // Fall through to Bot API when MTProto session was invalidated across serverless containers
      }
    }

    if (this.isBotModeActive()) {
      const forwarded = await this.botApiRequest<{
        message_id: number;
        document?: { file_id?: string; file_name?: string; mime_type?: string; file_size?: number };
        video?: { file_id?: string; file_name?: string; mime_type?: string; file_size?: number };
        audio?: { file_id?: string; file_name?: string; mime_type?: string; file_size?: number };
        voice?: { file_id?: string; mime_type?: string; file_size?: number };
        photo?: Array<{ file_id?: string; file_size?: number }>;
      }>('forwardMessage', {
        chat_id: this.targetChat.trim(),
        from_chat_id: parsed.botChatId,
        message_id: parsed.messageId,
      });

      const media = forwarded.document || forwarded.video || forwarded.audio;
      const topPhoto =
        !media && Array.isArray(forwarded.photo) && forwarded.photo.length > 0
          ? forwarded.photo[forwarded.photo.length - 1]
          : undefined;
      const voice = !media && !topPhoto ? forwarded.voice : undefined;
      if (!media && !topPhoto && !voice) {
        throw new Error('No downloadable file, video, audio, or photo found on that Telegram message.');
      }

      const sizeBytes = media?.file_size || voice?.file_size || topPhoto?.file_size || 0;
      if (sizeBytes > 20 * 1024 * 1024) {
        await this.botApiRequest<boolean>('deleteMessage', {
          chat_id: this.targetChat.trim(),
          message_id: forwarded.message_id,
        }).catch(() => undefined);
        throw new Error(
          `This Telegram file is ${(sizeBytes / (1024 * 1024)).toFixed(1)} MB. Telegram Bot API limits downloads to 20 MB — connect your Telegram MTProto Session in Admin Console to stream/archive files up to 2 GB+.`,
        );
      }

      const fileName =
        (fallbackName || '').trim() ||
        media?.file_name ||
        (topPhoto
          ? `telegram_photo_${forwarded.message_id}.jpg`
          : voice
            ? `telegram_voice_${forwarded.message_id}.ogg`
            : `telegram_file_${forwarded.message_id}.bin`);
      const mimeType =
        media?.mime_type || voice?.mime_type || (topPhoto ? 'image/jpeg' : 'application/octet-stream');
      const fileId = media?.file_id || voice?.file_id || topPhoto?.file_id;

      return {
        messageId: forwarded.message_id,
        chatId: this.targetChat.trim(),
        fileName,
        mimeType,
        sizeBytes,
        ...(fileId ? { fileId } : {}),
      };
    }

    throw new Error(
      'Connect your Telegram MTProto Session (for private t.me/c/ channels & files > 20 MB) or Telegram Bot in Admin Console.',
    );
  }

  public startPermanentLinkBotPoller(
    onArchivedFile: (entry: {
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      tgChatId: string;
      tgMessageId: number;
      tgFileId?: string;
      chatId: number;
    }) => { code: string; baseUrl: string },
  ): () => void {
    if (process.env.VERCEL || process.env.NODE_ENV === 'test' || process.env.SV_BOT_POLLING === 'false') {
      return () => {};
    }
    let stopped = false;
    let offset = 0;

    const runLoop = async () => {
      while (!stopped) {
        if (!this.isBotModeActive()) {
          await new Promise((r) => setTimeout(r, 5000));
          continue;
        }
        try {
          const res = await fetch(
            `https://api.telegram.org/bot${encodeURIComponent(this.botToken)}/getUpdates?offset=${offset}&timeout=20`,
            { signal: AbortSignal.timeout(25000) },
          );
          if (!res.ok) {
            await new Promise((r) => setTimeout(r, 4000));
            continue;
          }
          const payload = (await res.json()) as {
            ok?: boolean;
            result?: Array<{
              update_id: number;
              message?: {
                message_id: number;
                chat: { id: number };
                caption?: string;
                document?: { file_id?: string; file_name?: string; mime_type?: string; file_size?: number };
                video?: { file_id?: string; file_name?: string; mime_type?: string; file_size?: number };
                audio?: { file_id?: string; file_name?: string; mime_type?: string; file_size?: number };
                voice?: { file_id?: string; mime_type?: string; file_size?: number };
                photo?: Array<{ file_id?: string; file_size?: number }>;
              };
            }>;
          };
          for (const upd of payload.result || []) {
            offset = upd.update_id + 1;
            const msg = upd.message;
            if (!msg) continue;
            if ((msg.caption || '').startsWith('SV_')) continue;

            const media = msg.document || msg.video || msg.audio;
            const topPhoto =
              !media && Array.isArray(msg.photo) && msg.photo.length > 0
                ? msg.photo[msg.photo.length - 1]
                : undefined;
            const voice = !media && !topPhoto ? msg.voice : undefined;
            if (!media && !topPhoto && !voice) continue;

            const fileName =
              media?.file_name ||
              (topPhoto ? `photo_${msg.message_id}.jpg` : voice ? `voice_${msg.message_id}.ogg` : `file_${msg.message_id}.bin`);
            const mimeType =
              media?.mime_type || voice?.mime_type || (topPhoto ? 'image/jpeg' : 'application/octet-stream');
            const sizeBytes = media?.file_size || voice?.file_size || topPhoto?.file_size || 0;
            const tgFileId = media?.file_id || voice?.file_id || topPhoto?.file_id;

            const copyRes = await fetch(
              `https://api.telegram.org/bot${encodeURIComponent(this.botToken)}/copyMessage`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  chat_id: this.targetChat.trim(),
                  from_chat_id: msg.chat.id,
                  message_id: msg.message_id,
                }),
                signal: AbortSignal.timeout(10000),
              },
            );
            const copyData = (await copyRes.json()) as { ok?: boolean; result?: { message_id?: number } };
            const archivedId = copyData.result?.message_id;
            if (!copyData.ok || !archivedId) continue;

            const { code, baseUrl } = onArchivedFile({
              fileName,
              mimeType,
              sizeBytes,
              tgChatId: this.targetChat.trim(),
              tgMessageId: archivedId,
              tgFileId,
              chatId: msg.chat.id,
            });
            const origin = baseUrl.replace(/\/+$/, '');
            const encName = encodeURIComponent(fileName);
            const text = [
              `StreamVault Permanent Link Created (Never Expires):`,
              `Browser Player: ${origin}/f/${code}`,
              `VLC / Direct Stream: ${origin}/api/files/stream/${code}/${encName}`,
              `Download: ${origin}/api/files/stream/${code}/${encName}?download=1`,
            ].join('\n');

            await fetch(
              `https://api.telegram.org/bot${encodeURIComponent(this.botToken)}/sendMessage`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  chat_id: msg.chat.id,
                  reply_to_message_id: msg.message_id,
                  text,
                }),
                signal: AbortSignal.timeout(10000),
              },
            ).catch(() => undefined);
          }
        } catch {
          await new Promise((r) => setTimeout(r, 4000));
        }
      }
    };

    void runLoop();
    return () => {
      stopped = true;
    };
  }
}

export interface ParsedTelegramPostUrl {
  isPrivate: boolean;
  channelDigits?: string;
  username?: string;
  mtprotoPeer: string;
  botChatId: string;
  messageId: number;
}

/**
 * Parses public (https://t.me/<user>/<msgId>) and private (https://t.me/c/<channelId>/<msgId>)
 * Telegram post links, with or without thread/topic IDs or query strings.
 */
export function parseTelegramPostUrl(rawUrl: string): ParsedTelegramPostUrl | null {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return null;
  const normalized = /^(?:t\.me|telegram\.me)\//i.test(trimmed) ? `https://${trimmed}` : trimmed;

  const privMatch = normalized.match(
    /^https?:\/\/(?:t\.me|telegram\.me)\/c\/(\d{4,})(?:\/\d+)?\/(\d+)(?:[?#].*)?$/i,
  );
  if (privMatch) {
    const channelDigits = privMatch[1];
    const messageId = Number(privMatch[2]);
    if (!Number.isInteger(messageId) || messageId <= 0) return null;
    const peer = `-100${channelDigits}`;
    return {
      isPrivate: true,
      channelDigits,
      mtprotoPeer: peer,
      botChatId: peer,
      messageId,
    };
  }

  const pubMatch = normalized.match(
    /^https?:\/\/(?:t\.me|telegram\.me)\/(?:s\/)?([a-zA-Z0-9_]{4,})(?:\/\d+)?\/(\d+)(?:[?#].*)?$/i,
  );
  if (!pubMatch || pubMatch[1].toLowerCase() === 'c') return null;

  const username = pubMatch[1];
  const messageId = Number(pubMatch[2]);
  if (!Number.isInteger(messageId) || messageId <= 0) return null;

  return {
    isPrivate: false,
    username,
    mtprotoPeer: username,
    botChatId: `@${username}`,
    messageId,
  };
}

export const telegramStorage = new DirectTelegramStorage();
