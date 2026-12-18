import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AssuranceReport } from '../../core/src/index.js';
import { main } from '../src/cli.js';

const EX = join(__dirname, '../../../examples/token-ledger');

async function cli(args: string[]) {
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date('2026-12-02T09:00:00Z') };
  return { code: await main(args, io), out, err };
}

describe('examples/token-ledger: token usage priced by model, from LiteLLM\'s spend log', () => {
  it('prices each model with its own plan, and reports the model that has none', async () => {
    const { code, out } = await cli(['assure', '-c', join(EX, 'kirbege.yml'), '--json']);
    expect(code).toBe(1);
    const r = JSON.parse(out) as AssuranceReport;
    expect(r.discrepancies.map((d) => [d.customer, d.dimension?.value, d.category, d.confidence, d.impact.amount])).toEqual([
      ['bolt', 'claude-sonnet-4-5', 'missing_usage', 'potential', '5.00'], // 250,000 tokens at 20 USD per million; no invoice is read
      ['bolt', 'gemini-2.5-pro', 'unpriced_usage', 'investigate', null],
      ['cove', 'gemini-2.5-pro', 'unpriced_usage', 'investigate', null],
    ]);
    // The unpriced model's 135,000 tokens are in no total: 7 of the 9 rows are priced.
    expect(r.summary).toMatchObject({ ledgerRecords: 7, ledgerUnits: '950000', billedUnits: '700000', potentialUnderBilledMinor: 500, investigateMinor: 0 });
    expect(r.notChecked.join('\n')).toContain('model "gemini-2.5-pro" has no plan in dimension.plans. 135000 tokens of usage are not priced or compared');
  });

  it('says it in the terminal report, with the one row counted as one row', async () => {
    const { out } = await cli(['assure', '-c', join(EX, 'kirbege.yml')]);
    expect(out).toContain('3 discrepancies: 0 confirmed, 1 potential, 2 to investigate.');
    expect(out).toContain('whether they were billed for that time is not known (a file of counts does not say when subscriptions were billed)');
    expect(out).toContain('Investigate · No price · bolt · model=gemini-2.5-pro · not priced');
    expect(out).toContain('bolt: 1 row, 100000 tokens of model "gemini-2.5-pro" in the period');
  });

  it('evidence packs set usage with no plan apart from the plan\'s charge, and a customer with nothing else still gets one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-token-evidence-'));
    // dune's only usage is on the model with no plan.
    const ledger = join(dir, 'usage.csv');
    writeFileSync(ledger, `${readFileSync(join(EX, 'usage.csv'), 'utf8')}chatcmpl-d01,dune,8000,2000,2026-11-22T10:00:00.000Z,gemini-2.5-pro\n`);
    const args = ['assure', '-c', join(EX, 'kirbege.yml'), '--ledger', ledger, '--provider-usage', join(EX, 'provider-usage.csv')];
    const all = await cli([...args, '--evidence', join(dir, 'packs')]);
    expect(all.code).toBe(1);
    // cove: 50,000 tokens with a plan (0.10 USD at 2 USD per million) and 35,000 without.
    const cove = readFileSync(join(dir, 'packs', 'cove.md'), 'utf8');
    expect(cove).toContain('| Usage recorded (billable) | 85,000 units in 2 events |');
    expect(cove).toContain('| Recorded with no plan | 35,000 units: not priced, and not compared with what was billed (see "Differences") |');
    expect(cove).toContain('| The plan\'s charge for the other 50,000 units | 0.10 USD |');
    expect(cove).not.toContain('The plan\'s charge for the usage recorded');
    const dune = readFileSync(join(dir, 'packs', 'dune.md'), 'utf8');
    expect(dune).toContain('| Recorded with no plan | 10,000 units: not priced');
    expect(dune).toContain('| The plan\'s charge for the usage with a plan | none: no usage has a plan |');
    expect(dune).toContain('dune has 10000 tokens of model "gemini-2.5-pro"');
    // A customer whose usage all has a plan reads as before.
    const acme = readFileSync(join(dir, 'packs', 'acme.md'), 'utf8');
    expect(acme).toContain('| The plan\'s charge for the usage recorded | 4.50 USD |');
    expect(acme).not.toContain('no plan');
    const one = await cli([...args, '--evidence', join(dir, 'one'), '--evidence-for', 'dune']);
    expect(one.err).not.toContain('no usage or billing for dune');
    expect(readFileSync(join(dir, 'one', 'dune.md'), 'utf8')).toContain('# Usage and billing evidence: dune');
  });
});

describe('examples/token-ledger: the same month from Langfuse\'s export to blob storage', () => {
  it('langfuse-usage.csv is what the README\'s command makes of the export: observations with tokens and a user, once each', () => {
    // The command is jq and sort; this is the same selection, so the two example files cannot drift apart.
    const rows = readFileSync(join(EX, 'langfuse-observations.jsonl'), 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l) as { id: string; type: string; user_id: string | null; provided_model_name: string | null; start_time: string; usage_details: Record<string, number> });
    expect(rows).toHaveLength(12);
    const kept = new Map<string, string>();
    for (const r of rows) {
      if (Object.keys(r.usage_details ?? {}).length === 0 || r.user_id === null) continue;
      kept.set(r.id, [`"${r.id}"`, `"${r.user_id}"`, `"${r.provided_model_name}"`, `"${r.start_time}"`, r.usage_details.input ?? 0, r.usage_details.output ?? 0, r.usage_details.total ?? 0].join(','));
    }
    // Left out: a span with no tokens, one observation exported twice, and one generation with no user.
    expect(kept.size).toBe(9);
    const want = ['id,user_id,model,start_time,input,output,total', ...[...kept.keys()].sort().map((id) => kept.get(id)!)].join('\n');
    expect(readFileSync(join(EX, 'langfuse-usage.csv'), 'utf8').trim()).toBe(want);
  });

  it('gives the same report as the LiteLLM export: the same findings under the same IDs', async () => {
    const pick = (r: AssuranceReport) => ({ summary: r.summary, findings: r.discrepancies.map((d) => [d.id, d.customer, d.dimension?.value, d.category, d.confidence, d.impact.amount]), notChecked: r.notChecked, warnings: r.warnings });
    const langfuse = await cli(['assure', '-c', join(EX, 'langfuse.yml'), '--json']);
    const litellm = await cli(['assure', '-c', join(EX, 'kirbege.yml'), '--json']);
    expect(langfuse.code).toBe(1);
    expect(pick(JSON.parse(langfuse.out) as AssuranceReport)).toEqual(pick(JSON.parse(litellm.out) as AssuranceReport));
  });

  it('stops, and says which row, when the export is given as it is: an observation with no tokens, then one with no user', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kirbege-langfuse-raw-'));
    const config = join(dir, 'raw.yml');
    // Read straight from the export's own fields, without the preparation step.
    writeFileSync(config, readFileSync(join(EX, 'langfuse.yml'), 'utf8')
      .replace('quantity: input + output', 'quantity: usage_details.input + usage_details.output')
      .replace('key: model', 'key: provided_model_name'));
    const raw = join(EX, 'langfuse-observations.jsonl');
    const asIs = await cli(['assure', '-c', config, '--ledger', raw, '--provider-usage', join(EX, 'provider-usage.csv')]);
    expect(asIs.code).toBe(2);
    expect(asIs.err).toContain('row 2: quantity "" is not a decimal number');
    const noSpans = join(dir, 'no-spans.jsonl');
    writeFileSync(noSpans, readFileSync(raw, 'utf8').split('\n').filter((l) => !l.includes('"SPAN"')).join('\n'));
    const noUser = await cli(['assure', '-c', config, '--ledger', noSpans, '--provider-usage', join(EX, 'provider-usage.csv')]);
    expect(noUser.code).toBe(2);
    expect(noUser.err).toContain('no customer (ledgerColumns.customer: user_id)');
  });
});
