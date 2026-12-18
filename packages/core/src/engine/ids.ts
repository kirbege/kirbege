/** Stable IDs for findings and their groups, and the order findings are reported in. */
import type { DiscrepancyCategory, Period } from '../assurance.js';

/** FNV-1a 64-bit: stable IDs without Node's crypto, so this module also runs in the browser. */
export function hash64(text: string): string {
  let h = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text)) {
    h ^= BigInt(byte);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, '0');
}

/** One group per cause and period: a cause found in several dimension values (models, tiers) is one group. */
export function groupId(cause: string, period: Period): string {
  return `grp_${hash64([cause, period.start, period.end].join('\u0000'))}`;
}

export function discrepancyId(category: DiscrepancyCategory, customer: string, period: Period, key: string): string {
  return `disc_${hash64([category, customer, period.start, period.end, key].join('\u0000'))}`;
}

/** Report order within a customer. */
export const CATEGORY_ORDER: DiscrepancyCategory[] = [
  'missing_usage', 'delayed_usage', 'quantity_mismatch', 'customer_attribution', 'duplicate_usage',
  'identifier_mismatch', 'unmapped_customer', 'unpriced_usage', 'not_in_ledger', 'non_billable_usage', 'unexplained_difference', 'missing_invoice', 'duplicate_invoice', 'invoice_quantity', 'unbilled_overage', 'pricing', 'unexpected_charge',
];
