/**
 * A `kirbege scan` result as Kirbege reports (version 1), one per currency, so `scan --upload` and the hub's
 * hosted scan feed the same findings, statuses and alerts as `assure`. Each finding keeps a stable ID (invoice, line
 * and meter), so a re-scan updates it instead of adding a new one.
 */
import { createHash } from 'node:crypto';
import { minorToMajor } from '@kirbege/core';
import { stripeMinorDigits } from './drift.js';
import type { ScanFinding, ScanResult } from './scan.js';
import { addMinor } from '@kirbege/core';

const hex = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

export function scanToReports(r: ScanResult, generatedAt: string): Record<string, unknown>[] {
  const currencies = [...new Set(r.findings.map((f) => f.currency.toLowerCase()))];
  if (currencies.length === 0) currencies.push('usd');
  return currencies.map((currency) => {
    const digits = stripeMinorDigits(currency);
    const money = (minor: number) => `${minor < 0 ? '-' : ''}${minorToMajor(String(Math.abs(minor)), digits)}`;
    const findings = r.findings.filter((f) => f.currency.toLowerCase() === currency);
    const discrepancies = findings.map((f: ScanFinding) => {
      if (f.kind === 'silent') {
        // Not money: nothing was counted to price. To investigate, never added to any total.
        return {
          id: `disc_${hex(`scan-silent|${f.customer}|${f.meter}|${f.period.start}`)}`,
          category: 'missing_usage',
          confidence: 'investigate' as const,
          severity: 'medium',
          customer: f.customer,
          period: f.period,
          title: `Meter ${f.meter} counted nothing for ${f.customer} this period, though the price is still invoiced`,
          expected: 'usage, as in earlier periods',
          actual: '0',
          measure: 'units',
          impact: { amountMinor: null, amount: null, currency, direction: 'unknown', method: 'Not priced: nothing was counted, so there is nothing to price' },
          evidence: [
            { kind: 'provider_total', ref: `meter ${f.meter}`, detail: `counted 0 between ${f.period.start} and ${f.period.end}` },
            { kind: 'invoice', ref: f.invoice, detail: 'the metered price is still on the invoice: the subscription still bills it', ...(f.invoiceUrl ? { url: f.invoiceUrl } : {}) },
            { kind: 'model', ref: 'scan', detail: f.why },
          ],
          detectedAt: generatedAt,
          status: 'open',
          cause: 'usage_stopped',
          recovery: { action: 'investigate' as const, text: `Check that your app still sends usage for ${f.customer}. If it stopped, send what you can before the next invoice is finalized, and bill the rest by hand; if the customer stopped using the product, nothing is owed.` },
        };
      }
      const under = (f.amountMinor ?? 0) > 0;
      const proven = f.confidence === 'confirmed';
      const amount = f.amountMinor === null ? 'the difference' : `${money(Math.abs(f.amountMinor))} ${currency.toUpperCase()}`;
      const advice = under
        ? `Bill ${amount} by hand, as an invoice item on the next invoice for ${f.customer}: Stripe does not bill usage that arrived after an invoice was finalized.`
        : `Credit ${amount} to ${f.customer} (a credit note or a balance adjustment).`;
      return {
        id: `disc_${hex(`scan|${f.invoice}|${f.meter}|${f.period.start}`)}`,
        category: 'invoice_quantity',
        confidence: f.confidence,
        severity: proven ? 'high' : 'medium',
        customer: f.customer,
        period: f.period,
        title: under ? `The invoice bills ${f.invoiced} units; the meter counted ${f.counted}` : `The invoice bills ${f.invoiced} units; the meter counted only ${f.counted}`,
        expected: f.counted,
        actual: f.invoiced,
        measure: 'units',
        impact: {
          amountMinor: f.amountMinor,
          amount: f.amountMinor === null ? null : money(f.amountMinor),
          currency,
          direction: f.amountMinor === null ? 'unknown' : f.amountMinor > 0 ? 'under_billed' : f.amountMinor < 0 ? 'over_billed' : 'none',
          method: 'the line\'s own Stripe price, at the meter\'s count minus the invoiced quantity',
        },
        evidence: [
          { kind: 'provider_total', ref: `meter ${f.meter}`, detail: `counted ${f.counted} between ${f.period.start} and ${f.period.end}` },
          { kind: 'invoice', ref: f.invoice, detail: `billed ${f.invoiced}`, ...(f.invoiceUrl ? { url: f.invoiceUrl } : {}) },
          { kind: 'model', ref: 'scan', detail: f.why },
        ],
        detectedAt: generatedAt,
        status: 'open',
        cause: under ? 'late_units_not_invoiced' : 'invoice_quantity', // counted per invoice line, so not the per-event cause
        recovery: { action: under ? 'invoice_item' : 'credit', text: proven ? advice : `Not proven yet: confirm it with the provider first. Once confirmed: ${advice}` },
      };
    });
    const sum = (conf: string, sign: 1 | -1) => discrepancies.filter((d) => d.confidence === conf && Math.sign(d.impact.amountMinor ?? 0) === sign).reduce((s, d) => addMinor(s, Math.abs(d.impact.amountMinor ?? 0)), 0);
    return {
      version: 1,
      generatedAt,
      period: { start: r.scannedFrom, end: r.scannedTo },
      plan: 'stripe scan',
      currency,
      minorUnitDigits: digits,
      sources: { provider: `Stripe meters and invoices (${r.mode === 'live-read' ? 'LIVE, read-only' : 'test mode'})` },
      summary: {
        customers: new Set(findings.map((f) => f.customer)).size, ledgerRecords: 0, ledgerUnits: '0', billedUnits: null,
        discrepancies: discrepancies.length,
        byConfidence: { confirmed: discrepancies.filter((d) => d.confidence === 'confirmed').length, potential: discrepancies.filter((d) => d.confidence === 'potential').length, investigate: discrepancies.filter((d) => d.confidence === 'investigate').length },
        byCategory: discrepancies.reduce<Record<string, number>>((m, d) => { m[d.category] = (m[d.category] ?? 0) + 1; return m; }, {}),
        confirmedUnderBilledMinor: sum('confirmed', 1), confirmedOverBilledMinor: sum('confirmed', -1),
        potentialUnderBilledMinor: sum('potential', 1), potentialOverBilledMinor: sum('potential', -1), investigateMinor: 0,
      },
      customers: [],
      discrepancies,
      noLongerDetected: [],
      newSincePrevious: [],
      warnings: r.skipped.slice(0, 1000),
      notChecked: ['Your own records: a scan compares Stripe with itself, so usage your app never sent, or that Stripe rejected, is not visible. `kirbege assure` with your usage export finds those.'],
      compared: [`Stripe: ${r.invoices} finalized invoices, ${r.lines} metered lines, against what each meter counted`],
    };
  });
}
