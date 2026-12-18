/**
 * Writes the query that reads what a billing provider counted, per customer, from the provider's own export in
 * your warehouse: the Stripe Data Pipeline, Metronome's data export, Orb's data export. The result is the
 * customer,quantity file `assure --provider-usage` takes, so the provider's side is summed where it already lives
 * and no API is called.
 *
 * Every table and column name here is taken from the provider's documentation on the date in `checked`. None of
 * these queries has been run against a provider's export in a warehouse, and each says so in its first lines.
 * Where the documentation does not say something (Orb's table names, the type of Metronome's properties column),
 * the query asks for it or the notes say what to check. Nothing is run: this prints a query for you to read.
 */
import { ConfigError } from './config.js';
import { sqlString, tableRef, type SqlDialect } from './ledger-sql.js';

export const EXPORT_PROVIDERS = ['stripe', 'metronome', 'orb'] as const;
export type ExportProvider = (typeof EXPORT_PROVIDERS)[number];
/** The databases these exports are delivered to that Kirbege writes SQL for. */
export const EXPORT_DIALECTS = ['bigquery', 'snowflake', 'postgres'] as const;

export interface ProviderExportSqlOptions {
  provider: ExportProvider;
  dialect: SqlDialect;
  period: { start: string; end: string };
  /** Stripe: the meter's ID (mtr_...). Metronome: the event type. Orb: the billable metric's ID. */
  meter: string;
  /** The schema or dataset that holds the export. Stripe's default is its own (STRIPE, or stripe on BigQuery). */
  schema?: string;
  /** Metronome: the property that holds the quantity. Without it, events are counted. */
  property?: string;
  /** Orb: its invoice line item table, as your warehouse names it (Orb's documentation does not give the name). */
  table?: string;
  /** Orb: its customer table, to give your own customer IDs (external_customer_id) instead of Orb's. */
  customerTable?: string;
  /** The meter's aggregation, when known: these queries add up, so only sum and count fit. */
  aggregation?: string;
}

export interface ProviderExportSql {
  sql: string;
  select: string;
  /** What the quantity is, in a few words: "counted by the meter", "on invoice lines". */
  measures: string;
  ref: string;
  /** The day the documentation was read. */
  checked: string;
  notes: string[];
}

const CHECKED = '2026-12-10';
const DECIMAL: Record<string, string> = { postgres: 'numeric', bigquery: 'bignumeric', snowflake: 'number(38, 12)' };

// The exports hold UTC times, and their documentation compares them with plain timestamp literals (Stripe's own
// example does), so the bounds are written that way: no zone, read as UTC.
const utc = (d: SqlDialect, iso: string) => `timestamp ${sqlString(d, new Date(iso).toISOString().replace('T', ' ').replace(/(\.000)?Z$/, ''))}`;

/** One property of a JSON column as a decimal, whether the column is stored as JSON or as text. */
function jsonNumber(d: SqlDialect, col: string, key: string): string {
  if (!/^[A-Za-z0-9_.\- ]+$/.test(key)) throw new ConfigError(`--property "${key}" has characters this query cannot quote safely: use the property's name as it is sent (letters, digits, _ . - and spaces)`);
  const text = d === 'bigquery' ? `json_value(${col}, '$."${key}"')`
    : d === 'snowflake' ? `json_extract_path_text(to_varchar(${col}), '"${key}"')`
    : `cast(${col} as jsonb) ->> ${sqlString(d, key)}`;
  return `cast(${text} as ${DECIMAL[d]})`;
}

export function providerExportSql(o: ProviderExportSqlOptions): ProviderExportSql {
  const d = o.dialect;
  if (!(EXPORT_PROVIDERS as readonly string[]).includes(o.provider)) throw new ConfigError(`--provider must be one of ${EXPORT_PROVIDERS.join(', ')}: the providers whose warehouse export Kirbege writes a query for`);
  if (!(EXPORT_DIALECTS as readonly string[]).includes(d)) throw new ConfigError(`--dialect must be one of ${EXPORT_DIALECTS.join(', ')} for a provider's export`);
  if (!o.meter) throw new ConfigError('--meter is not set');
  if (o.aggregation && !['sum', 'count'].includes(o.aggregation)) throw new ConfigError(`This query adds usage up, and the meter takes the ${o.aggregation} value: read the provider's usage through its API instead (--usage-from)`);
  const start = Date.parse(o.period.start), end = Date.parse(o.period.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new ConfigError('The period needs a start before its end');
  const schema = (fallback?: string) => {
    const s = o.schema ?? fallback;
    if (!s) throw new ConfigError(`--schema is not set: name the schema or dataset your ${o.provider === 'metronome' ? 'Metronome' : 'Orb'} export is delivered to`);
    return s;
  };
  const notes: string[] = ['The bounds are UTC. Run the query with the session time zone at UTC if the time columns carry a zone.'];
  let select: string, measures: string, ref: string;

  if (o.provider === 'stripe') {
    // Stripe keeps summaries per hour, so a period can only be cut on the hour.
    if (start % 3_600_000 !== 0 || end % 3_600_000 !== 0) throw new ConfigError('Stripe\'s export holds usage per hour (UTC): the period must start and end on the hour');
    const t = tableRef(d, `${schema(d === 'bigquery' ? 'stripe' : 'STRIPE')}.billing_meter_event_summaries`);
    select = [
      'select', '  s.customer_id as customer,', '  sum(s.aggregated_value) as quantity', `from ${t} as s`,
      `where s.meter_id = ${sqlString(d, o.meter)}`,
      // Hourly is the only window Stripe documents. Naming it keeps another window, should one appear, from being added on top.
      "  and lower(s.value_grouping_window) = 'hourly'",
      `  and s.start_time >= ${utc(d, o.period.start)}`, `  and s.end_time <= ${utc(d, o.period.end)}`,
      'group by s.customer_id',
    ].join('\n');
    measures = 'what the meter counted, from its hourly summaries';
    ref = 'https://docs.stripe.com/data/query-billing-data';
    notes.push(
      'Customers are Stripe customer IDs (cus_...): pass your customer map as usual (--customer-map).',
      'The Data Pipeline loads every few hours, and Stripe does not say how fresh the meter tables are: run this after the period has closed and a load has finished, or late usage is missing.',
      'A linked account shares these tables with the others: add "and s.merchant_id = \'acct_...\'" if the schema holds more than one account. The test-mode schema is STRIPE_TESTMODE (stripe_testmode on BigQuery).',
      'Usage Stripe refused is in billing_meter_invalid_events, not here.',
    );
  } else if (o.provider === 'metronome') {
    const t = tableRef(d, `${schema()}.events`);
    select = [
      'select', '  e.customer_id as customer,',
      `  ${o.property ? `sum(${jsonNumber(d, 'e.properties', o.property)})` : 'count(*)'} as quantity`,
      `from ${t} as e`, `where e.event_type = ${sqlString(d, o.meter)}`,
      `  and e.timestamp >= ${utc(d, o.period.start)}`, `  and e.timestamp < ${utc(d, o.period.end)}`,
      'group by e.customer_id',
    ].join('\n');
    measures = o.property ? `the ${o.property} of the events Metronome accepted` : 'the number of events Metronome accepted';
    ref = 'https://docs.metronome.com/guides/reporting-insights/data-export/database-reference';
    notes.push(
      'This adds up every event of the type. A billable metric that filters on properties counts fewer: add its filters as conditions.',
      'Customers are the customer IDs on the events, as they were sent (a Metronome ID or an ingest alias). The customer table\'s ingest_aliases column maps one to the other.',
      'Metronome documents the events table as free of duplicates. If your destination is object storage, rows are appended: keep the newest per transaction_id (by updated_at) first.',
      'A destination that also receives a sandbox holds both: add a condition on environment_type.',
      ...(o.property && d === 'postgres' ? ['On Redshift, read the property with json_extract_path_text(e.properties, \'<property>\') instead of the jsonb operator.'] : []),
    );
  } else {
    if (!o.table) throw new ConfigError('--table is not set: name the table your warehouse holds Orb\'s "Invoice Line Item Billing" export in (Orb\'s documentation does not give its name)');
    const join = o.customerTable ? `\n  join ${tableRef(d, o.customerTable)} as c on c.id = l.customer_id` : '';
    const customer = o.customerTable ? 'c.external_customer_id' : 'l.customer_id';
    select = [
      'select', `  ${customer} as customer,`, '  sum(l.quantity) as quantity', `from ${tableRef(d, o.table)} as l${join}`,
      `where l.billable_metric_id = ${sqlString(d, o.meter)}`,
      `  and l.timeframe_start < ${utc(d, o.period.end)}`, `  and l.timeframe_end > ${utc(d, o.period.start)}`,
      '  and l.voided_at is null',
      `group by ${customer}`,
      // A line across the period's edge holds usage from both sides of it. Without it, the customer's other lines would
      // read as everything Orb counted for them; with it, usage of another period would. So the customer gets no row.
      `having min(l.timeframe_start) >= ${utc(d, o.period.start)}`, `  and max(l.timeframe_end) <= ${utc(d, o.period.end)}`,
    ].join('\n');
    measures = 'the quantity on Orb\'s invoice lines';
    ref = 'https://docs.withorb.com/data-exports/resource-types';
    notes.push(
      'Orb\'s export has no usage table, so this is the quantity Orb put on invoice lines, not a count of events: usage Orb has counted and not yet invoiced is not in it. For the count itself, read Orb\'s API (--usage-from orb).',
      'A customer with a line that crosses the edge of the period is left out: how much of it belongs to the period is not known, and their other lines alone would read as the whole count. Kirbege then reports their usage as not compared. Run the query on the period they are billed for to compare them.',
      'Orb exports once a day: a line issued since the last run is missing.',
      o.customerTable ? 'Customers are your own IDs (external_customer_id). A customer without one comes out empty: Kirbege refuses the line.' : 'Customers are Orb\'s customer IDs: pass --customer-table to get your own IDs (external_customer_id), or map them (--customer-map).',
    );
  }

  const header = [
    `-- ${o.provider === 'stripe' ? 'Stripe' : o.provider === 'metronome' ? 'Metronome' : 'Orb'}: ${measures}, per customer, for ${o.period.start} to ${o.period.end} (UTC).`,
    `-- Table and column names are from the provider's documentation (${ref}, read ${CHECKED}).`,
    '-- Kirbege has not run this query against the provider\'s export: check it on a period you already know.',
  ];
  return { sql: `${header.join('\n')}\n${select};\n`, select, measures, ref, checked: CHECKED, notes };
}
