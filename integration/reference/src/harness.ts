/**
 * The reference stack and one scenario run, end to end:
 *
 *   generator ──native records──▶ PostHog / Trigger.dev / QuestDB ──source adapters──▶ ledger ─┐
 *       │                                                                                       ├─▶ kirbege assure
 *       ├──bus copy A──▶ billing pipeline (+ faults) ──send log──────────────────────────────────┤
 *       │                      └─meter events─▶ simulated Stripe (+ invoice faults) ─read-only─▶─┘
 *       └──bus copy B──▶ oracle (expected charges, expected defects)
 *
 * Every hand-off is serialized (JSON, CSV or HTTP), so no consumer shares an object with another.
 */
import { join } from 'node:path';
import { exportPostHog, exportQuestDb, exportTrigger, type Endpoint, type LedgerRow, type SourceExport } from './adapters.js';
import { runKirbege, type MeterRun } from './kirbege-run.js';
import type { Scenario } from './faults.js';
import { loadQuestDb } from './load.js';
import type { SourceApp } from './model.js';
import { recordingJsonl, runPipeline, type PipelineResult } from './pipeline.js';
import { startPostHogEmulator, startQuestDbStandIn, startStripeStub, startTriggerEmulator, type LocalServer, type StripeStub } from './servers.js';
import { simulateStripe, type ProviderStats, type StripeFixtures } from './stripe-sim.js';
import { copyOf, type Workload } from './workloads.js';

export const POSTHOG_PROJECT = '4242';
const POSTHOG_KEY = 'phx_reference_synthetic_key';
const TRIGGER_KEY = 'tr_dev_reference_synthetic_key';

export interface Stack {
  /** Where each application's records live, for the report. */
  sources: Record<SourceApp, string>;
  stripe: StripeStub;
  ledger: LedgerRow[];
  exports: Record<SourceApp, SourceExport>;
  questdbLoad: { rows: number; batches: number; snapshots: number };
  close(): Promise<void>;
}

/**
 * Loads the workload into the applications and exports the ledger from them. With `questdbUrl` the QuestDB workload
 * goes to that (real) QuestDB; without, to the in-memory stand-in.
 */
export async function startStack(w: Workload, opts: { questdbUrl?: string } = {}): Promise<Stack> {
  const servers: LocalServer[] = [];
  try {
    const native = copyOf({ posthog: w.posthog, trigger: w.trigger });
    const posthog = await startPostHogEmulator(native.posthog, POSTHOG_PROJECT, POSTHOG_KEY);
    servers.push(posthog);
    const trigger = await startTriggerEmulator(native.trigger, TRIGGER_KEY);
    servers.push(trigger);
    let questdb: Endpoint;
    if (opts.questdbUrl) questdb = { url: opts.questdbUrl };
    else { const s = await startQuestDbStandIn(); servers.push(s); questdb = { url: s.url }; }
    const questdbLoad = await loadQuestDb(questdb, copyOf(w));
    const exports: Record<SourceApp, SourceExport> = {
      posthog: await exportPostHog({ url: posthog.url, key: POSTHOG_KEY }, POSTHOG_PROJECT),
      triggerdev: await exportTrigger({ url: trigger.url, key: TRIGGER_KEY }),
      questdb: await exportQuestDb(questdb),
    };
    const stripe = await startStripeStub();
    servers.push(stripe);
    return {
      sources: {
        posthog: 'PostHog HogQL query API emulator (servers.ts); not a PostHog instance',
        triggerdev: 'Trigger.dev runs API emulator (servers.ts); not a Trigger.dev instance',
        questdb: opts.questdbUrl ? `QuestDB container (questdb/questdb:9.2.2) at ${opts.questdbUrl}` : 'in-memory QuestDB stand-in (servers.ts); not QuestDB',
      },
      stripe, ledger: Object.values(exports).flatMap((e) => e.rows), exports, questdbLoad,
      close: async () => { await Promise.all(servers.map((s) => s.close())); },
    };
  } catch (err) {
    await Promise.all(servers.map((s) => s.close()));
    throw err;
  }
}

export interface ScenarioRun {
  scenario: Scenario;
  pipeline: PipelineResult;
  provider: ProviderStats;
  fixtures: StripeFixtures;
  runs: MeterRun[];
  /** Wall time of the Kirbege runs (all meters). */
  reconcileMs: number;
}

export async function runScenario(stack: Stack, w: Workload, scenario: Scenario, outDir: string): Promise<ScenarioRun> {
  const pipeline = runPipeline(copyOf(w.bus), scenario.faults, w.seed);
  const { fixtures, stats, answers } = simulateStripe(pipeline.submissions, scenario.faults);
  stack.stripe.load(copyOf(fixtures));
  const t = performance.now();
  const runs = await runKirbege({ dir: join(outDir, scenario.id), ledger: copyOf(stack.ledger), recording: recordingJsonl(pipeline.submissions, scenario.sendLog === 'requests_only' ? undefined : answers), stripeUrl: stack.stripe.url });
  return { scenario, pipeline, provider: stats, fixtures, runs, reconcileMs: performance.now() - t };
}
