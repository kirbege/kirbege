/**
 * What the usage ledger promises about a write: when record() resolves, what `durable` and sync() add, and that a
 * write which failed is never hidden, by record(), by flush() or by a later success.
 */
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkLedger } from '../../core/src/index.js';
import { createUsageLedger, UsageLedgerWriteError, type LedgerFs } from '../src/index.js';

const dir = () => mkdtempSync(join(tmpdir(), 'kirbege-ledger-durability-'));
const rec = (id: string, quantity: number | string = 1) => ({ id, customer: 'acme', quantity, timestamp: '2026-02-03T10:00:00Z' });
const lines = (file: string) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { id: string });
const errno = (code: string) => Object.assign(new Error(`${code}: simulated`), { code });

/** The real file system, with a log of what was done and a hook to make a step fail or wait. */
function spyFs(hook: (op: 'mkdir' | 'open' | 'append' | 'sync' | 'close', file: string, data?: string) => Promise<void> | void = () => undefined) {
  const log: string[] = [];
  const fs: LedgerFs = {
    mkdir: async (d) => { await hook('mkdir', d); await mkdir(d, { recursive: true }); },
    open: async (file, flags) => {
      await hook('open', file);
      const h = await open(file, flags);
      const name = flags === 'r' ? 'dir' : 'file';
      return {
        appendFile: async (data) => { log.push(`append ${name}`); await hook('append', file, data); await h.appendFile(data); },
        sync: async () => { await hook('sync', file); await h.sync(); log.push(`sync ${name}`); },
        close: async () => { await h.close(); log.push(`close ${name}`); await hook('close', file); },
      };
    },
  };
  return { fs, log };
}

describe('usage ledger: completed and synchronized writes', () => {
  it('by default record() resolves on a completed write: nothing is forced to the disk until sync()', async () => {
    const d = dir();
    const { fs, log } = spyFs();
    const ledger = createUsageLedger({ file: join(d, 'ledger.jsonl'), fs });
    await ledger.record(rec('e1'));
    await ledger.record(rec('e2'));
    expect(log).toEqual(['append file', 'close file', 'append file', 'close file']);
    await ledger.flush();
    expect(log.filter((l) => l.startsWith('sync'))).toEqual([]);
    await ledger.sync();
    expect(log.slice(4)).toEqual(['sync file', 'close file', 'sync dir', 'close dir']);
    // Nothing new since: a second sync has nothing to force.
    await ledger.sync();
    expect(log).toHaveLength(8);
    expect(lines(join(d, 'ledger.jsonl')).map((l) => l.id)).toEqual(['e1', 'e2']);
  });

  it('durable: record() resolves only after the line is forced to the disk, and a new file\'s directory entry once', async () => {
    const d = dir();
    let releaseSync!: () => void;
    const held = new Promise<void>((r) => { releaseSync = r; });
    let first = true;
    const { fs, log } = spyFs(async (op) => { if (op === 'sync' && first) { first = false; await held; } });
    const ledger = createUsageLedger({ file: join(d, 'logs/ledger-{month}.jsonl'), durable: true, fs });
    let resolved = false;
    const p = ledger.record(rec('e1')).then(() => { resolved = true; });
    await expect.poll(() => log).toEqual(['append file']);
    await new Promise((r) => setTimeout(r, 30));
    expect(resolved).toBe(false); // the line is in the file, but not yet known to be on the disk
    expect(lines(join(d, 'logs/ledger-2026-02.jsonl')).map((l) => l.id)).toEqual(['e1']);
    releaseSync();
    await p;
    expect(log).toEqual(['append file', 'sync file', 'close file', 'sync dir', 'close dir']);
    await ledger.record(rec('e2'));
    expect(log.slice(5)).toEqual(['append file', 'sync file', 'close file']); // the directory only for a file's first line
    // Another month is another file: its directory entry is forced too.
    await ledger.record({ ...rec('e3'), timestamp: '2026-03-01T00:00:00Z' });
    expect(log.slice(8)).toEqual(['append file', 'sync file', 'close file', 'sync dir', 'close dir']);
  });

  it('durable against the real file system: lines are whole and in order', async () => {
    const d = dir();
    const ledger = createUsageLedger({ file: join(d, 'a/b/ledger.jsonl'), durable: true });
    await Promise.all(Array.from({ length: 25 }, (_, i) => ledger.record(rec(`e${i}`, `${i}.5`))));
    await ledger.sync();
    expect(lines(join(d, 'a/b/ledger.jsonl')).map((l) => l.id)).toEqual(Array.from({ length: 25 }, (_, i) => `e${i}`));
  });

  it('durable: a sync that fails rejects record(): the event is not reported as recorded', async () => {
    const d = dir();
    let fail = true;
    const { fs } = spyFs((op) => { if (op === 'sync' && fail) { fail = false; throw errno('EIO'); } });
    const ledger = createUsageLedger({ file: join(d, 'ledger.jsonl'), durable: true, fs });
    await expect(ledger.record(rec('e1'))).rejects.toThrow('EIO');
    await expect(ledger.flush()).rejects.toBeInstanceOf(UsageLedgerWriteError);
    await expect(ledger.record(rec('e2'))).resolves.toBeUndefined();
  });
});

describe('usage ledger: failed writes are never hidden', () => {
  it('a real file-system error rejects record() and then flush(), with the cause', async () => {
    const d = dir();
    writeFileSync(join(d, 'not-a-directory'), '');
    const ledger = createUsageLedger({ file: join(d, 'not-a-directory/ledger.jsonl') });
    await expect(ledger.record(rec('e1'))).rejects.toMatchObject({ code: expect.stringMatching(/^(ENOTDIR|EEXIST)$/) });
    const err = await ledger.flush().then(() => null, (e: unknown) => e) as UsageLedgerWriteError;
    expect(err).toBeInstanceOf(UsageLedgerWriteError);
    expect(err.message).toMatch(/^usage ledger: a write failed since the last flush \(.+\); that event is not in the ledger$/);
    expect(err.errors).toHaveLength(1);
    expect((err.cause as NodeJS.ErrnoException).code).toMatch(/^(ENOTDIR|EEXIST)$/);
  });

  it('flush() reports a failure even when nobody awaited record(), and even after later writes succeeded', async () => {
    const d = dir();
    const file = join(d, 'ledger.jsonl');
    const { fs } = spyFs((op, _f, data) => { if (op === 'append' && data?.includes('"e2"')) throw errno('ENOSPC'); });
    const ledger = createUsageLedger({ file, fs });
    const fired = [ledger.record(rec('e1')), ledger.record(rec('e2')), ledger.record(rec('e3'))];
    fired.forEach((p) => { p.catch(() => undefined); }); // fire and forget, as an app might
    const err = await ledger.flush().then(() => null, (e: unknown) => e) as UsageLedgerWriteError;
    expect(err).toBeInstanceOf(UsageLedgerWriteError);
    expect(err.message).toContain('ENOSPC');
    // One failed write does not stop the ledger: the records around it are there.
    expect(lines(file).map((l) => l.id)).toEqual(['e1', 'e3']);
    expect(await Promise.allSettled(fired)).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected' }, { status: 'fulfilled' }]);
    // Reported once: the next flush speaks only of what failed after this one.
    await expect(ledger.flush()).resolves.toBeUndefined();
    await ledger.record(rec('e4'));
    await expect(ledger.flush()).resolves.toBeUndefined();
  });

  it('several failures are all counted, and sync() refuses to pass over them too', async () => {
    const d = dir();
    let broken = true;
    const { fs, log } = spyFs((op) => { if (op === 'open' && broken) throw errno('EACCES'); });
    const ledger = createUsageLedger({ file: join(d, 'ledger.jsonl'), fs });
    for (const id of ['e1', 'e2', 'e3']) ledger.record(rec(id)).catch(() => undefined);
    const err = await ledger.sync().then(() => null, (e: unknown) => e) as UsageLedgerWriteError;
    expect(err.message).toMatch(/^usage ledger: 3 writes failed since the last flush \(EACCES: simulated\); those events are not in the ledger$/);
    expect(err.errors).toHaveLength(3);
    expect(log).toEqual([]); // nothing was forced to the disk on the way to that error
    broken = false;
    await ledger.record(rec('e4'));
    await expect(ledger.sync()).resolves.toBeUndefined();
  });

  it('a sync that fails rejects sync() and is tried again by the next one', async () => {
    const d = dir();
    let fail = true;
    const { fs } = spyFs((op) => { if (op === 'sync' && fail) { fail = false; throw errno('EIO'); } });
    const ledger = createUsageLedger({ file: join(d, 'ledger.jsonl'), fs });
    await ledger.record(rec('e1'));
    await expect(ledger.sync()).rejects.toThrow('EIO');
    await expect(ledger.sync()).resolves.toBeUndefined();
  });

  it('a write cut short leaves a fragment the next record cannot be swallowed by, and the reader names the bad line', async () => {
    const d = dir();
    const file = join(d, 'ledger.jsonl');
    // The disk fills half-way through e2's line.
    const { fs } = spyFs((op, f, data) => { if (op === 'append' && data?.includes('"e2"')) { appendFileSync(f, data.slice(0, 20)); throw errno('ENOSPC'); } });
    const ledger = createUsageLedger({ file, fs });
    await ledger.record(rec('e1'));
    await expect(ledger.record(rec('e2'))).rejects.toThrow('ENOSPC');
    await ledger.record(rec('e3'));
    await ledger.record(rec('e4'));
    const raw = readFileSync(file, 'utf8').split('\n');
    expect(raw).toHaveLength(5);
    expect(raw[1]).toBe('{"id":"e2","customer');
    expect([raw[0], raw[2], raw[3]].map((l) => (JSON.parse(l!) as { id: string }).id)).toEqual(['e1', 'e3', 'e4']);
    // The fragment is not skipped in silence: the check stops on it and says which line.
    const check = checkLedger(readFileSync(file, 'utf8'), 'ledger.jsonl');
    expect(check.problems).toContainEqual(expect.objectContaining({ level: 'error', message: '1 lines are not valid JSON', examples: expect.arrayContaining(['line 2']) }));
  });
});

describe('usage ledger: concurrent writes', () => {
  it('records fired together are written whole, once each, in the order they were recorded', async () => {
    const d = dir();
    const file = join(d, 'ledger.jsonl');
    const ledger = createUsageLedger({ file });
    await Promise.all(Array.from({ length: 300 }, (_, i) => ledger.record(rec(`e${i}`, '0.000000000000000001'))));
    expect(lines(file).map((l) => l.id)).toEqual(Array.from({ length: 300 }, (_, i) => `e${i}`));
  });

  it('two ledgers appending to one file (two processes) never interleave within a line', async () => {
    const d = dir();
    const file = join(d, 'ledger.jsonl');
    const [a, b] = [createUsageLedger({ file }), createUsageLedger({ file, durable: true })];
    const pad = 'x'.repeat(2000);
    await Promise.all(Array.from({ length: 60 }, (_, i) => (i % 2 ? a : b).record({ ...rec(`e${i}`), fields: { pad } })));
    await Promise.all([a.flush(), b.sync()]);
    const ids = lines(file).map((l) => l.id); // throws if any line is not whole
    expect(ids.sort()).toEqual(Array.from({ length: 60 }, (_, i) => `e${i}`).sort());
  });

  it('flush() waits for writes still under way', async () => {
    const d = dir();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const { fs } = spyFs(async (op) => { if (op === 'append') await held; });
    const ledger = createUsageLedger({ file: join(d, 'ledger.jsonl'), fs });
    void ledger.record(rec('e1'));
    let flushed = false;
    const f = ledger.flush().then(() => { flushed = true; });
    await new Promise((r) => setTimeout(r, 30));
    expect(flushed).toBe(false);
    release();
    await f;
    expect(lines(join(d, 'ledger.jsonl')).map((l) => l.id)).toEqual(['e1']);
  });
});
