import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import {
  compareBaseline, ConfigError, describeDifferences, formatDrillMarkdown, formatJunit, formatMarkdown, formatText, largestTotalChange, loadBaseline, loadTestFile, runTestFile,
  type BaselineComparison, type DrillResult,
} from '@kirbege/core';
import { upsertComment, type FetchLike } from './comment.js';
import { annotation, appendSummary, getBooleanInput, getInput, inert, setOutput, type Env } from './workflow.js';

export interface ActionDeps {
  env: Env;
  fetch: FetchLike;
  /** Writes a line to the job log (workflow commands are read from stdout). */
  log: (line: string) => void;
  cwd: string;
}

/** Runs the action and returns the process exit code. */
export async function runAction({ env, fetch, log, cwd }: ActionDeps): Promise<number> {
  try {
    const root = resolve(env.GITHUB_WORKSPACE ?? cwd, getInput(env, 'working-directory') || '.');
    // Left unset, the scenario file is billing-tests.yml, and a workflow that only drills may have none. One that is named
    // must be there: a name typed wrong beside a passing drill would otherwise pass the check with no scenario run.
    const configNamed = getInput(env, 'config');
    const configInput = configNamed || 'billing-tests.yml';
    const configPath = resolve(root, configInput);
    const configRel = relative(env.GITHUB_WORKSPACE ?? cwd, configPath) || configInput;
    const baselineInput = getInput(env, 'baseline');
    const tolerance = Number(getInput(env, 'tolerance') || '0');
    if (!Number.isFinite(tolerance) || tolerance < 0) throw new ConfigError(`Input "tolerance" must be a non-negative number, got "${getInput(env, 'tolerance')}"`);
    const wantComment = getBooleanInput(env, 'comment', true);
    const runUrl = env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
      ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : undefined;

    // A drill an earlier step ran (`kirbege drill --out <dir>`): its scorecard in the summary and on the pull request.
    const drillInput = getInput(env, 'drill-result');
    let drillCode = 0;
    if (drillInput) {
      const drillFailOn = getInput(env, 'drill-fail-on') || 'differs';
      if (!['differs', 'never'].includes(drillFailOn)) throw new ConfigError(`Input "drill-fail-on" must be differs or never, got "${drillFailOn}"`);
      const given = resolve(root, drillInput);
      const drillPath = existsSync(given) && statSync(given).isDirectory() ? resolve(given, 'drill.json') : given;
      if (!existsSync(drillPath)) throw new ConfigError(`Drill result ${drillInput} not found. Run \`npx kirbege drill ... --out <dir>\` in an earlier step (with \`--fail-on never\`, so this step reports it) and give that folder.`);
      let drill: DrillResult;
      try { drill = JSON.parse(readFileSync(drillPath, 'utf8')) as DrillResult; } catch { throw new ConfigError(`${drillInput} is not JSON`); }
      if (!drill || !Array.isArray(drill.runs) || typeof drill.periodStart !== 'string') throw new ConfigError(`${drillInput} is not a drill result (drill.json)`);
      const drillRel = relative(env.GITHUB_WORKSPACE ?? cwd, drillPath) || drillInput;
      const differing = drill.runs.filter((r) => r.status === 'differs');
      const notRun = drill.runs.filter((r) => r.status === 'not_run');
      const ledgerDiffers = (drill.ledger?.differences.length ?? 0) > 0;
      for (const r of differing) log(annotation('error', `${r.title}: ${describeDifferences(r.differences ?? [])}. To pass: ${r.passes}`, { title: `Kirbege drill: ${r.scenario}` }));
      for (const r of notRun) log(annotation('warning', `${r.title}: not run (${r.note ?? 'no result'})`, { title: `Kirbege drill: ${r.scenario}` }));
      if (ledgerDiffers) log(annotation('error', `With nothing failing, the baseline does not match the application's own record of usage: ${describeDifferences(drill.ledger!.differences)}`, { title: 'Kirbege drill: baseline' }));
      const drillMarkdown = formatDrillMarkdown(drill, runUrl ? { runUrl } : {});
      appendSummary(env, drillMarkdown);
      setOutput(env, 'drill-differing', differing.length);
      setOutput(env, 'drill-not-run', notRun.length);
      const bad = differing.length > 0 || notRun.length > 0 || ledgerDiffers || drill.runs[0]?.status !== 'baseline';
      if (wantComment) await comment(env, fetch, log, `<!-- kirbege-drill:${drillRel} -->`, drillMarkdown, bad);
      drillCode = bad && drillFailOn === 'differs' ? 1 : 0;
      // A workflow that only drills has no scenario file: nothing more to do.
      if (!configNamed && !existsSync(configPath)) return drillCode;
    }

    const config = loadTestFile(configPath);
    const run = runTestFile(config);

    let cmp: BaselineComparison | undefined;
    if (baselineInput) {
      const baselinePath = resolve(root, baselineInput);
      if (!existsSync(baselinePath)) {
        throw new ConfigError(
          `Baseline ${baselineInput} not found. Create it locally with \`npx kirbege run ${configInput} --baseline ${baselineInput} --update-baseline\` and commit it.`,
        );
      }
      cmp = compareBaseline(loadBaseline(baselinePath), run, { tolerancePercent: tolerance, configScenarios: config.scenarios.map((s) => s.name) });
    }

    // Job log. The results hold names and values from the scenario file: printed with the runner's commands off.
    log(inert(formatText(run, { color: true })));
    if (cmp?.changes.length) {
      for (const c of cmp.changes) {
        const msg = `${c.scenario} › ${c.customer} ${c.field}: ${c.previous} → ${c.current}${c.difference ? ` (${c.difference}${c.percent ? `, ${c.percent}%` : ''})` : ''}`;
        log(annotation(c.regression ? 'error' : 'warning', msg, { title: 'Kirbege: invoice changed vs baseline', file: configRel }));
      }
    }
    for (const s of run.scenarios.filter((x) => x.status !== 'passed')) {
      const msg = s.status === 'error' ? (s.error ?? 'error') : [...s.mismatches.map((m) => `${m.path}: expected ${m.expected}, got ${m.actual}`), ...s.hints].join('\n');
      log(annotation('error', msg, { title: `Kirbege: ${s.name}`, file: configRel }));
    }

    // Reports
    const junitInput = getInput(env, 'junit-path');
    let junitPath = '';
    if (junitInput) {
      junitPath = resolve(root, junitInput);
      writeFileSync(junitPath, formatJunit(run, 'kirbege', cmp));
    }
    const markdown = formatMarkdown(run, cmp, runUrl ? { title: configRel, runUrl } : { title: configRel });
    appendSummary(env, markdown);

    const invoicesChanged = cmp ? new Set(cmp.changes.filter((c) => c.field === 'total').map((c) => `${c.scenario}\u0000${c.customer}`)).size : 0;
    setOutput(env, 'passed', run.passed);
    setOutput(env, 'failed', run.failed);
    setOutput(env, 'errored', run.errored);
    setOutput(env, 'regressions', cmp?.regressions ?? 0);
    setOutput(env, 'invoices-changed', invoicesChanged);
    setOutput(env, 'largest-change', cmp ? (largestTotalChange(cmp) ?? '') : '');
    setOutput(env, 'junit-path', junitPath);

    // PR comment: only create one when there is something to say; always refresh an existing one.
    if (wantComment) await comment(env, fetch, log, `<!-- kirbege-report:${configRel} -->`, markdown, run.failed > 0 || run.errored > 0 || (cmp?.changes.length ?? 0) > 0);

    return run.failed || run.errored || (cmp?.regressions ?? 0) || drillCode ? 1 : 0;
  } catch (err) {
    log(annotation('error', (err as Error).message, { title: 'Kirbege' }));
    return 1;
  }
}

/** Posts or refreshes one pull request comment, found again by its marker. Never fails the check. */
async function comment(env: Env, fetch: FetchLike, log: (line: string) => void, marker: string, markdown: string, noteworthy: boolean): Promise<void> {
  const prNumber = pullRequestNumber(env);
  const token = getInput(env, 'github-token');
  if (prNumber === null || !token || !env.GITHUB_REPOSITORY) return;
  try {
    const result = await upsertComment(
      { apiUrl: env.GITHUB_API_URL ?? 'https://api.github.com', repository: env.GITHUB_REPOSITORY, issueNumber: prNumber, token, marker },
      markdown, fetch, { createIfMissing: noteworthy },
    );
    if (result !== 'skipped') log(`Kirbege: PR comment ${result}.`);
  } catch (err) {
    // Fork PRs get a read-only token; never fail the check because a comment could not be posted.
    log(annotation('warning', `Could not post PR comment (${(err as Error).message}). For PRs from forks this is expected; grant "permissions: pull-requests: write" otherwise.`, { title: 'Kirbege' }));
  }
}

function pullRequestNumber(env: Env): number | null {
  if (!env.GITHUB_EVENT_PATH || !/^pull_request(_target)?$/.test(env.GITHUB_EVENT_NAME ?? '')) return null;
  try {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) as { pull_request?: { number?: number } };
    return typeof event.pull_request?.number === 'number' ? event.pull_request.number : null;
  } catch {
    return null;
  }
}
