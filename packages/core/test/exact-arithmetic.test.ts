/**
 * Money and quantities are decimal text or whole minor units here, never floating point: a float holds 0.1 + 0.2 as
 * 0.30000000000000004 and 2^53 + 1 as 2^53, and says nothing. These checks read the sources' syntax trees (so a
 * comment or a string that names `Number(` is not a use of it) and fail when a change brings a float in where money is
 * worked out. Each use that stays is listed below with the reason it is exact or is not money.
 *
 * A failure is not to be "fixed" by adding to the list: use `exactMinor`, `addMinor`, `sumMinor` (src/minor.ts),
 * `Decimal`, `isZero` (src/decimal.ts) or `sameAmount` (src/price-drift.ts), or say in the merge request why a float is
 * right there (AGENTS.md, rule 12).
 *
 * Not read here: the reference suite's own oracle (integration/reference), which may not use this code at all and
 * works in rationals (integration/reference/test/independence.test.ts), scripts, and the Go and Python clients, which
 * do no arithmetic on money.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '../../..');

function files(dir: string, under: 'src' | 'test'): string[] {
  const out: string[] = [];
  const walk = (d: string, inside: boolean) => {
    for (const name of readdirSync(d)) {
      if (name === 'node_modules' || name === 'dist' || name === 'coverage' || name.startsWith('.')) continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p, inside || name === under);
      else if (inside && /\.tsx?$/.test(name) && !name.endsWith('.d.ts')) out.push(relative(ROOT, p));
    }
  };
  if (existsSync(join(ROOT, dir))) walk(join(ROOT, dir), false);
  return out.sort();
}

const SOURCES = [...files('packages', 'src'), ...files('apps', 'src')];
const TESTS = [...files('packages', 'test'), ...files('apps', 'test'), ...files('integration', 'test'), ...files('examples', 'test')];

/** Where amounts are worked out, compared, summed or settled. A float conversion of any kind needs a reason here. */
const MONEY_FOLDERS = ['packages/pricing-engine/src/', 'packages/core/src/engine/'];
const MONEY_FILES = ['minor', 'proof', 'settled', 'exposure', 'corrections'].map((n) => `packages/core/src/${n}.ts`).concat(['apps/hub/src/totals.ts', 'apps/hub/src/money.ts']);
const isMoney = (file: string) => MONEY_FOLDERS.some((d) => file.startsWith(d)) || MONEY_FILES.includes(file);

type Rule = 'parse' | 'compare' | 'toNumber' | 'Number' | 'Math' | 'hundred' | 'closeTo';
const SAYS: Record<Rule, string> = {
  parse: 'parseFloat and parseInt read as much of the text as looks like a number and drop the rest',
  compare: 'two values turned into floats and compared: equal floats are not equal amounts',
  toNumber: 'a decimal turned into a float',
  Number: 'Number( in a module that works out money',
  Math: 'Math.round, floor, ceil or trunc in a module that works out money',
  hundred: 'times or divided by 100 in a module that works out money: minor units are not always hundredths',
  closeTo: 'toBeCloseTo: a test that allows a tolerance passes on an amount that is nearly right',
};

const COMPARISONS = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken]);
const bare = (node: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(node) ? bare(node.expression) : node);
const calls = (node: ts.Expression, name: string) => { const n = bare(node); return ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name; };
const isHundred = (node: ts.Expression) => { const n = bare(node); return ts.isNumericLiteral(n) && Number(n.text) === 100; };

/** Every float use in a file's code, as [rule, the expression's own text]. */
function floatUses(text: string, kind: 'source' | 'money' | 'test', name = 'file.ts'): [Rule, string][] {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, name.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: [Rule, string][] = [];
  const add = (rule: Rule, node: ts.Node) => found.push([rule, node.getText(file).replace(/\s+/g, ' ')]);
  const visit = (node: ts.Node): void => {
    if (kind === 'test') {
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'toBeCloseTo') add('closeTo', node.name);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const named = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
      if (named === 'parseFloat' || named === 'parseInt') add('parse', node);
      else if (ts.isPropertyAccessExpression(callee) && named === 'toNumber') add('toNumber', node);
      else if (kind === 'money' && ts.isIdentifier(callee) && named === 'Number') add('Number', node);
      else if (kind === 'money' && ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'Math' && ['round', 'floor', 'ceil', 'trunc'].includes(named)) add('Math', node);
    } else if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (COMPARISONS.has(op) && calls(node.left, 'Number') && calls(node.right, 'Number')) add('compare', node);
      else if (kind === 'money' && (op === ts.SyntaxKind.AsteriskToken || op === ts.SyntaxKind.SlashToken) && (isHundred(node.left) || isHundred(node.right))) add('hundred', node);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/**
 * Every float use that stays, by file and by the expression as it is written, with why. An entry nothing matches any
 * more fails too, so the list cannot outlive the code it excuses.
 */
const ALLOWED: Record<string, Record<string, string>> = {
  'packages/core/src/minor.ts': {
    'Number(big)': 'exactMinor: after the check that it is within ±(2^53 − 1), where a number holds every integer',
    'Number(total)': 'sumMinor: the sum was added as BigInt and checked to be in range',
    'Number(v)': 'minorInDigits: v came from exactMinor',
    'Number(v / factor)': 'minorInDigits: a BigInt division with no remainder, of a value in range',
  },
  'packages/pricing-engine/src/calculate.ts': {
    'minor.toNumber()': 'a line\'s minor units, after assertSafeMinor on the line above',
    'totalMinor.toNumber()': 'the total\'s minor units, after assertSafeMinor',
  },
  'packages/core/src/engine/invoices.ts': {
    'new D(feeMinor).times(l.e - l.s).div(r.e - r.s).toDecimalPlaces(0, D.ROUND_HALF_UP).toNumber()': 'rounded to a whole number as a decimal, and handed straight to exactMinor',
    'q.toNumber()': 'a quantity of seats, only where it is a whole number from 1 to under a billion',
  },
  'packages/core/src/engine/events.ts': {
    'Math.round(ms / 1000)': 'a length of time in words ("about 3 hours"), not an amount',
    'Math.round(s / 60)': 'a length of time in words',
    'Math.floor(m / 60)': 'a length of time in words',
    'Math.round(h / 24)': 'a length of time in words',
    'Math.floor(ratios.length / 2)': 'the position of the middle of a list',
  },
  'packages/core/src/engine/totals.ts': {
    'Math.floor(ratios.length / 2)': 'the position of the middle of a list',
  },
  'packages/core/src/engine/trace.ts': {
    'Math.floor(t / size)': 'a time in milliseconds, to the start of its window',
  },
  'packages/core/src/engine/facts.ts': {
    'Number(input.customerTerms?.[c]?.discountPercent ?? 0)': 'a percentage from the config, asked only whether it is above zero to choose a sentence',
  },
  'packages/core/src/corrections.ts': {
    'Math.floor((ledgerTime(t) ?? NaN) / 1000)': 'a time in milliseconds as Unix seconds',
  },
  'packages/core/src/ledger-columns.ts': {
    'ms.floor().toNumber()': 'a time in milliseconds, for Date',
  },
  'apps/hub/src/anomalies.ts': {
    'c.minus(p).div(p).times(100).round().toNumber()': 'a change in percent, rounded to a whole number as a decimal, shown and compared with a threshold',
  },
  'apps/stripe-app/src/scan/present.ts': {
    'Number(f.invoiced) > Number(f.counted)': 'only where one of the two is not plain digits, which the scan never writes; plain digits are compared digit by digit on the lines below',
  },
};

describe('money is never a float', () => {
  const uses = new Map<string, [Rule, string][]>();
  for (const f of SOURCES) { const u = floatUses(readFileSync(join(ROOT, f), 'utf8'), isMoney(f) ? 'money' : 'source', f); if (u.length) uses.set(f, u); }
  for (const f of TESTS) { const u = floatUses(readFileSync(join(ROOT, f), 'utf8'), 'test', f); if (u.length) uses.set(f, u); }

  it('reads the sources, the tests and every module that works out money', () => {
    expect(SOURCES.length).toBeGreaterThan(200);
    expect(TESTS.length).toBeGreaterThan(250);
    for (const f of MONEY_FILES) expect(SOURCES, `${f} is named as a money module and is not there: name it as it is called now`).toContain(f);
    for (const d of MONEY_FOLDERS) expect(SOURCES.some((f) => f.startsWith(d)), d).toBe(true);
  });

  it('no source turns money into a float, and no test allows a tolerance, outside the uses listed with their reasons', () => {
    const unlisted = [...uses].flatMap(([f, found]) => found.filter(([, text]) => !ALLOWED[f]?.[text]).map(([rule, text]) => `${f}: ${text.length > 140 ? `${text.slice(0, 140)}…` : text}  (${SAYS[rule]})`));
    expect(unlisted).toEqual([]);
  });

  it('every listed use is still in the code', () => {
    const gone = Object.entries(ALLOWED).flatMap(([f, entries]) => Object.keys(entries).filter((text) => !(uses.get(f) ?? []).some(([, t]) => t === text)).map((text) => `${f}: ${text}`));
    expect(gone).toEqual([]);
  });

  it('sees each form, and not a comment, a string or an exact check', () => {
    const rules = (text: string, kind: 'source' | 'money' | 'test') => floatUses(text, kind).map(([rule]) => rule);
    expect(rules('const a = parseFloat(x); const b = Number.parseInt(y, 10); const c = d.toNumber();', 'source')).toEqual(['parse', 'parse', 'toNumber']);
    expect(rules('if (Number(a) === Number(b)) f(); if ((Number(a)) >\n Number(b)) g(); h(Number(a) !== Number(b ?? 0));', 'source')).toEqual(['compare', 'compare', 'compare']);
    expect(rules('const a = Number(x); const b = Math.round(y); const c = Math.trunc(y); const d = z / 100; const e = 100 * z; const f = (100.0) * z;', 'money'))
      .toEqual(['Number', 'Math', 'Math', 'hundred', 'hundred', 'hundred']);
    // Outside the money modules a count, a port or a time may be a number.
    expect(rules('const a = Number(x); const b = Math.round(y); const d = z / 100;', 'source')).toEqual([]);
    expect(rules('expect(total).toBeCloseTo(0.3, 10); expect(total)\n  .not.toBeCloseTo(1);', 'test')).toEqual(['closeTo', 'closeTo']);
    expect(rules([
      '// Number(x) and parseFloat(x) are named here only', '/* y.toNumber() */', 'const s = "Number(a) === Number(b)"; const t = `Math.round(${1})`;',
      'const ok = Number.isSafeInteger(n) && n <= Number.MAX_SAFE_INTEGER; const text = d.toFixed(2); const big = BigInt(n) * 100n; const h = n / 1000;',
    ].join('\n'), 'money')).toEqual([]);
  });
});
