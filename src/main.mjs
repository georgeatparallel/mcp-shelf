#!/usr/bin/env node
import fs from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CLI_PATH, defaults, demoSource, source } from './config.mjs';
import { answer, blocked, createMcp, httpClient } from './catalog.mjs';
import { launch } from './server.mjs';
import { runCli } from './cli.mjs';

export { defaults, demoSource, source, createMcp, httpClient, launch, runCli };

const obj = (properties, required) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false
});

function demoUpstream() {
  const tools = [
    {
      name: 'echo',
      description: '回显一段文字。Echo a string.',
      inputSchema: obj({ text: { type: 'string' } }, ['text']),
      outputSchema: obj({ echo: { type: 'string' } }, ['echo']),
      annotations: { readOnlyHint: true }
    },
    {
      name: 'add',
      description: '计算两个数之和。Add two numbers.',
      inputSchema: obj({ a: { type: 'number' }, b: { type: 'number' } }, ['a', 'b']),
      annotations: { readOnlyHint: true }
    }
  ];
  return createMcp(
    () => ({ tools }),
    ({ name, arguments: a }) =>
      name === 'echo'
        ? answer({ echo: a.text })
        : name === 'add'
          ? answer({ sum: a.a + a.b })
          : blocked(),
    'local-demo'
  );
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === 'demo-upstream') {
    // Internal test fixture: an offline stdio upstream with echo/add tools.
    return demoUpstream().connect(new StdioServerTransport());
  }
  const code = await runCli(argv);
  if (code !== null) process.exitCode = code;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(CLI_PATH)) {
  main().catch((e) => {
    console.error('MCP Shelf: ' + e.message);
    process.exitCode = 1;
  });
}
