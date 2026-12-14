/**
 * docs/provider-rules.yaml, the provenance table, is generated from the provider matrix. These tests keep it current
 * and keep every rule honest about its evidence. `npm run provenance` rewrites the file.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { formatModelValue, providerRules, providerRulesYaml } from '../src/provenance.js';
import { METER_PROFILES, causesMarkdown, providerMatrix } from '../src/browser.js';

const FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'provider-rules.yaml');
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

describe('causes reference page', () => {
  it('docs/causes.md is the cause table as generated (run `npm run provenance` after changing a cause)', () => {
    const file = join(dirname(FILE), 'causes.md');
    const want = causesMarkdown();
    if (process.env.UPDATE_PROVENANCE) writeFileSync(file, want);
    expect(readFileSync(file, 'utf8')).toBe(want);
  });
});

describe('provider rules provenance table', () => {
  it('docs/provider-rules.yaml is the matrix as generated (run `npm run provenance` after changing the matrix)', () => {
    const want = providerRulesYaml();
    if (process.env.UPDATE_PROVENANCE) writeFileSync(FILE, want);
    expect(readFileSync(FILE, 'utf8')).toBe(want);
  });

  it('parses back to the same rules, so other tools can read it', () => {
    const doc = parse(readFileSync(FILE, 'utf8'));
    expect(doc.schema).toBe(1);
    expect(doc.rules).toEqual(JSON.parse(JSON.stringify(providerRules())));
  });

  it('names every rule once', () => {
    const names = providerRules().map((r) => r.rule);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^[a-z]+\.[a-z_]+$/);
  });

  it('states the value the meter profile actually uses', () => {
    const stripe = METER_PROFILES.stripe;
    const rule = (name: string) => providerRules().find((r) => r.rule === name)!;
    expect(rule('stripe.future_skew')).toMatchObject({ value: '5m', model_field: 'maxFutureSkewMinutes', verified: 'experiment' });
    expect(stripe.maxFutureSkewMinutes).toBe(5);
    expect(rule('stripe.late_arrival_grace')).toMatchObject({ value: '1h', verified: 'experiment' });
    expect(rule('stripe.max_event_age').value).toBe('35d');
    expect(rule('metronome.dedupe_window').value).toBe('34d');
    expect(rule('metronome.late_arrival_grace').value).toBe('24h');
    expect(rule('polar.future_skew').value).toBe('5s');
    expect(rule('stripe.negative_quantities').value).toBe(true);
    expect(rule('lago.dedupe_window').value).toBeNull();
    expect(formatModelValue('lateArrivalGraceSeconds', 0)).toBe('0s');
    expect(formatModelValue('dedupeWindowHours', 48)).toBe('2d');
  });

  it('never overstates: each rule carries the evidence its verification level claims', () => {
    for (const r of providerRules()) {
      const kinds = r.sources.map((s) => s.type);
      if (r.verified === 'experiment') {
        expect(kinds, r.rule).toContain('experiment');
        expect(r.last_checked, r.rule).toMatch(ISO_DATE);
        for (const s of r.sources) if (s.type === 'experiment') expect(readFileSync(join(dirname(FILE), '..', s.doc), 'utf8').length, `${r.rule}: ${s.doc}`).toBeGreaterThan(0);
      }
      // A `reads` row describes Kirbege's own reader (built from an SDK or an OpenAPI file), not a provider rule.
      if (r.verified === 'provider-doc' && !r.rule.endsWith('.reads')) expect(kinds, r.rule).toContain('provider-doc');
      if (r.verified === 'provider-source') {
        expect(kinds, r.rule).toContain('provider-source');
        for (const s of r.sources) if (s.type === 'provider-source') expect(s.commit, r.rule).toMatch(/^[0-9a-f]{7,40}$/);
      }
      if (r.last_checked !== null) expect(r.last_checked, r.rule).toMatch(ISO_DATE);
      for (const s of r.sources) if (s.type === 'provider-doc') expect(s.url, r.rule).toMatch(/^https:\/\//);
    }
  });

  it('marks what is assumed as assumed, and every known gap between the model and the provider', () => {
    const rule = (name: string) => providerRules().find((r) => r.rule === name)!;
    // Stripe's docs give no scope for identifiers across meters; the probe sent one to two meters on 2026-12-09.
    expect(rule('stripe.identifier_scope')).toMatchObject({ verified: 'experiment', value: true });
    // Providers that deduplicate across meters while the profile compares within each meter.
    for (const p of ['lago', 'orb', 'openmeter', 'polar']) {
      expect(rule(`${p}.identifier_scope`).value, p).toBe(false);
      expect(rule(`${p}.identifier_scope`).model_gap, p).toBeTruthy();
    }
    expect(providerMatrix('stripe').facts.dedupeKey!.value).not.toMatch(/account-wide/);
  });
});
