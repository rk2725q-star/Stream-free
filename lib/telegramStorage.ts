import fs from 'node:fs';
import path from 'node:path';
import { Api, TelegramClient, password as tgPassword } from 'telegram';
import { CustomFile } from 'telegram/client/uploads';
import { StringSession } from 'telegram/sessions';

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

function getApiCredentials(): { apiId: number; apiHash: string } | null {
  const rawId = Number(process.env.TELEGRAM_API_ID || '');
  const apiHash = (process.env.TELEGRAM_API_HASH || '').trim();
  if (!Number.isInteger(rawId) || rawId <= 0 || !apiHash) {
    return null;
  }
  return { apiId: rawId, apiHash };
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
  return 'me';
}

function saveFallbackTargetChat(target: string): void {
  try {
    fs.writeFileSync(TARGET_FALLBACK_FILE, JSON.stringify({ target_chat: target }), 'utf8');
  } catch {
    // Non-fatal
  }
}

class DirectTelegramStorage {
  private sessionString: string = loadInitialSessionString();
  private targetChat: string = loadInitialTargetChat();
  private client: TelegramClient | null = null;
  private connectPromise: Promise<TelegramClient> | null = null;
  private readonly kvLocks = new Map<string, Promise<unknown>>();

  public hasApiCredentials(): boolean {
    return getApiCredentials() !== null;
  }

  public getTargetChat(): string {
    return this.targetChat;
  }

  public getSessionString(): string {
    return this.sessionString;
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

  private makeClient(sessionStr: string): TelegramClient {
    const creds = getApiCredentials();
    if (!creds) {
      throw new Error('TELEGRAM_API_ID and TELEGRAM_API_HASH must be configured in environment variables.');
    }
    const client = new TelegramClient(new StringSession(sessionStr), creds.apiId, creds.apiHash, {
      connectionRetries: 2,
      useWSS: false,
    });
    client.setLogLevel('none' as never);
    return client;
  }

  private async getConnectedClient(): Promise<TelegramClient> {
    if (!this.sessionString) {
      throw new Error('TELEGRAM_SESSION_STRING is not configured yet.');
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

  private async resetClient(): Promise<void> {
    if (this.client) {
      await this.client.disconnect().catch(() => undefined);
      this.client = null;
    }
  }

  private async resolveTarget(client: TelegramClient, targetRaw = this.targetChat): Promise<string | Api.TypeInputPeer> {
    const val = (targetRaw || 'me').trim();
    if (!val || val.toLowerCase() === 'me') return 'me';
    const parsed = /^-?\d+$/.test(val) ? Number(val) : val;
    try {
      return await client.getInputEntity(parsed);
    } catch {
      await client.getDialogs({ limit: 150 });
      return await client.getInputEntity(parsed);
    }
  }

  public async getStatus(): Promise<TelegramLinkStatus> {
    const creds = getApiCredentials();
    if (!creds) {
      return {
        apiConfigured: false,
        configured: false,
        connected: false,
        target_chat: this.targetChat,
        sessionPersistedInEnv: Boolean((process.env.TELEGRAM_SESSION_STRING || '').trim()),
        user: null,
        error: 'Set TELEGRAM_API_ID and TELEGRAM_API_HASH in environment variables.',
      };
    }

    if (!this.sessionString) {
      return {
        apiConfigured: true,
        configured: false,
        connected: false,
        target_chat: this.targetChat,
        sessionPersistedInEnv: false,
        user: null,
      };
    }

    try {
      const client = await this.getConnectedClient();
      const me = (await client.getMe()) as Api.User;
      return {
        apiConfigured: true,
        configured: true,
        connected: true,
        target_chat: this.targetChat,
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
      return {
        apiConfigured: true,
        configured: true,
        connected: false,
        target_chat: this.targetChat,
        sessionPersistedInEnv: Boolean((process.env.TELEGRAM_SESSION_STRING || '').trim()),
        user: null,
        error: err instanceof Error ? err.message : 'Telegram connection failed',
      };
    }
  }

  public async sendCode(phone: string): Promise<{
    success: boolean;
    phone_code_hash: string;
    session_string: string;
  }> {
    const creds = getApiCredentials();
    if (!creds) {
      throw new Error('TELEGRAM_API_ID and TELEGRAM_API_HASH must be configured.');
    }
    const client = this.makeClient('');
    try {
      await client.connect();
      const { phoneCodeHash } = await client.sendCode(creds, phone.trim());
      const sessionString = readClientSessionString(client);
      return {
        success: true,
        phone_code_hash: phoneCodeHash,
        session_string: sessionString,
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
    const client = this.makeClient(params.sessionString);
    try {
      await client.connect();
      try {
        await client.invoke(
          new Api.auth.SignIn({
            phoneNumber: params.phone.trim(),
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
    const clean = (nextTarget || 'me').trim() || 'me';
    const client = await this.getConnectedClient();
    await this.resolveTarget(client, clean);
    this.targetChat = clean;
    saveFallbackTargetChat(clean);
    return clean;
  }

  public async kvGet<T>(key: string): Promise<{ found: boolean; data: T | null }> {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(key)) {
      throw new Error('Invalid KV key.');
    }
    return this.runWithKeyLock(key, async () => {
      const client = await this.getConnectedClient();
      const target = await this.resolveTarget(client);
      const marker = `SV_KV:${key}`;

      let foundMsg: Api.Message | undefined;
      const searched = await client.getMessages(target, { search: marker, limit: 15 });
      foundMsg = searched.find(
        (m) => m instanceof Api.Message && Boolean(m.document) && (m.message || '').trim() === marker,
      );

      if (!foundMsg) {
        const recent = await client.getMessages(target, { limit: 80 });
        foundMsg = recent.find(
          (m) => m instanceof Api.Message && Boolean(m.document) && (m.message || '').trim() === marker,
        );
      }

      if (!foundMsg) {
        return { found: false, data: null };
      }

      const downloaded = await client.downloadMedia(foundMsg, {});
      if (!Buffer.isBuffer(downloaded)) {
        return { found: false, data: null };
      }

      const parsed = JSON.parse(downloaded.toString('utf8')) as T;
      return { found: true, data: parsed };
    });
  }

  public async kvPut(key: string, data: unknown): Promise<{ messageId: number; bytes: number }> {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(key)) {
      throw new Error('Invalid KV key.');
    }
    return this.runWithKeyLock(key, async () => {
      const client = await this.getConnectedClient();
      const target = await this.resolveTarget(client);
      const marker = `SV_KV:${key}`;
      const jsonBuf = Buffer.from(JSON.stringify(data), 'utf8');
      const fileName = `sv_kv_${key}.json`;

      const sent = await client.sendFile(target, {
        file: new CustomFile(fileName, jsonBuf.length, '', jsonBuf),
        caption: marker,
        forceDocument: true,
        attributes: [new Api.DocumentAttributeFilename({ fileName })],
      });

      try {
        const older = await client.getMessages(target, { search: marker, limit: 20 });
        const staleIds = older
          .filter(
            (m) =>
              m instanceof Api.Message &&
              m.id !== sent.id &&
              Boolean(m.document) &&
              (m.message || '').trim() === marker,
          )
          .map((m) => m.id);
        if (staleIds.length > 1) {
          await client.deleteMessages(target, staleIds.slice(1), { revoke: true });
        }
      } catch {
        // Non-fatal cleanup
      }

      return { messageId: sent.id, bytes: jsonBuf.length };
    });
  }

  public async uploadMedia(buffer: Buffer, fileName: string, mimeType: string): Promise<{ messageId: number }> {
    const client = await this.getConnectedClient();
    const target = await this.resolveTarget(client);
    const sent = await client.sendFile(target, {
      file: new CustomFile(fileName, buffer.length, '', buffer),
      caption: `SV_THUMB:${fileName}`,
      forceDocument: true,
      attributes: [new Api.DocumentAttributeFilename({ fileName })],
      workers: 1,
    });
    void mimeType;
    return { messageId: sent.id };
  }

  public async downloadMediaById(
    messageId: number,
  ): Promise<{ buffer: Buffer; mimeType: string; fileName: string } | null> {
    const client = await this.getConnectedClient();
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
  }
}

export const telegramStorage = new DirectTelegramStorage();
