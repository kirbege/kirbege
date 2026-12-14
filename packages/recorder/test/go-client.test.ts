/**
 * The Go client (clients/go), run with `go test` against this repository's CLI: once starting its own recording
 * server from TestMain, once under `kirbege record -- go test` (KIRBEGE_RECORDER_URL). Skipped where Go is
 * missing, or before the CLI is built (`npm run typecheck` or `npm run build`).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const dir = `${root}clients/go`;
const hasGo = spawnSync('go', ['version']).status === 0;
const cli = `${root}packages/cli/dist/bin.js`;
const built = existsSync(cli);
const tmp = mkdtempSync(join(tmpdir(), 'kirbege-go-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const goTest = ['test', '-count=1', '-v', './...'];
const opts = { cwd: dir, encoding: 'utf8' as const, env: { ...process.env, KIRBEGE_RECORDER_URL: '' }, timeout: 240_000 };

describe.skipIf(!hasGo || !built)('Go client (clients/go)', () => {
  it('passes its own tests, starting its own server', () => {
    const r = spawnSync('go', goTest, opts);
    expect(r.stdout + r.stderr).toMatch(/--- PASS: TestBilledOnce/);
    expect(r.stdout + r.stderr).not.toMatch(/--- FAIL|skipped/);
    expect(r.status).toBe(0);
  }, 300_000);

  it('passes them under `kirbege record -- go test`', () => {
    const r = spawnSync('node', [cli, 'record', '--port', '0', '-o', join(tmp, 'usage.jsonl'), '--config', 'testdata/billing-tests.yml', '--allow-unexpected', '--', 'go', ...goTest], opts);
    expect(r.stdout + r.stderr).toMatch(/--- PASS: TestRetryAfterALostResponse/);
    expect(r.stdout + r.stderr).not.toMatch(/--- FAIL|skipped/);
    // Some tests send a request that is not a usage request on purpose (to check it fails the test), hence --allow-unexpected.
    expect(r.status).toBe(0);
  }, 300_000);
});
