#!/usr/bin/env node
// The recording server's container image (packages/recorder/Dockerfile), built and used as a test suite would:
//
//   CONTAINER_ENGINE=docker node scripts/verify/recorder-image.mjs        (or podman; scripts/verify.sh recorder-image)
//
// Builds the image from the working folder, then checks: it refuses to start on 0.0.0.0 without a control token;
// with one, it becomes ready (/__kirbege/health), refuses control requests without the token (401), records a
// Stripe meter event to the mounted folder, prices it from the mounted scenario file (/expect), lists it in
// /requests, and answers a near-miss path with 404 and the route it meant. With python3 and pytest, the pytest plugin
// (clients/python) runs a test file against the container. Everything runs on this machine; nothing is sent anywhere
// else. The container and the temporary folder are removed afterwards.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const ENGINE = process.env.CONTAINER_ENGINE ?? (spawnSync('podman', ['--version']).status === 0 ? 'podman' : 'docker');
const IMAGE = 'localhost/kirbege-recorder:verify';
const NAME = `kirbege-recorder-verify-${process.pid}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` (${detail})` : ''}`); };
const engine = (args, opts = {}) => spawnSync(ENGINE, args, { encoding: 'utf8', ...opts });

const dir = mkdtempSync(join(tmpdir(), 'kirbege-recorder-image-'));
chmodSync(dir, 0o777); // the image runs as uid 1000
writeFileSync(join(dir, 'billing-tests.yml'), 'version: 1\nmeter: { eventName: api_requests, profile: stripe }\nplans:\n  api: { currency: usd, usage: { type: per_unit, unitPrice: "0.05" } }\n');
const token = randomBytes(16).toString('hex');

try {
  console.log(`Building ${IMAGE} with ${ENGINE} ...`);
  // Podman's default (OCI) image format drops HEALTHCHECK; the Docker format keeps it.
  const built = engine(['build', '-q', ...(ENGINE.endsWith('podman') ? ['--format', 'docker'] : []), '-f', 'packages/recorder/Dockerfile', '-t', IMAGE, '.'], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });
  check('The image builds', built.status === 0, built.status === 0 ? '' : built.stderr.slice(-500));
  if (built.status !== 0) throw new Error('build failed');

  const bare = engine(['run', '--rm', IMAGE], { timeout: 60_000 });
  check('Without a control token it does not start on 0.0.0.0', bare.status !== 0 && /--control-token/.test(bare.stderr), `exit ${bare.status}`);

  const run = engine(['run', '-d', '--name', NAME, '-p', '127.0.0.1::12111', '-e', `KIRBEGE_RECORDER_TOKEN=${token}`,
    '-v', `${join(dir, 'billing-tests.yml')}:/config/billing-tests.yml:ro`, '-v', `${dir}:/recordings`, '--security-opt', 'label=disable', IMAGE]);
  if (run.status !== 0) throw new Error(`run failed: ${run.stderr}`);
  const port = engine(['port', NAME, '12111/tcp']).stdout.trim().split('\n')[0].split(':').pop();
  const url = `http://127.0.0.1:${port}`;
  const auth = { authorization: `Bearer ${token}` };
  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) { ready = await fetch(`${url}/__kirbege/health`, { headers: auth }).then((r) => r.ok, () => false); if (!ready) await sleep(500); }
  check('With a token it becomes ready (/__kirbege/health)', ready, url);

  const open = await fetch(`${url}/__kirbege/requests`);
  check('Control requests without the token get 401', open.status === 401, `HTTP ${open.status}`);

  const event = new URLSearchParams({ event_name: 'api_requests', identifier: 'e1', timestamp: String(Math.floor(Date.now() / 1000)), 'payload[stripe_customer_id]': 'cus_a', 'payload[value]': '3' });
  await fetch(`${url}/__kirbege/reset`, { method: 'POST', headers: auth, body: '{}' });
  const sent = await fetch(`${url}/v1/billing/meter_events`, { method: 'POST', body: event });
  check('A Stripe meter event needs no token and is answered like Stripe', sent.status === 200 && (await sent.json()).object === 'billing.meter_event', `HTTP ${sent.status}`);

  const result = await (await fetch(`${url}/__kirbege/expect`, { method: 'POST', headers: auth, body: JSON.stringify({ expect: { customers: { cus_a: { usage: 3, total: '0.15' } } } }) })).json();
  check('/expect prices it with the mounted scenario file', result.passed === true, result.passed ? '' : result.report ?? JSON.stringify(result));

  const journal = await (await fetch(`${url}/__kirbege/requests`, { headers: auth })).json();
  check('/requests lists it as recorded, for cus_a', journal.requests?.length === 1 && journal.requests[0].outcome === 'recorded' && journal.requests[0].customers[0] === 'cus_a', JSON.stringify(journal.requests?.map((r) => r.outcome)));

  const typo = await fetch(`${url}/v1/billing/meter_event`, { method: 'POST', body: event });
  check('A near-miss path gets 404 naming the route it meant', typo.status === 404 && /Did you mean POST \/v1\/billing\/meter_events\?/.test((await typo.json()).error?.message ?? ''), `HTTP ${typo.status}`);

  await sleep(200);
  const lines = existsSync(join(dir, 'usage.jsonl')) ? readFileSync(join(dir, 'usage.jsonl'), 'utf8').trim().split('\n').filter(Boolean) : [];
  check('The recording is written to the mounted /recordings', lines.length === 1 && JSON.parse(lines[0]).body.identifier === 'e1', `${lines.length} line(s)`);

  // Run the image's own health check now (Podman runs it on a timer only under systemd).
  if (ENGINE.endsWith('podman')) engine(['healthcheck', 'run', NAME]);
  let health = '';
  for (let i = 0; i < 30; i++) { health = engine(['inspect', '-f', '{{.State.Health.Status}}', NAME]).stdout.trim(); if (health === 'healthy') break; await sleep(1000); }
  check('The image\'s health check passes (it sends the token)', health === 'healthy', health || 'no health status');

  const pytest = spawnSync('python3', ['-c', 'import pytest'], { encoding: 'utf8' }).status === 0;
  if (pytest) {
    const tests = join(dir, 'pytests');
    execFileSync('mkdir', ['-p', tests]);
    writeFileSync(join(tests, 'test_container.py'), `import time, urllib.parse, urllib.request
import pytest

def send(base, identifier, path="/v1/billing/meter_events"):
    body = urllib.parse.urlencode({"event_name": "api_requests", "identifier": identifier, "timestamp": str(int(time.time())),
        "payload[stripe_customer_id]": "cus_b", "payload[value]": "2"}).encode()
    urllib.request.urlopen(urllib.request.Request(base + path, data=body, method="POST"))

def test_billed(kirbege):
    send(kirbege.url, "p1")
    kirbege.assert_billed({"customers": {"cus_b": {"usage": 2, "total": "0.10"}}})
    kirbege.assert_sent(1, customer="cus_b")

@pytest.mark.kirbege(lose_responses=[1])
def test_lost_response(kirbege):
    try:
        send(kirbege.url, "p2")
    except Exception:
        pass
    assert [r["outcome"] for r in kirbege.requests()] == ["lost"]
`);
    const py = spawnSync('python3', ['-m', 'pytest', '-q', '-p', 'kirbege_recorder.pytest_plugin', '-p', 'no:cacheprovider', tests], {
      encoding: 'utf8', timeout: 120_000,
      env: { ...process.env, PYTHONPATH: join(ROOT, 'clients/python/src'), KIRBEGE_RECORDER_URL: url, KIRBEGE_RECORDER_TOKEN: token },
    });
    check('The pytest plugin runs a test file against the container', py.status === 0 && /2 passed/.test(py.stdout), (py.stdout + py.stderr).trim().split('\n').at(-1));
  } else {
    console.log('- skipped: the pytest plugin against the container (python3 with pytest not found)');
  }
} catch (e) {
  console.error(e.message);
  results.push(false);
} finally {
  engine(['rm', '-f', NAME]);
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed} of ${results.length} checks passed (recorder image, ${ENGINE}).`);
process.exit(failed ? 1 : 0);
