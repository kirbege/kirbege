/** One copy of shared wording and amount formatting. */
import { describe, expect, it } from 'vitest';
import { evidenceLabel, formatMinor, formatMinorUnits, providerName, PROVIDER_NAMES } from '../src/index.js';

describe('shared labels', () => {
  it('names providers, with a fallback for none or an unknown one', () => {
    expect(Object.keys(PROVIDER_NAMES).sort()).toEqual(['chargebee', 'lago', 'metronome', 'openmeter', 'orb', 'polar', 'stripe', 'threescale']);
    expect([providerName('stripe'), providerName('openmeter'), providerName(undefined), providerName('acme'), providerName(null, 'The provider')]).toEqual(['Stripe', 'OpenMeter', 'the provider', 'the provider', 'The provider']);
    expect([evidenceLabel('provider_total'), evidenceLabel('weird')]).toEqual(["The provider's usage total", 'weird']);
  });

  it('formats minor units exactly, beyond what a JavaScript number holds', () => {
    expect([formatMinorUnits(12345, 2), formatMinorUnits(-5, 2), formatMinorUnits(0, 2), formatMinorUnits(7, 0), formatMinorUnits('-1234567', 3)]).toEqual(['123.45', '-0.05', '0.00', '7', '-1234.567']);
    expect(formatMinorUnits(123456789, 2, { grouping: true })).toBe('1,234,567.89');
    expect(formatMinorUnits(12345678901234567890n, 2, { grouping: true })).toBe('123,456,789,012,345,678.90');
    expect(formatMinorUnits('90071992547409931', 2)).toBe('900719925474099.31');
    expect(formatMinor(123456789, 2)).toBe('1,234,567.89');
  });
});

describe('Stripe Dashboard links', () => {
  it('links invoices, customers and subscriptions by ID, test mode under /test/, the first invoice of a list', async () => {
    const { stripeDashboardUrl, isStripeDashboardUrl } = await import('../src/labels.js');
    expect(stripeDashboardUrl('in_1AbC/il_2', 'test')).toBe('https://dashboard.stripe.com/test/invoices/in_1AbC');
    expect(stripeDashboardUrl('in_1, in_2', 'live')).toBe('https://dashboard.stripe.com/invoices/in_1');
    expect(stripeDashboardUrl('cus_9', 'live')).toBe('https://dashboard.stripe.com/customers/cus_9');
    expect(stripeDashboardUrl('sub_9', 'test')).toBe('https://dashboard.stripe.com/test/subscriptions/sub_9');
    for (const ref of ['meter mtr_1', 'inv-dec', 'invoice', '']) expect(stripeDashboardUrl(ref, 'test'), ref).toBeNull();
    expect(isStripeDashboardUrl('https://dashboard.stripe.com/test/invoices/in_1AbC')).toBe(true);
    for (const bad of ['https://evil.example/invoices/in_1', 'http://dashboard.stripe.com/invoices/in_1', 'https://dashboard.stripe.com/invoices/in_1?x=<script>', 'javascript:alert(1)', 42, undefined]) expect(isStripeDashboardUrl(bad), String(bad)).toBe(false);
  });

  it('adds links to invoice evidence only, keeping links already there', async () => {
    const { withStripeLinks } = await import('../src/labels.js');
    const r = withStripeLinks({ discrepancies: [{ evidence: [
      { kind: 'invoice', ref: 'in_1/il_1', detail: 'd' }, { kind: 'ledger', ref: 'cus_1', detail: 'd' },
      { kind: 'invoice', ref: 'invoice', detail: 'd' }, { kind: 'invoice', ref: 'in_2', detail: 'd', url: 'https://dashboard.stripe.com/invoices/in_2' },
    ] }] }, 'test');
    expect(r.discrepancies[0]!.evidence.map((e) => e.url)).toEqual(['https://dashboard.stripe.com/test/invoices/in_1', undefined, undefined, 'https://dashboard.stripe.com/invoices/in_2']);
  });
});
