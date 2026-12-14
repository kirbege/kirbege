/**
 * docs/provider-checks/: scheduled AI jobs that compare the provider model with the providers' documentation. These
 * tests keep the jobs in step with the model: every rule is covered, every job states the value actually modelled.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { defaultMinorUnitDigits } from '@kirbege/pricing-engine';
import { providerRules } from '../src/provenance.js';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'provider-checks');
interface Check { rule?: string; table?: string; model?: unknown; look_for?: string }
interface Job { id: string; kind: string; schedule: string; urls?: string[]; sites?: string[]; look_for?: string; checks?: Check[]; repo?: string; commit?: string; files?: string[]; last_result?: { on: string; status: string } }
const jobs: Job[] = readdirSync(DIR).filter((f) => f.endsWith('.yaml')).flatMap((f) => (parse(readFileSync(join(DIR, f), 'utf8')).jobs as Job[]));
const rules = new Map(providerRules().map((r) => [r.rule, r]));

describe('provider check jobs', () => {
  it('are well formed: unique ids, a known kind and schedule, https pages, something to look for', () => {
    const ids = jobs.map((j) => j.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const j of jobs) {
      expect(['doc', 'changelog', 'search', 'source'], j.id).toContain(j.kind);
      expect(['weekly', 'monthly', 'quarterly'], j.id).toContain(j.schedule);
      if (j.kind === 'search') expect(j.sites?.length, j.id).toBeGreaterThan(0);
      else for (const u of j.urls ?? ['missing']) expect(u, j.id).toMatch(/^https:\/\//);
      if (j.kind === 'changelog' || j.kind === 'source') expect(j.look_for, j.id).toBeTruthy();
      for (const c of j.checks ?? []) if (j.kind !== 'source') expect(c.look_for, `${j.id} ${c.rule ?? c.table}`).toBeTruthy();
      expect(j.last_result?.on, j.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('name only rules that exist, with the value the model uses', () => {
    for (const j of jobs) for (const c of j.checks ?? []) {
      if (!c.rule) continue;
      const r = rules.get(c.rule);
      expect(r, `${j.id}: ${c.rule}`).toBeDefined();
      expect(String(c.model), `${j.id}: ${c.rule}`).toBe(String(r!.value));
    }
  });

  it('cover every rule, except those verified only by experiment and reads rows without sources', () => {
    const covered = new Set(jobs.flatMap((j) => (j.checks ?? []).map((c) => c.rule)));
    const missing = [...rules.values()].filter((r) => {
      if (covered.has(r.rule)) return false;
      const external = r.sources.some((s) => s.type !== 'experiment');
      if (r.verified === 'experiment' && !external) return false;
      if (r.rule.endsWith('.reads') && r.sources.length === 0) return false;
      return true;
    }).map((r) => r.rule);
    expect(missing).toEqual([]);
  });

  it('check each documented rule on the page the provenance table cites, and each source rule at its pinned commit', () => {
    for (const j of jobs) for (const c of j.checks ?? []) {
      const r = c.rule ? rules.get(c.rule) : undefined;
      if (!r) continue;
      const docUrls = r.sources.flatMap((s) => (s.type === 'provider-doc' ? [s.url] : []));
      if (j.kind === 'doc' && docUrls.length) expect(docUrls.some((u) => j.urls!.includes(u)), `${j.id}: ${r.rule} cites ${docUrls.join(', ')}`).toBe(true);
      if (j.kind === 'source') {
        const pinned = r.sources.flatMap((s) => (s.type === 'provider-source' ? [`${s.repo}@${s.commit}`] : []));
        expect(pinned, `${j.id}: ${r.rule}`).toContain(`${j.repo}@${j.commit}`);
      }
    }
  });

  it('hold the Stripe currency lists the pricing engine uses', () => {
    const job = jobs.find((j) => j.id === 'stripe-currency-minor-units')!;
    const table = (name: string) => job.checks!.find((c) => c.table === name)!.model as string[];
    for (const c of table('zero_decimal')) expect(defaultMinorUnitDigits(c), c).toBe(0);
    for (const c of table('three_decimal')) expect(defaultMinorUnitDigits(c), c).toBe(3);
    for (const c of table('two_decimal_representation')) expect(defaultMinorUnitDigits(c), c).toBe(2);
    // And nothing the engine treats as zero- or three-decimal is missing from the job.
    const listed = new Set([...table('zero_decimal'), ...table('three_decimal')]);
    for (const c of 'aed bhd bif clp djf eur gnf iqd isk jod jpy kmf krw kwd lyd mga omr pyg rwf tnd ugx usd vnd vuv xaf xof xpf'.split(' ')) {
      if (defaultMinorUnitDigits(c) !== 2) expect(listed.has(c), c).toBe(true);
    }
  });
});
