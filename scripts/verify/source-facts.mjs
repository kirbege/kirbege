#!/usr/bin/env node
// Checks every fact in scripts/verify/source-facts.json against the providers' source code.
//
//   node scripts/verify/source-facts.mjs            each fact at its pinned commit (must pass: proves the record)
//   node scripts/verify/source-facts.mjs --latest   also at each repo's current default branch (drift = the
//                                                   provider may have changed behavior; re-read and update)
//
// Repos are cloned once into .cache/source (history only, files fetched on demand). Only git is needed; nothing
// from the cloned repos is run.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const manifest = JSON.parse(readFileSync(join(root, 'scripts/verify/source-facts.json'), 'utf8'));
const cache = join(root, '.cache/source');
const latest = process.argv.includes('--latest');
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });

mkdirSync(cache, { recursive: true });
const heads = {};
for (const [name, { url }] of Object.entries(manifest.repos)) {
  const dir = join(cache, name);
  if (!existsSync(join(dir, '.git'))) execFileSync('git', ['clone', '-q', '--filter=blob:none', '--no-checkout', url, dir], { stdio: 'inherit' });
  else if (latest) git(dir, 'fetch', '-q', 'origin');
  if (latest) heads[name] = git(dir, 'rev-parse', 'origin/HEAD').trim();
}

const show = (repo, commit, path) => {
  try { return git(join(cache, repo), 'show', `${commit}:${path}`); } catch { return null; }
};

let broken = 0;
let drift = 0;
for (const f of manifest.facts) {
  const text = show(f.repo, f.commit, f.path);
  const missing = text === null ? ['(file not found)'] : f.contains.filter((c) => !text.includes(c));
  if (missing.length) { broken++; console.log(`✗ ${f.id} @ ${f.commit.slice(0, 7)}: ${f.path} lacks ${missing.map((m) => JSON.stringify(m)).join(', ')}`); continue; }
  let line = `✓ ${f.id} @ ${f.commit.slice(0, 7)}`;
  if (latest) {
    const now = show(f.repo, heads[f.repo], f.path);
    const gone = now === null ? ['(file moved or deleted)'] : f.contains.filter((c) => !now.includes(c));
    if (gone.length) { drift++; line += `\n  ! DRIFT at ${f.repo} ${heads[f.repo].slice(0, 7)}: ${gone.map((m) => JSON.stringify(m)).join(', ')}\n    Fact: ${f.fact}\n    Used by: ${f.usedBy}`; }
    else line += `, still true at ${heads[f.repo].slice(0, 7)}`;
  }
  console.log(line);
}
console.log(`\n${manifest.facts.length - broken} of ${manifest.facts.length} facts hold at their pinned commits${latest ? `; ${drift} changed on the current default branch` : ''}.`);
process.exit(broken || drift ? 1 : 0);
