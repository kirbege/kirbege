// The app's own test: drives the real usage reporter through @kirbege/recorder, with two faults injected,
// and writes what the app sent to recordings/api-usage.jsonl for billing-tests.yml to assert on.
// Run: node examples/recorder-demo/record.mjs   (then: npx kirbege run examples/recorder-demo/billing-tests.yml)
import { fileURLToPath } from 'node:url';
import { createRecorder } from '@kirbege/recorder';
import { createUsageReporter as defaultReporter } from './src/usage-reporter.mjs';

export const RECORDING = fileURLToPath(new URL('./recordings/api-usage.jsonl', import.meta.url));

export async function record({ file = RECORDING, createUsageReporter = defaultReporter } = {}) {
  // One test clock for the app's timestamps and the recorded arrival times, one second per tick.
  let t = Date.parse('2026-01-15T12:00:00Z');
  const now = () => new Date((t += 1000));

  const recorder = createRecorder({
    file,
    now,
    loseResponses: [2], // usage request 2 reaches Stripe, but the response is lost: the app must retry safely
    failRequests: [4], //  usage request 4 never reaches Stripe (HTTP 503): the app must retry it
  });
  const app = createUsageReporter({ fetch: recorder.fetch, apiKey: 'sk_test_not_a_real_key', now });

  // Like a request handler: a usage report that fails is logged and the request is served anyway. That is how
  // usage gets lost without anyone noticing, and what the billing assertions are for.
  const errors = [];
  const report = (usage) => app.recordRequest(usage).catch((err) => { errors.push(`${usage.customerId} ${usage.requestId}: ${err.message}`); });

  await report({ customerId: 'cus_demo_a', requestId: 'r1', units: 1 }); // request 1
  await report({ customerId: 'cus_demo_a', requestId: 'r2', units: 2 }); // requests 2 (lost) and 3 (the retry: Stripe answers 400, it already has it)
  await report({ customerId: 'cus_demo_a', requestId: 'r3', units: 3 }); // requests 4 (503) and 5 (retry)
  await report({ customerId: 'cus_demo_b', requestId: 'r1', units: 5 }); // request 6: same request ID, other customer
  return { requests: recorder.requests, recorded: recorder.recorded, errors };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const r = await record();
  console.log(`Recorded ${r.recorded} of ${r.requests} usage requests to ${RECORDING}`);
  for (const e of r.errors) console.log(`  usage report failed (logged, request served): ${e}`);
}
