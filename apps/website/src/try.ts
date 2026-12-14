/**
 * Revenue assurance in the browser: the same engine as `kirbege assure`, on files pasted or loaded here.
 * Nothing is uploaded; every value read from the files is rendered with textContent.
 */
import {
  aggregateLedger, parseInvoices, parseLedger, parseRecording, parseTestFileText, reconcileRevenue, resolveMeter, resolvePeriod, resolvePlan,
  submittedFromRecording, categoryLabel, type AssuranceReport, type Discrepancy,
} from '@kirbege/core/browser';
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
    if (!field('ledger').value.trim()) throw new Error('Add your usage records first (or load the sample).');
    const file = parseTestFileText(field('config').value || SAMPLE_CONFIG, 'meter and price');
    const plans = Object.keys(file.plans);
    if (plans.length !== 1) throw new Error('Give one plan in "Meter and price" for this demo (the CLI handles several).');
    const period = resolvePeriod($<HTMLInputElement>('period').value);
    const usage = parseLedger(field('ledger').value, 'usage records');
    const submitted = field('recording').value.trim() ? submittedFromRecording(file, parseRecording(field('recording').value, 'recording'), period, 'recording') : undefined;
    const providerTotals = field('provider').value.trim() ? aggregateLedger(parseLedger(field('provider').value, 'provider totals'), 'sum') : undefined;
    const invoices = field('invoices').value.trim() ? parseInvoices(field('invoices').value, 'invoices') : undefined;
    const meter = resolveMeter(file);
    const provider = file.meter.profile ?? 'stripe';
    const r = reconcileRevenue({
      period, plan: { name: plans[0]!, model: resolvePlan(file, plans[0]!) }, aggregation: file.meter.aggregation ?? 'sum',
      usage, usageSource: 'your records',
      ...(submitted ? { submitted, submittedSource: 'what was sent' } : {}),
      ...(providerTotals ? { providerTotals, providerSource: 'provider totals' } : {}),
      ...(invoices ? { invoices, invoicesSource: 'invoices' } : {}),
      detectedAt: new Date().toISOString(),
      rules: { provider, verified: provider === 'stripe', maxEventAgeDays: meter.maxEventAgeDays, cancelWindowHours: meter.cancelWindowHours, lateArrivalGraceSeconds: meter.lateArrivalGraceSeconds },
      ...(file.meter.unit ? { unit: file.meter.unit } : {}),
    });
    render(r);
  } catch (err) {
    report.append(el('p', { class: 'try-error', role: 'alert' }, (err as Error).message));
  }
}

function render(r: AssuranceReport) {
  const m = (x: number) => money(x, r.minorUnitDigits, r.currency);
  const s = r.summary;
  const tile = (label: string, value: string, note: string, cls = '') => el('div', { class: 'try-tile' }, el('span', { class: 'label' }, label), el('strong', { class: cls }, value), el('small', {}, note));
  report.append(
    el('div', { class: 'try-tiles' },
      tile('Confirmed, not billed', m(s.confirmedUnderBilledMinor), 'proven by the data', s.confirmedUnderBilledMinor ? 'bad' : ''),
      tile('Confirmed, over-billed', m(s.confirmedOverBilledMinor), 'refund and dispute exposure', s.confirmedOverBilledMinor ? 'warn' : ''),
      tile('Potential', `${m(s.potentialUnderBilledMinor)} / ${m(s.potentialOverBilledMinor)}`, 'not billed / over-billed, not yet confirmed'),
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
      const parts = [g.confirmedMinor ? `confirmed ${m(g.confirmedMinor)}` : '', g.potentialMinor ? `potential ${m(g.potentialMinor)}` : ''].filter(Boolean).join(' · ') || 'no money impact';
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
field('config').value = SAMPLE_CONFIG;
