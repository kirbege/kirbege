/**
 * Encryption key rotation (B17): previous keys decrypt only, the current key encrypts, and rotation re-encrypts every
 * stored credential under the current key, with an audit entry of counts and never a plaintext.
 */
import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { keyAad, refreshAad, saveStripeKey } from '../src/hosted-scan.js';
import { addSlackChannel, channelAad } from '../src/orgs.js';
import { rotateStoredSecrets } from '../src/rotate.js';
import { decrypt, decryptWithIndex, encrypt, parseKeyring } from '../src/secrets.js';
import { startHub } from './helpers.js';

const k1 = randomBytes(32);
const k2 = randomBytes(32);
const b64 = (k: Buffer) => k.toString('base64');

describe('keyring', () => {
  it('encrypts with the current key and decrypts with any', () => {
    const ring = { current: k2, previous: [k1] };
    const old = encrypt(k1, 'secret', 'project:x:stripe-key');
    expect(decryptWithIndex(ring, old, 'project:x:stripe-key')).toEqual({ plaintext: 'secret', keyIndex: 1 });
    const fresh = encrypt(ring, 'secret', 'project:x:stripe-key');
    expect(decryptWithIndex(ring, fresh, 'project:x:stripe-key')).toEqual({ plaintext: 'secret', keyIndex: 0 });
    expect(decrypt(k2, fresh, 'project:x:stripe-key')).toBe('secret');
    expect(() => decrypt(k1, fresh, 'project:x:stripe-key')).toThrow('no key decrypts this ciphertext');
    expect(() => decrypt(ring, old, 'project:y:stripe-key')).toThrow('no key decrypts this ciphertext');
  });

  it('reads the keys from the environment and refuses bad ones', () => {
    expect(parseKeyring(undefined, undefined)).toBeUndefined();
    expect(parseKeyring(b64(k2), `${b64(k1)}, ${b64(k2)}`)).toEqual({ current: k2, previous: [k1] });
    expect(() => parseKeyring(undefined, b64(k1))).toThrow('HUB_ENCRYPTION_KEYS_PREVIOUS needs HUB_ENCRYPTION_KEY');
    expect(() => parseKeyring(b64(k2), 'c2hvcnQ=')).toThrow('must list 32-byte keys');
  });
});

describe('rotating stored credentials', () => {
  let hub: Awaited<ReturnType<typeof startHub>>;
  beforeAll(async () => { hub = await startHub({ encryptionKey: k1 }); }, 60_000);

  it('re-encrypts webhooks, Stripe keys and refresh tokens under the new key, once, and audits counts', async () => {
    const owner = await new hub.Browser().signIn('owner@rotate.test');
    const org = await owner.setUp('Rotate Co');
    const [{ id: projectId }] = await hub.db.tenant(org.orgId, (tx) => tx.query<{ id: string }>('select id from projects')) as [{ id: string }];
    const userId = (await hub.db.system((tx) => tx.query<{ id: string }>("select id from users where email = 'owner@rotate.test'")))[0]!.id;
    await addSlackChannel(hub.db, org.orgId, userId, 'Billing', 'https://hooks.slack.com/services/T000/B000/XXXX', k1);
    await saveStripeKey(hub.db, org.orgId, projectId, userId, `rk_test_${'a'.repeat(30)}`, k1);
    await hub.db.system((tx) => tx.query('update projects set stripe_refresh_encrypted = $2 where id = $1', [projectId, encrypt(k1, 'rt_refresh', refreshAad(projectId))]));
    // An undecryptable value is reported by where it is, never by what it holds.
    const stranger = await (await new hub.Browser().signIn('owner@stranger.test')).setUp('Stranger Co');
    const [{ id: strangerProject }] = await hub.db.tenant(stranger.orgId, (tx) => tx.query<{ id: string }>('select id from projects')) as [{ id: string }];
    await hub.db.system((tx) => tx.query('update projects set stripe_key_encrypted = $2 where id = $1', [strangerProject, encrypt(randomBytes(32), 'lost', keyAad(strangerProject))]));

    const ring = { current: k2, previous: [k1] };
    const first = await rotateStoredSecrets(hub.db, ring);
    expect(first).toEqual({ checked: 4, rotated: 3, current: 0, upgraded: 0, failed: [`projects ${strangerProject} stripe_key_encrypted`] });
    const [p] = await hub.db.system((tx) => tx.query<{ stripe_key_encrypted: string; stripe_refresh_encrypted: string }>('select stripe_key_encrypted, stripe_refresh_encrypted from projects where id = $1', [projectId]));
    const [ch] = await hub.db.system((tx) => tx.query<{ id: string; target_encrypted: string }>('select id, target_encrypted from notification_channels where org_id = $1', [org.orgId]));
    expect(decrypt(k2, p!.stripe_key_encrypted, keyAad(projectId))).toBe(`rk_test_${'a'.repeat(30)}`);
    expect(decrypt(k2, p!.stripe_refresh_encrypted, refreshAad(projectId))).toBe('rt_refresh');
    expect(decrypt(k2, ch!.target_encrypted, channelAad(ch!.id))).toBe('https://hooks.slack.com/services/T000/B000/XXXX');
    const entries = await hub.db.tenant(org.orgId, (tx) => tx.query<{ action: string; actor_type: string; detail: Record<string, unknown> }>("select action, actor_type, detail from audit_log where action = 'encryption.rotated'"));
    expect(entries).toEqual([{ action: 'encryption.rotated', actor_type: 'system', detail: { credentials: 3 } }]);

    const second = await rotateStoredSecrets(hub.db, ring);
    expect(second).toMatchObject({ checked: 4, rotated: 0, current: 3 });
  });
});
