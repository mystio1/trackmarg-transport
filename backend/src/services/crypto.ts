// AES-256-GCM encryption for secrets stored at rest in the DB. Currently only used by the
// reminder gateway password, but kept general so other secrets can share it.
//
// Format of the serialized ciphertext: base64(iv)|base64(tag)|base64(ciphertext). The pipe
// separator is intentional — '.' would collide with base64url padding; '|' is plain base64-safe.
// The IV is random per encryption (12 bytes, GCM standard); the tag is 16 bytes. The key comes
// from REMINDER_ENC_KEY in env: either a base64 string decoding to 32 bytes, or a hex string of
// 64 hex chars. Any other length throws at startup time, loudly, rather than silently truncating.

import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { config } from '../env.js';

const IV_LEN = 12;
const KEY_LEN = 32;
const SEP = '|';

// Lazy so tests can inject REMINDER_ENC_KEY before importing. Throws if called without a key.
let cachedKey: Buffer | null = null;
function key(): Buffer {
  if (cachedKey) return cachedKey;
  const raw = config.reminderEncKey;
  if (!raw) throw new Error('REMINDER_ENC_KEY is not set. See .env.example.');
  // Try base64 then hex.
  let buf: Buffer | null = null;
  try {
    const b = Buffer.from(raw, 'base64');
    if (b.length === KEY_LEN) buf = b;
  } catch { /* fall through */ }
  if (!buf && /^[0-9a-fA-F]{64}$/.test(raw)) buf = Buffer.from(raw, 'hex');
  if (!buf) {
    throw new Error(
      `REMINDER_ENC_KEY must decode to exactly ${KEY_LEN} bytes (base64 or hex). ` +
      `Generate one with: openssl rand -base64 32`,
    );
  }
  cachedKey = buf;
  return buf;
}

export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64'), tag.toString('base64'), enc.toString('base64')].join(SEP);
}

export function decryptSecret(serialized: string): string {
  const parts = serialized.split(SEP);
  if (parts.length !== 3) throw new Error('Malformed ciphertext');
  const [ivB64, tagB64, encB64] = parts;
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const enc = Buffer.from(encB64, 'base64');
  if (iv.length !== IV_LEN) throw new Error('Invalid IV length');
  const decipher = createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  const dec = Buffer.concat([decipher.update(enc), decipher.final()]);
  return dec.toString('utf8');
}

// Only to be called from startup — ensures the key is configured correctly, fail-fast, so a
// missing or wrong-length key is caught on process start rather than at first use.
export function assertCryptoKeyConfigured(): void {
  if (!config.reminderEncKey) return; // reminders are optional; adapter will refuse to send without it.
  key(); // throws if malformed
}

// For tests: drop the cached key so a fresh key from env takes effect.
export function resetCryptoKeyCache(): void {
  cachedKey = null;
}
