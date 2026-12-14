import { describe, expect, it } from 'vitest';
import {
  BEHAVIORS, BEHAVIOR_FIELD, METER_PROFILE_NAMES, PROVIDER_IDS, PROVIDER_MATRIX, basisCounts, matrixDrift, providerMatrix,
} from '../src/browser.js';

describe('provider capability matrix', () => {
  it('agrees with the meter profiles on every modelled value', () => {
    expect(matrixDrift()).toEqual([]);
  });

  it('lists every provider Kirbege reads, and marks exactly the profiled ones as modelled', () => {
    expect(PROVIDER_MATRIX.map((p) => p.id)).toEqual([...PROVIDER_IDS]);
    for (const g of ['stripe', 'metronome', 'lago', 'orb', 'openmeter', 'polar', 'chargebee', 'threescale']) expect(PROVIDER_IDS).toContain(g);
    expect(PROVIDER_MATRIX.filter((p) => p.modelled).map((p) => p.id).sort()).toEqual([...METER_PROFILE_NAMES].sort());
  });

  it('gives every modelled provider every behavior, and says what Kirbege reads for all of them', () => {
    for (const p of PROVIDER_MATRIX) {
      expect(p.facts.reads, p.id).toBeDefined();
      if (p.modelled) for (const b of BEHAVIORS) expect(p.facts[b], `${p.id}.${b}`).toBeDefined();
    }
  });

  it('never overstates: verified facts say how, docs and source facts say where', () => {
    for (const p of PROVIDER_MATRIX) {
      for (const [b, f] of Object.entries(p.facts)) {
        if (f!.basis === 'verified') expect(f!.note, `${p.id}.${b}`).toBeTruthy();
        if (f!.basis === 'source') expect(f!.ref ?? f!.note, `${p.id}.${b}`).toMatch(/@ [0-9a-f]{7}/);
        if (f!.basis === 'docs' && b !== 'reads') expect(f!.ref ?? f!.note, `${p.id}.${b}`).toBeTruthy();
      }
    }
    // What the probe has not measured stays marked as docs.
    expect(providerMatrix('stripe').facts.dedupeWindow!.basis).toBe('docs');
    expect(providerMatrix('stripe').facts.cancellation!.basis).toBe('docs');
    // Measured on test clocks on 2026-12-05: the default hour, finalization, and usage around a price change.
    expect(providerMatrix('stripe').facts.invoiceClose!.basis).toBe('verified');
    // A grace period nobody documents a default for is the account's to set, never a guess.
    expect(providerMatrix('lago').facts.invoiceClose!.basis).toBe('account');
    // Metronome documents 24 hours as the default (how-invoicing-works), Orb 12 hours (invoice-issuance, read
    // 2026-12-09); OpenMeter's comes from its source.
    expect(providerMatrix('metronome').facts.invoiceClose).toMatchObject({ basis: 'docs', model: 24 * 3600 });
    expect(providerMatrix('orb').facts.invoiceClose).toMatchObject({ basis: 'docs', model: 12 * 3600 });
    expect(providerMatrix('openmeter').facts.invoiceClose).toMatchObject({ basis: 'source', model: 3600 });
  });

  it('catches a profile changed without the matrix', () => {
    const field = BEHAVIOR_FIELD.maxAge!;
    const stripe = providerMatrix('stripe');
    const saved = stripe.facts.maxAge!.model;
    stripe.facts.maxAge!.model = 30;
    try {
      expect(matrixDrift()).toEqual([`stripe.maxAge: matrix says 30, METER_PROFILES.stripe.${field} is 35`]);
    } finally {
      stripe.facts.maxAge!.model = saved;
    }
  });

  it('counts facts by basis', () => {
    const c = basisCounts();
    const total = PROVIDER_MATRIX.reduce((n, p) => n + Object.keys(p.facts).length, 0);
    expect(Object.values(c).reduce((a, b) => a + b, 0)).toBe(total);
    expect(c.verified).toBeGreaterThan(10);
  });
});

describe('what the recorder answers in a provider\'s place', () => {
  it('is stated for every modelled provider, with what it does not simulate and no better basis than the evidence', async () => {
    const { RECORDER_REPLIES, formatProviderMatrix } = await import('../src/index.js');
    expect(Object.keys(RECORDER_REPLIES).sort()).toEqual([...METER_PROFILE_NAMES].sort());
    for (const [id, r] of Object.entries(RECORDER_REPLIES)) {
      for (const text of [r.refuses, r.accepts, r.notSimulated, r.note]) expect(text, id).toBeTruthy();
      // Only providers that were run can back a "verified" reply.
      expect(r.basis === 'verified' ? ['stripe', 'metronome', 'lago'].includes(id) : true, id).toBe(true);
    }
    expect(RECORDER_REPLIES.orb.basis).toBe('docs');
    expect(RECORDER_REPLIES.stripe.notSimulated).toMatch(/customer key[\s\S]*later notice of a v2 event/);
    expect(formatProviderMatrix('stripe')).toMatch(/What the recorder answers in its place \[verified\]\n {2}Refuses: HTTP 400[\s\S]*Not simulated:/);
    expect(formatProviderMatrix('chargebee')).not.toContain('What the recorder answers');
  });
});

describe('when each provider was last checked', () => {
  it('says so, and says a check is due again after 90 days', async () => {
    const { formatProviderMatrix } = await import('../src/index.js');
    expect(formatProviderMatrix(undefined, new Date('2026-12-10T00:00:00Z'))).toContain('last checked 2026-12-09\n');
    expect(formatProviderMatrix(undefined, new Date('2026-12-10T00:00:00Z'))).toMatch(/Orb .*never checked against the real provider/);
    expect(formatProviderMatrix('metronome', new Date('2027-06-01T00:00:00Z'))).toContain('Last checked 2026-12-09 (174 days ago: due again, run `npm run test:live`)');
  });
});
