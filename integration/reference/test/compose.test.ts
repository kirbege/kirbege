/**
 * The reference stack stays on this machine and sends nothing out: QuestDB is published on 127.0.0.1 only
 * (AGENTS.md rule 8), with telemetry off, and the image is pinned by digest.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const compose = parse(readFileSync(join(import.meta.dirname, '..', 'compose.yaml'), 'utf8')) as { services: Record<string, { image: string; ports?: string[]; environment?: Record<string, string> }> };

describe('integration/reference/compose.yaml', () => {
  it('publishes every port on 127.0.0.1 only', () => {
    for (const [name, svc] of Object.entries(compose.services)) {
      for (const p of svc.ports ?? []) expect(p, name).toMatch(/^127\.0\.0\.1:/);
    }
  });
  it('turns QuestDB telemetry off and pins the image by digest', () => {
    expect(compose.services.questdb!.environment!.QDB_TELEMETRY_ENABLED).toBe('false');
    expect(compose.services.questdb!.image).toMatch(/^questdb\/questdb:[\d.]+@sha256:[0-9a-f]{64}$/);
  });
});
