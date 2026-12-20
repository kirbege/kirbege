/**
 * Tests create temporary folders (os.tmpdir()). Point TMPDIR at one folder per run and delete it afterwards, so
 * runs never leave anything behind. Workers start after this runs, so they inherit TMPDIR.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function setup() {
  // A run on other cases than a pipeline's says so first, with what makes them again (vitest.generated.ts).
  if (process.env.KIRBEGE_RUNS || process.env.KIRBEGE_SEED) console.log(`Generated tests: KIRBEGE_RUNS=${process.env.KIRBEGE_RUNS || 1} KIRBEGE_SEED=${process.env.KIRBEGE_SEED || 0}`);
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-run-'));
  process.env.TMPDIR = dir;
  return () => rmSync(dir, { recursive: true, force: true });
}
