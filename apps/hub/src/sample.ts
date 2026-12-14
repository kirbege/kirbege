/**
 * Sample data for a new project: the repository's revenue-assurance example (examples/revenue-assurance), so a
 * new sign-up sees causes, recovery advice and alerts before connecting anything. Generated from those files;
 * marked as sample in the hub and removable in one click.
 */
import {
  aggregateLedger, closeWindow, coverageOf, parseInvoices, parseLedger, parseRecording, parseTestFileText, reconcileRevenue, resolveMeter, resolvePlan, submittedFromRecording,
  type AssuranceReport,
} from '@kirbege/core';

const LEDGER = "id,customer,quantity,timestamp,billable\nevt_1,cus_acme,600,2026-01-15T12:00:00Z,true\nevt_2,cus_acme,700,2026-01-15T12:00:00Z,true\nevt_3,cus_acme,500,2026-01-15T12:00:00Z,true\nevt_4,cus_acme,200,2026-01-15T12:00:00Z,false\nevt_5,cus_bolt,400,2026-01-15T12:00:00Z,true\nevt_6,cus_bolt,900,2026-01-15T12:00:00Z,true\nevt_7,cus_cove,2000,2026-01-15T12:00:00Z,true\n";
const RECORDING = "{\"provider\": \"stripe\", \"sentAt\": \"2026-01-15T12:00:01Z\", \"body\": {\"event_name\": \"api_requests\", \"identifier\": \"evt_1\", \"timestamp\": \"1768478400\", \"payload\": {\"stripe_customer_id\": \"cus_acme\", \"value\": \"600\"}}}\n{\"provider\": \"stripe\", \"sentAt\": \"2026-01-15T12:00:02Z\", \"body\": {\"event_name\": \"api_requests\", \"identifier\": \"evt_2\", \"timestamp\": \"1768478400\", \"payload\": {\"stripe_customer_id\": \"cus_acme\", \"value\": \"700\"}}}\n{\"provider\": \"stripe\", \"sentAt\": \"2026-01-15T12:00:03Z\", \"body\": {\"event_name\": \"api_requests\", \"identifier\": \"evt_2\", \"timestamp\": \"1768478400\", \"payload\": {\"stripe_customer_id\": \"cus_acme\", \"value\": \"700\"}}}\n{\"provider\": \"stripe\", \"sentAt\": \"2026-01-15T12:00:04Z\", \"body\": {\"event_name\": \"api_requests\", \"identifier\": \"evt_5\", \"timestamp\": \"1768478400\", \"payload\": {\"stripe_customer_id\": \"cus_bolt\", \"value\": \"400\"}}}\n{\"provider\": \"stripe\", \"sentAt\": \"2026-01-15T12:00:05Z\", \"body\": {\"event_name\": \"api_requests\", \"identifier\": \"evt_6\", \"timestamp\": \"1768478400\", \"payload\": {\"stripe_customer_id\": \"cus_bolt\", \"value\": \"900\"}}}\n{\"provider\": \"stripe\", \"sentAt\": \"2026-01-15T12:00:06Z\", \"body\": {\"event_name\": \"api_requests\", \"identifier\": \"retry-9f2c\", \"timestamp\": \"1768478400\", \"payload\": {\"stripe_customer_id\": \"cus_bolt\", \"value\": \"900\"}}}\n{\"provider\": \"stripe\", \"sentAt\": \"2026-02-25T00:00:00Z\", \"body\": {\"event_name\": \"api_requests\", \"identifier\": \"evt_7\", \"timestamp\": \"1768478400\", \"payload\": {\"stripe_customer_id\": \"cus_cove\", \"value\": \"2000\"}}}\n";
const PROVIDER = "customer,quantity\ncus_acme,1300\ncus_bolt,2200\ncus_cove,0\n";
const INVOICES = "[\n  {\n    \"id\": \"in_cus_acme\",\n    \"customer\": \"cus_acme\",\n    \"period\": {\n      \"start\": \"2026-01-01T00:00:00Z\",\n      \"end\": \"2026-02-01T00:00:00Z\"\n    },\n    \"currency\": \"usd\",\n    \"status\": \"paid\",\n    \"lines\": [\n      {\n        \"id\": \"il_base\",\n        \"kind\": \"base_fee\",\n        \"description\": \"Growth plan\",\n        \"amountMinor\": 4900\n      },\n      {\n        \"id\": \"il_usage\",\n        \"kind\": \"usage\",\n        \"description\": \"API requests\",\n        \"quantity\": \"1300\",\n        \"amountMinor\": 6000\n      }\n    ],\n    \"totalMinor\": 10900\n  },\n  {\n    \"id\": \"in_cus_bolt\",\n    \"customer\": \"cus_bolt\",\n    \"period\": {\n      \"start\": \"2026-01-01T00:00:00Z\",\n      \"end\": \"2026-02-01T00:00:00Z\"\n    },\n    \"currency\": \"usd\",\n    \"status\": \"paid\",\n    \"lines\": [\n      {\n        \"id\": \"il_base\",\n        \"kind\": \"base_fee\",\n        \"description\": \"Growth plan\",\n        \"amountMinor\": 4900\n      },\n      {\n        \"id\": \"il_usage\",\n        \"kind\": \"usage\",\n        \"description\": \"API requests\",\n        \"quantity\": \"2200\",\n        \"amountMinor\": 36000\n      }\n    ],\n    \"totalMinor\": 40900\n  },\n  {\n    \"id\": \"in_cus_cove\",\n    \"customer\": \"cus_cove\",\n    \"period\": {\n      \"start\": \"2026-01-01T00:00:00Z\",\n      \"end\": \"2026-02-01T00:00:00Z\"\n    },\n    \"currency\": \"usd\",\n    \"status\": \"paid\",\n    \"lines\": [\n      {\n        \"id\": \"il_base\",\n        \"kind\": \"base_fee\",\n        \"description\": \"Growth plan\",\n        \"amountMinor\": 4900\n      },\n      {\n        \"id\": \"il_usage\",\n        \"kind\": \"usage\",\n        \"description\": \"API requests\",\n        \"quantity\": \"0\",\n        \"amountMinor\": 0\n      }\n    ],\n    \"totalMinor\": 4900\n  }\n]\n";
const CONFIG = "# The same example, run with no flags: `kirbege assure -c kirbege.yml` (or just `kirbege assure` from this\n# folder). Everything a scheduled job needs is here; flags on the command line still override it.\nversion: 1\nmeter: { eventName: api_requests, profile: stripe, unit: API requests }\nplans:\n  growth:\n    currency: usd\n    baseFee: \"49\"\n    includedUnits: 1000\n    usage:\n      type: graduated\n      tiers:\n        - { upTo: 10000, unitPrice: \"0.20\" }\n        - { upTo: inf, unitPrice: \"0.10\" }";

export function sampleReport(now: Date): AssuranceReport {
  const file = parseTestFileText(CONFIG, 'sample');
  const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
  const meter = resolveMeter(file);
  const submitted = submittedFromRecording(file, parseRecording(RECORDING, 'sample'), period, 'sample recording.jsonl');
  const rules = { provider: 'stripe', verified: true, maxEventAgeDays: meter.maxEventAgeDays, cancelWindowHours: meter.cancelWindowHours, lateArrivalGraceSeconds: meter.lateArrivalGraceSeconds };
  const report = reconcileRevenue({
    period, plan: { name: 'growth', model: resolvePlan(file, 'growth') }, aggregation: 'sum',
    usage: parseLedger(LEDGER, 'sample ledger.csv'), usageSource: 'sample data',
    submitted, submittedSource: 'sample recording.jsonl',
    providerTotals: aggregateLedger(parseLedger(PROVIDER, 'sample'), 'sum'), providerSource: 'sample provider-usage.csv',
    invoices: parseInvoices(INVOICES, 'sample invoices.json'), invoicesSource: 'sample invoices.json',
    detectedAt: now.toISOString(),
    rules,
    unit: 'API requests',
    customerNames: { cus_acme: 'Acme Robotics', cus_bolt: 'Bolt Analytics', cus_cove: 'Cove Health' },
  });
  // As the CLI does: when the invoice closes and how fast events arrived, so the sample shows the timeline too.
  report.close = closeWindow(report, { rules, submitted, now });
  report.coverage = coverageOf(report);
  return report;
}
