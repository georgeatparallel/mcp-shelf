import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { launch } from '../src/main.mjs';

const CLI = fileURLToPath(new URL('../src/main.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function baseEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of ['MCP_SHELF_ADMIN_PASSWORD', 'MCP_SHELF_URL', 'MCP_SHELF_PORT', 'MCP_SHELF_HOME', 'MCP_SHELF_MODE', 'MCP_SHELF_HOST', 'MCP_SHELF_PUBLIC_URL']) delete env[k];
  return { ...env, ...extra };
}

function cli(args, { env = {}, input = '' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: baseEnv(env), cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.once('error', reject);
    child.once('close', (code) =>
      resolve({
        code,
        out,
        err,
        json() {
          try {
            return JSON.parse(out);
          } catch {
            throw new Error(`Not JSON (exit ${code}): ${out}\n${err}`);
          }
        }
      })
    );
    child.stdin.end(input);
  });
}

const freePort = () =>
  new Promise((resolve) => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

test('CLI drives every workbench action against a local gateway', { timeout: 60_000 }, async (t) => {
  const dir = tmp('shelf-cli-local-');
  const home = tmp('shelf-cli-home-');
  const app = await launch({ dir, port: 0 });
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  const env = { MCP_SHELF_URL: app.url, MCP_SHELF_HOME: home };
  const run = (args, opts = {}) => cli(args, { env, ...opts });

  // Status and empty catalog
  const status = (await run(['status', '--json'])).json();
  assert.equal(status.running, true);
  assert.equal(status.mode, 'local');
  assert.equal(status.connections.total, 0);
  assert.equal(status.endpoint, app.url + '/mcp');

  // Add a stdio upstream with args after `--`; tools are discovered and start denied
  const added = await run(['server', 'add', 'demo', '--label', 'Local Demo', '--command', process.execPath, '--json', '--', CLI, 'demo-upstream']);
  assert.equal(added.code, 0, added.out + added.err);
  const addJson = added.json();
  assert.equal(addJson.status, 'ready');
  assert.deepEqual(addJson.pendingTools.sort(), ['demo/add', 'demo/echo']);
  assert.ok(addJson.next.some((s) => s.includes('tool approve')));
  assert.deepEqual(app.config.get().servers[0].args, [CLI, 'demo-upstream']);

  // Duplicate IDs surface the API error with exit 1
  const dup = await run(['server', 'add', 'demo', '--command', 'npx', '--skip-refresh']);
  assert.equal(dup.code, 1);
  assert.match(dup.err, /already exists/);

  // Approve by ID and by annotation; definition hashes are locked like the workbench
  assert.equal((await run(['tool', 'approve', 'demo/echo'])).code, 0);
  const missing = await run(['tool', 'approve', 'demo/nope']);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /Not discovered/);
  const ro = (await run(['tool', 'approve', '--server', 'demo', '--read-only', '--json'])).json();
  assert.deepEqual(ro, { approved: ['demo/add'], alreadyApproved: ['demo/echo'], drifted: [] });
  const saved = app.config.get().servers.find((s) => s.id === 'demo');
  assert.deepEqual([...saved.allowlist].sort(), ['add', 'echo']);
  assert.match(saved.approvedHashes.echo, /^[0-9a-f]{12}$/);
  assert.match(saved.approvedHashes.add, /^[0-9a-f]{12}$/);

  const tools = (await run(['tool', 'list', '--state', 'approved', '--json'])).json();
  assert.deepEqual(tools.map((x) => x.tool_id).sort(), ['demo/add', 'demo/echo']);
  const tool = (await run(['tool', 'get', 'demo/echo', '--json'])).json();
  assert.equal(tool.inputSchema.required[0], 'text');
  assert.equal(tool.lockedHash, saved.approvedHashes.echo);

  // Playground call and description override
  const call = (await run(['tool', 'call', 'demo/add', '--args', '{"a":2,"b":3}', '--json'])).json();
  assert.deepEqual(call.structuredContent, { sum: 5 });
  const callText = await run(['tool', 'call', 'demo/echo', '--args-file', '-'], { input: '{"text":"hi"}' });
  assert.match(callText.out, /"echo": "hi"/);
  const badArgs = await run(['tool', 'call', 'demo/add', '--args', '[1]']);
  assert.equal(badArgs.code, 2);
  assert.equal((await run(['tool', 'describe', 'demo/echo', '--text', 'Repeat text back.'])).code, 0);
  assert.equal(app.config.get().servers[0].overrides.echo, 'Repeat text back.');
  await run(['tool', 'describe', 'demo/echo', '--reset']);
  assert.equal(app.config.get().servers[0].overrides.echo, undefined);

  const logs = (await run(['logs', '--server', 'demo', '--json'])).json();
  assert.ok(logs.some((e) => e.source === 'playground' && e.target === 'demo/add'));

  // Revoke and disable
  assert.deepEqual((await run(['tool', 'revoke', 'demo/add', '--json'])).json(), { revoked: ['demo/add'] });
  assert.deepEqual(app.config.get().servers[0].allowlist, ['echo']);
  await run(['server', 'disable', 'demo']);
  assert.equal(app.config.get().servers[0].enabled, false);
  await run(['server', 'enable', 'demo']);
  assert.equal(app.config.get().servers[0].enabled, true);

  // Updating the command resets approvals (same rule as the workbench)
  const upd = (await run(['server', 'update', 'demo', '--description', 'Offline demo', '--json'])).json();
  assert.equal(upd.permissionsReset, false);
  assert.equal(app.config.get().servers[0].description, 'Offline demo');
  const reset = (await run(['server', 'update', 'demo', '--json', '--', CLI, 'demo-upstream', '--x'])).json();
  assert.equal(reset.permissionsReset, true);
  assert.deepEqual(app.config.get().servers[0].allowlist, []);
  await run(['server', 'update', 'demo', '--', CLI, 'demo-upstream']);
  await run(['tool', 'approve', '--server', 'demo', '--all']);

  // Access profiles ("views"): scoped endpoint, token reveal, guarded rotation
  const prof = (await run(['profile', 'add', 'laptop', '--server', 'demo', '--label', 'Laptop', '--json'])).json();
  assert.match(prof.token, /^[0-9a-f]{64}$/);
  assert.equal(prof.endpoint, app.url + '/mcp/laptop');
  assert.deepEqual(prof.servers, ['demo']);
  const unknownSrv = await run(['profile', 'add', 'x', '--server', 'ghost']);
  assert.equal(unknownSrv.code, 2);
  assert.equal((await run(['profile', 'token', 'laptop'])).out.trim(), prof.token);
  const guarded = await run(['profile', 'rotate', 'laptop']);
  assert.equal(guarded.code, 2);
  assert.match(guarded.err, /--yes/);
  const rotated = (await run(['profile', 'rotate', 'laptop', '--yes', '--json'])).json();
  assert.notEqual(rotated.token, prof.token);
  await run(['profile', 'update', 'laptop', '--all']);
  assert.equal(app.config.get().profiles[0].scope, 'all');
  await run(['profile', 'update', 'laptop', '--remove-server', 'demo']);
  assert.equal(app.config.get().profiles[0].scope, 'selected');
  assert.deepEqual(app.config.get().profiles[0].servers, []);

  // A profile token reaches its endpoint
  const mcpRes = await fetch(app.url + '/mcp/laptop', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + rotated.token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
  });
  assert.equal(mcpRes.status, 200);

  // Connect snippets redact the token unless asked
  const conn = (await run(['connect', '--json'])).json();
  assert.equal(conn.endpoint, app.url + '/mcp');
  assert.equal(conn.headers.Authorization, 'Bearer <MCP_SHELF_TOKEN>');
  assert.deepEqual(conn.stdio.args, [CLI, 'stdio']);
  const shown = (await run(['connect', '--show-token', '--json'])).json();
  assert.equal(shown.headers.Authorization, 'Bearer ' + app.config.get().token);
  assert.equal((await run(['token', 'show'])).out.trim(), app.config.get().token);
  assert.equal((await run(['token', 'rotate'])).code, 2);

  // Settings and meta-tool descriptions
  const settings = (await run(['settings', 'set', '--idle-minutes', '30', '--log-details', 'on', '--json'])).json();
  assert.equal(settings.idleMinutes, 30);
  assert.equal(settings.logDetails, true);
  assert.equal((await run(['settings', 'set', '--log-details', 'maybe'])).code, 2);
  await run(['meta', 'set', 'search_tool', '--text', 'Find tools.']);
  assert.equal(app.config.get().descriptions.search_tool, 'Find tools.');
  assert.ok(app.config.get().descriptions.call_tool.length > 20);
  await run(['meta', 'reset', 'search_tool']);
  assert.notEqual(app.config.get().descriptions.search_tool, 'Find tools.');

  // Export -> destructive remove (guarded) -> restore
  const backupFile = path.join(home, 'backup.json');
  assert.equal((await run(['export', '-o', backupFile])).code, 0);
  assert.equal(fs.statSync(backupFile).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(backupFile, 'utf8')).format, 'mcp-shelf-backup');
  assert.match((await run(['export'])).out, /"format": "mcp-shelf-backup"/);
  assert.equal((await run(['server', 'remove', 'demo'])).code, 2);
  assert.equal((await run(['server', 'remove', 'demo', '--yes'])).code, 0);
  assert.equal(app.config.get().servers.length, 0);
  assert.equal((await run(['restore', backupFile])).code, 2);
  assert.equal((await run(['import', backupFile])).code, 2);
  assert.equal((await run(['restore', backupFile, '--yes'])).code, 0);
  assert.equal(app.config.get().servers[0].id, 'demo');
  assert.deepEqual([...app.config.get().servers[0].allowlist].sort(), ['add', 'echo']);

  // mcpServers import keeps only env names and encrypts remote URLs by default
  const imported = await run(['import', '-', '--json'], {
    input: JSON.stringify({
      mcpServers: {
        'Seq Think': { command: 'npx', args: ['-y', '@modelcontextprotocol/server-sequential-thinking'], env: { FOO_KEY: 'secret' } },
        hosted: { url: 'https://mcp.example.com/mcp' }
      }
    })
  });
  assert.equal(imported.json().imported, 2);
  const seq = app.config.get().servers.find((s) => s.id === 'seq-think');
  assert.deepEqual(seq.envKeys, ['FOO_KEY']);
  assert.ok(!JSON.stringify(app.config.get()).includes('secret'));
  assert.ok(app.config.get().servers.find((s) => s.id === 'hosted').privateEndpoint);

  // Secret URLs can come from stdin and are stored encrypted
  const secretUrl = 'https://mcp.example.com/mcp?api_key=sk-secret-123';
  const viaStdin = await run(['server', 'add', 'keyed', '--url-stdin', '--skip-refresh', '--json'], { input: secretUrl + '\n' });
  assert.equal(viaStdin.code, 0, viaStdin.out + viaStdin.err);
  assert.equal(viaStdin.json().privateUrl, true);
  assert.ok(!JSON.stringify(app.config.get()).includes('sk-secret-123'));
  assert.equal((await run(['server', 'add', 'plainkey', '--url', secretUrl, '--skip-refresh'])).code, 1, 'credential query needs encryption');
  // Approving a whole connection with nothing discovered fails loudly
  const empty = await run(['tool', 'approve', '--server', 'keyed', '--all', '--json']);
  assert.equal(empty.code, 1);
  assert.match(empty.json().error.message, /No tools discovered on keyed/);
  await run(['server', 'remove', 'keyed', '--yes']);

  // Diagnostics flag the missing env var with a fix
  const doctor = await run(['doctor', '--json']);
  const report = doctor.json();
  assert.equal(doctor.code, 1);
  assert.ok(report.checks.some((c) => c.check === 'server:seq-think' && c.level === 'error' && /FOO_KEY/.test(c.message)));

  // Usage errors and JSON error envelopes
  const unknown = await run(['bogus']);
  assert.equal(unknown.code, 2);
  const badOpt = await run(['server', 'list', '--nope']);
  assert.equal(badOpt.code, 2);
  const notFound = await run(['server', 'get', 'ghost', '--json']);
  assert.equal(notFound.code, 1);
  assert.deepEqual(Object.keys(notFound.json().error).sort(), ['exitCode', 'hint', 'message', 'status']);
  assert.equal((await run(['server', 'get'])).code, 2);
  // `--json` after `--` belongs to the upstream command, and bare global flags never start a server
  assert.match((await cli(['--json'], { env })).out, /"commands"/);
});

test('CLI signs in to remote mode with env, stdin or a saved session and reports auth errors', { timeout: 30_000 }, async (t) => {
  const dir = tmp('shelf-cli-remote-');
  const home = tmp('shelf-cli-rhome-');
  const password = 'super-strong-admin-pass-123';
  const app = await launch({ dir, port: 0, mode: 'remote', host: '127.0.0.1', adminPassword: password });
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  const env = { MCP_SHELF_HOME: home };

  const denied = await cli(['server', 'list', '--gateway', app.url], { env });
  assert.equal(denied.code, 4);
  assert.match(denied.err, /login/);
  const status = (await cli(['status', '--gateway', app.url, '--json'], { env })).json();
  assert.equal(status.mode, 'remote');
  assert.equal(status.authenticated, false);

  const viaEnv = await cli(['server', 'list', '--json'], { env: { ...env, MCP_SHELF_URL: app.url, MCP_SHELF_ADMIN_PASSWORD: password } });
  assert.equal(viaEnv.code, 0, viaEnv.err);
  assert.deepEqual(viaEnv.json(), []);
  assert.ok(!fs.existsSync(path.join(home, 'cli-sessions.json')), 'env sign-in is not persisted');

  const bad = await cli(['login', '--gateway', app.url, '--password-stdin'], { env, input: 'wrong-password-123' });
  assert.equal(bad.code, 4);

  const login = await cli(['login', '--gateway', app.url, '--password-stdin', '--json'], { env, input: password + '\n' });
  assert.equal(login.code, 0, login.out + login.err);
  assert.equal(login.json().default, true);
  const file = path.join(home, 'cli-sessions.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const sessions = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(sessions.defaultUrl, app.url);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(password));

  // The saved session is the default target now
  const added = await cli(['server', 'add', '--template', 'exa', '--skip-refresh', '--json'], { env });
  assert.equal(added.code, 0, added.out + added.err);
  assert.equal(app.config.get().servers[0].id, 'exa');

  // Password file (.env) login works without making it the default
  const envFile = path.join(home, '.env');
  fs.writeFileSync(envFile, `# test\nMCP_SHELF_ADMIN_PASSWORD="${password}"\n`, { mode: 0o600 });
  assert.equal((await cli(['login', '--gateway', app.url, '--password-file', envFile, '--no-default'], { env })).code, 0);

  const cookie = JSON.parse(fs.readFileSync(file, 'utf8')).sessions[app.url].cookie;
  const out = await cli(['logout', '--gateway', app.url, '--json'], { env });
  assert.equal(out.json().signedOut, true);
  // Server-side revocation: the old cookie no longer works
  const reuse = await fetch(app.url + '/api/state', { headers: { Cookie: 'mcp_shelf_session=' + cookie } });
  assert.equal(reuse.status, 401);
  assert.equal((await cli(['server', 'list', '--gateway', app.url], { env })).code, 4);
});

test('CLI start / status / stop manage a background gateway', { timeout: 40_000 }, async (t) => {
  const home = tmp('shelf-cli-daemon-');
  const port = await freePort();
  const env = { MCP_SHELF_HOME: home, MCP_SHELF_PORT: String(port) };
  t.after(async () => {
    await cli(['stop', '--force'], { env });
    fs.rmSync(home, { recursive: true, force: true });
  });
  const down = await cli(['status', '--json'], { env });
  assert.equal(down.code, 3);
  assert.equal(down.json().running, false);

  const started = await cli(['start', '--json'], { env });
  assert.equal(started.code, 0, started.out + started.err);
  const info = started.json();
  assert.equal(info.url, `http://127.0.0.1:${port}`);
  assert.ok(fs.existsSync(path.join(home, 'server.pid')));
  assert.equal((await cli(['start', '--json'], { env })).json().alreadyRunning, true);

  const up = (await cli(['status', '--json'], { env })).json();
  assert.equal(up.running, true);
  assert.equal(up.pid, info.pid);

  const stopped = (await cli(['stop', '--json'], { env })).json();
  assert.equal(stopped.stopped, true);
  assert.ok(!fs.existsSync(path.join(home, 'server.pid')));
  assert.equal((await cli(['status'], { env })).code, 3);
  assert.equal((await cli(['start', '--mode', 'remote'], { env })).code, 2, 'remote mode needs a password');
});

test('CLI start refuses a foreign port owner and stop never signals an unverified PID', { timeout: 20_000 }, async (t) => {
  const home = tmp('shelf-cli-guard-');
  const http = await import('node:http');
  const foreign = http.createServer((_, res) => res.writeHead(404).end('nope'));
  await new Promise((r) => foreign.listen(0, '127.0.0.1', r));
  // A long-lived bystander whose command line mentions the Shelf data directory.
  fs.writeFileSync(path.join(home, 'server.log'), '');
  const bystander = spawn('tail', ['-f', path.join(home, 'server.log')], { stdio: 'ignore' });
  t.after(() => {
    foreign.close();
    bystander.kill('SIGKILL');
    fs.rmSync(home, { recursive: true, force: true });
  });
  const env = { MCP_SHELF_HOME: home, MCP_SHELF_PORT: String(foreign.address().port) };
  const start = await cli(['start', '--json'], { env });
  assert.equal(start.code, 1);
  assert.match(start.json().error.message, /not a healthy MCP Shelf/);

  fs.writeFileSync(path.join(home, 'server.pid'), JSON.stringify({ pid: bystander.pid, startedAt: new Date().toISOString() }));
  const stop = await cli(['stop', '--json'], { env });
  assert.equal(stop.code, 1);
  assert.match(stop.json().error.message, /refusing to signal/);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(bystander.exitCode, null, 'the bystander process is still alive');
  assert.equal(bystander.signalCode, null);
});

test('CLI deploy docker writes a private remote-mode bundle without printing the password', async (t) => {
  const root = tmp('shelf-cli-deploy-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'deploy');
  const r = await cli(['deploy', 'docker', '--dir', dir, '--public-url', 'https://mcp.example.com', '--port', '9797', '--json']);
  assert.equal(r.code, 0, r.err);
  const envText = fs.readFileSync(path.join(dir, '.env'), 'utf8');
  const password = /MCP_SHELF_ADMIN_PASSWORD=(\S+)/.exec(envText)[1];
  assert.ok(password.length >= 24);
  assert.ok(!r.out.includes(password));
  assert.equal(fs.statSync(path.join(dir, '.env')).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(path.join(dir, 'docker-compose.yml'), 'utf8'), /"127\.0\.0\.1:9797:8787"/);
  assert.match(fs.readFileSync(path.join(dir, 'Caddyfile'), 'utf8'), /^mcp\.example\.com \{/m);
  assert.equal((await cli(['deploy', 'docker', '--dir', dir])).code, 1);
  fs.appendFileSync(path.join(dir, '.env'), 'GITHUB_TOKEN=ghp_keepme\n');
  assert.equal((await cli(['deploy', 'docker', '--dir', dir, '--force', '--port', '9898'])).code, 0);
  const merged = fs.readFileSync(path.join(dir, '.env'), 'utf8');
  assert.ok(merged.includes(password), '--force keeps the password');
  assert.ok(merged.includes('GITHUB_TOKEN=ghp_keepme'), '--force keeps unrelated entries');
  assert.ok(merged.includes('MCP_SHELF_PUBLIC_URL=https://mcp.example.com'), 'public URL is kept when not passed');
  assert.match(fs.readFileSync(path.join(dir, 'Caddyfile'), 'utf8'), /127\.0\.0\.1:9898/);
  assert.equal(fs.statSync(path.join(dir, '.env')).mode & 0o777, 0o600);
  assert.equal((await cli(['deploy', 'docker', '--dir', dir, '--force', '--public-url', ''])).code, 0);
  assert.ok(!fs.existsSync(path.join(dir, 'Caddyfile')), 'a generated Caddyfile is removed without an HTTPS URL');
});

test('CLI help: manifest covers every command and docs/cli.md is up to date', async () => {
  const manifest = (await cli(['help', '--json'])).json();
  assert.equal(manifest.name, 'mcp-shelf');
  const names = manifest.commands.map((c) => c.command);
  for (const n of ['start', 'stop', 'deploy docker', 'login', 'server add', 'tool approve', 'profile add', 'export', 'import', 'restore', 'doctor', 'connect']) {
    assert.ok(names.includes(n), n);
  }
  assert.ok(!names.includes('demo'));
  assert.deepEqual(Object.keys(manifest.exitCodes), ['0', '1', '2', '3', '4']);
  for (const c of manifest.commands) {
    assert.ok(c.summary && c.examples.length, `${c.command} needs a summary and an example`);
    assert.equal(c.destructive, c.options.some((o) => o.flag === '--yes'));
  }
  const one = (await cli(['tool', 'approve', '--help', '--json'])).json();
  assert.equal(one.command, 'tool approve');
  assert.match((await cli(['help', 'profile'])).out, /profile rotate/);

  const markdown = (await cli(['help', '--markdown'])).out;
  const docs = fs.readFileSync(new URL('../docs/cli.md', import.meta.url), 'utf8');
  assert.equal(docs, markdown, 'Regenerate with: node src/main.mjs help --markdown > docs/cli.md');
});
