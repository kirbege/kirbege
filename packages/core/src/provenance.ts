/**
 * The provenance table: every provider rule Kirbege models, with the value the model uses, the evidence for it,
 * and when that evidence was last checked. Built from PROVIDER_MATRIX (the single source of truth) and written to
 * docs/provider-rules.yaml by `npm run provenance`; a test fails when the file and the matrix disagree.
 *
 * Nothing here is stronger than the matrix: a rule with no evidence says `verified: none`, a rule the model knowingly
 * departs from carries `model_gap`, and a value set per account says `verified: account`.
 */
import { stringify } from 'yaml';
import { BEHAVIOR_FIELD, BEHAVIOR_LABEL, BEHAVIORS, PROVIDER_MATRIX, type Basis, type Behavior } from './providers-matrix.js';
import type { ProviderId } from './provider-registry.js';
import { METER_PROFILES, type MeterConfig } from './meter.js';

/** The rule's stable name, after the provider: `stripe.future_skew`. */
export const RULE_NAME: Record<Behavior, string> = {
  dedupeKey: 'duplicate_key',
  identifierScope: 'identifier_scope',
  dedupeWindow: 'dedupe_window',
  maxAge: 'max_event_age',
  futureSkew: 'future_skew',
  batch: 'batch_atomic',
  negatives: 'negative_quantities',
  idLength: 'max_identifier_length',
  cancellation: 'cancel_window',
  invoiceClose: 'late_arrival_grace',
  lateEvents: 'late_events',
  reads: 'reads',
};

export type Verification = 'experiment' | 'provider-source' | 'provider-doc' | 'account' | 'none';

const VERIFICATION: Record<Basis, Verification> = {
  verified: 'experiment',
  source: 'provider-source',
  docs: 'provider-doc',
  account: 'account',
  unknown: 'none',
};

export const VERIFICATION_MEANING: Record<Verification, string> = {
  experiment: 'measured against the real provider (test mode, a sandbox, or a running instance); the run is recorded in `doc`',
  'provider-source': 'read in the provider\'s own server code at a pinned commit, not run',
  'provider-doc': 'taken from the provider\'s documentation, not measured',
  account: 'set per account: Kirbege cannot know it; configure it yourself',
  none: 'neither documented nor measured: the modelled value is an assumption',
};

/** Where an experiment ran, per provider. */
const ENVIRONMENT: Partial<Record<ProviderId, string>> = {
  stripe: 'Stripe test mode (sandbox)',
  metronome: 'Metronome sandbox',
  lago: 'Lago v1.57.0, self-hosted',
};

export type RuleSource =
  | { type: 'experiment'; environment: string; doc: string; on: string }
  | { type: 'provider-doc'; url: string }
  | { type: 'provider-source'; repo: string; commit: string; files?: string; url?: string };

export interface ProviderRule {
  rule: string;
  provider: ProviderId;
  behavior: string;
  /** What the provider does, in plain words. */
  statement: string;
  /** The value Kirbege's model uses (`5m`, `24h`, `35d`, true), or null when the rule has no modelled value. */
  value: string | boolean | null;
  /** The meter profile field holding it: `meter.<field>` in a config overrides it. */
  model_field: string | null;
  verified: Verification;
  sources: RuleSource[];
  /** When the evidence was last checked; null for a source rule (the commit pins it) or one never checked. */
  last_checked: string | null;
  note?: string;
  model_gap?: string;
}

const UNIT_SECONDS: Array<[string, number]> = [['d', 86_400], ['h', 3_600], ['m', 60], ['s', 1]];
const FIELD_SECONDS: Array<[RegExp, number]> = [[/Days$/, 86_400], [/Hours$/, 3_600], [/Minutes$/, 60], [/Seconds$/, 1]];

/**
 * A modelled value in words a reader can check: durations in the largest whole unit (3600 seconds is `1h`), days only
 * from two days up, so 24 hours stays `24h` as providers write it.
 */
export function formatModelValue(field: string, v: MeterConfig[keyof MeterConfig] | undefined): string | boolean | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v;
  if (typeof v !== 'number') return String(v);
  const per = FIELD_SECONDS.find(([re]) => re.test(field))?.[1];
  if (per === undefined) return String(v);
  const seconds = Math.round(v * per * 1000) / 1000;
  if (seconds === 0) return '0s';
  const [unit, size] = UNIT_SECONDS.find(([u, size]) => seconds % size === 0 && (u !== 'd' || seconds >= 2 * size)) ?? ['s', 1];
  return `${seconds / size}${unit}`;
}

const COMMIT = /([\w.-]+\/[\w.-]+) @ ([0-9a-f]{7,40})(?: \(([^)]*)\))?/g;

function sourcesOf(p: ProviderId, f: { ref?: string; note?: string; doc?: string; checked?: string; basis: Basis }): RuleSource[] {
  const out: RuleSource[] = [];
  if (f.doc) out.push({ type: 'experiment', environment: ENVIRONMENT[p] ?? p, doc: f.doc, on: f.checked ?? '' });
  const ref = f.ref ?? '';
  const url = ref.match(/^https:\/\/\S+/)?.[0];
  if (url && /^https:\/\/github\.com\//.test(url)) {
    const [, owner, repo] = url.match(/github\.com\/([^/]+)\/([^/\s]+)/) ?? [];
    const commit = ref.match(/@ ([0-9a-f]{7,40})/)?.[1] ?? '';
    const files = ref.match(/\(([^)@]+?)(?: @ [0-9a-f]+)?\)/)?.[1];
    out.push({ type: 'provider-source', repo: `${owner}/${repo}`, commit, ...(files ? { files } : {}), url });
  } else if (url) {
    out.push({ type: 'provider-doc', url });
  }
  // `owner/repo @ commit (files)` in the reference, or, for a source or verified fact, in the note.
  const text = url ? '' : ref;
  const seen = new Set<string>();
  for (const t of [text, f.basis === 'source' || f.basis === 'verified' ? f.note ?? '' : '']) {
    for (const m of t.matchAll(COMMIT)) {
      if (seen.has(`${m[1]}@${m[2]}`)) continue;
      seen.add(`${m[1]}@${m[2]}`);
      out.push({ type: 'provider-source', repo: m[1]!, commit: m[2]!, ...(m[3] ? { files: m[3] } : {}) });
    }
  }
  return out;
}

/** Every rule of every provider, in the matrix's order. */
export function providerRules(): ProviderRule[] {
  const out: ProviderRule[] = [];
  for (const p of PROVIDER_MATRIX) {
    const profile = (METER_PROFILES as Record<string, Omit<MeterConfig, 'eventName'>>)[p.id];
    for (const b of BEHAVIORS) {
      const f = p.facts[b];
      if (!f) continue;
      const field = profile ? BEHAVIOR_FIELD[b] : undefined;
      const modelled = field ? (profile![field] ?? (typeof f.model === 'boolean' ? false : null)) : undefined;
      out.push({
        rule: `${p.id}.${RULE_NAME[b]}`,
        provider: p.id,
        behavior: BEHAVIOR_LABEL[b],
        statement: f.value,
        value: field ? formatModelValue(field, modelled) : null,
        model_field: field ?? null,
        verified: VERIFICATION[f.basis],
        sources: sourcesOf(p.id, f),
        last_checked: f.checked ?? null,
        ...(f.note ? { note: f.note } : {}),
        ...(f.modelGap ? { model_gap: f.modelGap } : {}),
      });
    }
  }
  return out;
}

/** docs/provider-rules.yaml, as `npm run provenance` writes it. Deterministic: no generation date. */
export function providerRulesYaml(): string {
  const header = [
    '# Kirbege provider rules: what each billing provider does, the value Kirbege models, and the evidence.',
    '# GENERATED from packages/core/src/providers-matrix.ts by `npm run provenance`. Do not edit by hand: change the',
    '# matrix, run the command, and commit both. packages/core/test/provenance.test.ts fails when they disagree.',
    '#',
    '# value          the value the model uses (5m, 24h, 35d, true); null when the rule has no modelled value',
    '# model_field    the meter profile field: set meter.<field> in your config to override it for your account',
    '# verified       the strongest evidence held; see `verification` below',
    '# sources        experiment (a recorded run), provider-doc (a URL), provider-source (a repository at a commit)',
    '# last_checked   when the evidence was last checked; null for source rules (the commit pins them) or never checked',
    '# model_gap      where the model knowingly differs from the provider',
    '',
  ].join('\n');
  return header + stringify(
    { schema: 1, verification: VERIFICATION_MEANING, rules: providerRules() },
    { lineWidth: 0, defaultStringType: 'PLAIN', defaultKeyType: 'PLAIN' },
  );
}
