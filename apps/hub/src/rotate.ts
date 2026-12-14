/**
 * Encryption key rotation: re-encrypts every credential the hub stores (Slack webhooks, pasted Stripe keys, Stripe
 * refresh tokens) under the current key. Run it after making a new HUB_ENCRYPTION_KEY current and moving the old one
 * to HUB_ENCRYPTION_KEYS_PREVIOUS; once it reports nothing left under a previous key, remove the previous keys.
 * Plaintext never leaves this process and is never logged. Each organization whose credentials changed gets an audit
 * entry with counts only.
 */
import type { Db } from './db.js';
import { keyAad, refreshAad } from './hosted-scan.js';
import { audit, channelAad } from './orgs.js';
import { decryptWithIndex, encrypt, type Keyring } from './secrets.js';

export interface RotationReport {
  /** Ciphertexts read. */
  checked: number;
  /** Re-encrypted under the current key (they were under a previous one). */
  rotated: number;
  /** Already under the current key. */
  current: number;
  /** Under the current key but in the old format without associated data (v1): rewritten as v2, bound to its row. */
  upgraded: number;
  /** No key decrypts them: listed by table, row and column, never by content. */
  failed: string[];
}

export async function rotateStoredSecrets(db: Db, key: Keyring): Promise<RotationReport> {
  const report: RotationReport = { checked: 0, rotated: 0, current: 0, upgraded: 0, failed: [] };
  await db.system(async (tx) => {
    const perOrg = new Map<string, number>();
    const one = async (where: string, orgId: string, stored: string, aad: string | undefined, write: (c: string) => Promise<unknown>) => {
      report.checked++;
      let r;
      try { r = decryptWithIndex(key, stored, aad); } catch { report.failed.push(where); return; }
      const legacy = aad !== undefined && stored.startsWith('v1:');
      if (r.keyIndex === 0 && !legacy) { report.current++; return; }
      await write(encrypt(key, r.plaintext, aad));
      if (r.keyIndex === 0) report.upgraded++; else report.rotated++;
      perOrg.set(orgId, (perOrg.get(orgId) ?? 0) + 1);
    };
    const channels = await tx.query<{ id: string; org_id: string; target_encrypted: string }>('select id, org_id, target_encrypted from notification_channels where target_encrypted is not null for update');
    for (const c of channels) {
      await one(`notification_channels ${c.id} target_encrypted`, c.org_id, c.target_encrypted, channelAad(c.id), (v) => tx.query('update notification_channels set target_encrypted = $2 where id = $1', [c.id, v]));
    }
    const projects = await tx.query<{ id: string; org_id: string; stripe_key_encrypted: string | null; stripe_refresh_encrypted: string | null }>(
      'select id, org_id, stripe_key_encrypted, stripe_refresh_encrypted from projects where stripe_key_encrypted is not null or stripe_refresh_encrypted is not null for update');
    for (const p of projects) {
      if (p.stripe_key_encrypted) await one(`projects ${p.id} stripe_key_encrypted`, p.org_id, p.stripe_key_encrypted, keyAad(p.id), (v) => tx.query('update projects set stripe_key_encrypted = $2 where id = $1', [p.id, v]));
      if (p.stripe_refresh_encrypted) await one(`projects ${p.id} stripe_refresh_encrypted`, p.org_id, p.stripe_refresh_encrypted, refreshAad(p.id), (v) => tx.query('update projects set stripe_refresh_encrypted = $2 where id = $1', [p.id, v]));
    }
    for (const [orgId, n] of perOrg) await audit(tx, orgId, { type: 'system', id: 'key-rotation' }, 'encryption.rotated', orgId, { credentials: n });
  });
  return report;
}

export interface StoredSecretsCheck { stored: number; undecryptable: number; underPreviousKey: number }

/**
 * Read-only: how many stored credentials the configured keys can read. Run at startup (server.ts), so a changed or
 * missing key is reported at once, not when the next alert or scan fails. Counts only; nothing is decrypted into a
 * log, and nothing falls back to treating a ciphertext as plaintext.
 */
export async function checkStoredSecrets(db: Db, key: Keyring | undefined): Promise<StoredSecretsCheck> {
  const rows = await db.system((tx) => tx.query<{ v: string; aad: string }>(
    `select target_encrypted as v, 'channel:' || id || ':slack' as aad from notification_channels where target_encrypted is not null
     union all select stripe_key_encrypted, 'project:' || id || ':stripe-key' from projects where stripe_key_encrypted is not null
     union all select stripe_refresh_encrypted, 'project:' || id || ':stripe-refresh' from projects where stripe_refresh_encrypted is not null`));
  const out: StoredSecretsCheck = { stored: rows.length, undecryptable: 0, underPreviousKey: 0 };
  for (const r of rows) {
    if (!key) { out.undecryptable++; continue; }
    try {
      if (decryptWithIndex(key, r.v, r.aad).keyIndex > 0) out.underPreviousKey++;
    } catch { out.undecryptable++; }
  }
  return out;
}
