/**
 * A `kirbege scan` result as Kirbege reports (version 1), one per currency, so `scan --upload` and the hub's
 * hosted scan feed the same findings, statuses and alerts as `assure`. Each finding keeps a stable ID (invoice, line
 * and meter), so a re-scan updates it instead of adding a new one.
 */
import { createHash } from 'node:crypto';
import { Decimal } from '@kirbege/core';
import { findingTotals, minorToMajor, missingEvidence, type ReportInput } from '@kirbege/core';
import { stripeMinorDigits } from './drift.js';
import { scanCompared, type ScanFinding, type ScanResult } from './scan.js';

const hex = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

/** The ID of the finding for one line's difference, found or not: the same from scan to scan. */
const gapId = (f: { invoice: string; meter: string }, start: string) => `disc_${hex(`scan|${f.invoice}|${f.meter}|${start}`)}`;
const unbilledId = (f: { customer: string; meter: string }, start: string) => `disc_${hex(`scan-unbilled|${f.customer}|${f.meter}|${start}`)}`;
const silentId = (f: { customer: string; meter: string }, start: string) => `disc_${hex(`scan-silent|${f.customer}|${f.meter}|${start}`)}`;

/** The lines compared, as `assure` writes them (invoice/line), eight to a reference: it holds 500 characters. */
const lineRefs = (f: ScanFinding): string[] => {
  const lines = (f.invoiceLines ?? []).map((l) => `${f.invoice}/${l}`);
  return lines.length ? Array.from({ length: Math.min(Math.ceil(lines.length / 8), 40) }, (_, i) => lines.slice(i * 8, i * 8 + 8).join(', ')) : [f.invoice];
};

export function scanToReports(r: ScanResult, generatedAt: string): ReportInput[] {
  // One for every currency it looked at, findings or not: the hub reads a currency's report as "this is all there is in
  // it now", so a currency whose findings were all fixed needs its empty one.
  const currencies = [...new Set([...r.findings.map((f) => f.currency.toLowerCase()), ...r.currencies])];
  if (currencies.length === 0) currencies.push('usd');
  return currencies.map((currency) => {
    const digits = stripeMinorDigits(currency);
    const money = (minor: number) => `${minor < 0 ? '-' : ''}${minorToMajor(String(Math.abs(minor)), digits)}`;
    const findings = r.findings.filter((f) => f.currency.toLowerCase() === currency);
    const discrepancies = findings.map((f: ScanFinding): ReportInput['discrepancies'][number] => {
      if (f.kind === 'silent') {
        // Not money: nothing was counted to price. To investigate, never added to any total.
        return {
          id: silentId(f, f.period.start),
          category: 'missing_usage',
          confidence: 'investigate',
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
          recovery: { action: 'investigate', text: `Check that your app still sends usage for ${f.customer}. If it stopped, send what you can before the next invoice is finalized, and bill the rest by hand; if the customer stopped using the product, nothing is owed.` },
        };
      }
      if (f.kind === 'unbilled') {
        // Counted by Stripe, on no line; whether it is owed depends on the customer's terms. To investigate, never added to any total.
        return {
          id: unbilledId(f, f.period.start),
          category: 'invoice_quantity',
          confidence: 'investigate' as const,
          severity: 'medium',
          customer: f.customer,
          period: f.period,
          title: `Meter ${f.meter} counted ${f.counted} units for ${f.customer} that no invoice line bills`,
          expected: f.counted,
          actual: '0',
          measure: 'units',
          impact: { amountMinor: null, amount: null, currency, direction: 'unknown', method: 'Not priced: the customer has no price on this meter for the window' },
          evidence: [
            { kind: 'provider_total', ref: `meter ${f.meter}`, detail: `counted ${f.counted} between ${f.period.start} and ${f.period.end}` },
            { kind: 'invoice', ref: f.invoice, detail: 'bills the customer\'s other metered usage in this window, and no line bills this meter', ...(f.invoiceUrl ? { url: f.invoiceUrl } : {}) },
            { kind: 'model', ref: 'scan', detail: f.why },
          ],
          detectedAt: generatedAt,
          status: 'open',
          cause: 'meter_not_billed',
          recovery: { action: 'investigate' as const, text: `Check where your app sends ${f.customer}'s usage: after a price change to another meter, events sent to the old one are billed nowhere. Send it to the meter the customer's price uses; bill what was missed by hand if their terms make it billable.` },
        };
      }
      // What happened is in the units; what to do about money is in the amount. The two can differ: a line whose price
      // changed has no amount, usage inside an allowance costs nothing, and under volume pricing more units can cost less.
      const under = new Decimal(f.counted).greaterThan(f.invoiced);
      const proven = f.confidence === 'confirmed';
      const amount = `${money(Math.abs(f.amountMinor ?? 0))} ${currency.toUpperCase()}`;
      // A charge made by hand changes neither count, so a shortfall billed that way is found again: name what was charged since.
      const charged = (b: { invoice: string; amountMinor: number; description?: string; draft?: true }) => `${money(b.amountMinor)} ${currency.toUpperCase()} on ${b.draft ? 'draft ' : ''}invoice ${b.invoice}${b.description ? ` ("${b.description.slice(0, 80)}")` : ''}`;
      const same = f.maybeBilled;
      const creditFirst = !f.creditUsedMinor ? '' : `Check their billing credit first: it paid ${money(f.creditUsedMinor)} ${currency.toUpperCase()} of invoice ${f.invoice}${f.amountMinor! > 0
        ? ', and credit does not pay for an invoice item. If there was enough left for this too, nothing more is due. Otherwise: '
        : '. What was taken from it goes back to it, not to the customer as money. For the rest: '}`;
      const first = same
        ? `Check invoice ${same.invoice} first: a one-off charge of ${money(same.amountMinor)} ${currency.toUpperCase()} ${same.draft ? 'is on it, a draft' : 'was made since'}${same.description ? ` ("${same.description.slice(0, 80)}")` : ''}, exactly ${same.amountMinor === f.amountMinor ? 'this amount' : 'what this customer\'s differences come to'}. If it ${same.draft ? 'bills this usage, close this finding as billed once it is sent' : 'billed this usage, close this finding as billed'}. If it did not: `
        : f.creditedMinor ? `${creditFirst}Check the credit notes on invoice ${f.invoice} first: they have given back ${money(f.creditedMinor)} ${currency.toUpperCase()}. If that was for this, mark the issue recovered with the credit note's ID; if not: `
        : f.billedSince ? `${creditFirst}Check first that it is not in a one-off charge made since: ${f.billedSince.slice(0, 3).map(charged).join(', ')}${f.billedSince.length > 3 ? `, and ${f.billedSince.length - 3} more` : ''}. Then: ` : creditFirst;
      const why = under ? 'Stripe does not bill usage that arrived after an invoice was finalized' : 'the meter now counts less than the invoice bills';
      const [action, advice] = f.amountMinor === null
        ? ['investigate' as const, `Work out what the difference is worth to ${f.customer} first: the line's price does not give an amount here (more than one price, none in the invoice's currency, or one this scan does not work out). Then bill it by hand or credit it: ${why}.`]
        : f.amountMinor === 0
          ? ['none' as const, `No money to bill or credit: at this line's price the difference costs nothing. Find out why the two counts differ all the same, because on another price it can cost money: ${why}.`]
          : f.amountMinor > 0
            ? ['invoice_item' as const, `Bill ${amount} by hand, as an invoice item on the next invoice for ${f.customer}: ${why}.`]
            : ['credit' as const, `Credit ${amount} to ${f.customer} (a credit note or a balance adjustment): ${why}${under ? ', and at this price more units cost less' : ''}.`];
      return {
        id: gapId(f, f.period.start),
        category: 'invoice_quantity',
        confidence: f.confidence,
        ...(f.missing ? { notKnown: f.missing.map((m) => m.fact) } : {}),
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
          method: f.amountMinor === null ? 'Not priced: the line\'s Stripe price gives no amount for the difference (more than one price, none in the invoice\'s currency, or one this scan does not work out)' : 'the line\'s own Stripe price, at the meter\'s count minus the invoiced quantity, before discounts, billing credit and tax',
        },
        evidence: [
          { kind: 'provider_total', ref: `meter ${f.meter}`, detail: `counted ${f.counted} between ${f.period.start} and ${f.period.end}` },
          ...lineRefs(f).map((ref, i) => ({ kind: 'invoice', ref, detail: i === 0 ? `billed ${f.invoiced}` : 'more lines of the same invoice, in that quantity', ...(f.invoiceUrl ? { url: f.invoiceUrl } : {}) })),
          // Not what was compared: another kind than the lines above, which tie this finding to others about them (the hub's
          // counted-once.ts). One setup fee made since would tie all the customer's months together.
          ...(f.maybeBilled ? [f.maybeBilled] : f.billedSince ?? []).slice(0, 5).map((b) => ({ kind: 'charge_since', ref: `${b.invoice}/${b.line}`, detail: `one-off charge ${b.draft ? 'on a draft' : 'made since'}: ${money(b.amountMinor)} ${currency.toUpperCase()}` })),
          ...(f.creditedMinor ? [{ kind: 'credit_note', ref: f.invoice, detail: `credit notes of ${money(f.creditedMinor)} ${currency.toUpperCase()} were issued on this invoice` }] : []),
          { kind: 'model', ref: 'scan', detail: f.why },
          ...missingEvidence(f.missing ?? []),
        ],
        detectedAt: generatedAt,
        status: 'open',
        cause: under ? 'late_units_not_invoiced' : 'invoice_quantity', // counted per invoice line, so not the per-event cause
        recovery: { action, text: first ? first + advice : proven || action === 'investigate' || action === 'none' ? advice : `Not proven yet: confirm it with the provider first. Once confirmed: ${advice}` },
      };
    });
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
        // Counted and added up as every report's are: a silent meter is not priced, so it is in no amount.
        ...findingTotals(discrepancies),
      },
      customers: [],
      discrepancies,
      noLongerDetected: [],
      newSincePrevious: [],
      warnings: r.skipped.slice(0, 1000),
      ...(r.linesNotCompared?.[currency]?.length ? { notLookedAt: r.linesNotCompared[currency]!.map((l) => ({ customer: l.customer, findings: [gapId(l, l.start), silentId(l, l.start)] })) } : {}),
      ...(r.lookedAtAgain?.length ? { lookedAtAgain: [...new Set(r.lookedAtAgain.map((l) => (l.kind === 'silent' ? silentId : unbilledId)(l, l.start)))].sort() } : {}),
      ...(r.partlyChecked?.[currency]?.length ? { partlyChecked: [...r.partlyChecked[currency]!].sort() } : {}),
      notChecked: ['Your own records: a scan compares Stripe with itself, so usage your app never sent, or that Stripe rejected, is not visible. `kirbege assure` with your usage export finds those.',
        'Discounts, billing credit and tax: each amount is at the price on the invoice line, before all three. Where the invoice takes a discount off the line, or the customer\'s billing credit paid for part of it, the amount is potential, not confirmed.'],
      compared: [scanCompared(r)],
    };
  });
}
