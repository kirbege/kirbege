/**
 * Revenue assurance in the browser: the same engine as `kirbege assure`, on files pasted or loaded here.
 * Nothing is uploaded; every value read from the files is rendered with textContent.
 */
import { groupMoney, categoryLabel, type AssuranceReport, type Discrepancy } from '@kirbege/core/browser';
import { reportOf } from './try-report';
import sampleLedger from '../../../examples/revenue-assurance/ledger.csv?raw';
import sampleRecording from '../../../examples/revenue-assurance/recording.jsonl?raw';
import sampleProvider from '../../../examples/revenue-assurance/provider-usage.csv?raw';
import sampleInvoices from '../../../examples/revenue-assurance/invoices.json?raw';
import sampleConfig from '../../../examples/revenue-assurance/kirbege.yml?raw';

type Child = Node | string | null | undefined | false;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, string> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) (k === 'class' ? (node.className = v) : node.setAttribute(k, v));
  for (const c of children) if (c !== null && c !== undefined && c !== false) node.append(typeof c === 'string' ? document.createTextNode(c) : c);
  return node;
}
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const field = (id: string) => $<HTMLTextAreaElement>(id);
const report = $<HTMLElement>('report');

// The sample's config without its assure: section (the inputs here replace it).
const SAMPLE_CONFIG = sampleConfig.split('\nassure:')[0]!.replace(/^#.*\n/gm, '').trim() + '\n';

function loadSample() {
  field('ledger').value = sampleLedger;
  field('provider').value = sampleProvider;
  field('invoices').value = sampleInvoices;
  field('recording').value = sampleRecording;
  field('config').value = SAMPLE_CONFIG;
  $<HTMLInputElement>('period').value = '2026-01';
  for (const d of document.querySelectorAll('details')) d.open = true;
  run();
}

function money(minor: number, digits: number, currency: string): string {
  const neg = minor < 0;
  const abs = String(Math.abs(minor)).padStart(digits + 1, '0');
  const major = digits ? `${abs.slice(0, -digits)}.${abs.slice(-digits)}` : abs;
  return `${neg ? '−' : ''}${major.replace(/\B(?=(\d{3})+(?!\d))/g, ',')} ${currency.toUpperCase()}`;
}

function run() {
  report.replaceChildren();
  try {
    render(reportOf({ ledger: field('ledger').value, provider: field('provider').value, invoices: field('invoices').value, recording: field('recording').value, config: field('config').value || SAMPLE_CONFIG, period: $<HTMLInputElement>('period').value }));
  } catch (err) {
    report.append(el('p', { class: 'try-error', role: 'alert' }, (err as Error).message));
  }
  reveal();
}

/** On a narrow screen the report is below the inputs, so a run would change nothing the visitor can see: bring it into view. */
function reveal() {
  if (report.getBoundingClientRect().top < window.innerHeight - 120) return;
  report.scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}

function render(r: AssuranceReport) {
  const m = (x: number) => money(x, r.minorUnitDigits, r.currency);
  const s = r.summary;
  const tile = (label: string, value: string, note: string, cls = '') => el('div', { class: 'try-tile' }, el('span', { class: 'label' }, label), el('strong', { class: cls }, value), el('small', {}, note));
  report.append(
    el('div', { class: 'try-tiles' },
      // Over-billed first, as the command line's report gives them.
      tile('Confirmed, over-billed', m(s.confirmedOverBilledMinor), 'refund and dispute exposure', s.confirmedOverBilledMinor ? 'warn' : ''),
      tile('Confirmed, not billed', m(s.confirmedUnderBilledMinor), 'proven by the data', s.confirmedUnderBilledMinor ? 'bad' : ''),
      tile('Potential', `${m(s.potentialOverBilledMinor)} / ${m(s.potentialUnderBilledMinor)}`, 'over-billed / not billed, not yet confirmed'),
      tile('Findings', String(s.discrepancies), `${s.byConfidence.confirmed} confirmed · ${s.customers} customers`)),
    el('p', { class: 'sub' }, `Compared: ${r.compared.join('; ') || 'nothing yet: add what the provider counted'}.`),
  );
  const due = r.discrepancies.filter((d) => d.recovery.deadline).sort((a, b) => a.recovery.deadline!.localeCompare(b.recovery.deadline!));
  if (due.length) {
    report.append(el('h2', {}, 'Act before'), el('ul', { class: 'try-due' }, ...due.slice(0, 5).map((d) => el('li', {}, el('b', {}, d.recovery.deadline!.slice(0, 10)), ` · ${d.customer} · ${d.recovery.action === 'cancel' ? 'cancel the duplicate' : 'send the usage'}`))));
  }
  if (r.groups.length) {
    report.append(el('h2', {}, 'Causes, largest first'));
    for (const g of r.groups) {
      const x = groupMoney(r.discrepancies, g.id);
      const parts = [x.confirmedUnder ? `confirmed, not billed ${m(x.confirmedUnder)}` : '', x.confirmedOver ? `confirmed, over-billed ${m(x.confirmedOver)}` : '', x.potentialUnder ? `potential, not billed ${m(x.potentialUnder)}` : '', x.potentialOver ? `potential, over-billed ${m(x.potentialOver)}` : ''].filter(Boolean).join(' · ') || 'no money impact';
      const findings = r.discrepancies.filter((d) => d.group === g.id);
      report.append(el('section', { class: 'try-cause' },
        el('h3', {}, g.title), el('p', { class: 'try-money' }, parts), g.advice ? el('p', { class: 'sub' }, g.advice) : null,
        ...findings.map((d) => finding(d, m))));
    }
  } else {
    report.append(el('p', { class: 'try-ok' }, 'No discrepancies: your records and the provider agree.'));
  }
  if (r.notChecked.length) report.append(el('details', {}, el('summary', {}, 'Not compared'), el('ul', {}, ...r.notChecked.map((n) => el('li', {}, n)))));
  report.append(el('p', { class: 'sub' }, 'Run the same thing on your real data every day with ', el('code', {}, 'npx kirbege init'), '. ', el('a', { href: '/guides/how-discrepancies-work/' }, 'How the findings work')));
}

function finding(d: Discrepancy, m: (x: number) => string): HTMLElement {
  const amount = d.impact.amountMinor === null ? 'not priced' : d.impact.amountMinor === 0 ? 'no money impact' : `${d.impact.amountMinor > 0 ? 'not billed' : 'over-billed'} ${m(Math.abs(d.impact.amountMinor))}`;
  return el('div', { class: 'try-finding' },
    el('p', { class: 'try-head' }, el('span', { class: `chip ${d.confidence === 'confirmed' ? 'fail' : d.confidence === 'potential' ? 'error' : 'neutral'}` }, d.confidence), ` ${categoryLabel(d.category)} · ${d.customer} · ${amount}`),
    el('p', {}, d.title),
    el('p', { class: 'try-recover' }, el('b', {}, 'How to recover: '), d.recovery.text),
    el('details', {}, el('summary', {}, 'Evidence'), el('ul', {}, ...d.evidence.map((e) => el('li', {}, `${e.kind} ${e.ref}: ${e.detail}`)))));
}

for (const input of document.querySelectorAll<HTMLInputElement>('input[type=file]')) {
  input.addEventListener('change', async () => {
    const f = input.files?.[0];
    if (f) field(input.dataset.target!).value = await f.text();
  });
}
$('sample').addEventListener('click', loadSample);
$('run').addEventListener('click', run);
// Enter in a field reconciles; the form is never sent anywhere. (A listener, not an onsubmit attribute: the site's
// content policy runs no inline handlers.)
document.getElementById('inputs')!.addEventListener('submit', (e) => { e.preventDefault(); run(); });
field('config').value = SAMPLE_CONFIG;
// The site's "Run the sample" buttons lead to /try/?sample=1: the visitor asked for a result, not for an empty form.
if (new URLSearchParams(location.search).has('sample')) loadSample();
