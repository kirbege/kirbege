/**
 * End-to-end proof that Kirbege catches bugs in APPLICATION code: the demo app is recorded through
 * @kirbege/recorder, then its scenario file runs through the CLI. Each mutation is a common real-world
 * bug introduced into src/usage-reporter.mjs; the suite must fail on it, and pass on the shipped code.
 */
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { main } from '../../../packages/cli/src/cli.js';
import { record } from '../record.mjs';

const demo = new URL('../', import.meta.url).pathname;
const appSource = readFileSync(join(demo, 'src/usage-reporter.mjs'), 'utf8');

async function runWith(source: string) {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-demo-'));
  const appFile = join(dir, 'usage-reporter.mjs');
  writeFileSync(appFile, source);
  const { createUsageReporter } = await import(pathToFileURL(appFile).href);
  await record({ file: join(dir, 'recordings/api-usage.jsonl'), createUsageReporter });
  copyFileSync(join(demo, 'billing-tests.yml'), join(dir, 'billing-tests.yml'));
  let out = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { out += s; }, color: false };
  const code = await main(['run', join(dir, 'billing-tests.yml')], io);
  return { code, out };
}

const identifierLine = 'const identifier = `${customerId}_${requestId}`;';

describe('recorder demo: Kirbege tests what the app really sends', () => {
  it('the shipped app passes', async () => {
    const r = await runWith(appSource);
    expect(r.out).toContain('1 passed, 0 failed');
    expect(r.code).toBe(0);
  });

  it.each([
    [
      'a fresh random identifier on every attempt (the lost-response retry is billed twice)',
      identifierLine, 'const identifier = crypto.randomUUID();',
      /customers\.cus_demo_a\.usage: expected 6, got 8[\s\S]*one event that repeats an earlier quantity seconds later under a new identifier/,
    ],
    [
      'an identifier without the customer (identifiers are account-wide, so cus_demo_b is dropped)',
      identifierLine, 'const identifier = requestId;',
      /customers\.cus_demo_b\.usage: expected 5, got 0[\s\S]*reused an identifier already sent for customer cus_demo_a/,
    ],
    [
      'a timestamp in milliseconds instead of seconds (every event is rejected as too far in the future)',
      'timestamp: String(Math.floor(now().getTime() / 1000)),', 'timestamp: String(now().getTime()),',
      /customers\.cus_demo_a\.usage: expected 6, got 0[\s\S]*Stripe expects unix SECONDS; this looks like milliseconds/,
    ],
  ])('catches %s', async (_name, from, to, failure) => {
    expect(appSource).toContain(from);
    const r = await runWith(appSource.replace(from, to));
    expect(r.code).toBe(1);
    expect(r.out).toMatch(failure);
  });
});
