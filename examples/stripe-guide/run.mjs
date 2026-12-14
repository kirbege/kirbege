#!/usr/bin/env node
// Runs the demo: starts stripe-mock, then the app's tests under `kirbege record --forward`.
//   node run.mjs          the tests, as they are: all pass
//   node run.mjs --bugs   also plants each bug from the README in a copy of the app and checks the tests catch it
// Needs Node 22+ and Docker (or STRIPE_MOCK_URL=http://127.0.0.1:<port> for a stripe-mock you already run).
// Nothing reaches Stripe: the key is a placeholder, and the recorder forwards only to an address on this machine.
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const STRIPE_MOCK_IMAGE = 'stripe/stripe-mock:v0.207.0';
// In a checkout, the CLI built from this repository (npm run build); copied elsewhere, the one you installed.
const localCli = join(HERE, '../../packages/cli/dist/bin.js');
const CLI = existsSync(localCli) ? ['node', localCli] : ['npx', '--no-install', 'kirbege'];

/** Each bug from the README: a one-line change to src/billing.mjs, and what the failing test must say. */
const BUGS = [
  {
    name: 'no identifier (the guide\'s own snippet)',
    from: '        identifier,\n',
    to: '',
    expect: 'customers.cus_demo_a.usage: expected 300, got 550',
  },
  {
    name: 'identifier without the customer',
    from: 'const identifier = `${customerId}:${requestId}`;',
    to: 'const identifier = requestId;',
    expect: 'customers.cus_demo_b.usage: expected 500, got 0',
  },
  {
    name: 'a 429 is not retried',
    from: "['StripeConnectionError', 'StripeAPIError', 'StripeRateLimitError']",
    to: "['StripeConnectionError', 'StripeAPIError']",
    expect: 'customers.cus_demo_a.usage: expected 100, got 0',
  },
];

function fail(message) {
  console.error(`run.mjs: ${message}`);
  process.exit(1);
}

function sh(command, args, options = {}) {
  const r = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (r.error) fail(`cannot run ${command}: ${r.error.message}`);
  return r;
}

async function startStripeMock() {
  if (process.env.STRIPE_MOCK_URL) return { url: process.env.STRIPE_MOCK_URL.replace(/\/+$/, ''), stop: () => {} };
  // Published on 127.0.0.1 only, on a port Docker picks.
  const run = sh('docker', ['run', '-d', '--rm', '-p', '127.0.0.1::12111', STRIPE_MOCK_IMAGE]);
  if (run.status !== 0) fail(`could not start ${STRIPE_MOCK_IMAGE} with Docker:\n${run.stderr.trim()}\nStart stripe-mock yourself and set STRIPE_MOCK_URL=http://127.0.0.1:<port>.`);
  const id = run.stdout.trim();
  const stop = () => { spawnSync('docker', ['rm', '-f', id], { stdio: 'ignore' }); };
  const port = /:(\d+)\s*$/m.exec(sh('docker', ['port', id, '12111/tcp']).stdout)?.[1];
  if (!port) { stop(); fail('could not read the port Docker gave stripe-mock'); }
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    // Any HTTP answer means it is up (without a key it answers 401).
    if (await fetch(url).then(() => true, () => false)) return { url, stop };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  stop();
  return fail('stripe-mock did not answer within 10 seconds');
}

/** The app's tests in `dir`, under the recording server. Resolves with the exit code and, if captured, the output. */
function runTests(dir, mockUrl, capture) {
  const args = [...CLI.slice(1), 'record', '--port', '0', '-o', join(dir, 'recordings/usage.jsonl'), '--config', join(dir, 'billing-tests.yml'),
    '--forward', mockUrl, '--', 'node', '--test', '--test-reporter=spec'];
  return new Promise((resolve, reject) => {
    const child = spawn(CLI[0], args, { cwd: dir, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
    let out = '';
    child.stdout?.on('data', (d) => (out += d));
    child.stderr?.on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code: code ?? 1, out }));
  });
}

if (!existsSync(join(HERE, 'node_modules/stripe'))) {
  console.error('Installing the Stripe SDK for the demo (npm install in examples/stripe-guide)...');
  const r = sh('npm', ['install', '--no-package-lock', '--no-audit', '--no-fund'], { cwd: HERE, stdio: 'inherit' });
  if (r.status !== 0) fail('npm install failed');
}

const mock = await startStripeMock();
process.on('SIGINT', () => { mock.stop(); process.exit(130); });
let exit = 0;
try {
  const real = await runTests(HERE, mock.url, false);
  exit = real.code;
  if (exit === 0 && process.argv.includes('--bugs')) {
    console.error('\nPlanting each bug from the README in a copy of the app:');
    const source = readFileSync(join(HERE, 'src/billing.mjs'), 'utf8');
    for (const bug of BUGS) {
      if (!source.includes(bug.from)) fail(`the bug "${bug.name}" no longer applies to src/billing.mjs: update BUGS in run.mjs`);
      const dir = mkdtempSync(join(tmpdir(), 'kirbege-stripe-guide-'));
      try {
        for (const f of ['src', 'test', 'billing-tests.yml', 'package.json']) cpSync(join(HERE, f), join(dir, f), { recursive: true });
        symlinkSync(join(HERE, 'node_modules'), join(dir, 'node_modules'), 'dir');
        writeFileSync(join(dir, 'src/billing.mjs'), source.replace(bug.from, bug.to));
        const r = await runTests(dir, mock.url, true);
        const caught = r.code !== 0 && r.out.includes(bug.expect);
        console.error(`  ${caught ? 'caught    ' : 'NOT CAUGHT'}  ${bug.name}: ${caught ? bug.expect : `exit ${r.code}, expected "${bug.expect}"`}`);
        if (!caught) { exit = 1; console.error(r.out); }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
} finally {
  mock.stop();
}
process.exit(exit);
