/** Times as ISO-8601 text in UTC, as reports and messages write them. One copy, so they all read the same. */

/** To the second: "2026-01-31T12:00:05Z". Milliseconds are dropped. */
export const isoSeconds = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** Exact: milliseconds are written only when there are any ("…05Z", "…05.250Z"). */
export const isoTime = (ms: number): string => new Date(ms).toISOString().replace(/\.000Z$/, 'Z');

/** A Unix time in seconds (Stripe's timestamps) as ISO-8601. */
export const isoFromUnix = (seconds: number): string => isoTime(seconds * 1000);

/**
 * How far an invoice can reach beyond the period of a run, in days: one billed by the year, and a month to spare. A
 * reader lists the invoices that began this long before the period, or were made this long after it: one it does not
 * list reads as no invoice, and the usage it bills as not billed.
 */
export const LONGEST_BILLING_PERIOD_DAYS = 400;
