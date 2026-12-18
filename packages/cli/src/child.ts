/**
 * Runs the command a person gave after `--` (`kirbege record -- …`, `kirbege drill -- …`) and resolves with its
 * exit code. One helper for both commands; each had its own copy.
 *
 * It is their own command on their own machine, run as they typed it. Elsewhere it is started directly, with its
 * arguments as they are. On Windows it goes through the shell, because npm, npx and most tools there are .cmd files,
 * which only the shell can start. The arguments were handed to the shell as a list, which Node joins with spaces and
 * no quoting (and warns about, DEP0190): an argument with a space arrived as two, and one with & or | was read by
 * the shell. Here the line is built first, each argument quoted the way cmd.exe and the program's own parser expect.
 */
import { spawn, type StdioOptions } from 'node:child_process';
import { ConfigError } from '@kirbege/core';

/** One argument for a cmd.exe command line: as it is when it holds nothing special, in double quotes otherwise. */
export function windowsArgument(arg: string): string {
  if (arg !== '' && !/[\s"&|<>^()%!,;=]/.test(arg)) return arg;
  // Inside the quotes, a quote is \" and the backslashes before it (or before the closing quote) are doubled.
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

export function windowsCommandLine(command: string[]): string {
  return command.map(windowsArgument).join(' ');
}

export function runChild(command: string[], env: Record<string, string | undefined>, stdio: StdioOptions = 'inherit', platform: string = process.platform): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = platform === 'win32'
      ? spawn(windowsCommandLine(command), { stdio, env, shell: true })
      : spawn(command[0]!, command.slice(1), { stdio, env });
    child.on('error', (err) => reject(new ConfigError(`cannot run ${command[0]}: ${err.message}`)));
    child.on('exit', (status, signal) => resolve(status ?? (signal ? 1 : 0)));
  });
}
