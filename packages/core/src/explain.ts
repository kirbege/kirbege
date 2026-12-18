/**
 * A finding in plain words, built by Kirbege rather than by a language model: what happened, how sure Kirbege is,
 * the money as Kirbege priced it, the evidence, and what to do. Used by the read-only MCP server (and anything
 * else that hands findings to a model), so a model narrates these sentences and never computes an amount or raises a
 * finding's confidence.
 */
import type { Confidence, Discrepancy } from './assurance.js';
import { formatMinor } from './migration.js';
import { categoryLabel } from './recovery.js';
import { EVIDENCE_LABELS } from './labels.js';

/** What the explanation needs: a report's Discrepancy and the hub's API finding both map onto it. */
export interface ExplainInput {
  id: string;
  title: string;
  category: string;
  confidence: Confidence;
  customer: string;
  customerName?: string | null;
  period: { start: string; end: string };
  /** Signed, in minor units: positive is revenue not billed, negative is billed too much. Null: not priced. */
  amountMinor: number | null;
  currency: string;
  minorUnitDigits: number;
  evidence: { kind: string; ref: string; detail: string }[];
  recovery?: { text: string; deadline?: string | null } | null;
  /** The workflow status (new, acknowledged, recovered, accepted_risk, ...), or the stored status. */
  status?: string;
}

export interface FindingExplanation {
  id: string;
  /** One sentence: what happened, to whom, in which period. */
  summary: string;
  /** How sure Kirbege is, and why. */
  certainty: string;
  /** The amount as Kirbege priced it, and whether it counts as a confirmed loss. */
  money: string;
  evidence: string[];
  /** What to do, with the deadline when there is one. */
  next: string;
  /** Rules for whoever retells this. */
  caveats: string[];
  /** All of the above as one text. */
  text: string;
}

const CERTAINTY: Record<Confidence, string> = {
  confirmed: 'Confirmed: your own data proves this difference.',
  potential: "Potential: this rests on Kirbege's model of the provider's rules, on a match, or on your records being complete (the evidence says which), so it is not a confirmed loss until checked.",
  investigate: 'Investigate: Kirbege cannot explain this difference, so it is not counted as money lost or owed.',
};

/** The same, where what stands behind the finding holds and something a confirmed loss needs was not shown (proof.ts). */
const NOT_ALL_KNOWN = 'Potential: the records disagree, but not everything a confirmed loss needs is known (the evidence says what is not), so it is not counted as one.';

const STATUS_WORDS: Record<string, string> = {
  acknowledged: 'Someone has acknowledged it.', investigating: 'It is being investigated.', correction_prepared: 'A correction is prepared.',
  recovered: 'It is marked recovered.', accepted_risk: 'It is marked as accepted risk (written off).', false_positive: 'It is marked as a false positive.',
  resolved: 'It is marked resolved.', ignored: 'It is marked as ignored.',
};

export const EXPLANATION_CAVEATS = [
  'Amounts and confidence come from Kirbege. Do not recompute them, round them differently, or present a potential or investigate finding as a confirmed loss.',
  'Kirbege only reads billing data. It has not sent, cancelled, refunded or invoiced anything; any recovery step needs a person to carry it out.',
];

export function explainFinding(f: ExplainInput): FindingExplanation {
  const who = f.customerName ? `${f.customerName} (${f.customer})` : f.customer;
  const day = (iso: string) => iso.slice(0, 10);
  const summary = `${categoryLabel(f.category)} for ${who}, billing period ${day(f.period.start)} to ${day(f.period.end)}: ${f.title}.`;
  const cur = f.currency.toUpperCase();
  let money: string;
  if (f.amountMinor === null) money = 'Not priced: Kirbege could not put an amount on it.';
  else if (f.amountMinor === 0) money = 'No money on its own: the units fall within an allowance or minimum charge, or are worth less than the smallest unit of the currency (the total for the cause then counts them).';
  else {
    const amount = `${formatMinor(Math.abs(f.amountMinor), f.minorUnitDigits)} ${cur}`;
    const what = f.amountMinor > 0 ? `${amount} of revenue not billed` : `${amount} billed too much (owed back to the customer)`;
    money = f.confidence === 'confirmed' ? `${what[0]!.toUpperCase()}${what.slice(1)}.`
      : f.confidence === 'potential' ? `Possibly ${what}; not counted as a confirmed loss.`
        : `Sized at ${what}, but not counted as money lost or owed until explained.`;
  }
  const evidence = f.evidence.map((e) => `${EVIDENCE_LABELS[e.kind] ?? e.kind} (${e.ref}): ${e.detail}`);
  const next = f.recovery?.text
    ? `${f.recovery.text}${f.recovery.deadline ? ` Deadline: ${f.recovery.deadline}.` : ''}`
    : 'Kirbege gives no recovery step for this finding.';
  const status = f.status && STATUS_WORDS[f.status] ? ` ${STATUS_WORDS[f.status]}` : '';
  const certainty = `${f.confidence === 'potential' && f.evidence.some((e) => e.kind === 'not_known') ? NOT_ALL_KNOWN : CERTAINTY[f.confidence]}${status}`;
  const text = [summary, certainty, money, evidence.length ? `Evidence:\n${evidence.map((e) => `- ${e}`).join('\n')}` : 'No evidence recorded.', `Next: ${next}`].join('\n');
  return { id: f.id, summary, certainty, money, evidence, next, caveats: [...EXPLANATION_CAVEATS], text };
}

/** A report's finding as the explanation's input (the report states its currency's minor-unit digits once). */
export function explainInputOf(d: Discrepancy, minorUnitDigits: number): ExplainInput {
  return {
    id: d.id, title: d.title, category: d.category, confidence: d.confidence, customer: d.customer, customerName: d.customerName ?? null, period: d.period,
    amountMinor: d.impact.amountMinor, currency: d.impact.currency, minorUnitDigits, evidence: d.evidence,
    recovery: d.recovery ? { text: d.recovery.text, deadline: d.recovery.deadline ?? null } : null, status: d.status,
  };
}
