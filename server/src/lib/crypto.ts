// Field-level encryption for sensitive values at rest (seller bank account numbers, login codes).
// AES-256-GCM with a fresh random 96-bit IV per value; the auth tag makes any tampering detectable.
// Stored format: "v1.<iv>.<tag>.<ciphertext>" (base64url parts). The version prefix leaves room for key rotation.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Accepts config.dataEncryptionKey (64 hex chars) or a raw 32-byte key. */
function toKey(key: string | Buffer): Buffer {
  const buf = typeof key === 'string' ? (/^[0-9a-fA-F]{64}$/.test(key) ? Buffer.from(key, 'hex') : null) : key;
  if (!buf || buf.length !== 32) throw new Error('Data encryption key must be 32 bytes (DATA_ENCRYPTION_KEY: 64 hex characters)');
  return buf;
}

/**
 * Encrypts a UTF-8 string. `context` is bound to the ciphertext as additional authenticated data,
 * so a value copied onto another record (e.g. another seller's row) fails to decrypt.
 */
export function encryptField(key: string | Buffer, plaintext: string, context: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', toKey(key), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [VERSION, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ciphertext.toString('base64url')].join('.');
}

/** Reverses encryptField. Throws if the key, the context or the stored value doesn't match. */
export function decryptField(key: string | Buffer, sealed: string, context: string): string {
  const parts = sealed.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) throw new Error('Unsupported encrypted value');
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error('Malformed encrypted value');
  const decipher = createDecipheriv('aes-256-gcm', toKey(key), iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(context, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64url')), decipher.final()]).toString('utf8');
}

/** AAD context for a seller's bank account number. */
export const sellerBankContext = (sellerId: string) => `seller-bank:${sellerId}`;

/** AAD context for a pending login code (otp_codes.code). */
export const otpContext = (phone: string) => `otp:${phone}`;
