/**
 * Request limits, kept in Postgres: every hub process sees the same counts, a restart forgets nothing, and a flood
 * of new keys cannot clear the table the way it could clear an in-memory map. Keys are SHA-256 hashes of
 * "<limit>:<subject>"; a subject is a project, organization or user id, an email address or a client address,
 * never a token or other credential.
 *
 * Two kinds:
 *   - DbLimiter: a true sliding window, one row per hit. For low-volume limits (sign-in links, sign-in attempts).
 *   - WindowLimiter: one counter row per key and window (rate_limit_counters), with the previous window weighted by
 *     how much of it still overlaps the sliding window. For limits that may see thousands of hits (the API). Waiting
 *     for a window boundary does not reset the count. The estimate assumes the previous window's hits were spread
 *     out: in the worst case (all of them just before the boundary) a sliding window can hold up to, but not quite,
 *     twice the limit. That bounds abuse at under 2x the configured rate; set limits with that in mind.
 *
 * Storage and scaling: both live in the hub's database, so any number of hub processes on one database share them
 * (tests run two apps on one database). Each limited request costs one short transaction. Rows are purged daily.
 * The embedded database (PGlite, no DATABASE_URL) is single-process by design, and so are its limits.
 */
import type { Db } from './db.js';
import { sha256 } from './crypto.js';

export class DbLimiter {
  constructor(private readonly db: Db, readonly name: string, readonly max: number, readonly windowMs: number) {}

  /** True, and the hit recorded, when the key is under its limit in the window ending at `now`. */
  async allow(key: string, now: Date): Promise<boolean> {
    const keyHash = sha256(`${this.name}:${key}`);
    const since = new Date(now.getTime() - this.windowMs);
    return this.db.system(async (tx) => {
      // One key at a time: two processes cannot both see room for the last hit.
      await tx.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`rate:${keyHash}`]);
      const [{ n }] = await tx.query<{ n: number }>('select count(*)::int as n from rate_limit_hits where key_hash = $1 and at > $2', [keyHash, since]) as [{ n: number }];
      if (n >= this.max) return false;
      await tx.query('insert into rate_limit_hits (key_hash, at) values ($1, $2)', [keyHash, now]);
      return true;
    });
  }
}

export interface Limit { max: number; windowMs: number }

/**
 * Every limit the hub applies, with its default. Each can be changed with HUB_RATE_LIMIT_<NAME>=max/seconds (for
 * example HUB_RATE_LIMIT_API_READ=1200/60), never turned off.
 */
export const RATE_LIMIT_DEFAULTS = {
  /** Sign-in links per email address (15 minutes) and per day, and per client address. */
  SIGNIN_EMAIL: { max: 5, windowMs: 15 * 60_000 },
  SIGNIN_EMAIL_DAY: { max: 20, windowMs: 24 * 3_600_000 },
  SIGNIN_IP: { max: 30, windowMs: 15 * 60_000 },
  /** Passkey, Google, Microsoft and single sign-on attempts per client address. */
  AUTH_IP: { max: 60, windowMs: 15 * 60_000 },
  /** Failed API token checks per client address; past it, wrong tokens from there get 429 for a while (valid ones pass). */
  API_AUTH_FAILURES: { max: 20, windowMs: 15 * 60_000 },
  /** API calls per project, whichever of its tokens makes them (more tokens are no way around it). */
  API_READ: { max: 600, windowMs: 60_000 },
  /** Uploads (reports, evidence packs, failed runs) per project: each starts a reconciliation and alerts. */
  API_UPLOAD: { max: 120, windowMs: 3_600_000 },
  /** CSV and JSON exports, evidence downloads and the audit log CSV, per person. */
  EXPORT: { max: 30, windowMs: 10 * 60_000 },
  /**
   * Hosted scans started by hand and sample data loads, per organization (each reads a billing provider). Counted
   * once the person is known to be an admin there; each attempt also counts as a change by that person (WRITE).
   */
  SCAN: { max: 6, windowMs: 3_600_000 },
  /** Organization settings changes (members, tokens, credentials, retention, deletion), per person. */
  ADMIN: { max: 60, windowMs: 10 * 60_000 },
  /**
   * Invitation emails: those one person causes in a day, in every organization they administer, and those one
   * address is sent in a day, whoever invites it. An invitation is mail from the hub to someone who never asked for
   * it, naming an organization its owner named: the hub must not be a way to send that in bulk, or to one inbox.
   */
  INVITE: { max: 30, windowMs: 24 * 3_600_000 },
  INVITE_EMAIL: { max: 3, windowMs: 24 * 3_600_000 },
  /** Account changes and recovery (confirmation links, passkeys, linked accounts, sessions, deletion), per person. */
  ACCOUNT: { max: 20, windowMs: 15 * 60_000 },
  /** Other changes (statuses, comments, assignments, sign-offs), per person. */
  WRITE: { max: 300, windowMs: 10 * 60_000 },
} satisfies Record<string, Limit>;

export type LimitName = keyof typeof RATE_LIMIT_DEFAULTS;
export type RateLimits = Record<LimitName, Limit>;

/** The limits from the environment: each HUB_RATE_LIMIT_<NAME> as max/seconds, the default otherwise. */
export function parseRateLimits(env: Record<string, string | undefined>): RateLimits {
  const out = { ...RATE_LIMIT_DEFAULTS } as RateLimits;
  for (const name of Object.keys(RATE_LIMIT_DEFAULTS) as LimitName[]) {
    const raw = env[`HUB_RATE_LIMIT_${name}`]?.trim();
    if (!raw) continue;
    const m = /^(\d{1,7})\/(\d{1,6})$/.exec(raw);
    const max = Number(m?.[1]);
    const seconds = Number(m?.[2]);
    if (!m || max < 1 || seconds < 1 || seconds > 7 * 86_400) {
      throw new Error(`HUB_RATE_LIMIT_${name} must be max/seconds with both at least 1 (for example 600/60); limits cannot be turned off`);
    }
    out[name] = { max, windowMs: seconds * 1000 };
  }
  return out;
}

export interface LimitResult { allowed: boolean; retryAfterS: number }

/** A sliding-window estimate over fixed-window counters (see the top of this file). */
export class WindowLimiter {
  constructor(private readonly db: Db, readonly name: string, readonly limit: Limit) {}

  private window(now: Date) {
    const w = this.limit.windowMs;
    const start = Math.floor(now.getTime() / w) * w;
    // How much of the previous window still lies inside the sliding window that ends now.
    const overlap = 1 - (now.getTime() - start) / w;
    return { start: new Date(start), previous: new Date(start - w), overlap, retryAfterS: Math.max(1, Math.ceil((start + w - now.getTime()) / 1000)) };
  }

  private keyHash(subject: string) { return sha256(`${this.name}:${subject}`); }

  /** Counts a hit and says whether it is within the limit. Refused hits count too: hammering keeps a client out. */
  async hit(subject: string, now: Date): Promise<LimitResult> {
    const { start, previous, overlap, retryAfterS } = this.window(now);
    const keyHash = this.keyHash(subject);
    const [row] = await this.db.system((tx) => tx.query<{ cur: number; prev: number }>(
      `with up as (
         insert into rate_limit_counters (key_hash, window_start, hits) values ($1, $2, 1)
         on conflict (key_hash, window_start) do update set hits = rate_limit_counters.hits + 1
         returning hits)
       select (select hits from up) as cur,
              coalesce((select hits from rate_limit_counters where key_hash = $1 and window_start = $3), 0) as prev`,
      [keyHash, start, previous]));
    const estimate = Number(row!.cur) + Number(row!.prev) * overlap;
    return { allowed: estimate <= this.limit.max, retryAfterS };
  }

  /** Whether the next hit would be allowed, without counting one (failure limits count only failures). */
  async check(subject: string, now: Date): Promise<LimitResult> {
    const { start, previous, overlap, retryAfterS } = this.window(now);
    const keyHash = this.keyHash(subject);
    const rows = await this.db.system((tx) => tx.query<{ window_start: Date; hits: number }>(
      'select window_start, hits from rate_limit_counters where key_hash = $1 and window_start in ($2, $3)', [keyHash, start, previous]));
    const cur = Number(rows.find((r) => new Date(r.window_start).getTime() === start.getTime())?.hits ?? 0);
    const prev = Number(rows.find((r) => new Date(r.window_start).getTime() === previous.getTime())?.hits ?? 0);
    return { allowed: cur + 1 + prev * overlap <= this.limit.max, retryAfterS };
  }
}

/** Every limiter the hub uses, from the configured limits. */
export function makeLimiters(db: Db, limits: RateLimits = RATE_LIMIT_DEFAULTS) {
  const sliding = (name: string, l: Limit) => new DbLimiter(db, name, l.max, l.windowMs);
  const counted = (name: string, l: Limit) => new WindowLimiter(db, name, l);
  return {
    // The sign-in limiters keep their original names, so their history carries over.
    perEmail: sliding('email', limits.SIGNIN_EMAIL),
    perEmailDay: sliding('email-day', limits.SIGNIN_EMAIL_DAY),
    perIp: sliding('ip', limits.SIGNIN_IP),
    perIpAuth: sliding('auth-ip', limits.AUTH_IP),
    // Links to confirm it is you, for someone signed in: as many as sign-in links, but counted apart, so sign-in requests
    // others make for the address cannot use them up.
    perConfirmEmail: sliding('confirm-email', limits.SIGNIN_EMAIL),
    apiAuthFailures: counted('api-auth-fail', limits.API_AUTH_FAILURES),
    apiRead: counted('api-read', limits.API_READ),
    apiUpload: counted('api-upload', limits.API_UPLOAD),
    export: counted('export', limits.EXPORT),
    scan: counted('scan', limits.SCAN),
    admin: counted('admin', limits.ADMIN),
    invite: sliding('invite', limits.INVITE),
    inviteEmail: sliding('invite-email', limits.INVITE_EMAIL),
    account: counted('account', limits.ACCOUNT),
    write: counted('write', limits.WRITE),
  };
}
export type Limiters = ReturnType<typeof makeLimiters>;

/** Removes hits and counters older than any window (the daily maintenance job). */
export async function purgeRateLimits(db: Db, now: Date, olderThanMs = 24 * 3_600_000, limits: RateLimits = RATE_LIMIT_DEFAULTS): Promise<number> {
  return db.system(async (tx) => {
    // Kept as long as the longest configured window (a limit may be set to up to seven days), at least a day: purged
    // sooner, a longer window would count only the hits that were left.
    const longest = Object.values(limits).reduce((m, l) => Math.max(m, l.windowMs), olderThanMs);
    const hits = await tx.query('delete from rate_limit_hits where at < $1 returning 1', [new Date(now.getTime() - longest)]);
    // Counters: kept two of the longest windows (a previous window still weighs on the current one).
    const counters = await tx.query('delete from rate_limit_counters where window_start < $1 returning 1', [new Date(now.getTime() - 2 * longest)]);
    return hits.length + counters.length;
  });
}
