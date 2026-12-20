/**
 * How many cases the generated tests run, and from which seeds: one place for every test that makes up its own cases.
 *
 * A pipeline runs each of them on the same cases every time, so a failure there is the change's and not the day's:
 * neither variable is set. A nightly run sets both: twenty times the cases, from a seed base a million further on
 * each night. The largest loop takes 400,000 seeds in a row at twenty times, so two nights share none; a base one
 * apart (the date, say) would run all but one of the same cases again. The bases come round after 1,000 nights.
 *
 *   KIRBEGE_RUNS=20 KIRBEGE_SEED=807000000 npx vitest run packages/core/test/made-up-months.test.ts
 *
 * A failure names the two values (`again`), and running with them again makes the same cases. A case that failed at
 * night is then written as a small test of its own, with the seed in its name.
 */
function whole(name: string, otherwise: number, least: number): number {
  const text = process.env[name];
  if (text === undefined || text === '') return otherwise;
  if (!/^\d{1,9}$/.test(text) || Number(text) < least) throw new Error(`${name} must be a whole number from ${least} (at most nine digits), not "${text}"`);
  return Number(text);
}

/** How many times the usual number of cases (KIRBEGE_RUNS, 1 unless set). */
export const RUNS = whole('KIRBEGE_RUNS', 1, 1);
/** What is added to every seed (KIRBEGE_SEED, 0 unless set). */
export const SEED = whole('KIRBEGE_SEED', 0, 0);

/** The number of cases of a loop that runs `usual` in a pipeline. */
export const cases = (usual: number): number => usual * RUNS;

/** The seeds of a loop that gives each case a seed of its own: `usual` of them from `first` in a pipeline. */
export const seeds = (usual: number, first = 1): number[] => Array.from({ length: cases(usual) }, (_, i) => SEED + first + i);

/** Where a generator that draws one case after another starts: `fixed` in a pipeline. */
export const startAt = (fixed: number): number => fixed + SEED;

/** A time limit for a loop of `cases(...)`: as many times longer as there are more cases. */
export const longer = (ms: number): number => ms * RUNS;

/** What a failure says so that its cases can be made again. */
export const again = RUNS === 1 && SEED === 0 ? 'the cases every pipeline runs' : `to run these cases again: KIRBEGE_RUNS=${RUNS} KIRBEGE_SEED=${SEED}`;
