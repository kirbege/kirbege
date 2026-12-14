#!/usr/bin/env node
/**
 * The end-to-end integration suite, in one command (docs/testing/integration.md):
 *
 *   npm run test:integration                    everything (before a merge)
 *   npm run test:integration -- --quick         the quick subset (integration/tests/quick), for each change
 *   npm run test:integration -- --with-drill    also the existing backup drill (apps/hub/test/backup-restore.test.ts) on this Postgres
 *   npm run test:integration -- --with-browser  also the existing browser tests (npm run test:e2e)
 *   npm run test:integration -- --keep          leave the stack running afterwards (prints how to remove it)
 *   npm run test:integration -- <vitest args>   anything else goes to vitest, e.g. a file filter or -t "name"
 *
 * What it does: makes throwaway secrets and a throwaway TLS CA, builds the hub image (apps/hub/Dockerfile) and the
 * CLI, starts integration/compose.yaml under its own project name, migrates one template database and copies it
 * for each hub, runs the tests in parallel, prints timings, and removes everything, whether the tests passed, failed
 * or were interrupted. Nothing it starts listens beyond 127.0.0.1, and nothing inside can reach the internet.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const COMPOSE = join(HERE, 'compose.yaml');

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); if (i < 0) return false; argv.splice(i, 1); return true; };
const quick = flag('--quick');
const keep = flag('--keep');
const withDrill = flag('--with-drill');
const withBrowser = flag('--with-browser');
const vitestArgs = argv.filter((a) => a !== '--');

// ------------------------------------------------------------------ timings
const timings = [];
const started = performance.now();
async function phase(name, fn) {
  const t = performance.now();
  process.stdout.write(`\n▶ ${name}\n`);
  try { return await fn(); } finally { timings.push([name, (performance.now() - t) / 1000]); }
}

// ------------------------------------------------------------------ processes
function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: ROOT, stdio: opts.quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit', env: { ...process.env, ...opts.env } });
    let out = '';
    child.stdout?.on('data', (d) => { out += d; });
    child.stderr?.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 || opts.allowFail ? resolve({ code, out }) : reject(new Error(`${cmd} ${args.join(' ')} exited ${code}\n${out.slice(-4000)}`))));
  });
}

// ------------------------------------------------------------------ run setup
const project = `bc-it-${randomBytes(4).toString('hex')}`;
// A tag of this run's own: runs from other branches or worktrees can build at the same time without one taking the
// other's image. Removed at teardown; Docker's build cache keeps the layers, so the next build is as quick.
const IMAGE = `localhost/kirbege-hub:${project}`;
const work = mkdtempSync(join(tmpdir(), 'kirbege-it-'));
chmodSync(work, 0o755);

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/** A CA for this run only, and a certificate for the names the stubs answer to. The CA's key is deleted at once. */
function makeCerts() {
  const ssl = (...args) => {
    const r = spawnSync('openssl', args, { cwd: work, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`openssl ${args[0]} failed: ${r.stderr}`);
  };
  ssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-subj', `/CN=Kirbege integration CA ${project}`);
  ssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'stub.key', '-out', 'stub.csr', '-subj', '/CN=integration stubs');
  writeFileSync(join(work, 'san.ext'), 'subjectAltName=DNS:api.stripe.com,DNS:api.resend.com,DNS:hooks.slack.com\nextendedKeyUsage=serverAuth\n');
  ssl('x509', '-req', '-in', 'stub.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'stub.crt', '-days', '2', '-extfile', 'san.ext');
  rmSync(join(work, 'ca.key'));
  // Readable by the containers' user (uid 1000 may not be this user): a throwaway key for a throwaway CA.
  for (const f of ['ca.crt', 'stub.crt', 'stub.key']) chmodSync(join(work, f), 0o644);
}

const alnum = (n) => randomBytes(n * 2).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, n);
const secrets = {
  BC_IT_PG_PASSWORD: randomBytes(18).toString('hex'),
  BC_IT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  BC_IT_RESEND_KEY: `re_it_${alnum(24)}`,
  BC_IT_STRIPE_APP_KEY: `rk_test_${alnum(40)}`,
};

const ports = {
  BC_IT_PORT_MAIN: await freePort(),
  BC_IT_PORT_STRICT: await freePort(),
  BC_IT_PORT_AUX: await freePort(),
  BC_IT_PORT_STUBS: await freePort(),
  BC_IT_PORT_PG: await freePort(),
};

const stackEnv = { BC_IT_PROJECT: project, BC_IT_IMAGE: IMAGE, BC_IT_CERT_DIR: work, ...secrets, ...Object.fromEntries(Object.entries(ports).map(([k, v]) => [k, String(v)])) };
// What the tests read (integration/lib/env.ts). Kept in a file too, for --keep.
const testEnv = { ...stackEnv, BC_IT_COMPOSE_FILE: COMPOSE, BC_IT_WORK: work };
writeFileSync(join(work, 'env.json'), JSON.stringify(testEnv, null, 2), { mode: 0o600 });
// The stack's variables for `docker compose --env-file`: with --keep, the stack cannot be removed without them.
const stackEnvFile = join(work, 'stack.env');
writeFileSync(stackEnvFile, Object.entries(stackEnv).map(([k, v]) => `${k}=${v}\n`).join(''), { mode: 0o600 });

const compose = (args, opts = {}) => run('docker', ['compose', '-p', project, '-f', COMPOSE, ...args], { ...opts, env: stackEnv });

// ------------------------------------------------------------------ teardown, whatever happens
let tornDown = false;
async function teardown() {
  if (tornDown) return;
  tornDown = true;
  if (keep) {
    process.stdout.write(`\nThe stack is still running (--keep). Settings: ${join(work, 'env.json')}\nRemove it with: docker compose --env-file ${stackEnvFile} -p ${project} -f ${COMPOSE} down -v --remove-orphans && docker image rm ${IMAGE} && rm -rf ${work}\n`);
    return;
  }
  await phase('teardown', async () => {
    await compose(['down', '-v', '--remove-orphans', '-t', '2'], { quiet: true, allowFail: true });
    await run('docker', ['image', 'rm', IMAGE], { quiet: true, allowFail: true });
    rmSync(work, { recursive: true, force: true });
  });
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { process.stdout.write(`\n${sig}: removing the stack\n`); keep ? process.exit(130) : teardown().finally(() => process.exit(130)); });
}

async function pg(sqls, database = 'postgres') {
  const { default: Pg } = await import('pg');
  const c = new Pg.Client({ connectionString: `postgres://bc:${secrets.BC_IT_PG_PASSWORD}@127.0.0.1:${ports.BC_IT_PORT_PG}/${database}` });
  await c.connect();
  try { for (const s of sqls) await c.query(s); } finally { await c.end(); }
}

async function waitForPg() {
  const until = Date.now() + 60_000;
  for (;;) {
    try { await pg(['select 1']); return; } catch (err) { if (Date.now() > until) throw err; await new Promise((r) => setTimeout(r, 250)); }
  }
}

// ------------------------------------------------------------------ the run
let exitCode = 1;
const results = [];
try {
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) throw new Error('Docker is not running (docker info failed)');

  await phase('secrets and TLS CA for this run', async () => makeCerts());

  await phase('build: hub image and CLI/hub (in parallel)', async () => {
    await Promise.all([
      run('docker', ['build', '-q', '-f', 'apps/hub/Dockerfile', '-t', IMAGE, '.'], { quiet: true }),
      run('npx', ['tsc', '-b', 'packages/cli', 'apps/hub'], { quiet: true }),
    ]);
  });

  await phase('start Postgres, stubs and gateway', async () => {
    await compose(['up', '-d', '--wait', 'db', 'stubs', 'gateway'], { quiet: true });
    await waitForPg();
  });

  await phase('migrate the template database once, copy it per hub', async () => {
    await pg(['create database bc_template']);
    const { createPostgresDb, migrate } = await import(join(ROOT, 'apps/hub/dist/db.js'));
    const db = await createPostgresDb(`postgres://bc:${secrets.BC_IT_PG_PASSWORD}@127.0.0.1:${ports.BC_IT_PORT_PG}/bc_template`);
    const applied = await migrate(db);
    await db.close();
    process.stdout.write(`  ${applied.length} migrations applied to bc_template\n`);
    await pg(['create database hub_main template bc_template', 'create database hub_strict template bc_template', 'create database hub_aux template bc_template']);
  });

  await phase('start the hubs', async () => {
    await compose(['up', '-d', '--wait', 'hub', 'hub-strict', 'hub-aux'], { quiet: true });
  });

  const reportFile = join(work, 'vitest.json');
  const vitest = await phase(quick ? 'tests: quick subset' : 'tests: full integration suite', async () => run('npx', [
    'vitest', 'run', '-c', 'integration/vitest.config.ts', ...(quick ? ['integration/tests/quick'] : []),
    '--reporter=default', '--reporter=json', `--outputFile.json=${reportFile}`, ...vitestArgs,
  ], { env: testEnv, allowFail: true }));
  results.push(['integration', vitest.code]);
  if (existsSync(reportFile)) {
    const report = JSON.parse(readFileSync(reportFile, 'utf8'));
    const files = report.testResults.map((f) => [f.name.replace(`${ROOT}/`, ''), (f.endTime - f.startTime) / 1000, f.assertionResults.length]).sort((a, b) => b[1] - a[1]);
    process.stdout.write('\nPer file (they run in parallel):\n');
    for (const [name, s, n] of files) process.stdout.write(`  ${s.toFixed(1).padStart(6)} s  ${String(n).padStart(3)} tests  ${name}\n`);
    process.stdout.write(`  ${report.numPassedTests} passed, ${report.numFailedTests} failed, ${report.numPendingTests + (report.numTodoTests ?? 0)} skipped, of ${report.numTotalTests}\n`);
  }

  if (withDrill) {
    const drill = await phase('backup drill (apps/hub/test/backup-restore.test.ts) on this Postgres', async () => run('npx', ['vitest', 'run', 'apps/hub/test/backup-restore.test.ts'], {
      env: { HUB_TEST_DATABASE_URL: `postgres://bc:${secrets.BC_IT_PG_PASSWORD}@127.0.0.1:${ports.BC_IT_PORT_PG}/postgres`, BACKUP_DRILL: '1', BACKUP_DRILL_PG_TOOLS_IMAGE: 'docker.io/library/postgres:17-alpine' },
      allowFail: true,
    }));
    results.push(['backup drill', drill.code]);
  }
  if (withBrowser) {
    const e2e = await phase('browser tests (npm run test:e2e)', async () => run('npm', ['run', 'test:e2e'], { allowFail: true }));
    results.push(['browser', e2e.code]);
  }

  exitCode = results.every(([, c]) => c === 0) ? 0 : 1;
  if (exitCode !== 0 && !keep) {
    const logFile = join(ROOT, 'reports', 'integration', `${project}.log`);
    const logs = await compose(['logs', '--no-color', '--tail', '300', 'hub', 'hub-strict', 'hub-aux', 'stubs'], { quiet: true, allowFail: true });
    spawnSync('mkdir', ['-p', join(ROOT, 'reports', 'integration')]);
    writeFileSync(logFile, logs.out);
    process.stdout.write(`\nContainer logs (last 300 lines each): ${logFile}\n`);
  }
} catch (err) {
  process.stderr.write(`\n✗ ${err.message}\n`);
  exitCode = 1;
} finally {
  await teardown();
  const total = (performance.now() - started) / 1000;
  process.stdout.write('\nTimings:\n');
  for (const [name, s] of timings) process.stdout.write(`  ${s.toFixed(1).padStart(6)} s  ${name}\n`);
  process.stdout.write(`  ${total.toFixed(1).padStart(6)} s  total\n`);
  for (const [name, code] of results) process.stdout.write(`${code === 0 ? '✓' : '✗'} ${name}\n`);
  process.exit(exitCode);
}
