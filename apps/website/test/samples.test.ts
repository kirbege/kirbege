import { describe, expect, it } from 'vitest';
import { markdownToHtml, renderSamples } from '../src/samples';

describe('sample reports', () => {
  it('renders the generated sign-off report and evidence pack', () => {
    const html = renderSamples('<!-- sample:migration-parity.md --><!-- sample:evidence/cus_bolt.md -->');
    expect(html).toContain('<h2>Billing migration parity: Stripe to Metronome</h2>');
    expect(html).toContain('<b>Result: FAIL.</b>');
    expect(html).toContain('<th>Customer</th>');
    expect(html).toContain('<h2>Usage and billing evidence: cus_bolt</h2>');
  });

  it('escapes text and keeps escaped pipes inside a cell', () => {
    expect(markdownToHtml('| a | b |\n|---|---|\n| <x> | c \\| d |')).toBe('<div class="table-scroll"><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>&lt;x&gt;</td><td>c | d</td></tr></tbody></table></div>');
  });

  it('refuses a path outside the samples folder', () => {
    expect(() => renderSamples('<!-- sample:../secret.md -->')).toThrow(/leaves the samples folder/);
  });
});
