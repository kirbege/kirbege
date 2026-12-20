import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Decimal, fileQuantity, isZero } from '../src/index.js';

const ROOT = join(import.meta.dirname, '../../..');
const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' || e.name === 'dist' ? [] : sources(join(dir, e.name))) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []));

describe('decimal numbers', () => {
  it('keep 50 digits, and are written out in full', () => {
    expect(new Decimal('1234567.12345678901234').plus(1).toString()).toBe('1234568.12345678901234');
    expect(new Decimal('0.00000005').toString()).toBe('0.00000005');
    expect(new Decimal(`1${'0'.repeat(40)}`).toString()).toBe(`1${'0'.repeat(40)}`);
  });

  it('zero is asked of the decimal, not of a float: an empty field is not zero, and a small amount is not either', () => {
    expect(['0', '0.000', '-0', 0, '0e5'].map(isZero)).toEqual([true, true, true, true, true]);
    // As JavaScript numbers the first two are 0, and so is the third: it is smaller than any float.
    expect(['', ' ', '1e-400', '0.0000000000000000000000001', 'none', Number.NaN].map(isZero)).toEqual([false, false, false, false, false, false]);
  });

  it('a quantity goes into a plan file as a number only where that loses nothing', () => {
    expect(['1000', '0', '2.5', '0.1'].map(fileQuantity)).toEqual([1000, 0, 2.5, 0.1]);
    // 2^53 + 1 would be written as 2^53, and 0.30000000000000004 as itself: the first is kept as text.
    expect(['9007199254740993', '100.50', '0.1000000000000000055', '1e21', ''].map(fileQuantity)).toEqual(['9007199254740993', '100.50', '0.1000000000000000055', '1e21', '']);
  });

  it('come from decimal.ts everywhere: decimal.js keeps 20 digits and writes exponents unless told otherwise', () => {
    const own = ['packages', 'apps'].flatMap((d) => readdirSync(join(ROOT, d)).map((p) => join(ROOT, d, p, 'src'))).flatMap((d) => { try { return sources(d); } catch { return []; } })
      .filter((f) => /from 'decimal\.js'/.test(readFileSync(f, 'utf8'))).map((f) => relative(ROOT, f)).sort();
    // The calculator comes before this package, and sets its own.
    expect(own).toEqual(['packages/core/src/decimal.ts', 'packages/pricing-engine/src/calculate.ts']);
  });
});
