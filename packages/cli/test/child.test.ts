import { describe, expect, it } from 'vitest';
import { runChild, windowsArgument, windowsCommandLine } from '../src/child.js';

describe('the command after --', () => {
  it('runs it with its arguments as they are and gives back its exit code', async () => {
    expect(await runChild([process.execPath, '-e', 'process.exit(process.argv[1] === "a b & c" ? 7 : 1)', 'a b & c'], process.env, 'ignore')).toBe(7);
    await expect(runChild(['kirbege-no-such-command-here'], process.env, 'ignore')).rejects.toThrow(/cannot run kirbege-no-such-command-here/);
  });

  it('on Windows, builds one command line with each argument quoted for the shell', () => {
    expect(windowsCommandLine(['npm', 'run', 'test:billing'])).toBe('npm run test:billing');
    expect(windowsArgument('a b')).toBe('"a b"');
    expect(windowsArgument('')).toBe('""');
    expect(windowsArgument('a&b|c')).toBe('"a&b|c"');
    expect(windowsArgument('say "hi"')).toBe('"say \\"hi\\""');
    // Backslashes before a quote, and at the end of a quoted argument, are doubled; others are left alone.
    expect(windowsArgument('C:\\Program Files\\x\\')).toBe('"C:\\Program Files\\x\\\\"');
    expect(windowsArgument('C:\\tools\\x.cmd')).toBe('C:\\tools\\x.cmd');
    expect(windowsCommandLine(['npx', 'vitest', 'run', '-t', 'two words'])).toBe('npx vitest run -t "two words"');
  });
});
