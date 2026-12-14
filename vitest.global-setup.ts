/**
 * Tests create temporary folders (os.tmpdir()). Point TMPDIR at one folder per run and delete it afterwards, so
 * runs never leave anything behind. Workers start after this runs, so they inherit TMPDIR.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'kirbege-run-'));
  process.env.TMPDIR = dir;
  return () => rmSync(dir, { recursive: true, force: true });
}
