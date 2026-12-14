/**
 * `npm run rotate-keys -w @kirbege/hub`: re-encrypt stored credentials under the current HUB_ENCRYPTION_KEY.
 * Reads the same environment as the server (DATABASE_URL, or HUB_DATA_DIR for the embedded database). Prints counts
 * only. Exit 1 when some credential could not be decrypted with any key given.
 */
import { createPgliteDb, createPostgresDb } from './db.js';
import { rotateStoredSecrets } from './rotate.js';
import { parseKeyring } from './secrets.js';

const env = process.env;
const key = parseKeyring(env.HUB_ENCRYPTION_KEY, env.HUB_ENCRYPTION_KEYS_PREVIOUS);
if (!key) {
  console.error('Set HUB_ENCRYPTION_KEY to the new key, and HUB_ENCRYPTION_KEYS_PREVIOUS to the old one(s).');
  process.exit(2);
}
const db = env.DATABASE_URL ? await createPostgresDb(env.DATABASE_URL) : await createPgliteDb(env.HUB_DATA_DIR ?? './.hub-data');
const r = await rotateStoredSecrets(db, key);
console.log(`Checked ${r.checked} stored credentials: ${r.rotated} re-encrypted under the current key, ${r.upgraded} rewritten in the row-bound format, ${r.current} already current, ${r.failed.length} could not be decrypted.`);
for (const f of r.failed) console.log(`  not decrypted: ${f}`);
if (r.failed.length === 0 && key.previous.length) console.log('Nothing is left under a previous key: HUB_ENCRYPTION_KEYS_PREVIOUS can be removed after the hub restarts with the new key.');
await db.close();
process.exit(r.failed.length ? 1 : 0);
