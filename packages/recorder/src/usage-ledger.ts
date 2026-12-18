/**
 * The usage ledger, written by your app: one line per billable event, at the moment it happens, before it is sent.
 * With the send log (createSendLog) beside it, `kirbege assure` has your records and what was sent, matched by
 * identifier, with no export query. Record the customer ID you send to the provider; with an ID of your own, give
 * `assure` a customer map, or it cannot tell that the two are one customer.
 *
 *   const ledger = createUsageLedger({ file: 'logs/ledger-{month}.jsonl' });
 *   const id = randomUUID();                                   // once, when the usage happens
 *   await ledger.record({ id, customer: 'cus_123', quantity: 42 });
 *   await stripe.billing.meterEvents.create({ event_name: 'api_requests', identifier: id, payload: { ... } });
 *
 *   # kirbege.yml
 *   assure: { ledger: logs/ledger-{month}.jsonl, recording: logs/usage-{month}.jsonl }
 *
 * Why it is written first and awaited: if the process dies between the two, the ledger has the event and the
 * send log does not, and `assure` reports it as never sent. Written after, a crash would lose both and nobody would
 * know. Use the same identifier you send to the provider (Stripe identifier, Metronome transaction_id, ...).
 *
 * Kept small: identifier, customer, quantity, time, and the extra fields you pass in `fields` (a pricing dimension).
 * Quantities are written as strings, exactly as given: never through a float.
 *
 * What "written" means, and what survives a crash:
 *   - record() resolves when the operating system has accepted the whole line (a completed write). That survives the
 *     process dying: a crash, a kill, an out-of-memory stop. It does not yet survive the machine dying (power loss, a
 *     kernel panic): the line can still be in the system's cache, and the last seconds of lines can be lost.
 *   - With `durable: true`, record() resolves only after the line has been forced to the disk (fsync), and a file's
 *     first line also forces its directory entry. That survives the machine dying, at the price of one disk flush
 *     per event (milliseconds each, one after another). sync() does the same on demand for everything written so far:
 *     call it at a checkpoint, or before the process exits.
 *   - A write that fails rejects record(): do not send that event as if it were recorded. flush() and sync() reject
 *     too when any write since the last flush failed, even if the record() promises were never awaited, so a failure
 *     cannot pass unseen. Later records are still written: one failed write does not stop the ledger.
 *   - After a crash the file is whole lines, except that the last line may be cut short (the write was under way).
 *     `kirbege assure` and `kirbege ledger check` refuse a line that is not JSON and name it; they never skip
 *     it. Remove the cut line (its event was not sent: record() had not resolved) and run again. After a failed
 *     write, the next line starts on a new line, so a fragment left behind cannot swallow the record after it.
 *   - Lines from one ledger are written one at a time, in the order record() was called. Several processes may append
 *     to one file: each line is a single append.
 */
import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface UsageRecord {
  /** The identifier your app sends to the provider for this event. */
  id: string;
  /** The provider's customer ID, as you send it; or your own, with a customer map (`assure.customers`). */
  customer: string;
  /** A number or decimal string. Use a string for anything a float cannot hold exactly. */
  quantity: number | string | bigint;
  /** When the usage happened (default: now). */
  timestamp?: Date | string;
  /** false for usage that is never billed (internal, free tier), so it is not expected on an invoice. */
  billable?: boolean;
  /** Extra columns, e.g. a pricing dimension: { model: 'large' }. */
  fields?: Record<string, string | number | boolean>;
}

/** The little of the file system the ledger uses; tests replace it to make writes fail. */
export interface LedgerFs {
  mkdir(dir: string): Promise<unknown>;
  /** Opens for appending, creating the file if needed. */
  open(file: string, flags: 'a' | 'r'): Promise<{ appendFile(data: string): Promise<void>; sync(): Promise<void>; close(): Promise<void> }>;
}
const realFs: LedgerFs = { mkdir: (dir) => mkdir(dir, { recursive: true }), open: (file, flags) => open(file, flags) };

export interface UsageLedgerOptions {
  /** Where to append. `{month}` becomes the event's UTC month (2026-01), `{date}` its day. */
  file: string;
  /**
   * true: record() resolves only once the line is forced to the disk (fsync), so it survives power loss. Slower: one
   * disk flush per event. Default false: record() resolves when the operating system has accepted the line, which
   * survives the process dying but not the machine.
   */
  durable?: boolean;
  now?: () => Date;
  /** For tests. */
  fs?: LedgerFs;
}

/** flush() or sync() found writes that failed since the last one. `cause` is the first failure, `errors` all of them. */
export class UsageLedgerWriteError extends Error {
  override name = 'UsageLedgerWriteError';
  constructor(readonly errors: unknown[]) {
    const first = errors[0];
    super(`usage ledger: ${errors.length === 1 ? 'a write' : `${errors.length} writes`} failed since the last flush (${first instanceof Error ? first.message : String(first)}); ${errors.length === 1 ? 'that event is' : 'those events are'} not in the ledger`, { cause: first });
  }
}

const DECIMAL = /^-?\d+(\.\d+)?$/;

export function createUsageLedger(opts: UsageLedgerOptions) {
  const now = opts.now ?? (() => new Date());
  const fs = opts.fs ?? realFs;
  const durable = opts.durable === true;
  let queue: Promise<unknown> = Promise.resolve();
  /** Failures no flush has reported yet. */
  let failed: unknown[] = [];
  /** Files this ledger has written a first line to (their directory entry is forced once, in durable mode). */
  const known = new Set<string>();
  /** Files with lines not yet forced to the disk. */
  const unsynced = new Set<string>();
  /** Files whose last write failed: it may have left part of a line behind. */
  const torn = new Set<string>();

  /** Forces a directory's entries to the disk, where the platform allows opening a directory (not Windows). */
  const syncDir = async (dir: string): Promise<void> => {
    let h;
    try { h = await fs.open(dir, 'r'); } catch { return; }
    try { await h.sync(); } catch { /* not supported here: the file's own sync is what can be done */ } finally { await h.close().catch(() => undefined); }
  };
  const append = async (file: string, line: string): Promise<void> => {
    await fs.mkdir(dirname(file));
    const h = await fs.open(file, 'a');
    try {
      const data = torn.has(file) ? `\n${line}` : line;
      torn.add(file); // until the write is known to be whole
      await h.appendFile(data);
      torn.delete(file);
      if (durable) await h.sync();
      else unsynced.add(file);
    } finally {
      await h.close().catch(() => undefined);
    }
    if (durable && !known.has(file)) await syncDir(dirname(file));
    known.add(file);
  };
  /** Waits for every write so far, then reports (once) the ones that failed. */
  const settle = async (): Promise<void> => {
    await queue;
    if (failed.length === 0) return;
    const errors = failed;
    failed = [];
    throw new UsageLedgerWriteError(errors);
  };
  return {
    /**
     * Appends the event. Resolves once the operating system has the whole line (with `durable`, once it is forced to
     * the disk); rejects if it could not be written. Throws on a bad record, so a bug shows up at once.
     */
    record(r: UsageRecord): Promise<void> {
      if (typeof r.id !== 'string' || r.id === '') throw new TypeError('usage ledger: id is required (the identifier you send to the provider)');
      if (typeof r.customer !== 'string' || r.customer === '') throw new TypeError('usage ledger: customer is required');
      const quantity = typeof r.quantity === 'number' ? (Number.isFinite(r.quantity) ? String(r.quantity) : '') : String(r.quantity);
      if (!DECIMAL.test(quantity)) throw new TypeError(`usage ledger: quantity ${String(r.quantity)} is not a decimal number`);
      const t = r.timestamp === undefined ? now() : new Date(r.timestamp);
      if (Number.isNaN(t.getTime())) throw new TypeError(`usage ledger: timestamp ${String(r.timestamp)} is not a date`);
      const timestamp = t.toISOString();
      const line = `${JSON.stringify({ ...(r.fields ?? {}), id: r.id, customer: r.customer, quantity, timestamp, ...(r.billable === false ? { billable: false } : {}) })}\n`;
      const file = opts.file.replace('{month}', timestamp.slice(0, 7)).replace('{date}', timestamp.slice(0, 10));
      const done = queue.then(() => append(file, line));
      // The queue goes on after a failure (the next record is still written); the failure is kept for flush().
      queue = done.catch((err: unknown) => { failed.push(err); });
      return done;
    },
    /**
     * Resolves once every record() so far has finished, and rejects (UsageLedgerWriteError) if any of them failed
     * since the last flush. Finished means accepted by the operating system; use sync() (or `durable`) for on disk.
     */
    flush: (): Promise<void> => settle(),
    /** flush(), then forces everything written so far to the disk. Rejects like flush(), or with the sync's own error. */
    sync: async (): Promise<void> => {
      await settle();
      const run = queue.then(async () => {
        for (const file of [...unsynced]) {
          const h = await fs.open(file, 'a');
          try { await h.sync(); } finally { await h.close().catch(() => undefined); }
          unsynced.delete(file);
          if (!durable) await syncDir(dirname(file));
        }
      });
      queue = run.catch(() => undefined); // the caller of sync() has the error
      await run;
    },
  };
}
