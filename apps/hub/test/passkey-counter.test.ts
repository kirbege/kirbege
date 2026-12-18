/**
 * The passkey signature counter under concurrency. Two sign-ins with one passkey can be in flight at once (two tabs,
 * a double submit): each reads the stored counter, verifies, then writes. The stored counter must never go back,
 * whichever write lands last, and neither valid sign-in may be refused because of the other.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { migrate, type Db, type Tx } from '../src/db.js';
import { uuid } from '../src/crypto.js';
import { authenticationOptions, finishAuthentication, finishRegistration, registrationOptions, relyingParty, removePasskey } from '../src/passkeys.js';
import { BASE, testDb } from './helpers.js';
import { SoftPasskey } from './webauthn-authenticator.js';

const rp = relyingParty(BASE);
const NOW = new Date('2026-12-07T10:00:00Z');
const later = (s: number) => new Date(NOW.getTime() + s * 1000);
const open: Db[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((d) => d.close())); });

async function setUp(registerCounter = 0) {
  const db = await testDb();
  open.push(db);
  await migrate(db);
  const userId = uuid();
  await db.system((tx) => tx.query('insert into users (id, email) values ($1, $2)', [userId, `${userId}@passkey.test`]));
  const pk = new SoftPasskey(rp.id, rp.origin);
  pk.counter = registerCounter;
  const o = await registrationOptions(db, rp, { userId, email: 'x@passkey.test' }, 'session-1', NOW);
  await finishRegistration(db, rp, userId, 'session-1', JSON.parse(pk.register(o)) as RegistrationResponseJSON, 'Laptop', NOW);
  const stored = async () => {
    const [row] = await db.system((tx) => tx.query<{ id: string; counter: string | number; last_used_at: Date | null }>('select id, counter, last_used_at from passkeys where user_id = $1', [userId]));
    return row ? { id: row.id, counter: Number(row.counter), lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : null } : null;
  };
  /** An assertion for a fresh sign-in challenge, with the device's counter at `counter`. */
  const assertion = async (counter: number, at = NOW) => {
    const options = await authenticationOptions(db, rp, 'signin', at);
    return JSON.parse(pk.assert(options, { counter })) as AuthenticationResponseJSON;
  };
  return { db, userId, pk, stored, assertion };
}

/**
 * A database whose next read of the passkey row waits, after reading, until release() is called: the sign-in that
 * made it has read the old counter and has not written yet, exactly the gap in which another sign-in can finish.
 */
function holdAfterRead(db: Db) {
  let armed = true;
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const atGate = new Promise<void>((r) => { reached = r; });
  const held: Db = {
    ...db,
    system: async (fn) => {
      let hold = false;
      const out = await db.system((tx) => fn({
        ...tx,
        query: async <T>(sql: string, params?: unknown[]) => {
          if (armed && /^select id, user_id, public_key/.test(sql)) { armed = false; hold = true; }
          return (tx as Tx).query<T>(sql, params);
        },
      }));
      if (hold) { reached(); await gate; }
      return out;
    },
  };
  return { held, release, atGate };
}

describe('passkey counter', () => {
  it('normal increments are stored, with the time of use', async () => {
    const t = await setUp();
    expect(await t.stored()).toMatchObject({ counter: 0, lastUsedAt: null });
    await expect(finishAuthentication(t.db, rp, 'signin', await t.assertion(1), NOW)).resolves.toMatchObject({ userId: t.userId });
    expect(await t.stored()).toMatchObject({ counter: 1, lastUsedAt: NOW.toISOString() });
    await finishAuthentication(t.db, rp, 'signin', await t.assertion(7), later(60));
    expect(await t.stored()).toMatchObject({ counter: 7, lastUsedAt: later(60).toISOString() });
  });

  it('an older assertion that completes after a newer one does not take the counter back', async () => {
    const t = await setUp();
    await finishAuthentication(t.db, rp, 'signin', await t.assertion(4), NOW);
    const older = await t.assertion(5, later(1));
    const newer = await t.assertion(6, later(2));
    const { held, release, atGate } = holdAfterRead(t.db);
    // The older one reads the stored counter (4) and stops before writing.
    const slow = finishAuthentication(held, rp, 'signin', older, later(1));
    await atGate;
    // The newer one runs from start to finish meanwhile.
    await expect(finishAuthentication(t.db, rp, 'signin', newer, later(2))).resolves.toMatchObject({ userId: t.userId });
    expect((await t.stored())!.counter).toBe(6);
    release();
    // Both were valid when they were made: the late one is not refused, and it does not overwrite the newer state.
    await expect(slow).resolves.toMatchObject({ userId: t.userId });
    expect(await t.stored()).toMatchObject({ counter: 6, lastUsedAt: later(2).toISOString() });
    // The counter still protects: a copy of the device answering with a count already used is refused.
    await expect(finishAuthentication(t.db, rp, 'signin', await t.assertion(6), later(3))).rejects.toThrow(/could not be verified/);
    await expect(finishAuthentication(t.db, rp, 'signin', await t.assertion(5), later(3))).rejects.toThrow(/could not be verified/);
    await expect(finishAuthentication(t.db, rp, 'signin', await t.assertion(7), later(4))).resolves.toMatchObject({ userId: t.userId });
  });

  it('two sign-ins verified at the same moment both succeed and leave the higher counter, whichever writes last', async () => {
    for (const lowerWritesLast of [true, false]) {
      const t = await setUp();
      const [low, high] = [await t.assertion(1), await t.assertion(2)];
      // Both read the stored counter (0) before either writes: neither can know of the other.
      const a = holdAfterRead(t.db);
      const b = holdAfterRead(t.db);
      const first = finishAuthentication(a.held, rp, 'signin', low, later(1));
      await a.atGate;
      const second = finishAuthentication(b.held, rp, 'signin', high, later(2));
      await b.atGate;
      if (lowerWritesLast) { b.release(); await second; a.release(); } else { a.release(); await first; b.release(); }
      expect((await Promise.all([first, second])).map((d) => d.userId)).toEqual([t.userId, t.userId]);
      expect(await t.stored()).toMatchObject({ counter: 2, lastUsedAt: later(2).toISOString() });
    }
  });

  it('many sign-ins started together never leave the counter below the highest one accepted', async () => {
    const t = await setUp();
    const assertions = [];
    for (let n = 1; n <= 8; n++) assertions.push(await t.assertion(n, later(n)));
    // Unordered on purpose. One that starts after a higher count is stored is refused, as WebAuthn asks (it cannot be
    // told from a copied device); the ones accepted must leave the highest of their counts behind.
    const results = await Promise.allSettled(assertions.reverse().map((a, i) => finishAuthentication(t.db, rp, 'signin', a, later(8 - i))));
    const accepted = results.flatMap((r, i) => (r.status === 'fulfilled' ? [8 - i] : []));
    expect(accepted).toContain(8);
    for (const r of results) if (r.status === 'rejected') expect(String(r.reason)).toMatch(/could not be verified/);
    expect((await t.stored())!.counter).toBe(Math.max(...accepted));
  });

  it('a counter going back in order is refused and changes nothing', async () => {
    const t = await setUp();
    await finishAuthentication(t.db, rp, 'signin', await t.assertion(9), NOW);
    await expect(finishAuthentication(t.db, rp, 'signin', await t.assertion(3), later(5))).rejects.toThrow(/could not be verified/);
    expect(await t.stored()).toMatchObject({ counter: 9, lastUsedAt: NOW.toISOString() });
  });

  it('a device that keeps no counter (always 0) signs in every time, also at the same moment', async () => {
    const t = await setUp();
    await expect(finishAuthentication(t.db, rp, 'signin', await t.assertion(0), NOW)).resolves.toMatchObject({ userId: t.userId });
    const [a, b] = [await t.assertion(0), await t.assertion(0)];
    await expect(Promise.all([finishAuthentication(t.db, rp, 'signin', a, later(1)), finishAuthentication(t.db, rp, 'signin', b, later(2))])).resolves.toHaveLength(2);
    expect(await t.stored()).toMatchObject({ counter: 0, lastUsedAt: later(2).toISOString() });
    // Once a device has counted, zero is a step back.
    await finishAuthentication(t.db, rp, 'signin', await t.assertion(2), later(3));
    await expect(finishAuthentication(t.db, rp, 'signin', await t.assertion(0), later(4))).rejects.toThrow(/could not be verified/);
  });

  it('refuses a bad signature and a replayed challenge, and neither moves the counter', async () => {
    const t = await setUp();
    const good = await t.assertion(1);
    const forged = await t.assertion(2);
    const sig = Buffer.from(forged.response.signature, 'base64url');
    sig[sig.length - 1]! ^= 0xff;
    await expect(finishAuthentication(t.db, rp, 'signin', { ...forged, response: { ...forged.response, signature: sig.toString('base64url') } }, NOW)).rejects.toThrow(/could not be verified/);
    expect((await t.stored())!.counter).toBe(0);
    await finishAuthentication(t.db, rp, 'signin', good, NOW);
    await expect(finishAuthentication(t.db, rp, 'signin', good, later(1))).rejects.toThrow(/expired/);
    expect(await t.stored()).toMatchObject({ counter: 1, lastUsedAt: NOW.toISOString() });
  });

  it('a passkey removed while its sign-in is being verified signs nobody in', async () => {
    const t = await setUp();
    const a = await t.assertion(1);
    const { held, release, atGate } = holdAfterRead(t.db);
    const slow = finishAuthentication(held, rp, 'signin', a, NOW);
    await atGate;
    expect(await removePasskey(t.db, t.userId, (await t.stored())!.id)).toBe('Laptop');
    release();
    await expect(slow).rejects.toThrow(/not registered/);
  });
});
