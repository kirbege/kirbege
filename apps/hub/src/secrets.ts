/**
 * Encryption for credentials the hub must keep (Slack webhook URLs, Stripe keys and refresh tokens): AES-256-GCM with
 * a key from the environment (HUB_ENCRYPTION_KEY, 32 bytes, base64). The database only ever holds ciphertext; a
 * database leak alone does not reveal them. Format: "v2:" + base64(iv[12] | tag[16] | ciphertext), always with
 * associated data: the row the value belongs to (e.g. "project:<id>:stripe-key"), so a ciphertext copied onto
 * another row will not decrypt there. No other format is read: the earlier "v1:" (no associated data) is refused
 * like any unknown one.
 *
 * Keys come from the environment and are held in this process's memory: this is not a key management service, and
 * anyone who can read the hub's environment can decrypt. docs/security/KEY_MANAGEMENT.md covers loss, rotation and
 * customer-managed secret stores.
 *
 * Key rotation: HUB_ENCRYPTION_KEYS_PREVIOUS holds earlier keys (comma-separated, base64), used only to decrypt.
 * New ciphertext always uses the current key, and `npm run rotate-keys -w @kirbege/hub` re-encrypts everything
 * stored under the current key, after which the previous keys can be removed.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * A key that is obviously not random (32 copies of one byte, a short pattern repeated): 32 random bytes almost
 * never have fewer than 16 distinct values (the chance is below 1 in 10^12). Refused, so a placeholder or a typed
 * phrase cannot become the key. The message never quotes the key.
 */
function weak(key: Buffer): boolean {
  return new Set(key).size < 16;
}

export function parseEncryptionKey(b64: string | undefined): Buffer | undefined {
  if (!b64) return undefined;
  const key = Buffer.from(b64, 'base64');
  if (key.length !== 32) throw new Error('HUB_ENCRYPTION_KEY must be 32 bytes, base64-encoded (openssl rand -base64 32)');
  if (weak(key)) throw new Error('HUB_ENCRYPTION_KEY is not random enough: generate one with openssl rand -base64 32');
  return key;
}

/** The current key, which encrypts, and earlier ones, which only decrypt. */
export interface Keyring { current: Buffer; previous: Buffer[] }
export type EncryptionKey = Buffer | Keyring;
const currentOf = (k: EncryptionKey) => (Buffer.isBuffer(k) ? k : k.current);
const allOf = (k: EncryptionKey) => (Buffer.isBuffer(k) ? [k] : [k.current, ...k.previous]);

/** The keyring from the environment: HUB_ENCRYPTION_KEY, plus HUB_ENCRYPTION_KEYS_PREVIOUS for decrypting only. */
export function parseKeyring(currentB64: string | undefined, previousB64: string | undefined): Keyring | undefined {
  const current = parseEncryptionKey(currentB64);
  const previous = (previousB64 ?? '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const k = Buffer.from(x, 'base64');
    if (k.length !== 32) throw new Error('HUB_ENCRYPTION_KEYS_PREVIOUS must list 32-byte keys, base64-encoded, separated by commas');
    if (weak(k)) throw new Error('HUB_ENCRYPTION_KEYS_PREVIOUS lists a key that is not random enough');
    return k;
  });
  if (!current) {
    if (previous.length) throw new Error('HUB_ENCRYPTION_KEYS_PREVIOUS needs HUB_ENCRYPTION_KEY: the current key encrypts, previous keys only decrypt');
    return undefined;
  }
  return { current, previous: previous.filter((k) => !k.equals(current)) };
}

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Encrypts under the current key, bound to `aad` (which row and column the value is for). */
export function encrypt(key: EncryptionKey, plaintext: string, aad: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', currentOf(key), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `v2:${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')}`;
}

/** Decrypts with the current key, else a previous one. */
export function decrypt(key: EncryptionKey, stored: string, aad: string): string {
  return decryptWithIndex(key, stored, aad).plaintext;
}

/** Decrypts, and says which key did it (0: the current one), so rotation knows what to re-encrypt. */
export function decryptWithIndex(key: EncryptionKey, stored: string, aad: string): { plaintext: string; keyIndex: number } {
  if (!stored.startsWith('v2:')) throw new Error('unknown ciphertext format');
  // Without the row it belongs to, nothing decrypts: a caller that lost it must not fall back to "no binding".
  if (typeof aad !== 'string' || aad === '') throw new Error('this ciphertext needs its associated data');
  const raw = Buffer.from(stored.slice(3), 'base64');
  // IV (12) + tag (16): anything shorter was cut, and must not reach setAuthTag as a shorter, weaker tag.
  if (raw.length < IV_BYTES + TAG_BYTES) throw new Error('ciphertext too short');
  const keys = allOf(key);
  for (let i = 0; i < keys.length; i++) {
    try {
      // authTagLength: GCM would otherwise accept a truncated tag (as short as 4 bytes), which is far easier to forge.
      const decipher = createDecipheriv('aes-256-gcm', keys[i]!, raw.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
      decipher.setAAD(Buffer.from(aad, 'utf8'));
      decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      return { plaintext: Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8'), keyIndex: i };
    } catch { /* the next key */ }
  }
  throw new Error('no key decrypts this ciphertext (a key was removed before rotating, or the data was changed)');
}
