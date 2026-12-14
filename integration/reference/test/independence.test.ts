/**
 * The oracle and everything that decides what is expected must not use Kirbege's code: a test that computes its
 * expectations with the code under test passes whenever that code is consistently wrong.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..', 'src');
/** Files that produce ground truth or expectations. */
const INDEPENDENT = ['oracle/oracle.ts', 'oracle/pricing.ts', 'oracle/rational.ts', 'expectations.ts', 'workloads.ts', 'faults.ts', 'model.ts', 'prng.ts', 'contract.ts', 'pipeline.ts', 'stripe-sim.ts'];

describe('independent oracle', () => {
  it('lists every file under src/oracle', () => {
    for (const f of readdirSync(join(SRC, 'oracle'))) expect(INDEPENDENT).toContain(`oracle/${f}`);
  });

  it.each(INDEPENDENT)('%s imports nothing from Kirbege', (file) => {
    const text = readFileSync(join(SRC, file), 'utf8');
    const imports = [...text.matchAll(/^\s*import[^;]*?from\s+'([^']+)'/gms)].map((m) => m[1]!);
    for (const i of imports) {
      expect(i, `${file} imports ${i}`).not.toMatch(/@kirbege|kirbege-run|packages\/|decimal\.js/);
      // Relative imports stay inside the independent set.
      if (i.startsWith('.')) expect(INDEPENDENT.map((f) => f.replace(/\.ts$/, '.js')), `${file} imports ${i}`).toContain(join(file, '..', i).replace(/^\.\//, ''));
    }
  });
});
