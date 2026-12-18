/** `kirbege explain`: one finding of a saved report in full, or the report's findings one line each. Reads a file only. */
import { existsSync, readFileSync } from 'node:fs';
import type { Command } from 'commander';
import { ConfigError, explainFinding, explainInputOf, formatMinor, type AssuranceReport } from '@kirbege/core';
import { EXIT, type Io } from './io.js';

interface ExplainOptions { report: string; json?: boolean }

export function registerExplainCommand(program: Command, io: Io, setCode: (c: number) => void): void {
  program
    .command('explain')
    .helpGroup('Start here:')
    .description('Explain one finding of a saved report (assure -o report.json): what happened, how sure Kirbege is, the amount and how it was worked out, the evidence and what to do. Without an ID, lists the findings')
    .argument('[id]', 'the finding ID (disc_...), or its first characters')
    .option('-r, --report <file>', 'report written by `kirbege assure -o`', 'report.json')
    .option('--json', 'print the explanation as JSON')
    .action((id: string | undefined, opts: ExplainOptions) => {
      setCode(explain(id, opts, io));
    });
}

export function explain(id: string | undefined, opts: ExplainOptions, io: Io): number {
  if (!existsSync(opts.report)) throw new ConfigError(`${opts.report} not found. Write one with \`kirbege assure -o ${opts.report}\`, or name yours with -r <file>.`);
  let report: AssuranceReport;
  try {
    report = JSON.parse(readFileSync(opts.report, 'utf8')) as AssuranceReport;
  } catch (err) {
    throw new ConfigError(`${opts.report}: not valid JSON (${(err as Error).message})`);
  }
  if (!Array.isArray(report?.discrepancies)) throw new ConfigError(`${opts.report} is not a report from \`kirbege assure -o\` (it has no discrepancies list).`);
  const digits = report.minorUnitDigits ?? 2;
  const amount = (minor: number | null, currency: string) => (minor === null ? 'not priced' : minor === 0 ? 'no money'
    : `${formatMinor(Math.abs(minor), digits)} ${currency.toUpperCase()} ${minor > 0 ? 'not billed' : 'over-billed'}`);

  if (!id) {
    if (report.discrepancies.length === 0) { io.stdout(`${opts.report}: no findings.\n`); return EXIT.ok; }
    const rows = report.discrepancies.map((d) => `${d.id}  ${d.confidence.padEnd(11)} ${(d.customerName ?? d.customer).padEnd(20)} ${amount(d.impact.amountMinor, d.impact.currency).padEnd(26)} ${d.title}`);
    io.stdout(`${report.discrepancies.length} finding${report.discrepancies.length === 1 ? '' : 's'} in ${opts.report}. Explain one with \`kirbege explain <id> -r ${opts.report}\`:\n${rows.join('\n')}\n`);
    return EXIT.ok;
  }
  const want = id.startsWith('disc_') ? id : `disc_${id}`;
  const matches = report.discrepancies.filter((d) => d.id === want || d.id.startsWith(want));
  if (matches.length === 0) throw new ConfigError(`No finding ${id} in ${opts.report}. \`kirbege explain -r ${opts.report}\` lists them.`);
  if (matches.length > 1) throw new ConfigError(`${id} matches ${matches.length} findings (${matches.slice(0, 5).map((d) => d.id).join(', ')}${matches.length > 5 ? ', ...' : ''}): give more of the ID.`);
  const d = matches[0]!;
  const e = explainFinding(explainInputOf(d, digits));
  if (opts.json) { io.stdout(`${JSON.stringify({ ...e, calculation: d.impact.method, expected: d.expected, actual: d.actual, measure: d.measure }, null, 2)}\n`); return EXIT.ok; }
  // Of an amount, only minor units are written as money here: a currency, or an amount in another one, says what it is.
  const measured = (v: string) => (d.measure !== 'amount_minor' ? `${v} ${report.unit ?? 'units'}` : /^-?\d+$/.test(v) ? `${formatMinor(Number(v), digits)} ${d.impact.currency.toUpperCase()}` : v);
  io.stdout([
    `${d.id} · ${d.severity} · ${d.status}`,
    '',
    e.summary,
    e.certainty,
    e.money,
    '',
    `Should have been ${measured(d.expected)}, was ${measured(d.actual)}.`,
    `Calculation: ${d.impact.method}`,
    '',
    e.evidence.length ? `Evidence:\n${e.evidence.map((x) => `  - ${x}`).join('\n')}` : 'No evidence recorded.',
    '',
    `Next: ${e.next}`,
    '',
    ...e.caveats.map((c) => `· ${c}`),
    '',
  ].join('\n'));
  return EXIT.ok;
}
