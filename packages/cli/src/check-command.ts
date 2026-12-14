/**
 * `kirbege check`: a recording, or a production send log, read on its own. No ledger, no provider: how the usage
 * was sent, and which of the ways that lose, double or move usage are in it. Reads files only.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { Command } from 'commander';
import { checkRecording, ConfigError, formatSendCheck, loadTestFile, RecordingError, resolveMeter, type SendCheckLevel } from '@kirbege/core';
import { EXIT, type Io } from './io.js';

interface CheckOptions {
  config?: string;
  periodEnd: string[];
  session?: string;
  customerKey?: string;
  valueKey?: string;
  quantityProperty?: string;
  output?: string;
  json?: boolean;
  failOn: string;
}

const LEVELS: SendCheckLevel[] = ['problem', 'risk', 'note'];

export function registerCheckCommand(program: Command, io: Io, setCode: (c: number) => void): void {
  program
    .command('check')
    .helpGroup('Test your integration:')
    .description('Read a recording (kirbege record) or a production send log on its own, with no ledger: sends repeated with more units under an identifier already used, sends that failed and never arrived, usage that arrived after its period ended, events with no identifier or no time. Says how the usage was sent, not whether all of it was (that is `assure`).')
    .argument('<recording>', 'JSON Lines file written by `kirbege record -o`, or your own send log in that format')
    .option('-c, --config <file>', 'the config whose meter settings apply (aggregation, eventTimeWindow, lateArrivalGraceSeconds, dedupeWindowHours) and whose payload keys read the events')
    .option('--period-end <time>', 'the end of a billing period inside the log (ISO-8601, repeat for several). Default: calendar months in UTC', (v: string, all: string[]) => [...all, v], [] as string[])
    .option('--session <name>', 'check only this session of the recording (each reset starts one)')
    .option('--customer-key <key>', 'Stripe payload key holding the customer (default stripe_customer_id)')
    .option('--value-key <key>', 'Stripe payload key holding the value (default value)')
    .option('--quantity-property <name>', 'Metronome property holding the quantity (default: count events)')
    .option('-o, --output <file>', 'also write the result as JSON')
    .option('--json', 'print the result as JSON instead of text')
    .option('--fail-on <level>', 'exit 1 when a finding of this level or worse is found: problem, risk or never', 'problem')
    .action((recording: string, opts: CheckOptions) => {
      setCode(check(recording, opts, io));
    });
}

export function check(recording: string, opts: CheckOptions, io: Io): number {
  if (!['problem', 'risk', 'never'].includes(opts.failOn)) throw new ConfigError(`--fail-on must be problem, risk or never (got "${opts.failOn}")`);
  if (!existsSync(recording)) throw new ConfigError(`${recording} not found. Write one with \`kirbege record -o ${recording} -- <your test command>\`.`);
  const file = opts.config ? loadTestFile(opts.config, { recordingsOptional: true }) : undefined;
  const customerKey = opts.customerKey ?? file?.assure?.customerKey;
  const valueKey = opts.valueKey ?? file?.assure?.valueKey;
  const quantityProperty = opts.quantityProperty ?? file?.assure?.quantityProperty;
  let result;
  try {
    result = checkRecording(readFileSync(recording, 'utf8'), basename(recording), {
      recording: {
        ...(customerKey ? { customerKey } : {}), ...(valueKey ? { valueKey } : {}), ...(quantityProperty ? { quantityProperty } : {}),
        ...(opts.session ? { session: opts.session } : {}),
      },
      ...(file ? { meter: resolveMeter(file) } : {}),
      ...(opts.periodEnd.length ? { periodEnds: opts.periodEnd } : {}),
    });
  } catch (err) {
    if (err instanceof RecordingError) throw new ConfigError(err.message);
    if (err instanceof Error && /not an ISO-8601 time/.test(err.message)) throw new ConfigError(`--period-end: ${err.message}`);
    throw err;
  }
  if (opts.output) writeFileSync(opts.output, `${JSON.stringify(result, null, 2)}\n`);
  io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatSendCheck(result));
  if (opts.failOn === 'never') return EXIT.ok;
  const worst = LEVELS.indexOf(opts.failOn as SendCheckLevel);
  return result.findings.some((f) => LEVELS.indexOf(f.level) <= worst) ? EXIT.failed : EXIT.ok;
}
