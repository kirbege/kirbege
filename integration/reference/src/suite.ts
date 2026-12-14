/**
 * The whole suite: one workload, every scenario, one report. Used by the tests and by `run.mjs`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assess } from './assess.js';
import { expectedDefects } from './expectations.js';
import { SCENARIOS, type Scenario } from './faults.js';
import { runScenario, startStack, type ScenarioRun, type Stack } from './harness.js';
import { runOracle, type OracleResult } from './oracle/oracle.js';
import { reportMarkdown, scenarioReport, suiteReport, type SuiteReport } from './report.js';
import { copyOf, generateWorkload, type Workload } from './workloads.js';

export const DEFAULT_SEED = 20261201;

export interface SuiteResult {
  report: SuiteReport;
  workload: Workload;
  truth: OracleResult;
  stack: Pick<Stack, 'exports' | 'questdbLoad' | 'sources'>;
  runs: ScenarioRun[];
}

export async function runSuite(opts: { seed?: number; questdbUrl?: string; outDir: string; scenarios?: Scenario[] }): Promise<SuiteResult> {
  const w = generateWorkload(opts.seed ?? DEFAULT_SEED);
  const truth = runOracle(copyOf(w.bus));
  const stack = await startStack(w, opts.questdbUrl ? { questdbUrl: opts.questdbUrl } : {});
  try {
    const runs: ScenarioRun[] = [];
    const reports = [];
    for (const s of opts.scenarios ?? SCENARIOS) {
      const run = await runScenario(stack, w, s, join(opts.outDir, 'runs'));
      runs.push(run);
      reports.push(scenarioReport(run, w, truth, assess(run.runs, expectedDefects(run.pipeline.injected, truth, copyOf(w.bus)))));
    }
    const report = suiteReport(w, truth, stack.sources, reports, stack.stripe.writes().length);
    mkdirSync(opts.outDir, { recursive: true });
    writeFileSync(join(opts.outDir, 'reference-report.json'), JSON.stringify(report, null, 2) + '\n');
    writeFileSync(join(opts.outDir, 'reference-report.md'), reportMarkdown(report));
    return { report, workload: w, truth, stack: { exports: stack.exports, questdbLoad: stack.questdbLoad, sources: stack.sources }, runs };
  } finally {
    await stack.close();
  }
}
