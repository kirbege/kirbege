#!/usr/bin/env node
// The command line's container image (packages/cli/Dockerfile), built and used as a job without Node would:
//
//   CONTAINER_ENGINE=docker node scripts/verify/cli-image.mjs        (or podman; scripts/verify.sh cli-image)
//
// Builds the image from the working folder, then checks: it prints its version; it runs as an unprivileged user,
// publishes no port and holds no npm; run as the caller on a mounted copy of examples/token-ledger, `assure` finds the
// example's three findings, exits 1 and writes a report the caller owns; and the Postgres driver `ledger export`
// needs is installed. Everything runs on this machine; nothing is sent anywhere. The temporary folder is removed
// afterwards; the image (localhost/kirbege-cli:verify) is left for the build cache.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const ENGINE = process.env.CONTAINER_ENGINE ?? (spawnSync('podman', ['--version']).status === 0 ? 'podman' : 'docker');
const IMAGE = 'localhost/kirbege-cli:verify';
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` (${detail})` : ''}`); };
const engine = (args, opts = {}) => spawnSync(ENGINE, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });

const dir = mkdtempSync(join(tmpdir(), 'kirbege-cli-image-'));
try {
  console.log(`Building ${IMAGE} with ${ENGINE} ...`);
  const built = engine(['build', '-q', '-f', 'packages/cli/Dockerfile', '-t', IMAGE, '.'], { cwd: ROOT });
  check('The image builds', built.status === 0, built.status === 0 ? '' : built.stderr.slice(-500));
  if (built.status !== 0) throw new Error('build failed');

  const version = engine(['run', '--rm', IMAGE, '--version']);
  const want = JSON.parse(readFileSync(join(ROOT, 'packages/cli/package.json'), 'utf8')).version;
  check('It prints the version of this checkout', version.status === 0 && version.stdout.trim() === want, version.stdout.trim());

  const config = JSON.parse(engine(['image', 'inspect', IMAGE, '--format', '{{json .Config}}']).stdout);
  check('It runs as an unprivileged user and publishes no port', config.User === 'node' && !config.ExposedPorts, `user ${config.User}`);
  const inside = engine(['run', '--rm', '--entrypoint', 'sh', IMAGE, '-c', 'test -f /app/node_modules/pg/package.json && ! command -v npm && ! command -v npx && echo ok']);
  check('The Postgres driver is installed; npm is not', inside.stdout.trim() === 'ok', inside.stdout.trim() || inside.stderr.trim());

  // The example, mounted as a job would mount its own folder, and run as the caller so the report is the caller's.
  for (const f of ['kirbege.yml', 'usage.csv', 'provider-usage.csv']) cpSync(join(ROOT, 'examples/token-ledger', f), join(dir, f));
  const me = userInfo();
  // Rootless podman maps the caller to root inside the container: keep that mapping, so the mounted folder is writable.
  const asCaller = ENGINE.endsWith('podman') ? ['--userns', 'keep-id'] : ['--user', `${me.uid}:${me.gid}`];
  const run = engine(['run', '--rm', ...asCaller, '-v', `${dir}:/work`, '--security-opt', 'label=disable', '--network', 'none', IMAGE, 'assure', '-o', 'report.json']);
  check('assure on the mounted example exits 1, with no network', run.status === 1, `exit ${run.status}${run.status === 1 ? '' : `: ${run.stderr.slice(-300)}`}`);
  check('It prints the example\'s findings', run.stdout.includes('3 discrepancies: 1 confirmed, 0 potential, 2 to investigate.'));
  let report;
  try { report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')); } catch { report = undefined; }
  check('It writes the report into the mounted folder, owned by the caller', report?.version === 1 && report.discrepancies.length === 3 && statSync(join(dir, 'report.json')).uid === me.uid);
} catch (err) {
  check('The check ran to the end', false, err.message);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(results.every(Boolean) ? '\nAll checks passed.' : '\nSome checks failed.');
process.exit(results.every(Boolean) ? 0 : 1);
