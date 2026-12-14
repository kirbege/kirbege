/**
 * The Python client and pytest plugin (clients/python), run with pytest against this repository's CLI. Skipped
 * where python3 with pytest is missing, or before the CLI is built (`npm run typecheck` or `npm run build`).
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const hasPytest = spawnSync('python3', ['-c', 'import pytest'], { cwd: root }).status === 0;
const built = existsSync(`${root}packages/cli/dist/bin.js`);

describe.skipIf(!hasPytest || !built)('pytest plugin (clients/python)', () => {
  it('passes its own tests', () => {
    const r = spawnSync('python3', ['-m', 'pytest', 'clients/python/tests', '-q', '-p', 'no:cacheprovider'], {
      cwd: root, encoding: 'utf8', env: { ...process.env, PYTHONPATH: `${root}clients/python/src` }, timeout: 120_000,
    });
    expect(r.stdout + r.stderr).toMatch(/6 passed/);
    expect(r.status).toBe(0);
  }, 150_000);
});
