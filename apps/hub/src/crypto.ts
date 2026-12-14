import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

const SECRET_CHARS = 43;

/**
 * 43 base62 characters, each uniformly random (256 bits in all), with a prefix that says what the secret is (helps
 * secret scanners). Bytes of 248 and above are thrown away: 248 is the largest multiple of 62 a byte can hold, so
 * `b % 62` over the rest favours no character.
 */
export function newSecret(prefix: string): string {
  let out = '';
  while (out.length < SECRET_CHARS) {
    for (const b of randomBytes(SECRET_CHARS)) {
      if (b < 248 && out.length < SECRET_CHARS) out += ALPHABET[b % 62];
    }
  }
  return `${prefix}${out}`;
}

/** Secrets are stored only as this hash. They are high-entropy, so a plain SHA-256 cannot be brute-forced. */
export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const uuid = (): string => randomUUID();
