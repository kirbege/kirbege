import { describe, expect, it } from 'vitest';
import { mergePlans } from '../src/index.js';

// As `kirbege init --provider lago` writes it: a placeholder plan named standard, marked for a person to fill in.
const INIT = `# Kirbege: reconcile your usage with the bill.
version: 1
meter:
  eventName: your_event_name          # PLACEHOLDER: the meter event name
  unit: tokens
plans:
  # Your price. Copy it from your rate card.
  standard:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.01" }   # PLACEHOLDER: your price
    lago: { billableMetric: your_code }   # PLACEHOLDER: where Lago counts this plan's usage
assure:
  ledger: usage.csv
  period: last-month
`;
const payg = { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.00001' }, lago: { billableMetric: 'tokens' } };

describe('import: the placeholder plan init wrote', () => {
  it('is removed when the real plan is imported under another name, and the import says so', () => {
    const r = mergePlans(INIT, 'kirbege.yml', { payg }, 'Lago');
    expect(r.changes[0]).toBe('plan payg: added from Lago');
    expect(r.changes.at(-1)).toBe('plan standard: removed (the placeholder `kirbege init` wrote; payg takes its place)');
    expect(r.text).not.toMatch(/standard|your_code|Your price/);
    expect(r.text).toContain('plans:\n  payg:\n    currency: usd\n    usage: { type: per_unit, unitPrice: "0.00001" }\n    lago: { billableMetric: tokens }\n');
    // Everything else in the file is as it was.
    expect(r.text).toContain('assure:\n  ledger: usage.csv\n  period: last-month\n');
    expect(r.text).toContain('# Kirbege: reconcile your usage with the bill.');
  });

  it('two plans take its place in one sentence', () => {
    const r = mergePlans(INIT, 'kirbege.yml', { payg, scale: payg }, 'Lago');
    expect(r.changes.at(-1)).toBe('plan standard: removed (the placeholder `kirbege init` wrote; payg, scale take its place)');
  });

  it('is replaced, not removed, when the import uses its name', () => {
    const r = mergePlans(INIT, 'kirbege.yml', { standard: payg }, 'Lago');
    expect(r.changes.some((c) => c.includes('removed'))).toBe(false);
    expect(r.text).toContain('  standard:\n    currency: usd\n    usage: { type: per_unit, unitPrice: "0.00001" }');
  });

  it('is kept when assure.plan names it, when it no longer carries the mark, and in a file with test scenarios', () => {
    const kept = (text: string) => {
      const r = mergePlans(text, 'kirbege.yml', { payg }, 'Lago');
      expect(r.changes.some((c) => c.includes('removed'))).toBe(false);
      expect(r.text).toContain('  standard:');
      expect(r.text).toContain('  payg:');
    };
    kept(INIT.replace('  period: last-month\n', '  period: last-month\n  plan: standard\n'));
    kept(INIT.replace(/ +# PLACEHOLDER: (your price|where Lago[^\n]*)/g, ''));
    kept(`${INIT}scenarios: []\n`);
  });
});
