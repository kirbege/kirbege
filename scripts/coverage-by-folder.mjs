#!/usr/bin/env node
// Coverage by folder, from the summary `npm run coverage` writes (coverage/coverage-summary.json), beside the floor
// each folder must stay above (coverage-floors.json, which vitest.config.ts enforces). The whole repository's figure
// hides a folder that slips while another gains: the pricing engine is at 100% of branches and one reader was at 78.
//
//   node scripts/coverage-by-folder.mjs            the table
//   node scripts/coverage-by-folder.mjs --floors   the floors one point under what was measured, as JSON
//
// A floor is set from the pipeline's figures, not a desktop's: tests that need Go, pytest or a real Postgres are
// skipped where those are missing, and the figures differ. The `test` job prints this table.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const KINDS = ['lines', 'branches', 'functions', 'statements'];

/** A pattern is a folder and everything under it (`a/b/**`) or one file: the two forms the floors use. */
export function matches(pattern, file) {
  if (pattern.endsWith('/**')) return file.startsWith(pattern.slice(0, -2));
  if (/[*?[\]{}]/.test(pattern)) throw new Error(`coverage-floors.json: "${pattern}" is neither a folder ("a/b/**") nor a file`);
  return file === pattern;
}

/** Covered and total for each kind over the files a pattern holds, and the percentage as the reports give it. */
export function measure(summary, pattern) {
  // The summary names files by their whole path, wherever the run was (a pipeline's checkout, a container): from the
  // repository's own top folders on.
  const inRepo = (name) => { const p = name.replaceAll('\\', '/'); const at = p.search(/\/(packages|apps)\/[^/]+\/src\//); return at < 0 ? p : p.slice(at + 1); };
  const files = Object.entries(summary).filter(([name]) => name !== 'total' && matches(pattern, inRepo(name)));
  const of = (kind) => {
    const covered = files.reduce((n, [, f]) => n + f[kind].covered, 0);
    const total = files.reduce((n, [, f]) => n + f[kind].total, 0);
    return { covered, total, pct: total === 0 ? 100 : Math.floor((covered / total) * 10000) / 100 };
  };
  return { files: files.length, ...Object.fromEntries(KINDS.map((k) => [k, of(k)])) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let summary;
  try { summary = JSON.parse(readFileSync(join(ROOT, 'coverage/coverage-summary.json'), 'utf8')); } catch { console.error('No coverage/coverage-summary.json: run `npm run coverage` first.'); process.exit(2); }
  const floors = JSON.parse(readFileSync(join(ROOT, 'coverage-floors.json'), 'utf8'));
  const rows = Object.keys(floors).filter((k) => k !== '//').map((pattern) => ({ pattern, floor: floors[pattern], ...measure(summary, pattern) }));
  if (process.argv.includes('--floors')) {
    // One point under what was measured, to one decimal place downwards.
    const under = (pct) => Math.max(0, Math.floor((pct - 1) * 10) / 10);
    console.log(JSON.stringify(Object.fromEntries(rows.map((r) => [r.pattern, Object.fromEntries(Object.keys(r.floor).map((k) => [k, under(r[k].pct)]))])), null, 2));
  } else {
    const cell = (r, k) => `${r[k].pct.toFixed(2).padStart(6)}${r.floor[k] === undefined ? '        ' : ` (≥${String(r.floor[k]).padStart(5)})`}`;
    console.log(`${'folder or file'.padEnd(44)} files  ${KINDS.map((k) => k.padEnd(15)).join(' ')}`);
    for (const r of rows) console.log(`${r.pattern.padEnd(44)} ${String(r.files).padStart(5)}  ${KINDS.map((k) => cell(r, k)).join(' ')}`);
    const empty = rows.filter((r) => r.files === 0).map((r) => r.pattern);
    if (empty.length) { console.error(`No file matches: ${empty.join(', ')}. A floor on nothing checks nothing.`); process.exit(1); }
  }
}
