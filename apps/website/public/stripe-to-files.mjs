// stripe-to-files.mjs: writes provider-usage.csv and invoices.json from what Stripe's API returned. It reads files only.
//   node stripe-to-files.mjs <invoices.json> <meter summaries folder> <metered price ID> [flat price ID]
// The folder holds one file per customer, named after the customer (cus_123.json): the meter's event summaries for the period.
// With no price ID it lists the prices on the invoices' lines and writes nothing. The two files are written into the
// folder it is run in. Described on kirbege.com, at docs/reconcile/#files-from-stripe
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const [invoicesFile, summariesFolder, usagePrice, basePrice] = process.argv.slice(2);
const USAGE = 'node stripe-to-files.mjs <invoices.json> <meter summaries folder> <metered price ID> [flat price ID]';
if (!summariesFolder) { console.error(USAGE); process.exit(2); }

// A saved answer is one list, or an array of lists when it came in pages.
const items = (file) => {
  const pages = [JSON.parse(readFileSync(file, 'utf8'))].flat();
  if (pages.at(-1)?.has_more) throw new Error(`${file}: Stripe had more pages (has_more): save every page, as an array of them`);
  return pages.flatMap((page) => page.data ?? [page]);
};
const iso = (seconds) => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
const id = (value) => (typeof value === 'string' ? value : value?.id);
const sum = (entries) => (entries ?? []).reduce((total, entry) => total + (entry.amount ?? 0), 0);
const priceOf = (line) => id(line.pricing?.price_details?.price ?? line.price);

// No price named: the prices on these invoices' lines, to pick the metered one from. Nothing is written.
if (!usagePrice) {
  const seen = new Map();
  for (const invoice of items(invoicesFile)) for (const line of invoice.lines?.data ?? []) {
    const entry = seen.get(priceOf(line)) ?? { lines: 0, description: line.description ?? '' };
    seen.set(priceOf(line), { ...entry, lines: entry.lines + 1 });
  }
  console.log(`Nothing written yet: this first run only lists the prices on the lines of ${invoicesFile}. Run again with the metered one (and the plan's flat one, when it has one):`);
  for (const [price, { lines, description }] of seen) console.log(`  ${price ?? '(a line with no price)'}  ${lines} ${lines === 1 ? 'line' : 'lines'}, such as "${description}"`);
  console.log(`  ${USAGE}`);
  process.exit(0);
}

// What Stripe counted: every summary in a customer's file, added up.
const counted = readdirSync(summariesFolder).filter((file) => file.endsWith('.json')).sort().map((file) => {
  const total = items(join(summariesFolder, file)).reduce((all, summary) => all + Number(summary.aggregated_value), 0);
  if (!Number.isSafeInteger(total)) throw new Error(`${file}: the values are not whole numbers a script adds up exactly: add them up by hand`);
  return `${basename(file, '.json')},${total}`;
});
writeFileSync('provider-usage.csv', `customer,quantity\n${counted.join('\n')}\n`);

const invoices = items(invoicesFile).filter((invoice) => invoice.status !== 'void').map((invoice) => {
  if (invoice.lines.has_more) throw new Error(`${invoice.id}: the list holds only its first lines (lines.has_more): save GET /v1/invoices/${invoice.id}/lines too`);
  const lines = invoice.lines.data.map((line) => {
    const price = priceOf(line);
    const proration = line.parent?.subscription_item_details?.proration ?? line.parent?.invoice_item_details?.proration ?? line.proration ?? false;
    const kind = price === usagePrice ? 'usage' : price === basePrice && !proration ? 'base_fee' : 'other';
    const quantity = line.quantity_decimal ?? line.quantity;
    return {
      id: line.id, kind, ...(line.description ? { description: `${proration ? 'proration: ' : ''}${line.description}` } : {}), ...(kind !== 'other' && quantity != null ? { quantity: String(quantity) } : {}),
      amountMinor: line.amount, ...(line.period ? { period: { start: iso(line.period.start), end: iso(line.period.end) } } : {}), ...(price ? { priceRef: price } : {}),
    };
  });
  // Stripe states discounts, credit and tax on the invoice, not among its lines: a line for each, so that the lines add up.
  const discounts = sum(invoice.total_discount_amounts);
  const credit = sum((invoice.total_pretax_credit_amounts ?? []).filter((entry) => entry.type !== 'discount'));
  const tax = sum((invoice.total_taxes ?? []).filter((entry) => entry.tax_behavior !== 'inclusive'));
  if (discounts) lines.push({ id: 'total_discount_amounts', kind: 'discount', description: 'invoice discounts', amountMinor: -discounts });
  if (credit) lines.push({ id: 'total_pretax_credit_amounts', kind: 'credit', description: 'pretax credits', amountMinor: -credit });
  if (tax) lines.push({ id: 'total_taxes', kind: 'tax', description: 'tax', amountMinor: tax });
  if (lines.reduce((total, line) => total + line.amountMinor, 0) !== invoice.total) console.error(`${invoice.id}: its lines do not add up to its total: check it by hand`);
  const subscriptions = [...new Set(invoice.lines.data.map((line) => line.parent?.subscription_item_details?.subscription).filter(Boolean))].sort();
  return {
    id: invoice.id, customer: id(invoice.customer), period: { start: iso(invoice.period_start), end: iso(invoice.period_end) }, currency: invoice.currency,
    ...(invoice.status ? { status: invoice.status } : {}), ...(subscriptions.length ? { subscription: subscriptions.join('+') } : {}), lines, totalMinor: invoice.total,
    // No creditNotesMinor: Stripe's credit note amounts do not show a refund made without one, or credit on the balance.
  };
});
writeFileSync('invoices.json', `${JSON.stringify(invoices, null, 2)}\n`);
console.log(`provider-usage.csv: ${counted.length} customers. invoices.json: ${invoices.length} invoices.`);
