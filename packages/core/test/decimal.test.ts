import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Decimal } from '../src/index.js';

const ROOT = join(import.meta.dirname, '../../..');
const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' || e.name === 'dist' ? [] : sources(join(dir, e.name))) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []));

describe('decimal numbers', () => {
  it('keep 50 digits, and are written out in full', () => {
    expect(new Decimal('1234567.12345678901234').plus(1).toString()).toBe('1234568.12345678901234');
    expect(new Decimal('0.00000005').toString()).toBe('0.00000005');
    expect(new Decimal(`1${'0'.repeat(40)}`).toString()).toBe(`1${'0'.repeat(40)}`);
  });

  it('come from decimal.ts everywhere: decimal.js keeps 20 digits and writes exponents unless told otherwise', () => {
    const own = ['packages', 'apps'].flatMap((d) => readdirSync(join(ROOT, d)).map((p) => join(ROOT, d, p, 'src'))).flatMap((d) => { try { return sources(d); } catch { return []; } })
      .filter((f) => /from 'decimal\.js'/.test(readFileSync(f, 'utf8'))).map((f) => relative(ROOT, f)).sort();
    // The calculator comes before this package, and sets its own.
    expect(own).toEqual(['packages/core/src/decimal.ts', 'packages/pricing-engine/src/calculate.ts']);
  });
});
