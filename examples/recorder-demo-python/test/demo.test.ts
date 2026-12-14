/**
 * The Python demo, end to end: the app's own Python tests run against the recording server and assert the
 * billing themselves (POST /__kirbege/expect). Each mutation is a common bug in usage_reporter.py; the
 * Python test run must fail on it, with Kirbege's explanation in the test output. Skipped without python3.
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadTestFile } from '../../../packages/core/src/index.js';
import { startRecordingServer } from '../../../packages/recorder/src/index.js';

const demo = new URL('../', import.meta.url).pathname;
const appSource = readFileSync(join(demo, 'usage_reporter.py'), 'utf8');
const hasPython = spawnSync('python3', ['--version']).status === 0;

async function runWith(source: string) {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-pydemo-'));
  mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'usage_reporter.py'), source);
  copyFileSync(join(demo, 'test/test_usage.py'), join(dir, 'test/test_usage.py'));
  const server = await startRecordingServer({ file: join(dir, 'usage.jsonl'), billing: { file: loadTestFile(join(demo, 'billing-tests.yml')) } });
  try {
    return await new Promise<{ code: number; out: string }>((resolve, reject) => {
      const child = spawn('python3', [join(dir, 'test/test_usage.py')], { env: { ...process.env, KIRBEGE_RECORDER_URL: server.url } });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('error', reject);
      child.on('exit', (code) => resolve({ code: code ?? 1, out }));
    });
  } finally {
    await server.close();
  }
}

describe.skipIf(!hasPython)('Python demo: billing assertions inside the app\'s own tests', () => {
  it('the shipped app passes', async () => {
    const r = await runWith(appSource);
    expect(r.out).toMatch(/Ran 3 tests[\s\S]*OK/);
    expect(r.code).toBe(0);
  });

  it.each([
    ['a fresh random identifier on every attempt', 'identifier = f"{customer_id}_{request_id}"', 'identifier = __import__("uuid").uuid4().hex',
      /FAIL: test_retry_after_a_lost_response_is_billed_once[\s\S]*cus_demo_a\.usage: expected 3, got 5[\s\S]*repeats an earlier quantity seconds later under a new identifier/],
    ['an identifier without the customer', 'identifier = f"{customer_id}_{request_id}"', 'identifier = request_id',
      /FAIL: test_two_customers_with_the_same_request_id_are_both_billed[\s\S]*cus_demo_b\.usage: expected 5, got 0/],
    ['a timestamp in milliseconds', '"timestamp": str(int(self.now())),', '"timestamp": str(int(self.now() * 1000)),',
      /Stripe expects unix SECONDS; this looks like milliseconds/],
  ])('catches %s', async (_name, from, to, failure) => {
    expect(appSource).toContain(from);
    const r = await runWith(appSource.replace(from, to));
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(failure);
  });
});
