import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KIRBEGE_VERSION } from '@kirbege/core';
import { VERSION } from '../src/io.js';

const root = join(import.meta.dirname, '..', '..', '..');

describe('one version', () => {
  it('the CLI, the shared constant and every released package name the same version', () => {
    expect(VERSION).toBe(KIRBEGE_VERSION);
    for (const name of readdirSync(join(root, 'packages'))) {
      const pkg = JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8')) as { name: string; version: string };
      expect(`${pkg.name}@${pkg.version}`).toBe(`${pkg.name}@${KIRBEGE_VERSION}`);
    }
  });
});
