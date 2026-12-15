import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface EncryptedVaultEnvelope {
  v: 'SV_ENC_256_V1';
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  ct: string;
}

const LOCAL_KEY_FILE = path.resolve(process.cwd(), 'data', '.vault-master-key');
let cachedMasterKey: Buffer | null = null;

/**
 * Derives a deterministic 256-bit (32-byte) AES-GCM encryption key for user accounts,
 * vault configs, and session claims.
 */
export function getMasterVaultKey(): Buffer {
  if (cachedMasterKey) return cachedMasterKey;

  const seed = [
    process.env.ENCRYPTION_KEY || '',
    process.env.SESSION_SECRET || '',
    process.env.ADMIN_SECRET || '',
    process.env.TELEGRAM_BOT_TOKEN || '',
    process.env.STORAGE_CHANNEL_ID || '',
    process.env.TELEGRAM_API_ID || '',
    process.env.TELEGRAM_API_HASH || '',
    process.env.TELEGRAM_SESSION_STRING || '',
  ]
    .map((s) => s.trim())
    .filter(Boolean)
    .join('|');

  if (seed) {
    cachedMasterKey = crypto.scryptSync(seed, 'streamvault-aes-256-gcm-v1', 32);
    return cachedMasterKey;
  }

  try {
    if (fs.existsSync(LOCAL_KEY_FILE)) {
      const hex = fs.readFileSync(LOCAL_KEY_FILE, 'utf8').trim();
      if (/^[a-f0-9]{64}$/i.test(hex)) {
        cachedMasterKey = Buffer.from(hex, 'hex');
        return cachedMasterKey;
      }
    }
    const generated = crypto.randomBytes(32);
    fs.mkdirSync(path.dirname(LOCAL_KEY_FILE), { recursive: true });
    fs.writeFileSync(LOCAL_KEY_FILE, generated.toString('hex'), { encoding: 'utf8', mode: 0o600 });
    cachedMasterKey = generated;
    return cachedMasterKey;
  } catch {
    cachedMasterKey = crypto.randomBytes(32);
    return cachedMasterKey;
  }
}

export function isEncryptedVaultEnvelope(val: unknown): val is EncryptedVaultEnvelope {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const obj = val as Record<string, unknown>;
  return (
    obj.v === 'SV_ENC_256_V1' &&
    obj.alg === 'aes-256-gcm' &&
    typeof obj.iv === 'string' &&
    typeof obj.tag === 'string' &&
    typeof obj.ct === 'string'
  );
}

/**
 * Encrypts any JSON-serializable payload with AES-256-GCM (256-bit key, 96-bit random IV,
 * 128-bit authentication tag).
 */
export function encryptVaultPayload(value: unknown): EncryptedVaultEnvelope {
  const key = getMasterVaultKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plainBuf = Buffer.from(JSON.stringify(value), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 'SV_ENC_256_V1',
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: encrypted.toString('base64'),
  };
}

/**
 * Decrypts an AES-256-GCM envelope; passes through unencrypted legacy values
 * so existing installations migrate seamlessly on next write.
 */
export function decryptVaultPayload<T = unknown>(input: unknown): T {
  if (!isEncryptedVaultEnvelope(input)) {
    return input as T;
  }
  const key = getMasterVaultKey();
  const iv = Buffer.from(input.iv, 'base64');
  const tag = Buffer.from(input.tag, 'base64');
  const ct = Buffer.from(input.ct, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
  return JSON.parse(plain.toString('utf8')) as T;
}

export function obfuscateKvKey(key: string): string {
  return crypto.createHash('sha256').update(`sv_kv_obf:${key}`).digest('hex').slice(0, 16);
}
