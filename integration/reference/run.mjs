#!/usr/bin/env node
/**
 * The reference-workload suite with a real QuestDB (docs/testing/reference-workloads.md):
 *
 *   npm run test:reference              start QuestDB, run every scenario, write reports/reference/, remove the stack
 *   npm run test:reference -- --keep   leave QuestDB running afterwards (prints how to remove it)
 *   npm run test:reference -- --update rewrite integration/reference/expected-outcomes.json from this run
 *
 * Teardown (`docker compose down -v`) runs after a pass, a failure, an error or Ctrl-C. QuestDB is published on
 * 127.0.0.1 only, on a free port, under a project name of its own (bc-ref-<random>).
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); if (i < 0) return false; argv.splice(i, 1); return true; };
const keep = flag('--keep');
const update = flag('--update');
const project = `bc-ref-${randomBytes(4).toString('hex')}`;
const reportDir = join(ROOT, 'reports', 'reference');

function run(cmd, args, env = {}, quiet = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: ROOT, stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit', env: { ...process.env, ...env } });
    let out = '';
    child.stdout?.on('data', (d) => { out += d; });
    child.stderr?.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, out }));
  });
}

const freePort = () => new Promise((resolve, reject) => {
  const s = createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const compose = (args, env, quiet) => run('docker', ['compose', '-f', join(HERE, 'compose.yaml'), '-p', project, ...args], env, quiet);

let tornDown = false;
async function teardown() {
  if (tornDown || keep) return;
  tornDown = true;
  process.stdout.write(`\n▶ removing ${project}\n`);
  await compose(['down', '-v', '--remove-orphans'], {}, true);
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { teardown().finally(() => process.exit(130)); });

const t0 = performance.now();
let code = 1;
try {
  const port = await freePort();
  const env = { REF_QUESTDB_PORT: String(port) };
  process.stdout.write(`▶ starting QuestDB (${project}, 127.0.0.1:${port})\n`);
  const up = await compose(['up', '-d', '--wait'], env, true);
  if (up.code !== 0) throw new Error(`docker compose up failed:\n${up.out.slice(-3000)}`);
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  for (;;) {
    try { if ((await fetch(`${url}/exec?query=select%201`)).ok) break; } catch { /* starting */ }
    if (Date.now() > deadline) throw new Error('QuestDB did not answer within 90 s');
    await new Promise((r) => setTimeout(r, 500));
  }
  process.stdout.write(`▶ QuestDB ready after ${((performance.now() - t0) / 1000).toFixed(1)} s\n`);
  mkdirSync(reportDir, { recursive: true });
  const res = await run('npx', ['vitest', 'run', '-c', join(HERE, 'vitest.config.ts'), ...argv.filter((a) => a !== '--')], {
    REF_QUESTDB_URL: url, REF_REPORT_DIR: reportDir, ...(update ? { UPDATE_REFERENCE: '1' } : {}),
  });
  code = res.code ?? 1;
  process.stdout.write(`\n${code === 0 ? '✓' : '✗'} reference suite; report: ${join('reports', 'reference', 'reference-report.md')} (and .json), per-run files in reports/reference/runs/\n`);
  if (keep) process.stdout.write(`QuestDB left running at ${url}. Remove it with:\n  docker compose -f integration/reference/compose.yaml -p ${project} down -v\n`);
} catch (err) {
  process.stderr.write(`✗ ${err.message}\n`);
} finally {
  await teardown();
  process.stdout.write(`total ${((performance.now() - t0) / 1000).toFixed(1)} s\n`);
}
process.exit(code);
