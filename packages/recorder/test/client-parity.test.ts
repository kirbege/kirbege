/**
 * The Go and Python clients know the same faults and outcomes as the recording server. Their own tests need Go and
 * pytest, which not every machine has; this one reads the three sources as text and needs neither, so a fault added
 * to the server alone fails `npm test` wherever it runs.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveFaults } from '../src/index.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string) => readFileSync(`${root}${path}`, 'utf8');
const server = read('packages/recorder/src/log.ts');
const go = read('clients/go/client.go');
const python = read('clients/python/src/kirbege_recorder/client.py');

/** The text between a line that starts a block and the line that closes it. */
const block = (text: string, start: RegExp): string => {
  const from = text.search(start);
  if (from < 0) throw new Error(`no ${start} in the file`);
  return text.slice(from, text.indexOf('\n}', from));
};

/** Every fault a reset takes: what resolveFaults returns, and the preset it resolves. */
const FAULTS = [...Object.keys(resolveFaults({})), 'preset'].sort();
/** Every outcome a journal entry can have, from the type the server's journal is written with. */
const OUTCOMES = [...(/export type JournalOutcome = ([^;]+);/.exec(server)?.[1] ?? '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!).sort();

describe('the recorder clients keep up with the server', () => {
  it('reads the server\'s own lists', () => {
    expect(FAULTS).toEqual(['delayRequests', 'failRequests', 'loseResponses', 'outages', 'preset', 'rateLimitRequests', 'timeoutRequests', 'unanswered', 'unknownCustomers']);
    expect(OUTCOMES).toEqual(['failed', 'lost', 'outage', 'rate_limited', 'recorded', 'refused', 'replayed', 'timeout']);
    // The type and the Faults interface name the same faults: one added to either alone is caught here.
    const declared = [...block(server, /^export interface Faults \{/m).matchAll(/^ {2}(\w+)\?:/gm)].map((m) => m[1]!).sort();
    expect(declared).toEqual(FAULTS);
  });

  it('Go: the Faults struct sends exactly the server\'s faults, and the outcomes are the server\'s', () => {
    const sent = [...block(go, /^type Faults struct \{/m).matchAll(/`json:"(\w+),omitempty"`/g)].map((m) => m[1]!).sort();
    expect(sent).toEqual(FAULTS);
    const outcomes = [...go.matchAll(/^\t\w+\s+Outcome = "([a-z_]+)"/gm)].map((m) => m[1]!).sort();
    expect(outcomes).toEqual(OUTCOMES);
  });

  it('Python: reset() sends exactly the server\'s faults, and requests() names the server\'s outcomes', () => {
    const sent = [...block(python, /^_FAULTS = \{/m).matchAll(/^\s+"\w+": "(\w+)",$/gm)].map((m) => m[1]!).sort();
    expect(sent).toEqual(FAULTS);
    const doc = /def requests\([^\n]*\n\s+"""([\s\S]*?)"""/.exec(python)?.[1] ?? '';
    const named = /\(([a-z_,\s]+)\)/.exec(doc)?.[1]?.split(',').map((w) => w.trim()).sort();
    expect(named).toEqual(OUTCOMES);
  });
});
