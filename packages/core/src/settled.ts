/**
 * A finding someone settled, found again for more. 100.00 was billed by hand and settled as that; more late usage then
 * made the same finding 150.00. It stayed settled, and the other 50.00 was in no open total, no file to bill from and no
 * alert (2026-12-16 review). A decision settles the amount it was made on: what came since is a finding of its own,
 * open, with its own ID, so the decision and what was recovered stay as they were.
 *
 * The command line (a previous report) and the hub (its own statuses) both do this, here, and so give the rest one ID.
 */
import { hash64 } from './engine/ids.js';
import { D as Decimal } from './engine/context.js';

/**
 * The resolutions that settle an amount. The others say something about the finding itself, whatever it is worth: not an
 * issue, ignored, or usage corrected at the source (which has its own check, applyPreviousReport).
 */
export const SETTLES_AN_AMOUNT: ReadonlySet<string> = new Set(['invoiced', 'credited', 'written_off']);

/** The ID of what is left of a finding beyond what was settled of it. The rest can be settled, and grow, in turn. */
export const restId = (id: string): string => `disc_${hash64(`rest\u0000${id}`)}`;

/**
 * A finding known from before: the amount it was settled at, signed as its impact, or null where no amount of it was. 0 is
 * an amount (usage still inside a free allowance): all that it is worth since is the rest.
 */
export interface KnownFinding { settledMinor: number | null }

interface Splittable {
  id: string;
  title: string;
  confidence: string;
  status: string;
  units?: string | undefined;
  note?: string | undefined;
  resolution?: unknown;
  reopened?: unknown;
  impact: { amountMinor: number | null; amount: string | null; currency: string; direction: string; method: string };
  evidence: { kind: string; ref: string; detail: string }[];
  recovery?: { action: string; text: string; deadline?: string | undefined } | undefined;
}

/** The report takes 50 pieces of evidence for a finding, and 1,000 characters of title. */
const EVIDENCE = 50;
const TITLE = 1000;

/**
 * The findings of a run, with each one that was settled for less than it is worth now in two: the part that was settled,
 * and the rest. A finding that now says the opposite of what was settled (billed too much, where usage not billed was
 * settled) is all rest. Findings nobody settled, and ones worth no more than was settled, come back as they are.
 */
export function settledApart<D extends Splittable>(found: readonly D[], known: (id: string) => KnownFinding | undefined, digits: number): D[] {
  const given = new Set(found.map((d) => d.id));
  const major = (minor: number) => new Decimal(minor).div(new Decimal(10).pow(digits)).toFixed();
  return found.flatMap((d): D[] => {
    const now = d.impact.amountMinor;
    // The report may have it in two already: the command line was told what the hub knows.
    if (now === null || given.has(restId(d.id))) return [d];
    const chain: { id: string; settled: number | null }[] = [];
    for (let id = d.id, k = known(id); k; id = restId(id), k = known(id)) chain.push({ id, settled: k.settledMinor });
    const settled = chain.flatMap((c) => (c.settled === null ? [] : [{ id: c.id, settled: c.settled }]));
    if (settled.length === 0) return [d];

    const sign = Math.sign(now);
    let left = Math.abs(now);
    const parts = settled.map((c) => {
      // Settled the other way round: that decision stands as it was, and nothing of this amount was decided.
      if (sign !== 0 && c.settled !== 0 && Math.sign(c.settled) !== sign) return { id: c.id, minor: c.settled, turned: true };
      const take = Math.min(Math.abs(c.settled), left);
      left -= take;
      return { id: c.id, minor: take === 0 ? 0 : sign * take, turned: false };
    });
    if (left === 0 && parts.length === 1 && parts[0]!.id === d.id) return [d];

    const money = (minor: number) => `${major(Math.abs(minor))} ${d.impact.currency.toUpperCase()}`;
    const both = (minor: number) => `${money(minor)}${minor > 0 ? ' not billed' : minor < 0 ? ' over-billed' : ''}`;
    const open = chain.find((c) => c.settled === null)?.id ?? restId(chain.at(-1)!.id);
    const of = (id: string, minor: number, why: string): D => {
      const { units: _u, ...rest } = d;
      return {
        ...rest, id,
        impact: { ...d.impact, amountMinor: minor, amount: major(minor), direction: minor > 0 ? 'under_billed' : minor < 0 ? 'over_billed' : 'none' },
        evidence: [...d.evidence.slice(0, EVIDENCE - 1), { kind: 'model', ref: 'settled before', detail: why }],
      } as unknown as D;
    };
    const list = parts.map((p) => `${both(p.minor)} (${p.id})`).join(', ');
    const out = parts.map((p): D => {
      const why = p.turned ? `Settled at ${both(p.minor)}. This run finds the opposite, ${both(now)}: that is ${open}.`
        : `Settled at ${money(p.minor)}. The difference is ${money(now)} now${left > 0 ? `: the rest is ${open}` : ''}.`;
      const s = of(p.id, p.minor, why);
      return d.recovery ? { ...s, recovery: { action: d.recovery.action, text: why } } : s;
    });
    if (left === 0 && open !== d.id) return out;
    const turned = parts.some((p) => p.turned);
    const { note: _n, resolution: _r, reopened: _o, ...rest } = of(open, sign * left, `Settled before: ${list}. The difference is ${money(now)} now, and this is what nobody has decided about.`) as D & { note?: unknown; resolution?: unknown; reopened?: unknown };
    const said = turned ? ` The opposite was settled here before, ${list}: check whether that has to be undone as well.` : ` ${list} was settled before: only what is left is still to correct.`;
    const proven = d.confidence === 'confirmed' ? '' : 'Not proven yet: confirm it with the provider first. Once confirmed: ';
    const action = d.recovery?.action;
    const recovery = action === 'invoice_item' ? { action, text: `${proven}Bill ${money(left)} by hand.${said}` }
      : action === 'credit' ? { action, text: `${proven}Credit ${money(left)}.${said}` }
        // Sending or cancelling usage corrects the whole difference, the part settled by hand with it.
        : { action: 'investigate', text: `Find out what the other ${money(left)} is before correcting anything: sending or cancelling usage now would correct the settled part a second time.${said}` };
    out.push({ ...rest, status: 'open', title: `${money(left)} more since this was settled: ${d.title}`.slice(0, TITLE), recovery } as unknown as D);
    return out;
  });
}
