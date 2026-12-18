/**
 * Credential encryption (docs/security/KEY_MANAGEMENT.md): authenticated encryption that fails closed,
 * keys that must look random and are never quoted, ciphertexts bound to their row, and a startup check that says
 * when the configured keys cannot read what is stored.
 */
import { createCipheriv, randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { readConfig } from '../src/config.js';
import { addSlackChannel, channelAad } from '../src/orgs.js';
import { checkStoredSecrets, rotateStoredSecrets } from '../src/rotate.js';
import { decrypt, encrypt, parseKeyring } from '../src/secrets.js';
import { startHub } from './helpers.js';

const k1 = randomBytes(32);
const k2 = randomBytes(32);
const b64 = (k: Buffer) => k.toString('base64');
const WEBHOOK = 'https://hooks.slack.com/services/T000/B000/HardeningSecret';

describe('encryption fails closed', () => {
  const stored = encrypt(k1, 'rk_test_secret', 'project:p:stripe-key');

  it('any changed byte (IV, tag or body) is refused, never returned', () => {
    const raw = Buffer.from(stored.slice(3), 'base64');
    for (const at of [0, 11, 12, 27, 28, raw.length - 1]) {
      const bad = Buffer.from(raw);
      bad[at] = bad[at]! ^ 0x01;
      expect(() => decrypt(k1, `v2:${bad.toString('base64')}`, 'project:p:stripe-key'), `byte ${at}`).toThrow('no key decrypts this ciphertext');
    }
  });

  it('a cut ciphertext, an unknown format and a plaintext are refused: there is no plaintext fallback', () => {
    expect(() => decrypt(k1, `v2:${Buffer.from(stored.slice(3), 'base64').subarray(0, 20).toString('base64')}`, 'project:p:stripe-key')).toThrow('ciphertext too short');
    expect(() => decrypt(k1, WEBHOOK, 'project:p:stripe-key')).toThrow('unknown ciphertext format');
    expect(() => decrypt(k1, 'rk_test_secret', 'project:p:stripe-key')).toThrow('unknown ciphertext format');
    // No row named: refused, also for a caller that is not type-checked.
    expect(() => decrypt(k1, stored, '')).toThrow('needs its associated data');
    expect(() => (decrypt as (k: Buffer, s: string) => string)(k1, stored)).toThrow('needs its associated data');
  });

  it('every encryption uses a fresh IV: the same secret never gives the same ciphertext', () => {
    const ivs = new Set(Array.from({ length: 200 }, () => Buffer.from(encrypt(k1, 'same', 'a').slice(3), 'base64').subarray(0, 12).toString('hex')));
    expect(ivs.size).toBe(200);
  });

  it('a Slack webhook is bound to its channel: copied onto another channel it does not decrypt', () => {
    const c = encrypt(k1, WEBHOOK, channelAad('11111111-1111-4111-8111-111111111111'));
    expect(decrypt(k1, c, channelAad('11111111-1111-4111-8111-111111111111'))).toBe(WEBHOOK);
    expect(() => decrypt(k1, c, channelAad('22222222-2222-4222-8222-222222222222'))).toThrow('no key decrypts');
  });
});

describe('keys', () => {
  it('refuses keys that are not random, and never quotes a key in an error', () => {
    const weak = [Buffer.alloc(32, 7), Buffer.from('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), Buffer.from('0123456789abcdef0123456789abcdef'.slice(0, 32).replace(/[a-f]/g, '0'))];
    for (const k of weak) {
      expect(() => parseKeyring(b64(k), undefined)).toThrow('not random enough');
      expect(() => parseKeyring(b64(k1), b64(k))).toThrow('not random enough');
    }
    for (const env of [{ HUB_ENCRYPTION_KEY: b64(Buffer.alloc(32, 7)) }, { HUB_ENCRYPTION_KEY: 'c2hvcnQ=' }, { HUB_ENCRYPTION_KEY: b64(k1), HUB_ENCRYPTION_KEYS_PREVIOUS: Buffer.from('not-a-key').toString('base64') }]) {
      const c = readConfig(env);
      expect(c.errors.length).toBeGreaterThan(0);
      const said = [...c.errors, ...c.warnings].join('\n');
      for (const v of Object.values(env)) expect(said).not.toContain(v);
    }
  });

  it('a random key is accepted', () => {
    for (let i = 0; i < 50; i++) expect(parseKeyring(b64(randomBytes(32)), undefined)).toBeDefined();
  });
});

describe('stored credentials and the configured keys', () => {
  let hub: Awaited<ReturnType<typeof startHub>>;
  let orgId: string;
  let userId: string;
  beforeAll(async () => {
    hub = await startHub({ encryptionKey: k1 });
    orgId = (await (await new hub.Browser().signIn('owner@keys.test')).setUp('Keys Co')).orgId;
    userId = (await hub.db.system((tx) => tx.query<{ id: string }>("select id from users where email = 'owner@keys.test'")))[0]!.id;
    await addSlackChannel(hub.db, orgId, userId, 'Billing', WEBHOOK, k1);
  }, 60_000);

  it('new Slack webhooks are stored bound to their channel (v2), never in plaintext', async () => {
    const [ch] = await hub.db.system((tx) => tx.query<{ id: string; target_encrypted: string }>('select id, target_encrypted from notification_channels'));
    expect(ch!.target_encrypted.startsWith('v2:')).toBe(true);
    expect(ch!.target_encrypted).not.toContain('hooks.slack.com');
    expect(decrypt(k1, ch!.target_encrypted, channelAad(ch!.id))).toBe(WEBHOOK);
  });

  it('the startup check counts what the keys cannot read, under no key, the wrong key, and a previous key', async () => {
    expect(await checkStoredSecrets(hub.db, { current: k1, previous: [] })).toEqual({ stored: 1, undecryptable: 0, underPreviousKey: 0 });
    expect(await checkStoredSecrets(hub.db, undefined)).toEqual({ stored: 1, undecryptable: 1, underPreviousKey: 0 });
    expect(await checkStoredSecrets(hub.db, { current: k2, previous: [] })).toEqual({ stored: 1, undecryptable: 1, underPreviousKey: 0 });
    expect(await checkStoredSecrets(hub.db, { current: k2, previous: [k1] })).toEqual({ stored: 1, undecryptable: 0, underPreviousKey: 1 });
  });

  it('a value in the earlier format with no row binding (v1) is not read: the startup check counts it, rotation lists it and leaves it', async () => {
    const [ch] = await hub.db.system((tx) => tx.query<{ id: string }>('select id from notification_channels'));
    // Made here as the earlier format was: the same cipher and key, no associated data.
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', k1, iv, { authTagLength: 16 });
    const body = Buffer.concat([cipher.update(WEBHOOK, 'utf8'), cipher.final()]);
    const v1 = `v1:${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')}`;
    expect(() => decrypt(k1, v1, channelAad(ch!.id))).toThrow('unknown ciphertext format');
    // Relabelled as the current format it still does not decrypt: it was never bound to this row.
    expect(() => decrypt(k1, `v2:${v1.slice(3)}`, channelAad(ch!.id))).toThrow('no key decrypts this ciphertext');
    await hub.db.system((tx) => tx.query('update notification_channels set target_encrypted = $2 where id = $1', [ch!.id, v1]));
    expect(await checkStoredSecrets(hub.db, { current: k1, previous: [] })).toEqual({ stored: 1, undecryptable: 1, underPreviousKey: 0 });
    expect(await rotateStoredSecrets(hub.db, { current: k1, previous: [] })).toEqual({ checked: 1, rotated: 0, current: 0, failed: [`notification_channels ${ch!.id} target_encrypted`] });
    const [after] = await hub.db.system((tx) => tx.query<{ target_encrypted: string }>('select target_encrypted from notification_channels'));
    expect(after!.target_encrypted).toBe(v1);
  });
});
