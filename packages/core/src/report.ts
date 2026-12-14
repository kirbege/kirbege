import { Decimal } from 'decimal.js';
import type { Invoice } from '@kirbege/pricing-engine';
import type { RunResult, ScenarioResult } from './scenario.js';
import type { BaselineComparison } from './baseline.js';

export interface TextReportOptions {
  color?: boolean;
  /** Show invoice breakdown for passing scenarios too. */
  verbose?: boolean;
}

export function formatInvoice(invoice: Invoice, indent = ''): string {
  const cur = invoice.currency.toUpperCase();
  const rows = invoice.lines.map((l) => {
    const rounded = new Decimal(l.exactAmount).equals(l.amount) ? '' : `  (exact ${l.exactAmount})`;
    return `${indent}  ${l.description.padEnd(64)} ${l.amount.padStart(12)}${rounded}`;
  });
  const summary = [
    `${indent}  usage ${invoice.totalUsage}` +
      (invoice.unitsOverLimit !== '0' ? ` (over limit: ${invoice.unitsOverLimit})` : '') +
      ` · included ${invoice.includedUnitsUsed} · billable ${invoice.billableUnits}` +
      (invoice.effectiveUnitPrice ? ` · effective ${invoice.effectiveUnitPrice}/unit` : ''),
    `${indent}  ${'TOTAL'.padEnd(64)} ${`${invoice.total} ${cur}`.padStart(12)}`,
  ];
  return [...rows, ...summary].join('\n');
}

function scenarioBlock(s: ScenarioResult, paint: (c: string, t: string) => string, verbose: boolean): string {
  const mark = s.status === 'passed' ? paint('32', '✓') : s.status === 'failed' ? paint('31', '✗') : paint('33', '!');
  const out = [`${mark} ${s.name} ${paint('2', `(${s.plan})`)}`];
  if (s.status === 'error') {
    out.push(`    ${paint('33', 'error:')} ${s.error}`);
    return out.join('\n');
  }
  if (s.status === 'failed') {
    if (s.description) out.push(`    ${paint('2', s.description)}`);
    for (const m of s.mismatches) {
      out.push(`    ${m.path}: expected ${paint('32', m.expected)}, got ${paint('31', m.actual)}${m.difference ? ` (${m.difference})` : ''}`);
    }
    for (const h of s.hints) out.push(`    ${paint('36', '→')} ${h}`);
    const notable = s.outcomes.filter((o) => o.status !== 'counted' || o.dedupeWindowExpiredFor);
    if (notable.length) {
      out.push('    events:');
      for (const o of notable) out.push(`      ${o.eventId} [${o.status}] ${o.message}`);
    }
  }
  if (s.status === 'failed' || verbose) {
    for (const c of s.customers) {
      out.push(`    invoice for ${c.customerId}:`);
      out.push(formatInvoice(c.invoice, '    '));
    }
  }
  return out.join('\n');
}

export function formatText(run: RunResult, opts: TextReportOptions = {}): string {
  const paint = (code: string, t: string): string => (opts.color ? `\x1b[${code}m${t}\x1b[0m` : t);
  const blocks = run.scenarios.map((s) => scenarioBlock(s, paint, opts.verbose ?? false));
  const parts = [`${run.passed} passed`, `${run.failed} failed`];
  if (run.errored) parts.push(`${run.errored} errored`);
  return `${blocks.join('\n')}\n\n${parts.join(', ')} (${run.scenarios.length} scenarios)\n`;
}

export function formatJson(run: RunResult, baseline?: BaselineComparison): string {
  return `${JSON.stringify({ format: 'kirbege-results', version: 1, ...run, ...(baseline ? { baseline } : {}) }, null, 2)}\n`;
}

const xmlEscape = (s: string): string =>
  s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!)
    // Strip characters that are illegal in XML 1.0.
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');

/** JUnit XML, understood by GitHub Actions test reporters, GitLab, Jenkins, CircleCI, etc. */
export function formatJunit(run: RunResult, suiteName = 'kirbege', baseline?: BaselineComparison): string {
  const time = (ms: number): string => (ms / 1000).toFixed(3);
  const total = run.scenarios.reduce((a, s) => a + s.durationMs, 0);
  const cases = run.scenarios.map((s) => {
    const open = `    <testcase classname="${xmlEscape(suiteName)}" name="${xmlEscape(s.name)}" time="${time(s.durationMs)}"`;
    if (s.status === 'passed') return `${open}/>`;
    const plain = scenarioBlock(s, (_c, t) => t, true);
    const tag = s.status === 'failed' ? 'failure' : 'error';
    const message = s.status === 'failed' ? s.mismatches.map((m) => `${m.path}: expected ${m.expected}, got ${m.actual}`).join('; ') : (s.error ?? '');
    return `${open}>\n      <${tag} message="${xmlEscape(message)}">${xmlEscape(plain)}</${tag}>\n    </testcase>`;
  });
  // One baseline testcase per compared scenario, so CI shows exactly which scenario's billing drifted.
  const baselineSuite: string[] = [];
  let baselineFailures = 0;
  let baselineTests = 0;
  if (baseline) {
    const byScenario = new Map<string, typeof baseline.changes>();
    for (const s of run.scenarios) if (s.status !== 'error') byScenario.set(s.name, []);
    for (const c of baseline.changes) byScenario.get(c.scenario)?.push(c);
    const bcases = [...byScenario].map(([name, changes]) => {
      const open = `    <testcase classname="${xmlEscape(suiteName)}.baseline" name="${xmlEscape(name)}" time="0.000"`;
      const regressions = changes.filter((c) => c.regression);
      if (!regressions.length) return `${open}/>`;
      baselineFailures++;
      const lines = regressions.map((c) => `${c.customer} ${c.field}: ${c.previous} → ${c.current}${c.difference ? ` (${c.difference}${c.percent ? `, ${c.percent}%` : ''})` : ''}`);
      return `${open}>\n      <failure message="${xmlEscape(lines.join('; '))}">${xmlEscape(lines.join('\n'))}</failure>\n    </testcase>`;
    });
    baselineTests = bcases.length;
    baselineSuite.push(
      `  <testsuite name="${xmlEscape(suiteName)}.baseline" tests="${bcases.length}" failures="${baselineFailures}" errors="0" time="0.000">`,
      ...bcases,
      '  </testsuite>',
    );
  }
  const tests = run.scenarios.length + baselineTests;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites tests="${tests}" failures="${run.failed + baselineFailures}" errors="${run.errored}" time="${time(total)}">`,
    `  <testsuite name="${xmlEscape(suiteName)}" tests="${run.scenarios.length}" failures="${run.failed}" errors="${run.errored}" time="${time(total)}">`,
    ...cases,
    '  </testsuite>',
    ...baselineSuite,
    '</testsuites>',
    '',
  ].join('\n');
}

const mdCell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

export interface MarkdownReportOptions {
  /** Shown in the heading, e.g. the config path. */
  title?: string;
  /** Link to the CI run, appended as a footer. */
  runUrl?: string;
  /** Max rows in the invoice-changes table (rest summarized). Default 25. */
  maxChangeRows?: number;
}

/** Largest absolute percent change among regressions-or-changes on `total`; null if none or only from-zero changes. */
export function largestTotalChange(cmp: BaselineComparison): string | null {
  let best: { abs: number; text: string } | null = null;
  for (const c of cmp.changes) {
    if (c.field !== 'total' || c.percent === null) continue;
    const abs = Math.abs(Number(c.percent));
    if (!best || abs > best.abs) best = { abs, text: `${c.percent}%` };
  }
  return best?.text ?? null;
}

/** GitHub-flavored Markdown report for step summaries and pull request comments. */
export function formatMarkdown(run: RunResult, cmp?: BaselineComparison, opts: MarkdownReportOptions = {}): string {
  const invoicesChanged = cmp ? new Set(cmp.changes.filter((c) => c.field === 'total').map((c) => `${c.scenario}\u0000${c.customer}`)).size : 0;
  const ok = run.failed === 0 && run.errored === 0 && (cmp?.regressions ?? 0) === 0;
  const parts = [`${run.passed} passed`];
  if (run.failed) parts.push(`${run.failed} failed`);
  if (run.errored) parts.push(`${run.errored} errored`);
  if (cmp) {
    const largest = largestTotalChange(cmp);
    parts.push(invoicesChanged ? `${invoicesChanged} invoice${invoicesChanged === 1 ? '' : 's'} changed${largest ? ` (largest ${largest})` : ''}` : 'no invoice changes');
  }
  const out: string[] = [`### ${ok ? '✅' : '❌'} Kirbege${opts.title ? ` — ${mdCell(opts.title)}` : ''}`, '', parts.join(' · '), ''];

  if (cmp?.changes.length) {
    const max = opts.maxChangeRows ?? 25;
    const sorted = [...cmp.changes].sort((a, b) => Number(b.regression) - Number(a.regression) || Math.abs(Number(b.percent ?? Infinity)) - Math.abs(Number(a.percent ?? Infinity)));
    out.push('#### Changes vs baseline', '', '| | Scenario | Customer | Field | Before | After | Change |', '|---|---|---|---|---|---|---|');
    for (const c of sorted.slice(0, max)) {
      const change = c.difference ? `${c.difference}${c.percent ? ` (${c.percent}%)` : ' (from zero)'}` : 'changed';
      out.push(`| ${c.regression ? '❌' : '〰️'} | ${mdCell(c.scenario)} | ${mdCell(c.customer)} | ${c.field} | ${mdCell(c.previous)} | ${mdCell(c.current)} | ${change} |`);
    }
    if (sorted.length > max) out.push('', `…and ${sorted.length - max} more change(s).`);
    out.push('');
    if (cmp.regressions) {
      out.push(`${cmp.regressions} change(s) exceed the ${cmp.tolerancePercent}% tolerance. If intended, run \`kirbege run --baseline <file> --update-baseline\` and commit the baseline.`, '');
    }
  }
  if (cmp && (cmp.added.length || cmp.removed.length)) {
    const fmt = (x: { scenario: string; customer?: string }) => `\`${x.scenario}${x.customer ? ` › ${x.customer}` : ''}\``;
    if (cmp.added.length) out.push(`**New (not in baseline):** ${cmp.added.map(fmt).join(', ')}`, '');
    if (cmp.removed.length) out.push(`**In baseline but not produced:** ${cmp.removed.map(fmt).join(', ')}`, '');
  }

  const bad = run.scenarios.filter((s) => s.status !== 'passed');
  if (bad.length) {
    out.push('#### Failing scenarios', '');
    for (const s of bad) {
      const headline = s.status === 'error' ? (s.error ?? 'error') : s.mismatches.map((m) => `${m.path}: expected ${m.expected}, got ${m.actual}`).join('; ');
      out.push(
        `<details><summary>${s.status === 'error' ? '⚠️' : '❌'} <b>${xmlEscape(s.name)}</b> — ${xmlEscape(headline)}</summary>`,
        '',
        '```text',
        scenarioBlock(s, (_c, t) => t, true).replace(/```/g, "'''"),
        '```',
        '</details>',
        '',
      );
    }
  }
  if (opts.runUrl) out.push(`<sub>[View run](${opts.runUrl}) · generated by Kirbege</sub>`, '');
  return `${out.join('\n')}`;
}
