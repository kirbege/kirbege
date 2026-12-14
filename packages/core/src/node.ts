import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { dirname, resolve } from 'node:path';
import { parseBaseline, type Baseline } from './baseline.js';
import { ConfigError, parseTestFileText, type EventsFileSpec, type TestFile } from './config.js';
import { parseRecording } from './recorded.js';
import { parseLedgerLines, type LedgerParseOptions, type LedgerRow } from './reconcile.js';

export interface LoadOptions {
  /** Load the file even when a recording does not exist yet (its scenarios get no recorded events). For commands that only read plans and meters. */
  recordingsOptional?: boolean;
  /** Called with each scenario's eventsFile. */
  onEventsFile?: (spec: EventsFileSpec) => void;
}

/** File-system loaders (Node only). Everything else in @kirbege/core also runs in the browser. */
export function loadTestFile(path: string, opts: LoadOptions = {}): TestFile {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new ConfigError(`Cannot read ${path}: ${(err as Error).message}`);
  }
  return parseTestFileText(text, path, path.endsWith('.json') ? 'json' : 'yaml', {
    // eventsFile paths are relative to the scenario file, so suites can be run from any directory.
    resolveEventsFile: (spec) => {
      opts.onEventsFile?.(spec);
      const file = resolve(dirname(path), spec.path);
      let recording: string;
      try {
        recording = readFileSync(file, 'utf8');
      } catch (err) {
        if (opts.recordingsOptional) return [];
        throw new Error(`cannot read ${spec.path} (${(err as Error).message}). Run the tests that record it first.`);
      }
      const events = parseRecording(recording, spec.path, spec);
      if (events.length === 0 && !opts.recordingsOptional) throw new Error(`${spec.path} has no recorded events: did the recording tests run?`);
      return events;
    },
  });
}

export function loadBaseline(path: string): Baseline {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new ConfigError(`Cannot read baseline ${path}: ${(err as Error).message}`);
  }
  return parseBaseline(raw, path);
}

/**
 * Reads a usage export from disk a chunk at a time (1 MB), so its size is not limited by how long one string can be
 * (about 512 MB in V8) and the raw text is never held whole. Same rows and errors as parseLedger.
 */
export function parseLedgerFile(path: string, source: string, opts: LedgerParseOptions = {}): LedgerRow[] {
  let fd: number;
  try { fd = openSync(path, 'r'); } catch (err) { throw new ConfigError(`Cannot read ${path}: ${(err as Error).message}`); }
  const buf = Buffer.alloc(1 << 20);
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const lines: string[] = [];
  let li = 0;
  let eof = false;
  let first = true;
  const fill = () => {
    while (li >= lines.length && !eof) {
      const n = readSync(fd, buf, 0, buf.length, null);
      let chunk = n === 0 ? decoder.end() : decoder.write(buf.subarray(0, n));
      if (n === 0) eof = true;
      if (first && chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1); // a byte-order mark (trim() drops it from a whole text too)
      first = false;
      const text = pending + chunk;
      const parts = text.split('\n');
      pending = eof ? '' : parts.pop()!;
      lines.length = 0;
      li = 0;
      lines.push(...parts);
    }
  };
  try {
    return parseLedgerLines(() => { fill(); return li < lines.length ? lines[li++]! : null; }, source, opts);
  } finally {
    closeSync(fd);
  }
}
