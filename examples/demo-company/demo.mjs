// The whole story, from usage to prevention, in one command:  npm run build && node examples/demo-company/demo.mjs
// Quillmark is made up; the code that reports its usage and every number below are real Kirbege output.
// Nothing touches the network: Stripe is played by @kirbege/recorder and Kirbege's model of Stripe's rules.
import { mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { main } from '../../packages/cli/dist/cli.js';
import { simulate, writeInvoices } from './simulate.mjs';
import { recordRetry } from './record-retry.mjs';

const dir = fileURLToPath(new URL('.', import.meta.url));
const data = join(dir, 'data');
const out = join(dir, 'out');
const BUG = 'identifier = `${requestId}:retry${attempt}`; // BUG: Stripe already has the first one, so this bills twice';
const FIX = '// The identifier was made once, when the usage happened: a retry reuses it, and Stripe drops the copy.';

async function kirbege(args, at) {
  let text = '';
  let err = '';
  const io = { stdout: (s) => { text += s; }, stderr: (s) => { err += s; }, color: false, env: process.env, ...(at ? { now: () => new Date(at) } : {}) };
  const code = await main(args, io);
  return { code, text: text + err, json: () => JSON.parse(text) };
}
const section = (text, from, to) => {
  const a = text.indexOf(from);
  const b = to ? text.indexOf(to, a + 1) : -1;
  return a < 0 ? '' : text.slice(a, b < 0 ? undefined : b).trimEnd();
};
const indent = (s) => s.split('\n').map((l) => `    ${l}`).join('\n');
const act = (n, title, words) => console.log(`\n${'─'.repeat(100)}\n${n}. ${title}\n\n${words}\n`);

export async function runDemo({ log = true } = {}) {
  const results = {};
  rmSync(out, { recursive: true, force: true });

  // 1. A month of usage
  const sim = await simulate({ dir: data });
  results.simulate = sim;
  if (log) act(1, 'January at Quillmark', `Quillmark sells an AI writing API: $49 a month, 1,000 requests included, then 20¢ each. Its reporter
(src/usage-reporter.mjs) records every request in its own database and sends it to Stripe. In January,
${sim.recorded} usage requests reached Stripe. One response was lost on Jan 20 and the reporter retried; Stripe was
unreachable for Quillmark from 21:00 UTC on Jan 31, and the reporter gave up on ${sim.gaveUp.join(' and ')}.
Nobody noticed: the app logged two errors, and every other request returned 200.`);

  // 2. Inside the grace hour
  const grace = await kirbege(['assure', '-c', join(dir, 'kirbege.yml'), '--corrections', join(out, 'corrections'), '--json'], '2026-02-01T00:20:00Z');
  const graceText = await kirbege(['assure', '-c', join(dir, 'kirbege.yml')], '2026-02-01T00:20:00Z');
  results.grace = grace.json();
  results.graceText = graceText.text;
  if (log) {
    act(2, 'Feb 1, 00:20 UTC: forty minutes before Stripe closes January', `A scheduled job runs \`kirbege assure\` on the app's ledger, its send log, what Stripe counted and the draft
invoices. Three things are wrong, and two of them can still be fixed the normal way:`);
    console.log(indent(section(graceText.text, '4 customers', 'Delivery to Stripe')));
    console.log(`\n    The corrections pack (${join('out', 'corrections')}) holds the two events to send again, with their original identifiers:`);
    console.log(indent(readFileSync(join(out, 'corrections', 'resend.jsonl'), 'utf8').trim()));
    console.log('\n    Kirbege writes these files and sends nothing. A person reviews them and sends them with their own tools.');
  }

  // 3. Two days later, nobody acted
  writeInvoices(data, sim.counted, Object.keys(sim.counted).sort(), 'paid');
  const late = await kirbege(['assure', '-c', join(dir, 'kirbege.yml')], '2026-02-03T09:00:00Z');
  const lateJson = await kirbege(['assure', '-c', join(dir, 'kirbege.yml'), '--json'], '2026-02-03T09:00:00Z');
  results.late = lateJson.json();
  results.lateText = late.text;
  // The report's own block of totals and what to do about them: it starts at the line for over-billing.
  results.lateTotals = section(late.text, 'Over-billed: ', '\n\n');
  if (log) {
    act(3, 'Feb 3: the same findings, two days later', 'If nobody acted, the invoices are final. The same $160 can now only be billed by hand, as invoice items:');
    console.log(indent(results.lateTotals));
  }

  // 4. Prevention
  const work = mkdtempSync(join(tmpdir(), 'quillmark-'));
  const source = readFileSync(join(dir, 'src/usage-reporter.mjs'), 'utf8');
  if (!source.includes(BUG)) throw new Error('the demo reporter no longer contains the bug line');
  const runTest = async (name, code) => {
    const file = join(work, `${name}.mjs`);
    writeFileSync(file, code);
    const { createUsageReporter } = await import(pathToFileURL(file).href);
    await recordRetry({ file: join(work, 'recordings/retry.jsonl'), createUsageReporter });
    copyFileSync(join(dir, 'billing-tests.yml'), join(work, 'billing-tests.yml'));
    return kirbege(['run', join(work, 'billing-tests.yml')]);
  };
  results.buggy = await runTest('buggy', source);
  results.fixed = await runTest('fixed', source.replace(BUG, FIX));
  rmSync(work, { recursive: true, force: true });
  if (log) {
    act(4, 'The test that would have prevented it', `Quillmark's own test (record-retry.mjs) drives the real reporter through @kirbege/recorder with one lost
response, and billing-tests.yml says what Stripe should bill. On the reporter as it shipped, CI fails:`);
    console.log(indent(section(results.buggy.text, 'customers.cus_test.usage', '    invoice for').split('\n').map((l) => l.trim()).join('\n')));
    console.log(`\n    The fix is one line in src/usage-reporter.mjs:\n      - ${BUG}\n      + ${FIX}\n`);
    console.log(indent(results.fixed.text.trim().split('\n').filter((l) => /passed|✓/.test(l)).join('\n')));
  }

  // 5. Every day
  if (log) {
    const hub = process.env.KIRBEGE_HUB_URL && process.env.KIRBEGE_HUB_TOKEN;
    let uploaded = '';
    if (hub) {
      const r = await kirbege(['assure', '-c', join(dir, 'kirbege.yml'), '--upload', '--fail-on', 'never'], '2026-02-03T09:00:00Z');
      uploaded = r.code === 0 ? `Uploaded to ${process.env.KIRBEGE_HUB_URL}: open the project to see revenue at risk, the recovery paths and the close timeline.` : `Upload failed:\n${r.text}`;
    }
    act(5, 'Every day after', `Run \`kirbege assure\` on a schedule (examples/revenue-assurance/scheduled-reconciliation.yml), read-only
against the live account. Add --upload to keep history in the hub: revenue at risk split by how it can be
recovered, a timeline to the invoice close, statuses, and alerts before the close.
${uploaded || 'Set KIRBEGE_HUB_URL and KIRBEGE_HUB_TOKEN and run this demo again to upload the Feb 3 report.'}`);
  }
  return results;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await runDemo();
