import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROVIDER_MATRIX, RUN_FOR_REAL } from '@kirbege/core';
import { MARKER, renderProviderMatrix } from '../src/provider-matrix';

describe('/providers/ page', () => {
  it('is generated: the page holds only the marker, and the render covers every provider and fact', () => {
    const page = readFileSync(join(__dirname, '../providers/index.html'), 'utf8');
    expect(page).toContain(MARKER);
    const html = renderProviderMatrix();
    for (const p of PROVIDER_MATRIX) {
      // Each provider's facts are one closed block that the grid links to, with the provider's name as its heading.
      expect(html).toContain(`<details class="provider" id="${p.id}">`);
      expect(html).toContain(`<summary><h3>${p.label}</h3>`);
      expect(html.match(new RegExp(`id="${p.id}"`, 'g'))).toHaveLength(1);
    }
    const facts = PROVIDER_MATRIX.reduce((n, p) => n + Object.keys(p.facts).length, 0);
    // Each fact appears once in the grid and once in its provider's table, plus one chip per basis in the legend.
    expect(html.match(/class="basis basis-/g)).toHaveLength(facts * 2 + 5);
    expect(html).toContain('<a href="https://docs.stripe.com/billing/subscriptions/usage-based/configure-grace-period">');
    // A provider whose reader has not run against a real account is marked experimental, in the grid and in its own block.
    expect(html.match(/<small>experimental<\/small>/g)).toHaveLength(PROVIDER_MATRIX.length - RUN_FOR_REAL.length);
    expect(html.match(/Experimental: its reader/g)).toHaveLength(PROVIDER_MATRIX.length - RUN_FOR_REAL.length);
  });
});

describe('/docs/leakage-scenarios/', () => {
  it('cover every cause the engine has, each exactly once, generated from its own table', async () => {
    const { CAUSES, DROPPED_CAUSES } = await import('@kirbege/core');
    const { LEAKAGE_GROUPS, LEAKAGE_MARKER, renderLeakageScenarios } = await import('../src/leakage-scenarios');
    const listed = LEAKAGE_GROUPS.flatMap((g) => g.causes);
    const all = [...Object.keys(CAUSES), ...Object.keys(DROPPED_CAUSES).map((k) => `dropped:${k}`)];
    expect([...listed].sort()).toEqual([...all].sort());
    expect(new Set(listed).size).toBe(listed.length);
    expect(readFileSync(join(__dirname, '../docs/leakage-scenarios/index.html'), 'utf8')).toContain(LEAKAGE_MARKER);
    const html = renderLeakageScenarios();
    expect(html).toContain('Events were never sent to the provider');
    expect(html).toContain('<code>kirbege drift</code>');
    // One section per group, each with an id, so the page's own navigation can list them.
    for (const g of LEAKAGE_GROUPS) expect(html.match(new RegExp(`<h2 id="${g.id}">`, 'g'))).toHaveLength(1);
    expect(html.match(/<dt>/g)).toHaveLength(listed.length);
  });
});
