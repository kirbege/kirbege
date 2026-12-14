/**
 * Where the running stack is (integration/run.mjs sets these). Run the suite through `npm run test:integration`;
 * vitest on its own has no stack to talk to.
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set: run the suite with npm run test:integration (integration/run.mjs starts the stack)`);
  return v;
}

export const ROOT = join(__dirname, '../..');
export const env = {
  project: need('BC_IT_PROJECT'),
  composeFile: need('BC_IT_COMPOSE_FILE'),
  work: need('BC_IT_WORK'),
  /** The main hub, the one with low rate limits, and the quiet one for maintenance tests. */
  main: `http://localhost:${need('BC_IT_PORT_MAIN')}`,
  strict: `http://localhost:${need('BC_IT_PORT_STRICT')}`,
  aux: `http://localhost:${need('BC_IT_PORT_AUX')}`,
  stubs: `http://127.0.0.1:${need('BC_IT_PORT_STUBS')}`,
  pgPort: need('BC_IT_PORT_PG'),
  pgPassword: need('BC_IT_PG_PASSWORD'),
  encryptionKey: need('BC_IT_ENCRYPTION_KEY'),
  stripeAppKey: need('BC_IT_STRIPE_APP_KEY'),
};

/** A Postgres URL for one of the stack's databases, as reached from this machine. */
export const dbUrl = (database: string) => `postgres://bc:${env.pgPassword}@127.0.0.1:${env.pgPort}/${database}`;

/** A short random suffix: every test makes its own people and organizations, so files never share state. */
export const uid = () => randomBytes(5).toString('hex');
