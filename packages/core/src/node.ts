import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { parseBaseline, type Baseline } from './baseline.js';
import { ConfigError, parseTestFileText, type EventsFileSpec, type TestFile } from './config.js';
import { parseRecording } from './recorded.js';
import { parseLedgerLines, type LedgerParseOptions, type LedgerRow } from './reconcile.js';
import { parsePriceBook, type PriceBook } from './cost/price-book.js';

export interface LoadOptions {
  /** Load the file even when a recording does not exist yet (its scenarios get no recorded events). For commands that only read plans and meters. */
  recordingsOptional?: boolean;
  /** Called with each scenario's eventsFile. */
  onEventsFile?: (spec: EventsFileSpec) => void;
  /**
   * Read eventsFile recordings only inside this folder: a path that leads out of it (an absolute path, "..", or a link
   * out) is refused, never read. For a reader that must not see files beyond the folder it was given (kirbege-mcp --files).
   */
  within?: string;
}

/**
 * Whether `path` lies inside the folder `root`: as written, and, when it exists, with links followed. Decided the same
 * way whether or not the file exists, so the answer tells nothing about files outside the folder.
 */
function isInside(root: string, path: string): boolean {
  const under = (base: string, p: string) => { const rel = relative(base, p); return rel === '' || !(rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')); };
  const base = realpathSync(root);
  if (!under(resolve(root), path) && !under(base, path)) return false;
  return !existsSync(path) || under(base, realpathSync(path));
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
      if (opts.within !== undefined && !isInside(opts.within, file)) {
        throw new ConfigError(`${spec.path} is outside the folder this reader may read`);
      }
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
  let lines: string[] = [];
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
      // The chunk's lines as they are, not lines.push(...parts): a megabyte of short rows is more arguments than
      // one call can take ("Maximum call stack size exceeded" from about 125,000).
      lines = parts;
      li = 0;
    }
  };
  try {
    return parseLedgerLines(() => { fill(); return li < lines.length ? lines[li++]! : null; }, source, opts);
  } finally {
    closeSync(fd);
  }
}

/**
 * The lines of a file, read a chunk at a time (1 MB), with a SHA-256 fingerprint of exactly the bytes read. For a
 * reader that adds up as it goes (`kirbege costs`): the file is never held whole, whatever its size. `digest()` is
 * the fingerprint and size once every line has been taken; before that it throws, because a fingerprint of part of a
 * file identifies nothing.
 */
export function fileLines(path: string): { lines: Iterable<string>; digest: () => { sha256: string; bytes: number } } {
  let fd: number;
  try { fd = openSync(path, 'r'); } catch (err) { throw new ConfigError(`Cannot read ${path}: ${(err as Error).message}`); }
  const hash = createHash('sha256');
  let bytes = 0;
  let done = false;
  function* lines(): Generator<string> {
    const buf = Buffer.alloc(1 << 20);
    const decoder = new StringDecoder('utf8');
    let pending = '';
    try {
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, null);
        if (n === 0) break;
        hash.update(buf.subarray(0, n));
        bytes += n;
        const parts = (pending + decoder.write(buf.subarray(0, n))).split('\n');
        pending = parts.pop()!;
        yield* parts;
      }
      const rest = pending + decoder.end();
      if (rest) yield rest;
      done = true;
    } finally {
      closeSync(fd);
    }
  }
  return {
    lines: lines(),
    digest: () => {
      if (!done) throw new Error(`${path} has not been read to its end`);
      return { sha256: hash.copy().digest('hex'), bytes };
    },
  };
}

/** A price book from disk (YAML, or JSON when the name ends in .json), with the fingerprint of the file as it was read. */
export function loadPriceBook(path: string): { book: PriceBook; sha256: string; bytes: number } {
  let bytes: Buffer;
  try { bytes = readFileSync(path); } catch (err) { throw new ConfigError(`Cannot read ${path}: ${(err as Error).message}`); }
  const text = bytes.toString('utf8');
  const source = basename(path);
  let raw: unknown;
  try { raw = path.endsWith('.json') ? JSON.parse(text) : parseYaml(text); } catch (err) { throw new ConfigError(`Cannot parse ${source}: ${(err as Error).message}`); }
  // Of the bytes, not of the text they were read as: the fingerprint is then the one `sha256sum` gives.
  return { book: parsePriceBook(raw, source), sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
}
