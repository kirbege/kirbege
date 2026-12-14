/**
 * Wording and formatting shared by the engine, the CLI and the hub: one copy, so a provider's name, an
 * evidence label or an amount reads the same everywhere.
 */

/** Billing providers by their profile name. */
export const PROVIDER_NAMES: Readonly<Record<string, string>> = { stripe: 'Stripe', metronome: 'Metronome', lago: 'Lago', orb: 'Orb', openmeter: 'OpenMeter', polar: 'Polar', chargebee: 'Chargebee', threescale: '3scale' };

/** A provider's name, or the fallback (lowercase "the provider" by default) for none or an unknown one. */
export const providerName = (p?: string | null, fallback = 'the provider'): string => PROVIDER_NAMES[p ?? ''] ?? fallback;

/** Where a piece of evidence comes from, in words. */
export const EVIDENCE_LABELS: Readonly<Record<string, string>> = {
  ledger: 'Your usage records', usage: 'Your usage records', submitted: 'Sent to the provider', landed: 'Received by the provider',
  provider_total: "The provider's usage total", provider_rejected: 'Rejected by the provider', model: "Kirbege's model of the provider's rules",
  invoice: 'Invoice', charge: 'Charge', still_wrong: 'Still wrong after a correction', unknown: 'Other',
};

export const evidenceLabel = (k: string): string => EVIDENCE_LABELS[k] ?? k;

/**
 * Minor units as a decimal amount, exactly (BigInt, so no precision is lost past 2^53): 12345 with 2 digits is
 * "123.45". `grouping` adds thousands separators: "1,234.56".
 */
export function formatMinorUnits(minor: string | number | bigint, digits: number, opts: { grouping?: boolean } = {}): string {
  const s = BigInt(minor).toString();
  const neg = s.startsWith('-');
  const abs = neg ? s.slice(1) : s;
  const padded = abs.padStart(digits + 1, '0');
  let int = digits === 0 ? padded : padded.slice(0, -digits);
  if (opts.grouping) int = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${int}${digits ? `.${padded.slice(-digits)}` : ''}`;
}

/**
 * A link to a Stripe object in the Stripe Dashboard, from its ID: invoices (`in_`), customers (`cus_`) and
 * subscriptions (`sub_`). Refs such as `in_123/il_456` or a comma-separated list link the first invoice. The link
 * opens in whichever account the person is signed into; test-mode objects are under `/test/`. Null for anything else.
 */
export function stripeDashboardUrl(ref: string, mode: 'test' | 'live'): string | null {
  const m = /^(in|cus|sub)_[A-Za-z0-9]+/.exec(ref.trim());
  if (!m) return null;
  const path = { in: 'invoices', cus: 'customers', sub: 'subscriptions' }[m[1] as 'in' | 'cus' | 'sub'];
  return `https://dashboard.stripe.com/${mode === 'test' ? 'test/' : ''}${path}/${m[0]}`;
}

/** Only links to the Stripe Dashboard are kept or shown: an uploaded report cannot point a reader anywhere else. */
export const isStripeDashboardUrl = (url: unknown): url is string => typeof url === 'string' && /^https:\/\/dashboard\.stripe\.com\/(test\/)?(invoices|customers|subscriptions)\/(in|cus|sub)_[A-Za-z0-9]+$/.test(url);

/** Adds a Stripe Dashboard link to each invoice in a report's evidence (reports read from Stripe only). */
export function withStripeLinks<R extends { discrepancies: { evidence: { kind: string; ref: string; url?: string }[] }[] }>(report: R, mode: 'test' | 'live'): R {
  return {
    ...report,
    discrepancies: report.discrepancies.map((d) => ({
      ...d,
      evidence: d.evidence.map((e) => {
        if (e.kind !== 'invoice' || e.url) return e;
        const url = stripeDashboardUrl(e.ref, mode);
        return url ? { ...e, url } : e;
      }),
    })),
  };
}
