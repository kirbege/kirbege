#!/usr/bin/env node
/**
 * kirbege-mcp: the read-only MCP server over stdio.
 *
 *   kirbege-mcp --report report.json                    findings from a report file
 *   KIRBEGE_HUB_URL=... KIRBEGE_HUB_TOKEN=kbk_... kirbege-mcp --hub    findings from the hub
 *   kirbege-mcp --files .                                recordings and drill results under this folder, for the
 *                                                            tools that test usage reporting code (check_send_log,
 *                                                            drill_result, drill_scenarios); alone or with either above
 *
 * KIRBEGE_HUB_TIMEOUT_MS (default 30000) limits each request to the hub, to the end of its answer;
 * KIRBEGE_HUB_MAX_RESPONSE_BYTES (default 64 MiB) limits the size of an answer.
 *
 * Stdout carries the protocol; messages for people go to stderr. The token is never printed.
 */
import { existsSync, statSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer, hubOptionsFromEnv, hubSource, reportSource, type FindingSource } from './index.js';

function filesFrom(argv: string[]): string | undefined {
  const at = argv.indexOf('--files');
  if (at < 0) return undefined;
  const dir = argv[at + 1];
  if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) throw new Error('--files needs a folder: --files . (the project whose recordings and drill results to read)');
  return dir;
}

function sourceFrom(argv: string[], env: NodeJS.ProcessEnv): FindingSource | null {
  const at = argv.indexOf('--report');
  if (at >= 0) {
    const path = argv[at + 1];
    if (!path) throw new Error('--report needs a file: --report report.json');
    return reportSource(path);
  }
  if (argv.includes('--hub')) return hubSource(env.KIRBEGE_HUB_URL ?? '', (env.KIRBEGE_HUB_TOKEN ?? '').trim(), undefined, hubOptionsFromEnv(env));
  if (argv.includes('--files')) return null;
  throw new Error('Usage: kirbege-mcp --report report.json, or kirbege-mcp --hub with KIRBEGE_HUB_URL and KIRBEGE_HUB_TOKEN set, or kirbege-mcp --files <folder>');
}

try {
  const source = sourceFrom(process.argv.slice(2), process.env);
  const files = filesFrom(process.argv.slice(2));
  await createServer(source, undefined, files ? { files } : {}).connect(new StdioServerTransport());
  process.stderr.write(`Kirbege MCP server (read-only) serving ${[source?.describe(), files ? `recordings and drill results under ${files}` : undefined].filter(Boolean).join(', and ')}\n`);
} catch (err) {
  process.stderr.write(`kirbege-mcp: ${(err as Error).message}\n`);
  process.exit(2);
}
