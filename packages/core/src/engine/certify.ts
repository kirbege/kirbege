/**
 * The one step that makes findings confirmed: each one's proof and what is known of its customer go to proof.ts, and
 * what it answers is final. The layers before this cannot say "confirmed": their drafts' type has no such value.
 */
import { decide, missingEvidence } from '../proof.js';
import type { Confidence, Evidence } from '../assurance.js';
import type { Fact } from '../proof.js';
import type { Draft } from './context.js';
import type { FactsOf } from './facts.js';

/** A finding whose confidence is decided. */
export type Certified = Omit<Draft, 'confidence' | 'proof' | 'shows'> & { confidence: Confidence; notKnown?: Fact[] };

/** A report holds at most 50 pieces of evidence for a finding; what is not known, a credit note and charges made by hand are added after these. */
const MOST = 34;

/** The first and the last of a long list (an invoice with a line for each of 60 projects), and how many were left out. */
function shortened(evidence: Evidence[]): Evidence[] {
  if (evidence.length <= MOST) return evidence;
  const [first, last] = [evidence.slice(0, 25), evidence.slice(25 - MOST + 1)];
  const left = evidence.length - first.length - last.length;
  return [...first, { kind: 'unknown', ref: 'evidence', detail: `and ${left} more like these, left out here` }, ...last];
}

export function certify(drafts: Draft[], factsOf: FactsOf): Certified[] {
  return drafts.map(({ proof, shows, confidence, ...draft }) => {
    const d = { ...draft, evidence: shortened(draft.evidence) };
    if (confidence === 'investigate') return { ...d, confidence };
    if (proof === undefined) return { ...d, confidence };
    const facts = factsOf({ ...d, proof });
    for (const fact of shows ?? []) facts[fact] = null;
    const decided = decide(proof, facts);
    const { missing } = decided;
    return { ...d, confidence: decided.confidence, ...(missing.length ? { notKnown: missing.map((m) => m.fact) } : {}), evidence: [...d.evidence, ...missingEvidence(missing)] };
  });
}
