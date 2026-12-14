/**
 * `kirbege drill`: runs your command once for each of a fixed set of failures around the end of a billing
 * period, with the recorder standing in for the provider, and scores each run against the one where nothing failed.
 * Local only: the recorder listens on 127.0.0.1 and nothing is sent to a provider.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Command } from 'commander';
import {
  checkRecording, ConfigError, drillCompare, drillLedgerTotals, drillScenarios, drillScorecard, drillTotals, formatDrill, formatDrillMarkdown, loadTestFile, parseLedgerFile, resolveMeter,
  type DrillResult, type DrillRun, type DrillScenario, type DrillUnits, type TestFile,
} from '@kirbege/core';
import { startRecordingServer, type FaultPreset } from '@kirbege/recorder';
import { hubTarget, uploadDrillScorecard, type HubTarget } from './hub-client.js';
import { EXIT, nowOf, type Io } from './io.js';

interface DrillOptions {
  config?: string;
  periodStart?: string;
  periodEnd?: string;
  every: string;
  out: string;
  scenario: string[];
  list?: boolean;
  ledger?: string;
  customerKey?: string;
  valueKey?: string;
  quantityProperty?: string;
  json?: boolean;
  failOn: string;
  upload?: boolean;
  hubUrl?: string;
  sdkRetries?: boolean;
  format?: string;
  output?: string;
}

export function registerDrillCommand(program: Command, io: Io, setCode: (c: number) => void): void {
  program
    .command('drill')
    .helpGroup('Test your integration:')
    .description('Run your usage reporting through a fixed set of failures around the end of a billing period (outages, answers that never arrive, rate limits, your own job being down), and compare what each one bills with a run where nothing failed. Your command runs once per scenario against the recorder; it gets KIRBEGE_RECORDER_URL and the scenario in KIRBEGE_DRILL_* variables.')
    .argument('[command...]', 'the command (after --) that feeds your usage and runs your reporting over the simulated days, keeping the recorder\'s clock in step')
    .option('--period-start <time>', 'start of the billing period under test (ISO-8601)')
    .option('--period-end <time>', 'its end: the failures are placed around this instant')
    .option('--every <duration>', 'how often your reporting job runs (30m, 1h, 12h): failure windows are sized to hold at least one run', '1h')
    .option('-c, --config <file>', 'the config whose meter settings and payload keys apply; with it the recorder also refuses what the meter would refuse')
    .option('--out <dir>', 'where each scenario\'s recording and the result are written', 'drill')
    .option('--scenario <name>', 'run only this scenario beside the baseline (repeat for several)', (v: string, all: string[]) => [...all, v], [] as string[])
    .option('--list', 'print the scenarios for this period and stop')
    .option('--ledger <file>', 'your own record of the usage fed (customer, quantity, timestamp): the baseline is compared with it. Default: <out>/baseline/ledger.csv, when your command writes one there')
    .option('--customer-key <key>', 'Stripe payload key holding the customer (default stripe_customer_id)')
    .option('--value-key <key>', 'Stripe payload key holding the value (default value)')
    .option('--quantity-property <name>', 'Metronome property holding the quantity (default: count events)')
    .option('--json', 'print the result as JSON instead of text')
    .option('--fail-on <what>', 'exit 1 when a scenario differs from the baseline (differs), or never', 'differs')
    .option('--sdk-retries', 'inside an outage or a window with no answer, let Stripe\'s SDK send each request again by itself, waiting in real time, as it would in a real one. Default: the stand-in tells it not to (Stripe-Should-Retry: false, and an answer that breaks off), since every such retry gets the same; your own retries always run')
    .option('-o, --output <file>', 'also write the result to this file, as --format says')
    .option('-f, --format <format>', 'the format of --output: text, markdown (for a pull request comment) or json', 'text')
    .option('--upload', 'send the scorecard to your hub, so each release\'s drill is kept: verdicts and totals only, no customer, event or recording (needs KIRBEGE_HUB_URL and a hub token or CI identity)')
    .option('--hub-url <url>', 'the hub to upload to (default: KIRBEGE_HUB_URL)')
    .action(async (command: string[], opts: DrillOptions) => {
      setCode(await drill(command, opts, io));
    });
}

function seconds(v: string): number {
  const m = /^(\d+(?:\.\d+)?)(s|m|h|d)?$/.exec(v.trim());
  if (!m) throw new ConfigError(`--every expects a duration such as 30m, 1h or 12h (got "${v}")`);
  return Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] ?? 's') as 's' | 'm' | 'h' | 'd'];
}

function runChild(command: string[], env: Record<string, string | undefined>): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0]!, command.slice(1), { stdio: ['ignore', 2, 2], env, shell: process.platform === 'win32' });
    child.on('error', (err) => reject(new ConfigError(`cannot run ${command[0]}: ${err.message}`)));
    child.on('exit', (status, signal) => resolve(status ?? (signal ? 1 : 0)));
  });
}

export async function drill(command: string[], opts: DrillOptions, io: Io): Promise<number> {
  if (!['differs', 'never'].includes(opts.failOn)) throw new ConfigError(`--fail-on must be differs or never (got "${opts.failOn}")`);
  if (!['text', 'markdown', 'json'].includes(opts.format ?? 'text')) throw new ConfigError('--format must be text, markdown or json');
  if (!opts.periodStart || !opts.periodEnd) throw new ConfigError('The drill needs the billing period under test: --period-start and --period-end (ISO-8601). Pick a period your command simulates the end of.');
  let all: DrillScenario[];
  try {
    all = drillScenarios({ periodStart: opts.periodStart, periodEnd: opts.periodEnd, everySeconds: seconds(opts.every) });
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError((err as Error).message);
  }
  const unknown = opts.scenario.filter((n) => !all.some((s) => s.name === n));
  if (unknown.length) throw new ConfigError(`Unknown scenario ${unknown.join(', ')}. One of: ${all.map((s) => s.name).join(', ')}`);
  const scenarios = opts.scenario.length ? all.filter((s) => s.name === 'baseline' || opts.scenario.includes(s.name)) : all;
  if (opts.list) {
    io.stdout(`${all.map((s) => `${s.name}\n  ${s.title}\n  Passes when: ${s.passes}`).join('\n')}\n`);
    return EXIT.ok;
  }
  if (command.length === 0) throw new ConfigError('The drill needs your command after --, e.g. kirbege drill --period-start … --period-end … -- npm run test:billing-drill');

  const file: TestFile | undefined = opts.config ? loadTestFile(opts.config, { recordingsOptional: true }) : undefined;
  const customerKey = opts.customerKey ?? file?.assure?.customerKey;
  const valueKey = opts.valueKey ?? file?.assure?.valueKey;
  const quantityProperty = opts.quantityProperty ?? file?.assure?.quantityProperty;
  const recording = { ...(customerKey ? { customerKey } : {}), ...(valueKey ? { valueKey } : {}), ...(quantityProperty ? { quantityProperty } : {}) };
  const meter = file ? resolveMeter(file) : undefined;
  const env = io.env ?? process.env;
  // Known before an hour of scenarios runs: where the scorecard goes, and that a credential for it is there.
  const hub: HubTarget | undefined = opts.upload ? hubTarget(opts.hubUrl, env) : undefined;
  mkdirSync(opts.out, { recursive: true });

  const result: DrillResult = { periodStart: opts.periodStart, periodEnd: opts.periodEnd, runs: [] };
  let baseline: DrillUnits[] | undefined;
  // Written after every scenario, so that a drill stopped half way leaves what it found.
  const save = () => {
    writeFileSync(join(opts.out, 'drill.json'), `${JSON.stringify(result, null, 2)}\n`);
    writeFileSync(join(opts.out, 'drill.txt'), formatDrill(result));
  };
  for (const s of scenarios) {
    save();
    const recordingFile = join(opts.out, `${s.name}.jsonl`);
    const dir = join(opts.out, s.name);
    mkdirSync(dir, { recursive: true });
    const run: DrillRun = { scenario: s.name, title: s.title, passes: s.passes, status: 'not_run', recording: recordingFile };
    result.runs.push(run);
    io.stderr(`kirbege drill: ${s.name} (${result.runs.length} of ${scenarios.length})\n`);
    const server = await startRecordingServer({
      file: recordingFile, port: 0, host: '127.0.0.1', keepFailed: true, keepFaultsOnReset: true, noSdkRetryInOutage: !opts.sdkRetries,
      ...(s.faults.preset ? { preset: s.faults.preset as FaultPreset } : {}),
      ...(s.faults.outages ? { outages: s.faults.outages } : {}),
      ...(s.faults.unanswered ? { unanswered: s.faults.unanswered } : {}),
      ...(file ? { billing: { file, recording } } : {}),
    });
    let exit: number;
    try {
      exit = await runChild(command, {
        ...env, KIRBEGE_RECORDER_URL: server.url, KIRBEGE_DRILL_SCENARIO: s.name, KIRBEGE_DRILL_DIR: dir,
        KIRBEGE_DRILL_PERIOD_START: opts.periodStart, KIRBEGE_DRILL_PERIOD_END: opts.periodEnd,
        KIRBEGE_DRILL_DOWN_FROM: s.down?.from ?? '', KIRBEGE_DRILL_DOWN_TO: s.down?.to ?? '',
      });
    } finally {
      await server.close();
    }
    run.requests = server.requests;
    if (exit !== 0) {
      run.note = `the command exited ${exit}`;
      if (s.name === 'baseline') break;
      continue;
    }
    const text = readFileSync(recordingFile, 'utf8');
    try {
      run.units = drillTotals(text, `${s.name}.jsonl`, { periodStart: opts.periodStart, periodEnd: opts.periodEnd, ...(meter ? { meter } : {}), recording });
      run.problems = checkRecording(text, `${s.name}.jsonl`, { recording, ...(meter ? { meter } : {}), periodEnds: [opts.periodEnd] })
        .findings.filter((f) => f.level === 'problem').map((f) => ({ check: f.check, title: f.title }));
    } catch (err) {
      run.note = /session/.test((err as Error).message)
        ? `${(err as Error).message}. The command started more than one recorder session; under the drill, use one session for the whole run.`
        : (err as Error).message;
      if (s.name === 'baseline') break;
      continue;
    }
    if (s.name === 'baseline') {
      baseline = run.units;
      run.status = 'baseline';
      const provider = (() => { try { return (JSON.parse(text.split('\n').find(Boolean) ?? '{}') as { provider?: unknown }).provider; } catch { return undefined; } })();
      if (typeof provider === 'string') result.provider = provider;
      if (server.requests === 0) { run.status = 'not_run'; run.note = 'the command sent no usage request to KIRBEGE_RECORDER_URL'; break; }
      const ledgerFile = opts.ledger ?? (existsSync(join(dir, 'ledger.csv')) ? join(dir, 'ledger.csv') : undefined);
      if (ledgerFile) {
        if (!existsSync(ledgerFile)) throw new ConfigError(`--ledger ${ledgerFile} not found`);
        const names = [...new Set(run.units.map((u) => u.eventName))];
        const period = { periodStart: opts.periodStart, periodEnd: opts.periodEnd };
        const rows = parseLedgerFile(ledgerFile, ledgerFile, { keepFields: ['event_name'] });
        // A ledger that names each row's meter (an event_name column) is compared meter by meter. One that does
        // not can only stand for the one meter of a recording that holds one.
        const named = [...new Set(rows.map((r) => r.fields?.event_name).filter((n): n is string => Boolean(n)))].sort();
        if (named.length) {
          const ledgerUnits = named.flatMap((n) => drillLedgerTotals(rows.filter((r) => r.fields?.event_name === n), { ...period, eventName: n }));
          result.ledger = { source: ledgerFile, differences: drillCompare(ledgerUnits, run.units.filter((u) => named.includes(u.eventName))) };
          const left = names.filter((n) => !named.includes(n));
          if (left.length) run.note = `${ledgerFile} has no rows for ${left.join(', ')}: ${left.length === 1 ? 'that meter is' : 'those meters are'} compared with the baseline only.`;
        } else if (names.length === 1) {
          result.ledger = { source: ledgerFile, differences: drillCompare(drillLedgerTotals(rows, { ...period, eventName: names[0]! }), run.units) };
        } else {
          run.note = `${ledgerFile} was not compared: the recording holds ${names.length} meters (${names.join(', ')}). Add an event_name column to the ledger to say which meter each row is for.`;
        }
      }
      continue;
    }
    run.differences = drillCompare(baseline!, run.units);
    run.status = run.differences.length ? 'differs' : 'same';
    if (s.down) {
      // A request that arrived inside the window shows the command's job kept running through it.
      const from = Date.parse(s.down.from);
      const to = Date.parse(s.down.to);
      const ran = text.split('\n').filter(Boolean).some((l) => { const t = Date.parse((JSON.parse(l) as { sentAt?: string }).sentAt ?? ''); return t >= from && t < to; });
      if (ran) { run.status = 'not_run'; run.note = 'requests arrived while the job was meant to be down. Have your command leave its job idle between KIRBEGE_DRILL_DOWN_FROM and KIRBEGE_DRILL_DOWN_TO (usage still accrues).'; }
    }
    if (s.faults.preset && run.status === 'same' && (run.requests ?? 0) < 8) run.note = `only ${run.requests} requests were sent, and this scenario's faults are on requests 2 to 8.`;
  }

  save();
  if (opts.output) writeFileSync(opts.output, opts.format === 'markdown' ? formatDrillMarkdown(result) : opts.format === 'json' ? `${JSON.stringify(result, null, 2)}\n` : formatDrill(result));
  io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatDrill(result));
  if (result.runs[0]?.status !== 'baseline') {
    io.stderr(`kirbege drill: the baseline did not run (${result.runs[0]?.note ?? 'no result'}), so nothing could be compared.\n`);
    return EXIT.failed;
  }
  if (hub) {
    // The commit and branch or tag under test, as GitHub Actions and GitLab CI name them.
    const commit = [env.GITHUB_SHA, env.CI_COMMIT_SHA].find((v) => v && /^[0-9a-f]{7,64}$/.test(v));
    const ref = [env.GITHUB_REF_NAME, env.CI_COMMIT_REF_NAME].find((v) => v && v.length <= 200);
    const up = await uploadDrillScorecard(io, hub, drillScorecard(result, { generatedAt: nowOf(io).toISOString(), ...(commit ? { commit } : {}), ...(ref ? { ref } : {}) }));
    io.stderr(up.duplicate ? `Already uploaded: ${up.url}\n` : `Scorecard uploaded: ${up.url} (verdicts and totals only)\n`);
  }
  if (opts.failOn === 'never') return EXIT.ok;
  return result.runs.some((r) => r.status === 'differs' || r.status === 'not_run') || (result.ledger?.differences.length ?? 0) > 0 ? EXIT.failed : EXIT.ok;
}
