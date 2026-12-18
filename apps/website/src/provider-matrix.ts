import { fileURLToPath } from 'node:url';
// Renders the provider capability matrix into /providers/ at build time, from the same table the engine is tested
// against (packages/core/src/providers-matrix.ts). Nothing on that page is typed by hand.
import {
  BASES, BASIS_LABEL, BASIS_MEANING, BEHAVIORS, BEHAVIOR_LABEL, LAST_CHECKED, PROVIDER_MATRIX, RUN_FOR_REAL, basisCounts, type Basis, type Fact,
} from '@kirbege/core/browser';
import { LEAKAGE_MARKER, renderLeakageScenarios } from './leakage-scenarios';
import { ACCURACY_MARKER, ACCURACY_SOURCE, renderAccuracy } from './accuracy';
import { renderSamples } from './samples';
import { esc } from './escape.js';

const linkOrText = (s: string) => (/^https:\/\//.test(s) ? `<a href="${esc(s)}">${esc(s.replace(/^https:\/\/(www\.)?/, ''))}</a>` : esc(s));
const chip = (b: Basis) => `<span class="basis basis-${b}">${BASIS_LABEL[b]}</span>`;
type Provider = (typeof PROVIDER_MATRIX)[number];
// Whether the provider's reader has run against a real account (core's provider-registry.ts): only then can a finding be confirmed.
const tried = (p: Provider) => RUN_FOR_REAL.includes(p.id);
const status = (p: Provider) => (tried(p)
  ? `Checked: its reader has run against a real ${esc(p.label)} account, a test one${LAST_CHECKED[p.id] ? ` (last checked ${esc(LAST_CHECKED[p.id]!.on)})` : ''}.`
  : `Experimental: its reader is written from ${esc(p.label)}’s documentation and has not run against a real account. What it reads is compared and reported, and nothing found in it is confirmed.`);

export const MARKER = '<!-- provider-matrix -->';

export function renderProviderMatrix(): string {
  const counts = basisCounts();
  const legend = `<ul class="basis-legend">${BASES.map((b) => `<li>${chip(b)} ${esc(BASIS_MEANING[b])} <small>(${counts[b]})</small></li>`).join('')}</ul>`;
  const head = `<tr><th scope="col">Behavior</th>${PROVIDER_MATRIX.map((p) => `<th scope="col"><a href="#${p.id}">${esc(p.label)}</a>${tried(p) ? '' : '<br><small>experimental</small>'}</th>`).join('')}</tr>`;
  const rows = BEHAVIORS.map((b) => `<tr><th scope="row">${esc(BEHAVIOR_LABEL[b])}</th>${PROVIDER_MATRIX.map((p) => {
    const f = p.facts[b];
    return f ? `<td title="${esc(f.value)}">${chip(f.basis)}</td>` : '<td class="none">not modelled</td>';
  }).join('')}</tr>`).join('');
  const grid = `<div class="table-scroll"><table class="matrix"><thead>${head}</thead><tbody>${rows}</tbody></table></div>`;
  const evidence = (f: Fact) => [f.note, f.ref].filter(Boolean).map((s) => linkOrText(s!)).join('<br>');
  // One provider's facts each, closed until asked for: a reader needs their own provider's, not all eight.
  const known = (p: Provider) => {
    const n: Partial<Record<Basis, number>> = {};
    for (const f of Object.values(p.facts)) n[f!.basis] = (n[f!.basis] ?? 0) + 1;
    return BASES.filter((b) => n[b]).map((b) => `${n[b]} ${BASIS_LABEL[b].toLowerCase()}`).join(', ');
  };
  const details = PROVIDER_MATRIX.map((p) => `
      <details class="provider" id="${p.id}">
        <summary><h3>${esc(p.label)}</h3><span>${known(p)}</span></summary>
        <p>${p.modelled ? `Ingest rules modelled: <code>meter.profile: ${p.id}</code> gives the recorder and the model these rules.` : 'Reads only. Its ingest rules are not modelled, so the recorder does not imitate it.'}</p>
        <p>${status(p)}</p>
        <dl class="defs facts">${BEHAVIORS.filter((b) => p.facts[b]).map((b) => {
          const f = p.facts[b]!;
          const proof = evidence(f);
          return `<div><dt>${esc(BEHAVIOR_LABEL[b])} ${chip(f.basis)}</dt><dd>${esc(f.value)}${proof ? `<small>${proof}</small>` : ''}</dd></div>`;
        }).join('')}</dl>
      </details>`).join('');
  const hint = '<p class="scroll-hint">Scroll the table sideways to see every provider.</p>';
  const openAll = '<p class="open-all" hidden><button type="button" data-open-all="details.provider">Open every provider</button></p>';
  return `${legend}\n      ${grid}\n      ${hint}\n      <h2 id="providers">Each provider</h2>\n      ${openAll}${details}`;
}

/** Vite plugin: fills the generated sections (provider matrix, leakage scenarios) in any page that has their marker. */
export function providerMatrixPlugin() {
  return {
    name: 'kirbege-generated-sections',
    // These sections are rendered from engine sources that Vite bundles into the config once, at start-up. Restart
    // the dev server when one of them changes, or it keeps serving (or crashing on) the old tables.
    configureServer(server: { watcher: { add(p: string): void; on(e: 'change', f: (p: string) => void): void }; restart(): Promise<void> }) {
      const sources = ['causes.ts', 'providers-matrix.ts'].map((f) => fileURLToPath(new URL(`../../../packages/core/src/${f}`, import.meta.url)));
      sources.push(ACCURACY_SOURCE);
      for (const f of sources) server.watcher.add(f);
      server.watcher.on('change', (p) => { if (sources.includes(p)) void server.restart(); });
    },
    transformIndexHtml(html: string) {
      let out = html.includes(MARKER) ? html.replace(MARKER, renderProviderMatrix()) : html;
      if (out.includes(LEAKAGE_MARKER)) out = out.replace(LEAKAGE_MARKER, renderLeakageScenarios());
      if (out.includes(ACCURACY_MARKER)) out = out.replace(ACCURACY_MARKER, renderAccuracy());
      if (out.includes('<!-- sample:')) out = renderSamples(out);
      return out;
    },
  };
}
