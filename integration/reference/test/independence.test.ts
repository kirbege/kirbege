/**
 * The oracle and everything that decides what is expected must not use Kirbege's code: a test that computes its
 * expectations with the code under test passes whenever that code is consistently wrong.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..', 'src');
/** Files that produce ground truth or expectations. */
const INDEPENDENT = ['oracle/oracle.ts', 'oracle/pricing.ts', 'oracle/rational.ts', 'expectations.ts', 'workloads.ts', 'faults.ts', 'model.ts', 'prng.ts', 'contract.ts', 'pipeline.ts', 'stripe-sim.ts'];
const FORBIDDEN = /@kirbege|kirbege-run|packages\/|decimal\.js/;

/**
 * Every module a file names, read from its syntax tree and not from its text: `import … from`, `import '…'`,
 * `export … from`, `import x = require(…)`, `import(…)`, `require(…)` and a type's `import('…')`, in any quotes. One
 * whose module is worked out when it runs cannot be checked, and is returned as `computed`.
 */
function modulesNamed(text: string): { named: string[]; computed: string[] } {
  const file = ts.createSourceFile('file.ts', text, ts.ScriptTarget.Latest, true);
  const named: string[] = [];
  const computed: string[] = [];
  const take = (node: ts.Node | undefined, whole: ts.Node) => {
    if (node && ts.isStringLiteralLike(node)) named.push(node.text);
    else computed.push(whole.getText(file).slice(0, 80));
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) take(node.moduleSpecifier, node);
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier) take(node.moduleSpecifier, node);
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) take(node.moduleReference.expression, node);
    else if (ts.isImportTypeNode(node)) take(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined, node);
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) take(node.arguments[0], node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { named, computed };
}

describe('independent oracle', () => {
  it('lists every file under src/oracle', () => {
    for (const f of readdirSync(join(SRC, 'oracle'))) expect(INDEPENDENT).toContain(`oracle/${f}`);
  });

  it.each(INDEPENDENT)('%s imports nothing from Kirbege', (file) => {
    const { named, computed } = modulesNamed(readFileSync(join(SRC, file), 'utf8'));
    expect(computed, `${file} loads a module it names only when it runs`).toEqual([]);
    for (const i of named) {
      expect(i, `${file} imports ${i}`).not.toMatch(FORBIDDEN);
      // Relative imports stay inside the independent set.
      if (i.startsWith('.')) expect(INDEPENDENT.map((f) => f.replace(/\.ts$/, '.js')), `${file} imports ${i}`).toContain(join(file, '..', i).replace(/^\.\//, ''));
    }
  });

  it('sees every way a file can bring another module in', () => {
    const seen = modulesNamed([
      "import a from 'one';", 'import b from "two";', "import type { C } from 'three';", "import 'four';",
      "export { d } from 'five';", 'export * from "six";', "export * as e from 'seven';",
      "const f = await import('eight');", 'const g = require("nine");', 'const h = import(`ten`);',
      "import i = require('eleven');", "type J = import('twelve').J;", "import {\n  k,\n  l,\n} from 'thirteen';",
      "// import m from 'in-a-comment';", "const text = \"import n from 'in-a-string'\";",
    ].join('\n'));
    expect(seen).toEqual({ named: ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen'], computed: [] });
    // A module named only when the code runs is not let through unseen.
    expect(modulesNamed(['const name = pick();', 'await import(name);', 'require(`@kirbege/${name}`);'].join('\n')).computed).toEqual(['import(name)', 'require(`@kirbege/${name}`)']);
  });

  it.each([
    ["export { priceUsage } from '@kirbege/core';", '@kirbege/core'],
    ['import { calculate } from "@kirbege/pricing-engine";', '@kirbege/pricing-engine'],
    ["const core = await import('../../../packages/core/src/index.js');", '../../../packages/core/src/index.js'],
    ["const Decimal = require('decimal.js');", 'decimal.js'],
    ["type Plan = import('@kirbege/core').Plan;", '@kirbege/core'],
  ])('would refuse %s', (line, module) => {
    const { named } = modulesNamed(line);
    expect(named).toEqual([module]);
    expect(module).toMatch(FORBIDDEN);
  });
});
