/** Starter file written by `kirbege init`. Every scenario here must pass (enforced by tests). */
export const STARTER_TEMPLATE = `# Kirbege billing scenarios — https://github.com/Kirbege/kirbege
# Run with: npx kirbege run billing-tests.yml
#
# Amounts are in major currency units (dollars). Quote decimals ("0.001") to keep them exact.
# Timestamps must be ISO-8601 with a timezone. Billing periods are [start, end): end is exclusive.

version: 1

# How events are counted. Defaults mirror Stripe Billing Meters' documented behavior:
# 24h identifier dedupe window, 35-day max event age, 5-minute max future skew.
meter:
  eventName: api_call
  aggregation: sum          # sum | count | last
  # dedupeWindowHours: 24   # null = dedupe forever (e.g. your own ledger)
  # lateArrivalGraceSeconds: 3600  # Stripe: invoices close 1h after the period ends (up to 72h)

plans:
  # $29/month, 10k calls included, then graduated overage pricing.
  pro:
    currency: usd
    baseFee: "29"
    includedUnits: 10000
    usage:
      type: graduated
      tiers:
        - { upTo: 90000, unitPrice: "0.001" }
        - { upTo: inf, unitPrice: "0.0008" }

  # One cent per call, nothing else.
  simple:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.01" }

  # Billing stops at 1,000 calls.
  capped:
    currency: usd
    maxBillableUnits: 1000
    usage: { type: per_unit, unitPrice: "0.01" }

  # Always bill at least $10.
  minimum:
    currency: usd
    minimumCharge: "10"
    usage: { type: per_unit, unitPrice: "0.01" }

  # Volume pricing: the tier reached prices ALL units.
  volume:
    currency: usd
    usage:
      type: volume
      tiers:
        - { upTo: 1000, unitPrice: "0.10" }
        - { upTo: inf, unitPrice: "0.05" }

scenarios:
  - name: normal usage within free allowance
    plan: pro
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: cus_a }
    events:
      - { id: evt_1, quantity: 3000, timestamp: "2026-01-05T10:00:00Z" }
      - { id: evt_2, quantity: 2000, timestamp: "2026-01-20T10:00:00Z" }
    expect: { usage: 5000, billableUnits: 0, total: "29.00" }

  - name: customer exceeds free allowance
    description: 25,000 calls - 10,000 included = 15,000 billable at $0.001.
    plan: pro
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: cus_a }
    events:
      - { id: evt_1, quantity: 25000, timestamp: "2026-01-05T10:00:00Z" }
    expect: { billableUnits: 15000, total: "44.00" }

  - name: usage crosses a graduated tier boundary
    description: 100,000 billable = 90,000 x $0.001 + 10,000 x $0.0008, plus base fee.
    plan: pro
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: cus_a }
    events:
      - { id: evt_1, quantity: 110000, timestamp: "2026-01-05T10:00:00Z" }
    expect: { total: "127.00" }

  - name: duplicate event submission is billed once
    plan: simple
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: cus_a }
    events:
      - { id: evt_1, quantity: 100, timestamp: "2026-01-05T10:00:00Z" }
      - { id: evt_1, quantity: 100, timestamp: "2026-01-05T10:00:00Z", receivedAt: "2026-01-05T10:00:02Z" }
    expect: { usage: 100, total: "1.00", events: { counted: 1, duplicate: 1 } }

  - name: retried request with the same idempotency key is billed once
    plan: simple
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: cus_a }
    events:
      - { id: evt_1, idempotencyKey: req_123, quantity: 100, timestamp: "2026-01-05T10:00:00Z" }
      - { id: evt_1_retry, idempotencyKey: req_123, quantity: 100, timestamp: "2026-01-05T10:00:00Z", receivedAt: "2026-01-05T10:00:30Z" }
    expect: { usage: 100, events: { duplicate: 1 } }

  - name: "PITFALL: retry without a stable identifier is double-billed"
    description: Each attempt generated a fresh event ID, so the platform cannot tell they are the same request.
    plan: simple
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: cus_a }
    events:
      - { id: evt_attempt_1, quantity: 100, timestamp: "2026-01-05T10:00:00Z" }
      - { id: evt_attempt_2, quantity: 100, timestamp: "2026-01-05T10:00:00Z", receivedAt: "2026-01-05T10:00:30Z" }
    expect: { usage: 200, total: "2.00" }

  - name: "PITFALL: retry after the 24h dedupe window is double-billed"
    description: A queue replayed the event 25 hours later. The identifier matches, but the dedupe window has expired.
    plan: simple
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: cus_a }
    events:
      - { id: evt_1, quantity: 100, timestamp: "2026-01-05T10:00:00Z" }
      - { id: evt_1, quantity: 100, timestamp: "2026-01-05T10:00:00Z", receivedAt: "2026-01-06T11:00:00Z" }
    expect: { usage: 200, events: { counted: 2, duplicate: 0 } }

  - name: late-arriving event misses the invoice
    description: Usage at 23:59 on the last day, delivered 2 hours after the period ended, past Stripe's 1-hour grace, so the invoice has closed.
    plan: simple
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: cus_a }
    events:
      - { id: evt_1, quantity: 100, timestamp: "2026-01-15T10:00:00Z" }
      - { id: evt_2, quantity: 50, timestamp: "2026-01-31T23:59:00Z", receivedAt: "2026-02-01T02:00:00Z" }
    expect: { usage: 100, events: { late: 1 } }

  - name: billing period transition (end is exclusive)
    plan: simple
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: cus_a }
    events:
      - { id: evt_first_second, quantity: 1, timestamp: "2026-01-01T00:00:00Z" }
      - { id: evt_last_second, quantity: 10, timestamp: "2026-01-31T23:59:59Z" }
      - { id: evt_next_period, quantity: 100, timestamp: "2026-02-01T00:00:00Z" }
    expect: { usage: 11, events: { counted: 2, outside_period: 1 } }

  - name: invalid quantities are rejected, negative ones are subtracted
    description: Stripe subtracts a negative value (verified in test mode). 10 - 5 = 5; "ten" is rejected.
    plan: simple
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: cus_a }
    events:
      - { id: evt_ok, quantity: 10, timestamp: "2026-01-05T10:00:00Z" }
      - { id: evt_text, quantity: "ten", timestamp: "2026-01-05T10:00:00Z" }
      - { id: evt_negative, quantity: -5, timestamp: "2026-01-05T10:00:00Z" }
    expect: { usage: 5, events: { counted: 2, rejected: 1 } }

  - name: customer reaches usage limit
    plan: capped
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: cus_a }
    events:
      - { id: evt_1, quantity: 1500, timestamp: "2026-01-05T10:00:00Z" }
    expect: { usage: 1500, billableUnits: 1000, total: "10.00" }

  - name: credit is applied to the invoice
    plan: simple
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: cus_a }
    credits: { cus_a: "2" }
    events:
      - { id: evt_1, quantity: 500, timestamp: "2026-01-05T10:00:00Z" }
    expect: { total: "3.00" }

  - name: minimum charge applies to low usage
    plan: minimum
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: cus_a }
    events:
      - { id: evt_1, quantity: 100, timestamp: "2026-01-05T10:00:00Z" }
    expect: { total: "10.00" }

  - name: customers are billed independently
    plan: simple
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    events:
      - { id: evt_a1, customer: cus_a, quantity: 100, timestamp: "2026-01-05T10:00:00Z" }
      - { id: evt_b1, customer: cus_b, quantity: 300, timestamp: "2026-01-05T10:00:00Z" }
    expect:
      customers:
        cus_a: { usage: 100, total: "1.00" }
        cus_b: { usage: 300, total: "3.00" }
        cus_idle: { usage: 0, total: "0.00" }

  - name: volume pricing cliff - more usage, smaller invoice
    description: 1,001 units all priced at $0.05 costs less than 1,000 units at $0.10.
    plan: volume
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    events:
      - { id: evt_a, customer: cus_a, quantity: 1000, timestamp: "2026-01-05T10:00:00Z" }
      - { id: evt_b, customer: cus_b, quantity: 1001, timestamp: "2026-01-05T10:00:00Z" }
    expect:
      customers:
        cus_a: { total: "100.00" }
        cus_b: { total: "50.05" }

  - name: identical timestamps with "last" aggregation
    description: Two seat-count snapshots share a timestamp; the later arrival wins.
    plan: simple
    meter: { eventName: seats, aggregation: last }
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: cus_a }
    events:
      - { id: snap_1, quantity: 5, timestamp: "2026-01-31T00:00:00Z", receivedAt: "2026-01-31T00:00:01Z" }
      - { id: snap_2, quantity: 7, timestamp: "2026-01-31T00:00:00Z", receivedAt: "2026-01-31T00:00:02Z" }
    expect: { usage: 7 }
`;
