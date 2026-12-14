// The adversarial review's harness. Not part of the product test suite: run with
//   npx vitest run -c docs/audits/adversarial-review/harness/vitest.audit.config.ts
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const src = (pkg: string) => `${root}packages/${pkg}/src/index.ts`;

export default defineConfig({
  root,
  resolve: { alias: { '@kirbege/core/browser': `${root}packages/core/src/browser.ts`, '@kirbege/core': src('core'), '@kirbege/stripe': src('stripe'), '@kirbege/metronome': src('metronome'), '@kirbege/providers': src('providers'), '@kirbege/recorder': src('recorder'), '@kirbege/pricing-engine': src('pricing-engine') } },
  test: { globalSetup: [`${root}vitest.global-setup.ts`], include: ['docs/audits/adversarial-review/harness/**/*.test.ts'], testTimeout: 60_000 },
});
