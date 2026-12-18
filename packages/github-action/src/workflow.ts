import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';

/** Minimal implementation of the GitHub Actions runner protocols (inputs, outputs, summary, annotations). */
export type Env = Record<string, string | undefined>;

export function getInput(env: Env, name: string): string {
  return (env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`] ?? '').trim();
}

export function getBooleanInput(env: Env, name: string, fallback: boolean): boolean {
  const v = getInput(env, name).toLowerCase();
  if (v === '') return fallback;
  if (['true', 'yes', '1', 'on'].includes(v)) return true;
  if (['false', 'no', '0', 'off'].includes(v)) return false;
  throw new Error(`Input "${name}" must be true or false, got "${v}"`);
}

const escapeData = (s: string): string => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProperty = (s: string): string => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

export function annotation(level: 'error' | 'warning' | 'notice', message: string, props: { title?: string; file?: string } = {}): string {
  const p = Object.entries(props)
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${escapeProperty(v!)}`)
    .join(',');
  return `::${level}${p ? ` ${p}` : ''}::${escapeData(message)}`;
}

/**
 * Text that is not the action's own (a scenario's name, a customer id, an error from a file in the repository) for
 * the job log, where the runner reads every line that starts with `::` or holds `##[` as a command: masking a
 * value, forging an annotation, registering a problem matcher, setting an output. The runner's own way of printing
 * such text is used: commands are switched off for its length with a token nobody else has, then switched on again.
 */
export function inert(text: string): string {
  const token = `kirbege-${randomUUID()}`;
  return `::stop-commands::${token}\n${text}\n::${token}::`;
}

export function setOutput(env: Env, name: string, value: string | number): void {
  const file = env.GITHUB_OUTPUT;
  if (!file) return;
  const delim = `ghadelim_${randomUUID()}`;
  appendFileSync(file, `${name}<<${delim}\n${String(value)}\n${delim}\n`);
}

export function appendSummary(env: Env, markdown: string): void {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}
