/** What the Try it page runs on the files pasted or loaded there: the engine of `kirbege assure`, with no file or network access. */
import {
  aggregateLedger, FILES_SAY, parseInvoices, parseLedger, parseRecording, parseTestFileText, reconcileRevenue, resolveMeter, resolvePeriod, resolvePlan,
  submittedFromRecording, type AssuranceReport,
} from '@kirbege/core/browser';

export interface TryInputs { ledger: string; provider: string; invoices: string; recording: string; config: string; period: string }

export function reportOf(x: TryInputs, now = new Date()): AssuranceReport {
  if (!x.ledger.trim()) throw new Error('Add your usage records first (or load the sample).');
  const file = parseTestFileText(x.config, 'meter and price');
  const plans = Object.keys(file.plans);
  if (plans.length !== 1) throw new Error('Give one plan in "Meter and price": this page prices every customer with one plan. Several plans, and prices by model or tier, need the CLI (npx kirbege assure).');
  const period = resolvePeriod(x.period);
  // An export with its own column names is read through ledgerColumns, as the CLI reads it.
  const usage = parseLedger(x.ledger, 'usage records', file.ledgerColumns ? { columns: file.ledgerColumns } : {});
  const submitted = x.recording.trim() ? submittedFromRecording(file, parseRecording(x.recording, 'recording'), period, 'recording') : undefined;
  const providerTotals = x.provider.trim() ? aggregateLedger(parseLedger(x.provider, 'provider totals'), 'sum') : undefined;
  const invoices = x.invoices.trim() ? parseInvoices(x.invoices, 'invoices') : undefined;
  const meter = resolveMeter(file);
  const provider = file.meter.profile ?? 'stripe';
  return reconcileRevenue({
    period, plan: { name: plans[0]!, model: resolvePlan(file, plans[0]!) }, aggregation: file.meter.aggregation ?? 'sum',
    usage, usageSource: 'your records',
    ...(submitted ? { submitted, submittedSource: 'what was sent' } : {}),
    ...(providerTotals ? { providerTotals, providerSource: 'provider totals' } : {}),
    ...(invoices ? { invoices, invoicesSource: 'invoices' } : {}),
    says: FILES_SAY,
    detectedAt: now.toISOString(),
    // The provider's rules as `kirbege assure` passes them (packages/cli/src/assure.ts): what happens to usage that
    // arrives after the invoice closed, a meter's time window, and whether a negative value corrects a sum.
    rules: {
      provider, verified: provider === 'stripe', maxEventAgeDays: meter.maxEventAgeDays, cancelWindowHours: meter.cancelWindowHours,
      lateArrivalGraceSeconds: meter.lateArrivalGraceSeconds, lateEvents: meter.lateEvents, ...(meter.eventTimeWindow ? { eventTimeWindow: meter.eventTimeWindow } : {}),
      ...(meter.allowNegative && meter.aggregation === 'sum' && !meter.eventTimeWindow ? { negativeCorrection: true } : {}),
    },
    ...(file.meter.unit ? { unit: file.meter.unit } : {}),
  });
}
