// Quillmark's own billing test: drives the real reporter through @kirbege/recorder with one lost response, and
// writes what it sent to recordings/retry.jsonl. billing-tests.yml then asserts what Stripe bills for it.
// In CI:  node examples/demo-company/record-retry.mjs && npx kirbege run examples/demo-company/billing-tests.yml
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRecorder } from '@kirbege/recorder';
import { createUsageReporter as defaultReporter } from './src/usage-reporter.mjs';

export const RECORDING = fileURLToPath(new URL('./recordings/retry.jsonl', import.meta.url));

export async function recordRetry({ file = RECORDING, createUsageReporter = defaultReporter } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  let t = Date.parse('2026-01-20T08:00:00Z');
  const now = () => new Date((t += 1000));
  const recorder = createRecorder({ file, now, loseResponses: [2] }); // Stripe accepts request 2; its response is lost
  const app = createUsageReporter({ fetch: recorder.fetch, apiKey: 'sk_test_not_a_real_key', ledger: () => {}, now });
  await app.recordRequest({ customerId: 'cus_test', requestId: 'req_1', units: 700 });
  await app.recordRequest({ customerId: 'cus_test', requestId: 'req_2', units: 900 });
  return { requests: recorder.requests, recorded: recorder.recorded };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const r = await recordRetry();
  console.log(`Recorded ${r.recorded} of ${r.requests} usage requests to ${RECORDING}`);
}
