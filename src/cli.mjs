import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  APP_VERSION,
  CLI_PATH,
  DEFAULT_DIR,
  DEFAULT_PORT,
  dirFromEnv,
  serverId as SERVER_ID,
  toolId as TOOL_ID
} from './config.mjs';
import {
  AdminClient,
  CliError,
  EXIT,
  normalizeUrl,
  readSessions,
  resolveTarget,
  writeSessions
} from './admin_client.mjs';

export { CliError, EXIT };

const BIN = 'mcp-shelf';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const usageError = (message, hint) => new CliError(message, { code: EXIT.USAGE, hint });

// ---------------------------------------------------------------------------
// Input helpers
// ---------------------------------------------------------------------------

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw usageError(`${label} is not valid JSON: ${err.message}`);
  }
}

async function readStdin() {
  if (process.stdin.isTTY) {
    throw usageError('Expected input on stdin.', 'Pipe the value in, e.g. `printf %s "$VALUE" | mcp-shelf ...`.');
  }
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function readInput(file) {
  if (file === '-') return readStdin();
  try {
    return fs.readFileSync(path.resolve(file), 'utf8');
  } catch (err) {
    throw new CliError(`Cannot read ${file}: ${err.code || err.message}`);
  }
}

const readJsonInput = async (file, label = file === '-' ? 'stdin' : file) => parseJson(await readInput(file), label);

function parseBool(value, label) {
  const s = String(value).trim().toLowerCase();
  if (['true', 'on', 'yes', '1'].includes(s)) return true;
  if (['false', 'off', 'no', '0'].includes(s)) return false;
  throw usageError(`${label} expects on or off.`);
}

function parseIntArg(value, label, min, max) {
  const n = Number(value);
  if (!/^-?\d+$/.test(String(value).trim()) || n < min || n > max) {
    throw usageError(`${label} must be an integer between ${min} and ${max}.`);
  }
  return n;
}

function checkId(id, what = 'connection') {
  if (typeof id !== 'string' || !SERVER_ID.test(id)) {
    throw usageError(`Invalid ${what} ID "${id ?? ''}". Use a lowercase letter followed by a-z, 0-9, - or _ (max 48).`);
  }
  return id;
}

function splitToolId(value) {
  if (typeof value !== 'string' || !TOOL_ID.test(value)) {
    throw usageError(`Invalid tool ID "${value ?? ''}". Use <connection>/<tool>, e.g. exa/web_search_exa.`);
  }
  const i = value.indexOf('/');
  return [value.slice(0, i), value.slice(i + 1)];
}

function requireYes(ctx, what) {
  if (!ctx.values.yes) throw usageError(`${what} Re-run with --yes to confirm.`);
}

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

const truncate = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

function table(rows, cols) {
  if (!rows.length) return '';
  const cells = rows.map((r) => cols.map(([, f]) => String(f(r) ?? '')));
  const widths = cols.map(([h], i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  const line = (vals) => vals.map((v, i) => (i === vals.length - 1 ? v : v.padEnd(widths[i]))).join('  ').trimEnd();
  return [line(cols.map(([h]) => h)), ...cells.map(line)].join('\n');
}

const lines = (...xs) => xs.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false).join('\n');
const nextBlock = (steps) => (steps?.length ? ['', 'Next:', ...steps.map((s) => '  ' + s)] : []);
const yesNo = (b) => (b ? 'yes' : 'no');

// ---------------------------------------------------------------------------
// Domain helpers (shape of /api/state)
// ---------------------------------------------------------------------------

const RUNTIME_FIELDS = ['tools', 'status', 'error', 'missingEnvKeys', 'oauthStatus', 'bearerTokenStored', 'headerFields'];

/** The editable part of a connection snapshot, as the workbench sends it back on save. */
function editable(s) {
  const out = { ...s };
  for (const k of RUNTIME_FIELDS) delete out[k];
  return out;
}

function toolsOf(s) {
  const found = (s.tools || []).map((t) => ({
    tool_id: t.tool_id,
    server_id: s.id,
    name: t.name,
    ...(t.title ? { title: t.title } : {}),
    state: !s.allowlist.includes(t.name) ? 'pending' : t.schemaDrifted ? 'drifted' : 'approved',
    readOnly: t.annotations?.readOnlyHint === true,
    description: t.description || ''
  }));
  const known = new Set(found.map((t) => t.name));
  const offline = s.allowlist
    .filter((n) => !known.has(n))
    .map((n) => ({ tool_id: `${s.id}/${n}`, server_id: s.id, name: n, state: 'approved', offline: true, readOnly: false, description: '' }));
  return [...found, ...offline];
}

function endpointOf(s) {
  if (s.transport === 'stdio') return [s.command, ...(s.args || [])].join(' ');
  return s.privateUrl ? '(encrypted URL)' : s.url;
}

function serverSummary(s) {
  const tools = toolsOf(s);
  const count = (state) => tools.filter((t) => t.state === state).length;
  return {
    id: s.id,
    label: s.label,
    description: s.description,
    transport: s.transport,
    endpoint: endpointOf(s),
    enabled: s.enabled,
    status: s.status,
    error: s.error || null,
    authMode: s.transport === 'stdio' ? 'none' : s.authMode,
    ...(s.bearerTokenStored ? { bearerTokenStored: true } : {}),
    ...(s.headerFields ? { headerFields: s.headerFields } : {}),
    ...(s.toolTimeoutSeconds ? { toolTimeoutSeconds: s.toolTimeoutSeconds } : {}),
    ...(s.privateUrl ? { privateUrl: true } : {}),
    oauthStatus: s.oauthStatus || null,
    missingEnvKeys: s.missingEnvKeys || [],
    tools: { discovered: (s.tools || []).length, approved: count('approved'), pending: count('pending'), drifted: count('drifted') }
  };
}

function serverNotes(sum) {
  const notes = [];
  if (sum.authMode === 'oauth' && sum.oauthStatus !== 'connected') notes.push('oauth sign-in required');
  if (sum.missingEnvKeys.length) notes.push('missing env: ' + sum.missingEnvKeys.join(','));
  if (Object.values(sum.headerFields ?? {}).includes(false)) notes.push('custom header value required');
  if (sum.tools.drifted) notes.push(`${sum.tools.drifted} drifted`);
  if (sum.error) notes.push(truncate(sum.error, 60));
  return notes.join('; ');
}

async function findServer(client, id, { fresh = false } = {}) {
  checkId(id);
  const st = await client.state({ fresh });
  const s = st.servers.find((x) => x.id === id);
  if (!s) throw new CliError(`Connection "${id}" not found.`, { status: 404, hint: 'Run `mcp-shelf server list`.' });
  return s;
}

const updateServer = (client, s, patch) => client.api('PUT', 'servers/' + s.id, { ...editable(s), ...patch });

async function findProfile(client, id) {
  checkId(id, 'profile');
  const st = await client.state();
  const p = (st.profiles || []).find((x) => x.id === id);
  if (!p) throw new CliError(`Access profile "${id}" not found.`, { status: 404, hint: 'Run `mcp-shelf profile list`.' });
  return p;
}

const profileEndpoint = (st, id) => (id ? `${st.remoteEndpoint}/${id}` : st.remoteEndpoint);

function profileSummary(st, p) {
  return {
    id: p.id,
    label: p.label,
    description: p.description,
    scope: p.scope,
    servers: p.servers,
    endpoint: profileEndpoint(st, p.id)
  };
}

function renderCallResult(result) {
  const out = [];
  if (result?.isError) out.push('isError: true');
  if (result?.structuredContent !== undefined) {
    out.push(JSON.stringify(result.structuredContent, null, 2));
  } else {
    for (const item of result?.content || []) {
      if (item.type === 'text') out.push(item.text);
      else if (item.type === 'image' || item.type === 'audio') out.push(`[${item.type} ${item.mimeType || ''}]`);
      else out.push(JSON.stringify(item));
    }
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Local lifecycle helpers (start / stop / status)
// ---------------------------------------------------------------------------

function serveEnv(values, base = process.env) {
  const env = { ...base };
  if (values.port !== undefined) env.MCP_SHELF_PORT = String(parseIntArg(values.port, '--port', 1, 65535));
  if (values.home) env.MCP_SHELF_HOME = path.resolve(values.home);
  if (values.host) env.MCP_SHELF_HOST = values.host;
  if (values.mode) {
    if (!['local', 'remote'].includes(values.mode)) throw usageError('--mode must be local or remote.');
    env.MCP_SHELF_MODE = values.mode;
  }
  if (values['public-url'] !== undefined) {
    env.MCP_SHELF_PUBLIC_URL = values['public-url'] ? normalizeUrl(values['public-url'], '--public-url') : '';
  }
  return env;
}

const homeOf = (env) => path.resolve(env.MCP_SHELF_HOME || DEFAULT_DIR());
const portOf = (env) => parseIntArg(env.MCP_SHELF_PORT || DEFAULT_PORT, 'MCP_SHELF_PORT', 1, 65535);

function probeUrl(host, port) {
  const h = String(host || '').trim();
  if (!h || h === '0.0.0.0' || h === '127.0.0.1') return `http://127.0.0.1:${port}`;
  if (h === '::' || h === '::1') return `http://[::1]:${port}`;
  return `http://${h.includes(':') ? `[${h}]` : h}:${port}`;
}

/** Any HTTP answer on /healthz means a server owns the port. */
async function probe(url) {
  try {
    const res = await fetch(url + '/healthz', { signal: AbortSignal.timeout(1500) });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, ok: res.ok && json.ok === true, version: json.version, uptimeSec: json.uptimeSec };
  } catch {
    return null;
  }
}

const pidFile = (home) => path.join(home, 'server.pid');

function readPid(home) {
  try {
    const info = JSON.parse(fs.readFileSync(pidFile(home), 'utf8'));
    return Number.isInteger(info.pid) && info.pid > 0 ? info : null;
  } catch {
    return null;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * Is `pid` the gateway recorded in the pid file? Requires a `<main.mjs|mcp-shelf> serve`
 * command line and a process start time close to `startedAt`, so a reused PID is never
 * signalled. Returns false (different command), 'stale' (start time mismatch), or null
 * when the process cannot be inspected.
 */
function isRecordedGateway(info) {
  let cmd;
  let lstart;
  try {
    const ps = (field) =>
      execFileSync('ps', ['-o', field, '-p', String(info.pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C' } }).trim();
    cmd = ps('command=');
    lstart = ps('lstart=');
  } catch {
    return null;
  }
  if (!/(?:main\.mjs|mcp-shelf)\s+serve(?:\s|$)/.test(cmd)) return false;
  const started = Date.parse(lstart);
  const recorded = Date.parse(info.startedAt);
  if (Number.isFinite(started) && Number.isFinite(recorded) && Math.abs(started - recorded) > 120_000) return 'stale';
  return true;
}

function tail(file, n = 15) {
  try {
    return fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-n).join('\n');
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Option groups
// ---------------------------------------------------------------------------

const SERVE_OPTIONS = {
  port: { type: 'string', value: 'PORT', desc: 'Listen port (MCP_SHELF_PORT, default 8787).' },
  home: { type: 'string', value: 'DIR', desc: 'Data directory (MCP_SHELF_HOME, default ~/.config/mcp-shelf).' },
  host: { type: 'string', value: 'HOST', desc: 'Bind address (MCP_SHELF_HOST; default 127.0.0.1 local, 0.0.0.0 remote).' },
  mode: { type: 'string', value: 'local|remote', desc: 'MCP_SHELF_MODE. Remote mode requires MCP_SHELF_ADMIN_PASSWORD (>= 12 chars) in the environment.' },
  'public-url': { type: 'string', value: 'URL', desc: 'Public HTTPS origin behind a reverse proxy (MCP_SHELF_PUBLIC_URL).' }
};

const CONNECTION_OPTIONS = {
  label: { type: 'string', value: 'TEXT', desc: 'Display name.' },
  description: { type: 'string', value: 'TEXT', desc: 'What the connection is for (agents see it in list_mcps).' },
  transport: { type: 'string', value: 'stdio|http|sse', desc: 'Transport. Inferred from --url (http) or --command (stdio).' },
  url: { type: 'string', value: 'URL', desc: 'Remote MCP endpoint (HTTPS or loopback HTTP). Only public query options unless --private-url.' },
  'private-url': { type: 'boolean', desc: 'Encrypt the remote URL at rest. For URLs that embed a key, prefer --url-stdin so the secret stays out of argv.' },
  'url-stdin': { type: 'boolean', desc: 'Read the remote URL from stdin and encrypt it at rest (implies --private-url).' },
  command: { type: 'string', value: 'CMD', desc: 'Executable for a stdio upstream, e.g. npx. Put its arguments after `--`.' },
  arg: { type: 'string', multiple: true, value: 'ARG', desc: 'One stdio argument (replaces all). Use --arg=-y for values starting with "-", or pass them after `--`.' },
  'args-json': { type: 'string', value: 'JSON', desc: 'All stdio arguments as a JSON string array.' },
  cwd: { type: 'string', value: 'DIR', desc: 'Absolute working directory for a stdio upstream.' },
  env: { type: 'string', multiple: true, value: 'NAME', desc: 'Environment variable NAME forwarded from the Shelf process to the stdio upstream. Values are never stored.' },
  auth: { type: 'string', value: 'none|bearer|oauth', desc: 'Upstream authentication for http/sse.' },
  'bearer-env': { type: 'string', value: 'NAME', desc: 'Send `Authorization: Bearer $NAME`, read from the Shelf server environment.' },
  'bearer-token-stdin': { type: 'boolean', desc: 'Read a Bearer token from stdin and store it encrypted.' },
  'headers-file': { type: 'string', value: 'PATH', desc: 'Streamable HTTP headers as a JSON object, or - for stdin. Values are stored encrypted. Use null to keep a saved value or leave it pending, and {} to clear all headers.' },
  'tool-timeout': { type: 'string', value: 'SECONDS', desc: 'Remote tool call timeout, 30 to 120 seconds (default 30).' },
  data: { type: 'string', value: 'JSON', desc: 'Raw connection fields as JSON (merged first; flags win).' },
  file: { type: 'string', value: 'PATH', desc: 'Raw connection fields from a JSON file, or - for stdin.' }
};

const YES = { yes: { type: 'boolean', short: 'y', desc: 'Confirm a destructive change.' } };

async function connectionPayload(ctx, base = {}, { creating = false } = {}) {
  const v = ctx.values;
  let raw = {};
  if (v.file) raw = await readJsonInput(v.file);
  if (v.data) raw = { ...raw, ...parseJson(v.data, '--data') };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw usageError('--data/--file must be a JSON object.');
  const out = { ...base, ...raw };
  if (v['url-stdin'] && (v.url !== undefined || v['bearer-token-stdin'] || v['plain-url'] || v.file === '-')) {
    throw usageError('--url-stdin cannot be combined with --url, --plain-url, --file - or --bearer-token-stdin.', 'Use --bearer-env for the token when the URL comes from stdin.');
  }
  if (v['bearer-token-stdin'] && v.file === '-') throw usageError('--bearer-token-stdin cannot be combined with --file -.');
  if (v['headers-file'] === '-' && (v.file === '-' || v['url-stdin'] || v['bearer-token-stdin'])) {
    throw usageError('--headers-file - needs exclusive access to stdin.');
  }
  if (v['headers-file']) out.headers = await readJsonInput(v['headers-file']);
  if (v['tool-timeout'] !== undefined) {
    out.toolTimeoutSeconds = parseIntArg(v['tool-timeout'], '--tool-timeout', 30, 120);
  }
  const url = v['url-stdin'] ? (await readStdin()).trim() : v.url;
  for (const k of ['label', 'description', 'cwd', 'command']) if (v[k] !== undefined) out[k] = v[k];
  if (url !== undefined) out.url = url;
  if (v['url-stdin']) out.privateUrl = true;
  if (v.transport !== undefined) {
    if (!['stdio', 'http', 'sse'].includes(v.transport)) throw usageError('--transport must be stdio, http or sse.');
    out.transport = v.transport;
  } else if (v.command !== undefined) {
    out.transport = 'stdio';
  } else if (url !== undefined && (!out.transport || out.transport === 'stdio')) {
    out.transport = 'http';
  }
  if (v['args-json'] !== undefined) {
    const args = parseJson(v['args-json'], '--args-json');
    if (!Array.isArray(args) || args.some((x) => typeof x !== 'string')) throw usageError('--args-json must be a JSON array of strings.');
    out.args = args;
  }
  if (v.arg?.length || ctx.passthrough.length) out.args = [...(v.arg || []), ...ctx.passthrough];
  if (v['clear-env']) out.envKeys = [];
  if (v.env?.length) out.envKeys = v.env.flatMap((x) => x.split(',')).map((x) => x.trim()).filter(Boolean);
  if (v['private-url']) out.privateUrl = true;
  if (v['plain-url']) {
    if (url === undefined) throw usageError('--plain-url needs --url with the full endpoint.');
    out.privateUrl = false;
  }
  if (v.auth !== undefined) {
    if (!['none', 'bearer', 'oauth'].includes(v.auth)) throw usageError('--auth must be none, bearer or oauth.');
    out.authMode = v.auth;
  }
  if (v['bearer-env'] !== undefined && v['bearer-token-stdin']) throw usageError('Use either --bearer-env or --bearer-token-stdin.');
  if (v['bearer-env'] !== undefined) {
    out.authMode = 'bearer';
    out.bearerToken = '${' + v['bearer-env'] + '}';
  }
  if (v['bearer-token-stdin']) {
    out.authMode = 'bearer';
    out.bearerToken = (await readStdin()).trim();
  }
  if (v.disabled) out.enabled = false;
  if (creating && out.enabled === undefined) out.enabled = true;
  if (!out.transport) {
    throw usageError('Describe the upstream with --url (remote), --command (stdio), or --template.', 'Run `mcp-shelf templates` to list presets.');
  }
  return out;
}

const canRefresh = (s) => s.transport === 'stdio' || s.authMode !== 'oauth' || s.oauthStatus === 'connected';

async function refreshQuietly(client, id) {
  try {
    await client.api('POST', `servers/${id}/refresh`);
    return null;
  } catch (err) {
    if (err.exitCode === EXIT.UNREACHABLE || err.exitCode === EXIT.AUTH) throw err;
    return err.message;
  }
}

function connectionNext(sum) {
  const steps = [];
  if (sum.authMode === 'oauth' && sum.oauthStatus !== 'connected') steps.push(`${BIN} server oauth ${sum.id} --open --wait`);
  if (sum.missingEnvKeys.length) steps.push(`Export ${sum.missingEnvKeys.join(', ')} in the Shelf server environment, then ${BIN} server refresh ${sum.id}`);
  if (sum.tools.pending) steps.push(`${BIN} tool list --server ${sum.id} --state pending`, `${BIN} tool approve --server ${sum.id} --all   (or --read-only, or name tool IDs)`);
  if (sum.tools.drifted) steps.push(`${BIN} tool list --server ${sum.id} --state drifted   then ${BIN} tool reapprove <tool_id>`);
  if (sum.error && !steps.length) steps.push(`${BIN} server refresh ${sum.id}`);
  return steps;
}

function describeServer(sum, tools) {
  return lines(
    `${sum.id} — ${sum.label}`,
    sum.description ? `  ${sum.description}` : null,
    `  transport: ${sum.transport}   enabled: ${yesNo(sum.enabled)}   status: ${sum.status}`,
    `  endpoint:  ${sum.endpoint}`,
    sum.transport !== 'stdio' ? `  auth:      ${sum.authMode}${sum.authMode === 'oauth' ? ` (${sum.oauthStatus || 'required'})` : ''}` : null,
    sum.headerFields ? `  headers:   ${Object.entries(sum.headerFields).map(([name, saved]) => name + (saved ? '' : ' (value required)')).join(', ')}` : null,
    sum.toolTimeoutSeconds ? `  timeout:   ${sum.toolTimeoutSeconds}s` : null,
    sum.missingEnvKeys.length ? `  missing env: ${sum.missingEnvKeys.join(', ')}` : null,
    sum.error ? `  error: ${sum.error}` : null,
    `  tools: ${sum.tools.discovered} discovered · ${sum.tools.approved} approved · ${sum.tools.pending} pending · ${sum.tools.drifted} drifted`,
    tools?.length ? ['', toolTable(tools)] : null,
    nextBlock(connectionNext(sum))
  );
}

const toolTable = (rows) =>
  table(rows, [
    ['TOOL_ID', (t) => t.tool_id],
    ['STATE', (t) => t.state + (t.offline ? '*' : '')],
    ['RO', (t) => (t.readOnly ? 'ro' : '')],
    ['DESCRIPTION', (t) => truncate(t.description, 70)]
  ]);

/** Group tool IDs (or a whole connection) into per-connection name sets, discovering tools when needed. */
async function selectTools(ctx, { needAll }) {
  const client = ctx.client();
  const v = ctx.values;
  const ids = ctx.positionals;
  if (!ids.length && !v.server) throw usageError('Name tool IDs (<connection>/<tool>) or pass --server <id>.');
  if (ids.length && v.server) throw usageError('Use either tool IDs or --server, not both.');
  const groups = new Map();
  if (v.server) {
    if (needAll && !v.all && !v['read-only']) throw usageError(`Add --all (every discovered tool) or --read-only to select tools on ${v.server}.`);
    if (!needAll && !v.all) throw usageError(`Add --all to select every tool on ${v.server}.`);
    groups.set(checkId(v.server), null);
  } else {
    for (const id of ids) {
      const [sid, name] = splitToolId(id);
      if (!groups.has(sid)) groups.set(sid, new Set());
      groups.get(sid).add(name);
    }
  }
  const out = [];
  for (const [sid, names] of groups) {
    let s = await findServer(client, sid);
    if (needAll && !(s.tools || []).length && s.enabled) {
      // Approving needs a discovered definition to lock; fetch it once.
      const refreshError = await refreshQuietly(client, sid);
      s = await findServer(client, sid, { fresh: true });
      if (refreshError) s = { ...s, error: s.error || refreshError };
    }
    if (needAll && !names && !(s.tools || []).length) {
      const sum = serverSummary(s);
      throw new CliError(`No tools discovered on ${sid}${!s.enabled ? ' (connection disabled)' : s.error ? `: ${String(s.error).replace(/[.\s]+$/, '')}` : ''}.`, {
        hint: (!s.enabled ? [`${BIN} server enable ${sid}`] : connectionNext(sum).concat(`${BIN} server refresh ${sid}`))[0]
      });
    }
    out.push({ s, names });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Docker deployment template
// ---------------------------------------------------------------------------

function composeFile({ image, port }) {
  return `# Generated by \`${BIN} deploy docker\` (MCP Shelf ${APP_VERSION}).
# Secrets live in .env next to this file (mode 0600); docker compose reads it automatically.
services:
  mcp-shelf:
    image: ${image}
    container_name: mcp-shelf
    restart: unless-stopped
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    ports:
      # Loopback only: front it with Caddy / Nginx Proxy Manager / Cloudflare Tunnel for HTTPS.
      - "127.0.0.1:${port}:8787"
    environment:
      MCP_SHELF_MODE: "remote"
      MCP_SHELF_HOST: "0.0.0.0"
      MCP_SHELF_PORT: "8787"
      MCP_SHELF_HOME: "/data"
      MCP_SHELF_ADMIN_PASSWORD: "\${MCP_SHELF_ADMIN_PASSWORD:?Set MCP_SHELF_ADMIN_PASSWORD (>=12 chars)}"
      MCP_SHELF_PUBLIC_URL: "\${MCP_SHELF_PUBLIC_URL:-}"
      MCP_SHELF_TRUST_PROXY: "\${MCP_SHELF_TRUST_PROXY:-true}"
      MCP_SHELF_OAUTH_ACCESS_TTL_SECONDS: "\${MCP_SHELF_OAUTH_ACCESS_TTL_SECONDS:-86400}"
      # Upstream credentials referenced by --env / --bearer-env go here, e.g.:
      # GITHUB_TOKEN: "\${GITHUB_TOKEN:-}"
    volumes:
      - mcp_shelf_data:/data

volumes:
  mcp_shelf_data:
`;
}

const caddyFile = (host, port) => `# Generated by \`${BIN} deploy docker\`. Automatic HTTPS for ${host}.
${host} {
    reverse_proxy 127.0.0.1:${port} {
        # Flush MCP notifications and long tool calls immediately
        flush_interval -1
    }
}
`;

function readPasswordFile(file) {
  const text = fs.readFileSync(path.resolve(file), 'utf8');
  const m = /^\s*(?:export\s+)?MCP_SHELF_ADMIN_PASSWORD\s*=\s*(.*)$/m.exec(text);
  const value = m ? m[1].trim().replace(/^(['"])(.*)\1$/, '$2') : text.split(/\r?\n/).find((l) => l.trim()) || '';
  return value.trim();
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const GROUPS = [
  ['lifecycle', 'Run & deploy'],
  ['auth', 'Remote sign-in'],
  ['servers', 'Connections (upstream MCP servers)'],
  ['tools', 'Tool permissions & testing'],
  ['profiles', 'Access profiles (scoped endpoints & tokens)'],
  ['agents', 'Connect agents'],
  ['backup', 'Import, export & restore'],
  ['admin', 'Settings, meta-tools & observability'],
  ['meta', 'Help']
];

export const COMMANDS = [
  // ---- lifecycle -----------------------------------------------------------
  {
    name: 'start',
    group: 'lifecycle',
    summary: 'Start the gateway in the background and wait until it is healthy.',
    details: 'Writes <home>/server.pid and appends logs to <home>/server.log. Returns immediately when a gateway already answers on the port.',
    options: { ...SERVE_OPTIONS, timeout: { type: 'string', value: 'SEC', desc: 'Seconds to wait for /healthz (default 20).' } },
    examples: [`${BIN} start`, `${BIN} start --port 8788 --home ~/.config/mcp-shelf-alt`],
    async run(ctx) {
      const env = serveEnv(ctx.values);
      const home = homeOf(env);
      const port = portOf(env);
      const url = probeUrl(env.MCP_SHELF_HOST, port);
      const existing = await probe(url);
      if (existing && !existing.ok) {
        throw new CliError(`Port ${port} is in use by something that is not a healthy MCP Shelf (HTTP ${existing.status} on /healthz).`, {
          hint: 'Free the port or pick another with --port.'
        });
      }
      const recorded = readPid(home);
      if (!existing && recorded && alive(recorded.pid) && isRecordedGateway(recorded) === true && recorded.url !== url) {
        throw new CliError(`Another gateway from ${home} is running at ${recorded.url} (pid ${recorded.pid}).`, {
          hint: `Stop it first with \`${BIN} stop${ctx.values.home ? ' --home ' + home : ''}\`.`
        });
      }
      if (existing) {
        const info = readPid(home);
        return {
          data: { running: true, alreadyRunning: true, url, pid: info?.pid ?? null, version: existing.version ?? null },
          text: `MCP Shelf is already running at ${url}${info?.pid ? ` (pid ${info.pid})` : ''}.`
        };
      }
      const mode = String(env.MCP_SHELF_MODE || 'local').toLowerCase();
      const host = env.MCP_SHELF_HOST || '';
      if ((mode === 'remote' || (host && !['127.0.0.1', '::1', 'localhost'].includes(host))) && String(env.MCP_SHELF_ADMIN_PASSWORD || '').length < 12) {
        throw usageError('Remote mode needs MCP_SHELF_ADMIN_PASSWORD (at least 12 characters) in the environment.');
      }
      const timeout = parseIntArg(ctx.values.timeout ?? 20, '--timeout', 1, 600);
      fs.mkdirSync(home, { recursive: true, mode: 0o700 });
      const logFile = path.join(home, 'server.log');
      const fd = fs.openSync(logFile, 'a', 0o600);
      let exited = null;
      let child;
      try {
        child = spawn(process.execPath, [CLI_PATH, 'serve'], { env, detached: true, stdio: ['ignore', fd, fd] });
      } finally {
        fs.closeSync(fd);
      }
      child.once('exit', (code, signal) => {
        exited = { code, signal };
      });
      child.unref();
      const info = { pid: child.pid, url, port, home, mode, startedAt: new Date().toISOString(), version: APP_VERSION };
      fs.writeFileSync(pidFile(home), JSON.stringify(info, null, 2) + '\n', { mode: 0o600 });
      const deadline = Date.now() + timeout * 1000;
      while (Date.now() < deadline) {
        if (exited) {
          fs.rmSync(pidFile(home), { force: true });
          throw new CliError(`MCP Shelf exited during startup (code ${exited.code ?? exited.signal}).`, {
            hint: tail(logFile) || `See ${logFile}`
          });
        }
        const up = await probe(url);
        if (up?.ok) {
          return {
            data: { running: true, alreadyRunning: false, ...info, log: logFile },
            text: lines(
              `MCP Shelf ${APP_VERSION} started at ${url} (pid ${child.pid}, ${mode} mode).`,
              `Workbench: ${url}    MCP endpoint: ${url}/mcp`,
              `Logs: ${logFile}`,
              nextBlock([`${BIN} status`, `${BIN} templates`, `${BIN} connect`])
            )
          };
        }
        await sleep(200);
      }
      throw new CliError(`Timed out after ${timeout}s waiting for MCP Shelf at ${url}.`, { hint: tail(logFile) || `See ${logFile}` });
    }
  },
  {
    name: 'stop',
    group: 'lifecycle',
    summary: 'Stop a gateway started with `mcp-shelf start`.',
    options: {
      home: SERVE_OPTIONS.home,
      force: { type: 'boolean', desc: 'Signal even when the process cannot be verified, and SIGKILL it if SIGTERM is ignored for 10s.' }
    },
    examples: [`${BIN} stop`],
    async run(ctx) {
      const env = serveEnv(ctx.values);
      const home = homeOf(env);
      const info = readPid(home);
      if (!info) {
        const url = probeUrl(env.MCP_SHELF_HOST, portOf(env));
        if (await probe(url)) {
          throw new CliError(`The gateway at ${url} was not started by \`${BIN} start\` (no ${pidFile(home)}).`, {
            hint: 'Stop it where it runs: Ctrl+C, `docker compose down`, or your service manager.'
          });
        }
        return { data: { running: false, stopped: false }, text: 'MCP Shelf is not running.' };
      }
      if (!alive(info.pid)) {
        fs.rmSync(pidFile(home), { force: true });
        return { data: { running: false, stopped: false, stalePid: info.pid }, text: `MCP Shelf is not running (removed stale pid ${info.pid}).` };
      }
      const identity = isRecordedGateway(info);
      if (identity === false) {
        fs.rmSync(pidFile(home), { force: true });
        throw new CliError(`PID ${info.pid} in ${pidFile(home)} is not the MCP Shelf gateway that was started there; refusing to signal it. Removed the stale pid file.`);
      }
      if (identity === 'stale' && !ctx.values.force) {
        throw new CliError(`PID ${info.pid} runs \`mcp-shelf serve\` but its start time does not match ${pidFile(home)}.`, { hint: 'Re-run with --force if this is the gateway you started.' });
      }
      if (identity === null && !ctx.values.force) {
        throw new CliError(`Cannot verify that PID ${info.pid} is MCP Shelf (ps unavailable).`, { hint: 'Re-run with --force if you are sure.' });
      }
      process.kill(info.pid, 'SIGTERM');
      const deadline = Date.now() + 10_000;
      while (alive(info.pid) && Date.now() < deadline) await sleep(100);
      if (alive(info.pid)) {
        if (!ctx.values.force) throw new CliError(`MCP Shelf (pid ${info.pid}) did not stop within 10s.`, { hint: `Re-run with --force.` });
        process.kill(info.pid, 'SIGKILL');
        await sleep(200);
      }
      fs.rmSync(pidFile(home), { force: true });
      return { data: { running: false, stopped: true, pid: info.pid, url: info.url }, text: `Stopped MCP Shelf (pid ${info.pid}).` };
    }
  },
  {
    name: 'serve',
    group: 'lifecycle',
    summary: 'Run the gateway in the foreground (default command; use in Docker or a service manager).',
    options: SERVE_OPTIONS,
    examples: [`${BIN} serve`, `MCP_SHELF_ADMIN_PASSWORD=... ${BIN} serve --mode remote --public-url https://mcp.example.com`],
    async run(ctx) {
      Object.assign(process.env, serveEnv(ctx.values, {}));
      const { launch } = await import('./server.mjs');
      const app = await launch({ dir: dirFromEnv() });
      console.error('MCP Shelf: ' + app.url);
      onShutdown(() => app.close());
      return { keepAlive: true };
    }
  },
  {
    name: 'stdio',
    group: 'agents',
    summary: 'Bridge an MCP client that only speaks stdio to the local gateway.',
    details: 'Register `mcp-shelf stdio` as a stdio MCP server in the client. It reads the gateway token from MCP_SHELF_HOME and connects to 127.0.0.1:MCP_SHELF_PORT.',
    examples: [`${BIN} stdio`],
    async run() {
      await runStdioBridge();
      return { keepAlive: true };
    }
  },
  {
    name: 'demo',
    group: 'lifecycle',
    hidden: true,
    summary: 'Internal fixture: start a throwaway gateway with an offline demo upstream.',
    async run() {
      const os = await import('node:os');
      const { launch } = await import('./server.mjs');
      const temp = !process.env.MCP_SHELF_HOME;
      const dir = temp ? fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-shelf-demo-')) : dirFromEnv();
      const app = await launch({ dir, demo: true });
      console.error('MCP Shelf: ' + app.url);
      onShutdown(async () => {
        await app.close();
        if (temp) fs.rmSync(dir, { force: true, recursive: true });
      });
      return { keepAlive: true };
    }
  },
  {
    name: 'status',
    group: 'lifecycle',
    summary: 'Show whether the target gateway is up, its mode, version, endpoint and catalog counts.',
    options: { home: SERVE_OPTIONS.home },
    examples: [`${BIN} status`, `${BIN} status --gateway https://mcp.example.com --json`],
    async run(ctx) {
      const target = ctx.target();
      const env = serveEnv(ctx.values);
      const pid = target.source === 'local' ? readPid(homeOf(env)) : null;
      const client = ctx.client();
      let health;
      try {
        health = await client.health();
      } catch (err) {
        if (err.exitCode !== EXIT.UNREACHABLE) throw err;
        return {
          exitCode: EXIT.UNREACHABLE,
          data: { running: false, url: target.url, target: target.source },
          text: lines(`MCP Shelf is not reachable at ${target.url}.`, nextBlock([`${BIN} start`]))
        };
      }
      const me = await client.me();
      const data = {
        running: true,
        url: target.url,
        target: target.source,
        version: health.version,
        uptimeSec: health.uptimeSec,
        mode: me.mode,
        ...(pid ? { pid: pid.pid } : {})
      };
      try {
        const st = await client.state();
        const sums = st.servers.map(serverSummary);
        Object.assign(data, {
          authenticated: true,
          endpoint: st.remoteEndpoint,
          connections: {
            total: sums.length,
            enabled: sums.filter((s) => s.enabled).length,
            ready: sums.filter((s) => s.status === 'ready').length,
            failing: sums.filter((s) => s.enabled && s.status === 'error').length
          },
          tools: {
            approved: sums.reduce((n, s) => n + s.tools.approved, 0),
            pending: sums.reduce((n, s) => n + s.tools.pending, 0),
            drifted: sums.reduce((n, s) => n + s.tools.drifted, 0)
          },
          profiles: (st.profiles || []).length
        });
      } catch (err) {
        if (err.exitCode !== EXIT.AUTH) throw err;
        data.authenticated = false;
      }
      return {
        data,
        text: lines(
          `MCP Shelf ${data.version} is running at ${data.url} (${data.mode} mode, up ${data.uptimeSec}s${data.pid ? `, pid ${data.pid}` : ''}).`,
          data.authenticated === false
            ? `Admin API: sign-in required — ${BIN} login --gateway ${data.url} --password-stdin`
            : [
                `MCP endpoint: ${data.endpoint}`,
                `Connections: ${data.connections.total} (${data.connections.enabled} enabled, ${data.connections.ready} ready, ${data.connections.failing} failing)`,
                `Tools: ${data.tools.approved} approved, ${data.tools.pending} pending, ${data.tools.drifted} drifted`,
                `Access profiles: ${data.profiles}`
              ]
        )
      };
    }
  },
  {
    name: 'doctor',
    group: 'lifecycle',
    summary: 'Diagnose the gateway and every connection, with a fix command for each problem.',
    details: 'Exit code 1 when any check has level "error".',
    examples: [`${BIN} doctor`, `${BIN} doctor --json`],
    async run(ctx) {
      const checks = [];
      const add = (level, check, message, fix) => checks.push({ level, check, message, ...(fix ? { fix } : {}) });
      const major = Number(process.versions.node.split('.')[0]);
      add(major >= 22 ? 'ok' : 'error', 'node', `Node.js ${process.versions.node}`, major >= 22 ? null : 'Install Node.js 22 or newer.');
      const target = ctx.target();
      const client = ctx.client();
      try {
        const h = await client.health();
        add('ok', 'gateway', `MCP Shelf ${h.version} reachable at ${target.url}`);
      } catch (err) {
        if (err.exitCode !== EXIT.UNREACHABLE) throw err;
        add('error', 'gateway', `Not reachable at ${target.url}`, target.source === 'local' ? `${BIN} start` : 'Check --gateway / MCP_SHELF_URL.');
        return doctorResult(checks);
      }
      let st;
      try {
        st = await client.state();
        add('ok', 'admin', `Admin API authorized (${st.mode} mode)`);
      } catch (err) {
        if (err.exitCode !== EXIT.AUTH) throw err;
        add('error', 'admin', 'Admin API needs sign-in', `${BIN} login --gateway ${target.url} --password-stdin`);
        return doctorResult(checks);
      }
      if (!st.servers.length) add('warn', 'connections', 'No upstream connections yet', `${BIN} templates   then   ${BIN} server add --template <id>`);
      for (const s of st.servers) {
        const sum = serverSummary(s);
        const c = `server:${s.id}`;
        if (!s.enabled) {
          add('info', c, 'Disabled', `${BIN} server enable ${s.id}`);
          continue;
        }
        if (sum.authMode === 'oauth' && sum.oauthStatus !== 'connected') add('error', c, 'OAuth sign-in required', `${BIN} server oauth ${s.id} --open --wait`);
        if (sum.missingEnvKeys.length) add('error', c, `Missing environment variables in the Shelf process: ${sum.missingEnvKeys.join(', ')}`, `Export them where the gateway runs, restart it, then ${BIN} server refresh ${s.id}`);
        const oauthPending = sum.authMode === 'oauth' && sum.oauthStatus !== 'connected';
        if (s.status === 'error' && !oauthPending) add('error', c, `Upstream error: ${s.error || 'unknown'}`, `${BIN} server refresh ${s.id}`);
        else if (s.status === 'stale') add('warn', c, `Serving a cached catalog: ${s.error || 'refresh failed'}`, `${BIN} server refresh ${s.id}`);
        if (sum.tools.drifted) add('warn', c, `${sum.tools.drifted} approved tool(s) changed definition and are blocked`, `${BIN} tool list --server ${s.id} --state drifted`);
        if (sum.tools.pending) add('info', c, `${sum.tools.pending} discovered tool(s) awaiting approval`, `${BIN} tool list --server ${s.id} --state pending`);
        if (!s.allowlist.length && s.status === 'ready') add('warn', c, 'Connected but no tools approved; agents see nothing from it', `${BIN} tool approve --server ${s.id} --read-only`);
        if (!checks.some((x) => x.check === c && x.level !== 'info')) add('ok', c, `${s.status}, ${sum.tools.approved} tool(s) approved`);
      }
      for (const p of st.profiles || []) {
        if (p.scope === 'selected' && !p.servers.length) add('warn', `profile:${p.id}`, 'Selected scope with no connections grants nothing', `${BIN} profile update ${p.id} --add-server <id>`);
      }
      return doctorResult(checks);
    }
  },
  {
    name: 'deploy docker',
    group: 'lifecycle',
    summary: 'Generate a remote-mode Docker Compose deployment (compose file, 0600 .env with a random admin password, Caddyfile).',
    details: 'Never prints the generated admin password. Use `mcp-shelf login --password-file <dir>/.env` to sign in.',
    options: {
      dir: { type: 'string', value: 'DIR', desc: 'Output directory (default ./mcp-shelf-deploy).' },
      'public-url': { type: 'string', value: 'URL', desc: 'Public HTTPS origin, e.g. https://mcp.example.com (also emits a Caddyfile).' },
      image: { type: 'string', value: 'IMAGE', desc: 'Container image (default ghcr.io/zhangtyzzz/mcp-shelf:stable).' },
      port: { type: 'string', value: 'PORT', desc: 'Host loopback port (default 8787).' },
      up: { type: 'boolean', desc: 'Run `docker compose up -d` and wait for /healthz.' },
      force: { type: 'boolean', desc: 'Overwrite existing files (keeps the admin password in an existing .env).' }
    },
    examples: [`${BIN} deploy docker --public-url https://mcp.example.com --up`],
    async run(ctx) {
      const v = ctx.values;
      const dir = path.resolve(v.dir || 'mcp-shelf-deploy');
      const port = parseIntArg(v.port ?? DEFAULT_PORT, '--port', 1, 65535);
      const publicUrl = v['public-url'] ? normalizeUrl(v['public-url'], '--public-url') : '';
      const image = v.image || 'ghcr.io/zhangtyzzz/mcp-shelf:stable';
      if (!/^[\w./:@-]+$/.test(image)) throw usageError('Invalid --image.');
      const envPath = path.join(dir, '.env');
      const caddyPath = path.join(dir, 'Caddyfile');
      const clash = ['docker-compose.yml', '.env', 'Caddyfile'].filter((f) => fs.existsSync(path.join(dir, f)));
      if (clash.length && !v.force) throw new CliError(`Refusing to overwrite ${clash.join(', ')} in ${dir}.`, { hint: 'Re-run with --force (existing .env entries, including the admin password, are kept).' });
      // Merge into an existing .env: only the keys this command manages change.
      const previous = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
      const current = Object.fromEntries(
        [...previous.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/gm)].map((m) => [m[1], m[2].trim().replace(/^(['"])(.*)\1$/, '$2')])
      );
      const password = (current.MCP_SHELF_ADMIN_PASSWORD || '').length >= 12 ? current.MCP_SHELF_ADMIN_PASSWORD : randomBytes(24).toString('base64url');
      const effectiveUrl = v['public-url'] !== undefined ? publicUrl : current.MCP_SHELF_PUBLIC_URL || '';
      const managed = { MCP_SHELF_ADMIN_PASSWORD: password, MCP_SHELF_PUBLIC_URL: effectiveUrl, MCP_SHELF_TRUST_PROXY: current.MCP_SHELF_TRUST_PROXY || 'true' };
      const seen = new Set();
      const kept = previous
        ? previous.split(/\r?\n/).map((line) => {
            const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
            if (!m || !Object.hasOwn(managed, m[1])) return line;
            seen.add(m[1]);
            return `${m[1]}=${managed[m[1]]}`;
          })
        : [`# Generated by \`${BIN} deploy docker\`. Keep private (mode 0600).`];
      while (kept.length && kept[kept.length - 1] === '') kept.pop();
      for (const [k, val] of Object.entries(managed)) if (!seen.has(k)) kept.push(`${k}=${val}`);
      const files = { 'docker-compose.yml': composeFile({ image, port }), '.env': kept.join('\n') + '\n' };
      if (effectiveUrl.startsWith('https://')) files.Caddyfile = caddyFile(new URL(effectiveUrl).host, port);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const [name, body] of Object.entries(files)) {
        const file = path.join(dir, name);
        const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
        try {
          fs.writeFileSync(temp, body, { flag: 'wx', mode: name === '.env' ? 0o600 : 0o644 });
          fs.renameSync(temp, file);
        } finally {
          fs.rmSync(temp, { force: true });
        }
      }
      let removedCaddyfile = false;
      if (!files.Caddyfile && fs.existsSync(caddyPath) && fs.readFileSync(caddyPath, 'utf8').startsWith(`# Generated by \`${BIN} deploy docker\``)) {
        fs.rmSync(caddyPath);
        removedCaddyfile = true;
      }
      const localTarget = `http://127.0.0.1:${port}`;
      const data = { dir, files: Object.keys(files).map((f) => path.join(dir, f)), image, port, publicUrl: effectiveUrl, localUrl: localTarget, removedCaddyfile, started: false };
      if (v.up) {
        const code = await new Promise((resolve, reject) => {
          const child = spawn('docker', ['compose', 'up', '-d'], { cwd: dir, stdio: ['ignore', 2, 2] });
          child.once('error', (err) => reject(new CliError(`Cannot run docker: ${err.message}`, { hint: 'Install Docker with the compose plugin.' })));
          child.once('exit', resolve);
        });
        if (code !== 0) throw new CliError(`docker compose up -d failed (exit ${code}).`);
        const deadline = Date.now() + 90_000;
        while (Date.now() < deadline && !(await probe(localTarget))?.ok) await sleep(1000);
        if (!(await probe(localTarget))?.ok) throw new CliError(`Container started but ${localTarget}/healthz did not answer within 90s.`, { hint: `cd ${dir} && docker compose logs` });
        data.started = true;
      }
      const loginUrl = effectiveUrl || localTarget;
      return {
        data: { ...data, next: [`${BIN} login --gateway ${loginUrl} --password-file ${envPath}`] },
        text: lines(
          `Wrote ${data.files.map((f) => path.basename(f)).join(', ')} to ${dir}`,
          'The admin password was generated into .env (mode 0600) and is not printed.',
          data.started ? `Container is healthy at ${localTarget}.` : null,
          nextBlock([
            ...(data.started ? [] : [`cd ${dir} && docker compose up -d`]),
            ...(files.Caddyfile ? [`Point DNS for ${new URL(effectiveUrl).host} here and load ${path.join(dir, 'Caddyfile')} into Caddy`] : []),
            `${BIN} login --gateway ${loginUrl} --password-file ${envPath}`,
            `${BIN} status`
          ])
        )
      };
    }
  },

  // ---- auth ------------------------------------------------------------------
  {
    name: 'login',
    group: 'auth',
    summary: 'Sign in to a remote-mode MCP Shelf and save the admin session (24h) as the default target.',
    details: 'Passwords are never accepted as flag values. Sources, in order: --password-stdin, --password-file, MCP_SHELF_ADMIN_PASSWORD. The saved session lives in <MCP_SHELF_HOME>/cli-sessions.json (0600).',
    options: {
      'password-stdin': { type: 'boolean', desc: 'Read the admin password from stdin.' },
      'password-file': { type: 'string', value: 'PATH', desc: 'Read the password from a file (a .env with MCP_SHELF_ADMIN_PASSWORD=... works).' },
      'no-default': { type: 'boolean', desc: 'Save the session without making this URL the default target.' }
    },
    examples: [
      `printf %s "$PASS" | ${BIN} login --gateway https://mcp.example.com --password-stdin`,
      `${BIN} login --gateway http://127.0.0.1:8787 --password-file ./mcp-shelf-deploy/.env`
    ],
    async run(ctx) {
      const target = ctx.target();
      const v = ctx.values;
      let password = '';
      if (v['password-stdin']) password = (await readStdin()).replace(/\r?\n$/, '');
      else if (v['password-file']) {
        try {
          password = readPasswordFile(v['password-file']);
        } catch (err) {
          throw new CliError(`Cannot read ${v['password-file']}: ${err.code || err.message}`);
        }
      } else password = process.env.MCP_SHELF_ADMIN_PASSWORD || '';
      const client = new AdminClient({ url: target.url, password, dir: ctx.dir });
      await client.health();
      const session = await client.login(password || undefined).catch(async (err) => {
        // Local mode accepts any login without a password.
        if (err.exitCode === EXIT.AUTH && !password && (await client.me()).mode === 'local') return null;
        throw err;
      });
      if (!session) {
        return { data: { url: target.url, mode: 'local', saved: false }, text: `${target.url} runs in local mode; no sign-in is needed.` };
      }
      const saved = readSessions(ctx.dir);
      saved.sessions[target.url] = session;
      if (!v['no-default']) saved.defaultUrl = target.url;
      writeSessions(saved, ctx.dir);
      return {
        data: { url: target.url, mode: 'remote', saved: true, default: !v['no-default'], expiresAt: new Date(session.expiresAt).toISOString() },
        text: lines(
          `Signed in to ${target.url} (session until ${new Date(session.expiresAt).toISOString()}).`,
          v['no-default'] ? `Use --gateway ${target.url} to target it.` : `Commands now target ${target.url} by default. Use --gateway or \`${BIN} logout\` to switch back.`
        )
      };
    }
  },
  {
    name: 'logout',
    group: 'auth',
    summary: 'Revoke and forget the saved admin session for the target URL.',
    examples: [`${BIN} logout`, `${BIN} logout --gateway https://mcp.example.com`],
    async run(ctx) {
      const target = ctx.target();
      const saved = readSessions(ctx.dir);
      const had = Boolean(saved.sessions[target.url]);
      if (had) {
        const client = new AdminClient({ url: target.url, password: '', dir: ctx.dir });
        await client.logout();
        delete saved.sessions[target.url];
      }
      const wasDefault = saved.defaultUrl === target.url;
      if (wasDefault) saved.defaultUrl = '';
      if (had || wasDefault) writeSessions(saved, ctx.dir);
      return {
        data: { url: target.url, signedOut: had, defaultCleared: wasDefault },
        text: had ? `Signed out of ${target.url}.` : `No saved session for ${target.url}.`
      };
    }
  },

  // ---- servers ---------------------------------------------------------------
  {
    name: 'server list',
    group: 'servers',
    summary: 'List upstream connections with status and tool counts.',
    examples: [`${BIN} server list`, `${BIN} server list --json`],
    async run(ctx) {
      const st = await ctx.client().state();
      const sums = st.servers.map(serverSummary);
      return {
        data: sums,
        text: sums.length
          ? table(sums, [
              ['ID', (s) => s.id],
              ['ENABLED', (s) => yesNo(s.enabled)],
              ['STATUS', (s) => s.status],
              ['TRANSPORT', (s) => s.transport],
              ['APPROVED/FOUND', (s) => `${s.tools.approved}/${s.tools.discovered}`],
              ['NOTES', serverNotes]
            ])
          : lines('No connections yet.', nextBlock([`${BIN} templates`, `${BIN} server add --template exa`]))
      };
    }
  },
  {
    name: 'server get',
    group: 'servers',
    summary: 'Show one connection, its configuration and every tool with its approval state.',
    args: [{ name: 'id', required: true }],
    options: { schemas: { type: 'boolean', desc: 'Include full tool input/output schemas (JSON output).' } },
    examples: [`${BIN} server get exa`],
    async run(ctx) {
      const s = await findServer(ctx.client(), ctx.positionals[0]);
      const sum = serverSummary(s);
      const tools = toolsOf(s);
      const config = editable(s);
      return {
        data: {
          ...sum,
          config,
          tools: ctx.values.schemas ? s.tools : tools,
          counts: sum.tools,
          next: connectionNext(sum)
        },
        text: describeServer(sum, tools)
      };
    }
  },
  {
    name: 'server add',
    group: 'servers',
    summary: 'Add an upstream connection, then fetch its tools (new tools start denied).',
    usage: '[<id>] (--template ID | --url URL | --command CMD [-- ARGS...]) [options]',
    args: [{ name: 'id' }],
    options: {
      template: { type: 'string', value: 'ID', desc: 'Start from a built-in template (see `mcp-shelf templates`).' },
      ...CONNECTION_OPTIONS,
      disabled: { type: 'boolean', desc: 'Save without enabling.' },
      'skip-refresh': { type: 'boolean', desc: 'Do not contact the upstream after saving.' }
    },
    examples: [
      `${BIN} server add --template exa`,
      `${BIN} server add context7 --command npx -- -y @upstash/context7-mcp`,
      `${BIN} server add linear --url https://mcp.linear.app/mcp --auth oauth`,
      `${BIN} server add internal --url https://mcp.internal.example/mcp --bearer-env INTERNAL_MCP_TOKEN`,
      `printf %s "$TOKEN" | ${BIN} server add acme --url https://mcp.acme.dev/mcp --bearer-token-stdin`,
      `printf %s "$SECRET_URL" | ${BIN} server add hosted --url-stdin`
    ],
    async run(ctx) {
      const client = ctx.client();
      const v = ctx.values;
      let base = {};
      if (v.template) {
        const st = await client.state();
        const tpl = st.templates.find((t) => t.id === v.template);
        if (!tpl) throw usageError(`Unknown template "${v.template}".`, `Available: ${st.templates.map((t) => t.id).join(', ')}`);
        base = { ...tpl };
      }
      const payload = await connectionPayload(ctx, base, { creating: true });
      const id = checkId(ctx.positionals[0] || payload.id);
      payload.id = id;
      await client.api('POST', 'servers', payload);
      let refreshError = null;
      const refreshable = payload.enabled && !v['skip-refresh'] && !(payload.transport !== 'stdio' && payload.authMode === 'oauth');
      if (refreshable) refreshError = await refreshQuietly(client, id);
      const s = await findServer(client, id, { fresh: true });
      const sum = serverSummary(s);
      const pending = toolsOf(s).filter((t) => t.state === 'pending').map((t) => t.tool_id);
      const next = connectionNext(sum);
      if (!refreshable && payload.enabled && canRefresh(s)) next.unshift(`${BIN} server refresh ${id}`);
      return {
        data: { ...sum, created: true, refreshed: refreshable && !refreshError, refreshError, pendingTools: pending, next },
        text: lines(
          `Added connection ${id}.`,
          refreshError ? `Fetching tools failed: ${refreshError}` : null,
          refreshable && !refreshError ? `Discovered ${sum.tools.discovered} tool(s); all start denied until approved.` : null,
          pending.length ? ['', toolTable(toolsOf(s))] : null,
          nextBlock(next)
        )
      };
    }
  },
  {
    name: 'server update',
    group: 'servers',
    summary: 'Edit a connection. Changing command, args, URL or credentials resets its tool approvals.',
    usage: '<id> [options] [-- ARGS...]',
    args: [{ name: 'id', required: true }],
    options: {
      ...CONNECTION_OPTIONS,
      'plain-url': { type: 'boolean', desc: 'Store the URL unencrypted (requires --url).' },
      'clear-env': { type: 'boolean', desc: 'Forward no environment variables.' }
    },
    examples: [`${BIN} server update exa --description "Web search for current events"`, `${BIN} server update fs --command npx -- -y @modelcontextprotocol/server-filesystem /work`],
    async run(ctx) {
      const client = ctx.client();
      const s = await findServer(client, ctx.positionals[0]);
      const payload = await connectionPayload(ctx, editable(s));
      payload.id = s.id;
      const r = await client.api('PUT', 'servers/' + s.id, payload);
      const sum = serverSummary(await findServer(client, s.id, { fresh: true }));
      return {
        data: { ...sum, updated: true, permissionsReset: Boolean(r.permissions_reset) },
        text: lines(
          `Updated ${s.id}.`,
          r.permissions_reset ? 'The upstream identity changed, so every tool approval for this connection was reset.' : null,
          nextBlock(r.permissions_reset ? [`${BIN} server refresh ${s.id}`, `${BIN} tool approve --server ${s.id} --read-only`] : [])
        )
      };
    }
  },
  ...['enable', 'disable'].map((verb) => ({
    name: `server ${verb}`,
    group: 'servers',
    summary: verb === 'enable' ? 'Enable a connection (and fetch its tools).' : 'Disable a connection; agents stop seeing its tools.',
    args: [{ name: 'id', required: true }],
    examples: [`${BIN} server ${verb} exa`],
    async run(ctx) {
      const client = ctx.client();
      const s = await findServer(client, ctx.positionals[0]);
      await updateServer(client, s, { enabled: verb === 'enable' });
      const refreshError = verb === 'enable' && canRefresh(s) ? await refreshQuietly(client, s.id) : null;
      const sum = serverSummary(await findServer(client, s.id, { fresh: true }));
      return {
        data: { ...sum, refreshError },
        text: lines(`${verb === 'enable' ? 'Enabled' : 'Disabled'} ${s.id} (status: ${sum.status}).`, refreshError ? `Fetching tools failed: ${refreshError}` : null)
      };
    }
  })),
  {
    name: 'server remove',
    group: 'servers',
    summary: 'Delete a connection, its approvals and its stored OAuth tokens.',
    args: [{ name: 'id', required: true }],
    options: YES,
    examples: [`${BIN} server remove exa --yes`],
    async run(ctx) {
      const client = ctx.client();
      const s = await findServer(client, ctx.positionals[0]);
      requireYes(ctx, `This deletes connection ${s.id} and its ${s.allowlist.length} tool approval(s).`);
      await client.api('DELETE', 'servers/' + s.id);
      return { data: { id: s.id, removed: true }, text: `Removed connection ${s.id}.` };
    }
  },
  {
    name: 'server refresh',
    group: 'servers',
    summary: 'Re-fetch tools from one connection (or every enabled one with --all).',
    args: [{ name: 'id' }],
    options: { all: { type: 'boolean', desc: 'Refresh every enabled connection.' } },
    examples: [`${BIN} server refresh exa`, `${BIN} server refresh --all`],
    async run(ctx) {
      const client = ctx.client();
      if (ctx.values.all) {
        const r = await client.api('POST', 'servers/refresh-all', undefined, { timeoutMs: 120_000 });
        const st = await client.state({ fresh: true });
        const sums = st.servers.filter((s) => s.enabled).map(serverSummary);
        return {
          data: { results: r.results, servers: sums },
          text: table(sums, [
            ['ID', (s) => s.id],
            ['STATUS', (s) => s.status],
            ['APPROVED/FOUND', (s) => `${s.tools.approved}/${s.tools.discovered}`],
            ['NOTES', serverNotes]
          ]) || 'No enabled connections.'
        };
      }
      if (!ctx.positionals[0]) throw usageError('Name a connection or pass --all.');
      const s = await findServer(client, ctx.positionals[0]);
      await client.api('POST', `servers/${s.id}/refresh`);
      const fresh = await findServer(client, s.id, { fresh: true });
      const sum = serverSummary(fresh);
      return { data: { ...sum, next: connectionNext(sum) }, text: describeServer(sum, toolsOf(fresh)) };
    }
  },
  {
    name: 'server oauth',
    group: 'servers',
    summary: 'Start upstream OAuth 2.1 sign-in for a connection and print the authorization URL.',
    details: 'The browser must reach the gateway callback (<gateway>/api/oauth/callback). Tools are fetched automatically once authorized.',
    args: [{ name: 'id', required: true }],
    options: {
      open: { type: 'boolean', desc: 'Open the authorization URL in the default browser.' },
      wait: { type: 'boolean', desc: 'Wait until the sign-in completes.' },
      timeout: { type: 'string', value: 'SEC', desc: 'Seconds to wait with --wait (default 300).' }
    },
    examples: [`${BIN} server oauth github --open --wait`],
    async run(ctx) {
      const client = ctx.client();
      const s = await findServer(client, ctx.positionals[0]);
      const r = await client.api('POST', `servers/${s.id}/oauth/start`);
      if (r.status === 'authorized') {
        return { data: { id: s.id, status: 'authorized' }, text: `${s.id} is already authorized.` };
      }
      if (ctx.values.open) {
        const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
        try {
          spawn(opener, [r.authorizeUrl], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
        } catch {
          // Printing the URL below is the fallback.
        }
      }
      if (!ctx.values.wait) {
        return {
          data: { id: s.id, status: 'redirect', authorizeUrl: r.authorizeUrl },
          text: lines(`Open this URL to authorize ${s.id}:`, r.authorizeUrl, nextBlock([`${BIN} server get ${s.id}   (oauth: connected once done)`]))
        };
      }
      process.stderr.write(`Authorize ${s.id} at:\n${r.authorizeUrl}\nWaiting for sign-in…\n`);
      const timeout = parseIntArg(ctx.values.timeout ?? 300, '--timeout', 1, 3600);
      const deadline = Date.now() + timeout * 1000;
      while (Date.now() < deadline) {
        await sleep(2000);
        const cur = await findServer(client, s.id, { fresh: true });
        if (cur.oauthStatus === 'connected') {
          await sleep(500);
          const sum = serverSummary(await findServer(client, s.id, { fresh: true }));
          return { data: { ...sum, authorized: true, next: connectionNext(sum) }, text: lines(`Authorized ${s.id}.`, nextBlock(connectionNext(sum))) };
        }
      }
      throw new CliError(`Timed out waiting for OAuth sign-in on ${s.id}.`, { data: { authorizeUrl: r.authorizeUrl } });
    }
  },
  {
    name: 'server oauth-reset',
    group: 'servers',
    summary: 'Forget the stored upstream OAuth tokens for a connection.',
    args: [{ name: 'id', required: true }],
    examples: [`${BIN} server oauth-reset github`],
    async run(ctx) {
      const client = ctx.client();
      const s = await findServer(client, ctx.positionals[0]);
      await client.api('POST', `servers/${s.id}/oauth/logout`);
      return { data: { id: s.id, oauthStatus: 'required' }, text: `Cleared OAuth tokens for ${s.id}.` };
    }
  },
  {
    name: 'templates',
    group: 'servers',
    summary: 'List built-in connection templates for `server add --template`.',
    examples: [`${BIN} templates`],
    async run(ctx) {
      const st = await ctx.client().state();
      return {
        data: st.templates,
        text: lines(
          table(st.templates, [
            ['ID', (t) => t.id],
            ['TRANSPORT', (t) => t.transport + (t.authMode === 'oauth' ? '+oauth' : '')],
            ['DESCRIPTION', (t) => truncate(t.description, 80)]
          ]),
          nextBlock([`${BIN} server add --template <id>`])
        )
      };
    }
  },

  // ---- tools -----------------------------------------------------------------
  {
    name: 'tool list',
    group: 'tools',
    summary: 'List upstream tools with their approval state (approved, pending, drifted).',
    details: 'State "approved*" means approved but not currently discovered (upstream offline or disabled).',
    options: {
      server: { type: 'string', value: 'ID', desc: 'Only this connection.' },
      state: { type: 'string', value: 'STATE', desc: 'approved | pending | drifted | all (default all).' },
      query: { type: 'string', short: 'q', value: 'TEXT', desc: 'Case-insensitive filter on tool ID and description.' }
    },
    examples: [`${BIN} tool list --state pending`, `${BIN} tool list --server github -q issue`],
    async run(ctx) {
      const v = ctx.values;
      const state = v.state || 'all';
      if (!['approved', 'pending', 'drifted', 'all'].includes(state)) throw usageError('--state must be approved, pending, drifted or all.');
      const st = await ctx.client().state();
      if (v.server) await findServer(ctx.client(), v.server);
      const q = (v.query || '').toLowerCase();
      const rows = st.servers
        .filter((s) => !v.server || s.id === v.server)
        .flatMap(toolsOf)
        .filter((t) => state === 'all' || t.state === state)
        .filter((t) => !q || t.tool_id.toLowerCase().includes(q) || t.description.toLowerCase().includes(q));
      return { data: rows, text: rows.length ? toolTable(rows) : 'No matching tools.' };
    }
  },
  {
    name: 'tool get',
    group: 'tools',
    summary: 'Show one tool: description, annotations, input/output schema and approval lock.',
    args: [{ name: 'tool_id', required: true }],
    examples: [`${BIN} tool get exa/web_search_exa`],
    async run(ctx) {
      const [sid, name] = splitToolId(ctx.positionals[0]);
      const s = await findServer(ctx.client(), sid);
      const t = (s.tools || []).find((x) => x.name === name);
      if (!t) throw new CliError(`Tool ${ctx.positionals[0]} is not in the discovered catalog.`, { status: 404, hint: `Run \`${BIN} server refresh ${sid}\`.` });
      const row = toolsOf(s).find((x) => x.name === name);
      const data = { ...t, state: row.state, lockedHash: s.approvedHashes?.[name] || null, override: s.overrides?.[name] || null };
      return {
        data,
        text: lines(
          `${t.tool_id}${t.title ? ` — ${t.title}` : ''}   [${row.state}${row.readOnly ? ', read-only' : ''}]`,
          '',
          t.description,
          '',
          'inputSchema:',
          JSON.stringify(t.inputSchema ?? {}, null, 2),
          t.outputSchema ? ['', 'outputSchema:', JSON.stringify(t.outputSchema, null, 2)] : null,
          t.annotations ? ['', 'annotations: ' + JSON.stringify(t.annotations)] : null
        )
      };
    }
  },
  {
    name: 'tool approve',
    group: 'tools',
    summary: 'Approve tools so agents can find and call them; locks each full tool definition.',
    usage: '(<tool_id>... | --server ID (--all | --read-only)) [options]',
    args: [{ name: 'tool_id', variadic: true }],
    options: {
      server: { type: 'string', value: 'ID', desc: 'Select tools on one connection.' },
      all: { type: 'boolean', desc: 'With --server: every discovered tool.' },
      'read-only': { type: 'boolean', desc: 'With --server: only tools annotated readOnlyHint=true.' },
      force: { type: 'boolean', desc: 'Allow approving tool names that are not currently discovered.' }
    },
    examples: [`${BIN} tool approve exa/web_search_exa`, `${BIN} tool approve --server github --read-only`, `${BIN} tool approve --server context7 --all`],
    async run(ctx) {
      const client = ctx.client();
      const groups = await selectTools(ctx, { needAll: true });
      const approved = [];
      const unchanged = [];
      for (const { s, names } of groups) {
        const discovered = s.tools || [];
        let picked;
        if (names) {
          const missing = [...names].filter((n) => !discovered.some((t) => t.name === n));
          if (missing.length && !ctx.values.force) {
            throw new CliError(`Not discovered on ${s.id}: ${missing.join(', ')}.`, {
              hint: `Check \`${BIN} tool list --server ${s.id}\`, run \`${BIN} server refresh ${s.id}\`, or pass --force.`
            });
          }
          picked = [...names];
        } else {
          picked = discovered.filter((t) => ctx.values.all || t.annotations?.readOnlyHint === true).map((t) => t.name);
        }
        const fresh = picked.filter((n) => !s.allowlist.includes(n));
        unchanged.push(...picked.filter((n) => s.allowlist.includes(n)).map((n) => `${s.id}/${n}`));
        if (fresh.length) {
          await updateServer(client, s, { allowlist: [...s.allowlist, ...fresh] });
          approved.push(...fresh.map((n) => `${s.id}/${n}`));
        }
      }
      const drifted = groups.flatMap(({ s }) => toolsOf(s).filter((t) => t.state === 'drifted').map((t) => t.tool_id)).filter((id) => unchanged.includes(id));
      return {
        data: { approved, alreadyApproved: unchanged, drifted, ...(drifted.length ? { next: drifted.map((id) => `${BIN} tool reapprove ${id}`) } : {}) },
        text: lines(
          approved.length ? `Approved ${approved.length} tool(s):` : 'No new tools approved.',
          approved.map((x) => '  + ' + x),
          unchanged.length ? `Already approved: ${unchanged.join(', ')}` : null,
          drifted.length ? [`Changed since approval (blocked): ${drifted.join(', ')}`, ...nextBlock(drifted.map((id) => `${BIN} tool reapprove ${id}`))] : null
        )
      };
    }
  },
  {
    name: 'tool revoke',
    group: 'tools',
    summary: 'Revoke tool approvals; agents immediately stop seeing them.',
    usage: '(<tool_id>... | --server ID --all)',
    args: [{ name: 'tool_id', variadic: true }],
    options: {
      server: { type: 'string', value: 'ID', desc: 'Select tools on one connection.' },
      all: { type: 'boolean', desc: 'With --server: revoke every approval.' }
    },
    examples: [`${BIN} tool revoke github/delete_repository`, `${BIN} tool revoke --server github --all`],
    async run(ctx) {
      const client = ctx.client();
      const groups = await selectTools(ctx, { needAll: false });
      const revoked = [];
      for (const { s, names } of groups) {
        const drop = names ? s.allowlist.filter((n) => names.has(n)) : [...s.allowlist];
        if (!drop.length) continue;
        await updateServer(client, s, { allowlist: s.allowlist.filter((n) => !drop.includes(n)) });
        revoked.push(...drop.map((n) => `${s.id}/${n}`));
      }
      return { data: { revoked }, text: revoked.length ? lines(`Revoked ${revoked.length} tool(s):`, revoked.map((x) => '  - ' + x)) : 'Nothing to revoke.' };
    }
  },
  {
    name: 'tool reapprove',
    group: 'tools',
    summary: 'Accept the changed definition of a drifted tool and lock the new version.',
    args: [{ name: 'tool_id', required: true, variadic: true }],
    examples: [`${BIN} tool reapprove github/create_issue`],
    async run(ctx) {
      const client = ctx.client();
      const done = [];
      for (const id of ctx.positionals) {
        const [sid, name] = splitToolId(id);
        const s = await findServer(client, sid, { fresh: true });
        if (!s.allowlist.includes(name)) throw new CliError(`${id} is not approved; use \`${BIN} tool approve ${id}\`.`);
        await updateServer(client, s, { reapproveTool: name });
        done.push(id);
      }
      return { data: { reapproved: done }, text: `Re-approved ${done.join(', ')}.` };
    }
  },
  {
    name: 'tool describe',
    group: 'tools',
    summary: 'Override the description agents see for a tool (or --reset to the upstream text).',
    args: [{ name: 'tool_id', required: true }],
    options: {
      text: { type: 'string', value: 'TEXT', desc: 'New description (max 2400 chars).' },
      reset: { type: 'boolean', desc: 'Remove the override.' }
    },
    examples: [`${BIN} tool describe exa/web_search_exa --text "Search the live web. Prefer for news after 2024."`],
    async run(ctx) {
      const v = ctx.values;
      if ((v.text === undefined) === !v.reset) throw usageError('Pass exactly one of --text or --reset.');
      const [sid, name] = splitToolId(ctx.positionals[0]);
      const client = ctx.client();
      const s = await findServer(client, sid);
      const overrides = { ...s.overrides };
      if (v.reset) delete overrides[name];
      else overrides[name] = v.text;
      await updateServer(client, s, { overrides });
      return { data: { tool_id: ctx.positionals[0], override: v.reset ? null : v.text }, text: v.reset ? `Reset description of ${ctx.positionals[0]}.` : `Updated description of ${ctx.positionals[0]}.` };
    }
  },
  {
    name: 'tool call',
    group: 'tools',
    summary: 'Call an upstream tool through the playground (works before approval; logged as playground).',
    details: 'Exit code 1 when the tool returns isError=true. Writes run for real: get user consent before calling tools with side effects.',
    args: [{ name: 'tool_id', required: true }],
    options: {
      args: { type: 'string', short: 'a', value: 'JSON', desc: 'Arguments as a JSON object (default {}).' },
      'args-file': { type: 'string', value: 'PATH', desc: 'Arguments from a JSON file, or - for stdin.' }
    },
    examples: [`${BIN} tool get context7/resolve-library-id   # read inputSchema first`, `${BIN} tool call context7/resolve-library-id --args '{"libraryName":"react"}'`, `${BIN} tool call <connection>/<tool> --args-file args.json`],
    async run(ctx) {
      const v = ctx.values;
      splitToolId(ctx.positionals[0]);
      let args = {};
      if (v['args-file']) args = await readJsonInput(v['args-file']);
      else if (v.args !== undefined) args = parseJson(v.args, '--args');
      if (args === null || typeof args !== 'object' || Array.isArray(args)) throw usageError('Tool arguments must be a JSON object.');
      const r = await ctx.client().api('POST', 'tools/test', { tool_id: ctx.positionals[0], arguments: args }, { timeoutMs: 140_000 });
      return { exitCode: r.result?.isError ? EXIT.FAIL : EXIT.OK, data: { ...r.result, durationMs: r.durationMs }, text: renderCallResult(r.result) };
    }
  },

  // ---- profiles --------------------------------------------------------------
  {
    name: 'profile list',
    group: 'profiles',
    summary: 'List access profiles and their endpoints.',
    examples: [`${BIN} profile list`],
    async run(ctx) {
      const st = await ctx.client().state();
      const rows = (st.profiles || []).map((p) => profileSummary(st, p));
      return {
        data: rows,
        text: rows.length
          ? table(rows, [
              ['ID', (p) => p.id],
              ['SCOPE', (p) => (p.scope === 'all' ? 'all' : p.servers.join(',') || '(none)')],
              ['ENDPOINT', (p) => p.endpoint]
            ])
          : lines('No access profiles. The main gateway token reaches every enabled connection.', nextBlock([`${BIN} profile add <id> --server <connection>`]))
      };
    }
  },
  {
    name: 'profile add',
    group: 'profiles',
    summary: 'Create an access profile with its own endpoint and token, scoped to selected connections.',
    details: 'Prints the new token once. Without --all or --server the profile grants no connection.',
    args: [{ name: 'id', required: true }],
    options: {
      label: { type: 'string', value: 'TEXT', desc: 'Display name.' },
      description: { type: 'string', value: 'TEXT', desc: 'Where this profile is used.' },
      server: { type: 'string', multiple: true, value: 'ID', desc: 'Grant a connection (or a comma-separated list).' },
      all: { type: 'boolean', desc: 'Grant every enabled connection, including future ones.' }
    },
    examples: [`${BIN} profile add laptop --server exa --server context7`, `${BIN} profile add vps --all --label "Build VPS"`],
    async run(ctx) {
      const v = ctx.values;
      const client = ctx.client();
      const id = checkId(ctx.positionals[0], 'profile');
      const servers = await profileServers(client, v.server);
      if (v.all && servers.length) throw usageError('Use either --all or --server.');
      const r = await client.api('POST', 'profiles', {
        id,
        label: v.label,
        description: v.description,
        scope: v.all ? 'all' : 'selected',
        servers
      });
      const st = await client.state({ fresh: true });
      const endpoint = profileEndpoint(st, id);
      return {
        data: { ...profileSummary(st, r.profile), token: r.token },
        text: lines(
          `Created access profile ${id} (${v.all ? 'all connections' : servers.join(', ') || 'no connections yet'}).`,
          `Endpoint: ${endpoint}`,
          `Token:    ${r.token}`,
          'Store the token in the agent config now; reveal it later with `mcp-shelf profile token ' + id + '`.'
        )
      };
    }
  },
  {
    name: 'profile update',
    group: 'profiles',
    summary: 'Change a profile label, description or connection scope (token unchanged).',
    args: [{ name: 'id', required: true }],
    options: {
      label: { type: 'string', value: 'TEXT', desc: 'Display name.' },
      description: { type: 'string', value: 'TEXT', desc: 'Where this profile is used.' },
      server: { type: 'string', multiple: true, value: 'ID', desc: 'Replace the granted connections.' },
      'add-server': { type: 'string', multiple: true, value: 'ID', desc: 'Grant another connection.' },
      'remove-server': { type: 'string', multiple: true, value: 'ID', desc: 'Stop granting a connection.' },
      all: { type: 'boolean', desc: 'Switch to all enabled connections.' },
      selected: { type: 'boolean', desc: 'Switch to selected connections only.' }
    },
    examples: [`${BIN} profile update laptop --add-server github`, `${BIN} profile update vps --selected --server exa`],
    async run(ctx) {
      const v = ctx.values;
      const client = ctx.client();
      const p = await findProfile(client, ctx.positionals[0]);
      if (v.all && (v.selected || v.server || v['add-server'] || v['remove-server'])) throw usageError('--all cannot be combined with connection selections.');
      const payload = {};
      if (v.label !== undefined) payload.label = v.label;
      if (v.description !== undefined) payload.description = v.description;
      let servers = p.servers;
      if (v.server) servers = await profileServers(client, v.server);
      if (v['add-server']) servers = [...new Set([...servers, ...(await profileServers(client, v['add-server']))])];
      if (v['remove-server']) {
        const drop = new Set(v['remove-server'].flatMap((x) => x.split(',')).map((x) => x.trim()));
        servers = servers.filter((x) => !drop.has(x));
      }
      if (v.all) payload.scope = 'all';
      else if (v.selected || v.server || v['add-server'] || v['remove-server']) {
        payload.scope = 'selected';
        payload.servers = servers;
      }
      if (!Object.keys(payload).length) throw usageError('Nothing to change.', `See \`${BIN} help profile update\`.`);
      await client.api('PUT', 'profiles/' + p.id, payload);
      const st = await client.state({ fresh: true });
      const next = profileSummary(st, st.profiles.find((x) => x.id === p.id));
      return {
        data: next,
        text: `Updated profile ${p.id}: ${next.scope === 'all' ? 'all connections' : next.servers.join(', ') || 'no connections'}.`
      };
    }
  },
  {
    name: 'profile remove',
    group: 'profiles',
    summary: 'Delete a profile; its token and OAuth grants stop working immediately.',
    args: [{ name: 'id', required: true }],
    options: YES,
    examples: [`${BIN} profile remove laptop --yes`],
    async run(ctx) {
      const client = ctx.client();
      const p = await findProfile(client, ctx.positionals[0]);
      requireYes(ctx, `Agents using profile ${p.id} will lose access immediately.`);
      await client.api('DELETE', 'profiles/' + p.id);
      return { data: { id: p.id, removed: true }, text: `Removed profile ${p.id}.` };
    }
  },
  {
    name: 'profile token',
    group: 'profiles',
    summary: 'Reveal a profile token.',
    args: [{ name: 'id', required: true }],
    examples: [`${BIN} profile token laptop`],
    async run(ctx) {
      const client = ctx.client();
      const p = await findProfile(client, ctx.positionals[0]);
      const r = await client.api('POST', `profiles/${p.id}/token`);
      const st = await client.state();
      return { data: { id: p.id, token: r.token, endpoint: profileEndpoint(st, p.id) }, text: r.token };
    }
  },
  {
    name: 'profile rotate',
    group: 'profiles',
    summary: 'Issue a new profile token and revoke the old one plus its OAuth grants.',
    args: [{ name: 'id', required: true }],
    options: YES,
    examples: [`${BIN} profile rotate laptop --yes`],
    async run(ctx) {
      const client = ctx.client();
      const p = await findProfile(client, ctx.positionals[0]);
      requireYes(ctx, `Agents using the current token of profile ${p.id} will be disconnected.`);
      const r = await client.api('POST', `profiles/${p.id}/rotate`);
      return { data: { id: p.id, token: r.token }, text: lines(`Rotated profile ${p.id}. New token:`, r.token) };
    }
  },

  // ---- agents ----------------------------------------------------------------
  {
    name: 'connect',
    group: 'agents',
    summary: 'Print the MCP endpoint and ready-to-paste client config (main gateway or a profile).',
    details: 'The token is shown as a placeholder unless --show-token. Clients that support MCP OAuth 2.1 can sign in instead of using a token.',
    options: {
      profile: { type: 'string', value: 'ID', desc: 'Use an access profile endpoint and token.' },
      'show-token': { type: 'boolean', desc: 'Include the real Bearer token.' },
      name: { type: 'string', value: 'NAME', desc: 'Server name in the snippet (default mcp-shelf).' }
    },
    examples: [`${BIN} connect`, `${BIN} connect --profile laptop --show-token --json`],
    async run(ctx) {
      const client = ctx.client();
      const v = ctx.values;
      const st = await client.state();
      if (v.profile) await findProfile(client, v.profile);
      const endpoint = profileEndpoint(st, v.profile);
      let tokenValue = '<MCP_SHELF_TOKEN>';
      if (v['show-token']) {
        tokenValue = (await client.api('POST', v.profile ? `profiles/${v.profile}/token` : 'token')).token;
      }
      const name = v.name || 'mcp-shelf';
      const target = ctx.target();
      const local = st.mode === 'local';
      const port = new URL(target.url).port || String(DEFAULT_PORT);
      const stdio = local && !v.profile
        ? { command: process.execPath, args: [CLI_PATH, 'stdio'], env: { MCP_SHELF_PORT: port, MCP_SHELF_HOME: dirFromEnv() } }
        : null;
      const data = {
        endpoint,
        transport: 'streamable-http',
        profile: v.profile || null,
        headers: { Authorization: `Bearer ${tokenValue}` },
        oauth: { supported: true, resource: endpoint, metadata: `${new URL(endpoint).origin}/.well-known/oauth-protected-resource${new URL(endpoint).pathname}` },
        mcpServers: { [name]: { type: 'http', url: endpoint, headers: { Authorization: `Bearer ${tokenValue}` } } },
        ...(stdio ? { stdio } : {})
      };
      return {
        data,
        text: lines(
          `Streamable HTTP endpoint: ${endpoint}`,
          `Auth: Authorization: Bearer ${tokenValue}   (or MCP OAuth 2.1 sign-in)`,
          '',
          'mcpServers snippet (field names vary slightly between clients):',
          JSON.stringify({ mcpServers: data.mcpServers }, null, 2),
          stdio ? ['', 'stdio bridge (local clients without HTTP support):', `  ${[stdio.command, ...stdio.args].join(' ')}   env MCP_SHELF_PORT=${port} MCP_SHELF_HOME=${stdio.env.MCP_SHELF_HOME}`] : null,
          v['show-token'] ? null : ['', `Add --show-token to include the real token.`]
        )
      };
    }
  },
  {
    name: 'token show',
    group: 'agents',
    summary: 'Reveal the main gateway Bearer token (full access to /mcp).',
    examples: [`${BIN} token show`],
    async run(ctx) {
      const r = await ctx.client().api('POST', 'token');
      return { data: { token: r.token }, text: r.token };
    }
  },
  {
    name: 'token rotate',
    group: 'agents',
    summary: 'Rotate the main gateway token; clients using the old token or its OAuth grants are disconnected.',
    options: YES,
    examples: [`${BIN} token rotate --yes`],
    async run(ctx) {
      requireYes(ctx, 'Every agent using the main gateway token will be disconnected.');
      const r = await ctx.client().api('POST', 'token/rotate');
      return { data: { token: r.token }, text: lines('Rotated the main gateway token. New token:', r.token) };
    }
  },

  // ---- backup ----------------------------------------------------------------
  {
    name: 'export',
    group: 'backup',
    summary: 'Export a Shelf backup: connections, approvals, settings, descriptions and profiles (no tokens).',
    details: 'Encrypted URLs, Bearer tokens and custom headers stay encrypted with this instance key; re-enter them after restoring elsewhere.',
    options: {
      output: { type: 'string', short: 'o', value: 'PATH', desc: 'Write to a file (mode 0600) instead of stdout.' },
      force: { type: 'boolean', desc: 'Overwrite an existing file.' }
    },
    examples: [`${BIN} export -o shelf-backup.json`, `${BIN} export > shelf-backup.json`],
    async run(ctx) {
      const backup = await ctx.client().api('GET', 'backup');
      const body = JSON.stringify(backup, null, 2) + '\n';
      if (!ctx.values.output) return { raw: body };
      const file = path.resolve(ctx.values.output);
      try {
        fs.writeFileSync(file, body, { mode: 0o600, flag: ctx.values.force ? 'w' : 'wx' });
      } catch (err) {
        if (err.code === 'EEXIST') throw new CliError(`${file} already exists.`, { hint: 'Re-run with --force to overwrite it.' });
        throw err;
      }
      fs.chmodSync(file, 0o600);
      return {
        data: { file, connections: backup.servers.length, profiles: backup.profiles.length },
        text: `Exported ${backup.servers.length} connection(s) and ${backup.profiles.length} profile(s) to ${file}.`
      };
    }
  },
  {
    name: 'restore',
    group: 'backup',
    summary: 'Replace the whole configuration from a Shelf backup (profiles with the same ID keep their token).',
    args: [{ name: 'file', required: true }],
    options: YES,
    examples: [`${BIN} restore shelf-backup.json --yes`, `cat shelf-backup.json | ${BIN} restore - --yes`],
    async run(ctx) {
      const backup = await readJsonInput(ctx.positionals[0]);
      if (backup?.format !== 'mcp-shelf-backup') throw usageError('Not a Shelf backup (missing "format": "mcp-shelf-backup").', `To add connections from an mcpServers file use \`${BIN} import\`.`);
      requireYes(ctx, `Restoring replaces every connection, approval, setting and profile with the ${backup.servers?.length ?? 0} connection(s) in the backup.`);
      await ctx.client().api('POST', 'restore', backup);
      return {
        data: { restored: true, connections: backup.servers.length, profiles: backup.profiles.length },
        text: lines(`Restored ${backup.servers.length} connection(s) and ${backup.profiles.length} profile(s).`, nextBlock([`${BIN} doctor`]))
      };
    }
  },
  {
    name: 'import',
    group: 'backup',
    summary: 'Add connections from an `mcpServers` JSON config (Claude/Cursor/Antigravity style) without touching existing ones.',
    details: 'Inline env values and headers are rejected: env keys become forwarded variable names and credentials go through --bearer-env / OAuth.',
    args: [{ name: 'file', required: true }],
    options: {
      'plain-urls': { type: 'boolean', desc: 'Store remote URLs unencrypted (default: encrypt them).' },
      refresh: { type: 'boolean', desc: 'Fetch tools from each imported connection.' }
    },
    examples: [`${BIN} import ~/.cursor/mcp.json --refresh`, `cat mcp.json | ${BIN} import -`],
    async run(ctx) {
      const client = ctx.client();
      const payload = await readJsonInput(ctx.positionals[0]);
      if (payload?.format === 'mcp-shelf-backup') throw usageError('This is a Shelf backup.', `Use \`${BIN} restore ${ctx.positionals[0]} --yes\`.`);
      const entries = payload?.mcpServers ?? payload?.servers;
      if (!entries || typeof entries !== 'object') throw usageError('Expected a JSON object with an "mcpServers" map.');
      const before = new Set((await client.state()).servers.map((s) => s.id));
      const r = await client.api('POST', 'servers/import', { mcpServers: entries, protectRemoteUrls: !ctx.values['plain-urls'] });
      let st = await client.state({ fresh: true });
      const added = st.servers.filter((s) => !before.has(s.id)).map((s) => s.id);
      const errors = {};
      if (ctx.values.refresh) {
        for (const id of added) {
          const s = st.servers.find((x) => x.id === id);
          if (s.enabled && canRefresh(s)) {
            const e = await refreshQuietly(client, id);
            if (e) errors[id] = e;
          }
        }
        st = await client.state({ fresh: true });
      }
      const sums = st.servers.filter((s) => added.includes(s.id)).map(serverSummary);
      return {
        data: { imported: r.imported, servers: sums, refreshErrors: errors },
        text: lines(
          `Imported ${r.imported} connection(s): ${added.join(', ')}`,
          ctx.values.refresh
            ? ['', table(sums, [['ID', (s) => s.id], ['STATUS', (s) => s.status], ['FOUND', (s) => s.tools.discovered], ['NOTES', serverNotes]])]
            : null,
          nextBlock(ctx.values.refresh ? [`${BIN} tool list --state pending`] : [`${BIN} server refresh --all`, `${BIN} tool list --state pending`])
        )
      };
    }
  },

  // ---- admin -----------------------------------------------------------------
  {
    name: 'settings get',
    group: 'admin',
    summary: 'Show gateway settings.',
    examples: [`${BIN} settings get`],
    async run(ctx) {
      const st = await ctx.client().state();
      return { data: st.settings, text: settingsText(st.settings) };
    }
  },
  {
    name: 'settings set',
    group: 'admin',
    summary: 'Change gateway settings.',
    options: {
      'log-limit': { type: 'string', value: 'N', desc: 'Activity log entries kept in memory (0-2000, 0 disables).' },
      'log-details': { type: 'string', value: 'on|off', desc: 'Record redacted argument/result previews.' },
      'idle-minutes': { type: 'string', value: 'N', desc: 'Stop idle stdio upstreams after N minutes (0 never, max 1440).' },
      'strict-drift': { type: 'string', value: 'on|off', desc: 'Block approved tools whose definition changed until re-approved.' }
    },
    examples: [`${BIN} settings set --idle-minutes 30 --log-details on`],
    async run(ctx) {
      const v = ctx.values;
      const patch = {};
      if (v['log-limit'] !== undefined) patch.logLimit = parseIntArg(v['log-limit'], '--log-limit', 0, 2000);
      if (v['log-details'] !== undefined) patch.logDetails = parseBool(v['log-details'], '--log-details');
      if (v['idle-minutes'] !== undefined) patch.idleMinutes = parseIntArg(v['idle-minutes'], '--idle-minutes', 0, 1440);
      if (v['strict-drift'] !== undefined) patch.strictSchemaDrift = parseBool(v['strict-drift'], '--strict-drift');
      if (!Object.keys(patch).length) throw usageError('Nothing to change.', `See \`${BIN} help settings set\`.`);
      const r = await ctx.client().api('PUT', 'settings', patch);
      return { data: r.settings, text: settingsText(r.settings) };
    }
  },
  {
    name: 'meta get',
    group: 'admin',
    summary: 'Show the descriptions of the three meta-tools agents see (list_mcps, search_tool, call_tool).',
    examples: [`${BIN} meta get`],
    async run(ctx) {
      const st = await ctx.client().state();
      const data = Object.fromEntries(Object.keys(st.defaults).map((k) => [k, { description: st.descriptions[k], isDefault: st.descriptions[k] === st.defaults[k] }]));
      return {
        data,
        text: Object.entries(data).map(([k, d]) => `${k}${d.isDefault ? ' (default)' : ''}:\n  ${d.description}`).join('\n\n')
      };
    }
  },
  {
    name: 'meta set',
    group: 'admin',
    summary: 'Replace the description of one meta-tool.',
    args: [{ name: 'meta_tool', required: true }],
    options: {
      text: { type: 'string', value: 'TEXT', desc: 'New description (max 2400 chars).' },
      file: { type: 'string', value: 'PATH', desc: 'Read the description from a file, or - for stdin.' }
    },
    examples: [`${BIN} meta set search_tool --file search-tool.txt`],
    async run(ctx) {
      const name = ctx.positionals[0];
      const client = ctx.client();
      const st = await client.state();
      if (!Object.hasOwn(st.defaults, name)) throw usageError(`Unknown meta-tool "${name}". Use one of: ${Object.keys(st.defaults).join(', ')}.`);
      if ((ctx.values.text === undefined) === (ctx.values.file === undefined)) throw usageError('Pass exactly one of --text or --file.');
      const text = (ctx.values.text ?? (await readInput(ctx.values.file))).trim();
      if (!text) throw usageError('The description is empty.', `Use \`${BIN} meta reset ${name}\` to restore the default.`);
      await client.api('PUT', 'descriptions', { ...st.descriptions, [name]: text });
      return { data: { [name]: text }, text: `Updated the ${name} description.` };
    }
  },
  {
    name: 'meta reset',
    group: 'admin',
    summary: 'Restore one meta-tool description (or all) to the default.',
    args: [{ name: 'meta_tool' }],
    examples: [`${BIN} meta reset search_tool`, `${BIN} meta reset`],
    async run(ctx) {
      const client = ctx.client();
      const st = await client.state();
      const name = ctx.positionals[0];
      if (name && !Object.hasOwn(st.defaults, name)) throw usageError(`Unknown meta-tool "${name}".`);
      const next = name ? { ...st.descriptions, [name]: st.defaults[name] } : { ...st.defaults };
      await client.api('PUT', 'descriptions', next);
      return { data: { reset: name ? [name] : Object.keys(st.defaults) }, text: `Reset ${name || 'all meta-tool'} description${name ? '' : 's'} to default.` };
    }
  },
  {
    name: 'logs',
    group: 'admin',
    summary: 'Show the activity log (agent and playground calls, newest first).',
    options: {
      limit: { type: 'string', short: 'n', value: 'N', desc: 'Entries to show (default 50).' },
      server: { type: 'string', value: 'ID', desc: 'Only calls targeting this connection.' },
      status: { type: 'string', value: 'STATUS', desc: 'Only entries with this status (ok, error, blocked, ...).' },
      follow: { type: 'boolean', short: 'f', desc: 'Keep printing new entries (Ctrl+C to stop).' }
    },
    examples: [`${BIN} logs -n 20`, `${BIN} logs --server github --status error`, `${BIN} logs -f`],
    async run(ctx) {
      const v = ctx.values;
      const limit = parseIntArg(v.limit ?? 50, '--limit', 1, 2000);
      const client = ctx.client();
      const match = (e) =>
        (!v.server || String(e.target || '').split('/')[0] === v.server) && (!v.status || e.status === v.status);
      const fetchLogs = async () => (await client.api('GET', 'logs')).logs.filter(match);
      const logs = (await fetchLogs()).slice(0, limit);
      if (!v.follow) return { data: logs, text: logs.length ? logText([...logs].reverse()) : 'No activity yet.' };
      const print = (entries) => {
        if (!entries.length) return;
        process.stdout.write((ctx.json ? entries.map((e) => JSON.stringify(e)).join('\n') : logText(entries)) + '\n');
      };
      print([...logs].reverse());
      let last = logs[0]?.id ?? 0;
      for (;;) {
        await sleep(2000);
        const fresh = (await fetchLogs()).filter((e) => e.id > last);
        if (fresh.length) {
          last = fresh[0].id;
          print(fresh.reverse());
        }
      }
    }
  },
  {
    name: 'logs clear',
    group: 'admin',
    summary: 'Clear the in-memory activity log.',
    examples: [`${BIN} logs clear`],
    async run(ctx) {
      await ctx.client().api('DELETE', 'logs');
      return { data: { cleared: true }, text: 'Cleared the activity log.' };
    }
  },
  {
    name: 'tasks',
    group: 'admin',
    summary: 'List MCP async tasks (long-running call_tool requests).',
    examples: [`${BIN} tasks`],
    async run(ctx) {
      const r = await ctx.client().api('GET', 'tasks');
      return {
        data: r.tasks,
        text: r.tasks.length
          ? table(r.tasks, [
              ['TASK_ID', (t) => t.taskId],
              ['STATUS', (t) => t.status],
              ['TOOL', (t) => t.toolId],
              ['PROFILE', (t) => t.profileId || '-'],
              ['CREATED', (t) => t.createdAt]
            ])
          : 'No tasks.'
      };
    }
  },
  {
    name: 'tasks cancel',
    group: 'admin',
    summary: 'Cancel a running async task.',
    args: [{ name: 'task_id', required: true }],
    examples: [`${BIN} tasks cancel task_0123456789abcdef0123`],
    async run(ctx) {
      const id = ctx.positionals[0];
      if (!/^task_[0-9a-f]{20}$/.test(id)) throw usageError('Task IDs look like task_ followed by 20 hex characters.');
      const r = await ctx.client().api('POST', `tasks/${id}/cancel`);
      return { data: r.task, text: `Cancelled ${id} (status: ${r.task?.status}).` };
    }
  },
  {
    name: 'config',
    group: 'admin',
    summary: 'Print the local config.json path.',
    examples: [`${BIN} config`],
    async run() {
      const file = path.join(dirFromEnv(), 'config.json');
      return { data: { path: file }, text: file };
    }
  },

  // ---- meta ------------------------------------------------------------------
  {
    name: 'help',
    group: 'meta',
    summary: 'Show help for all commands or one command. --json prints a machine-readable manifest.',
    usage: '[<command>...] [--json | --markdown]',
    args: [{ name: 'command', variadic: true }],
    options: { markdown: { type: 'boolean', desc: 'Print the full CLI reference as Markdown.' } },
    examples: [`${BIN} help`, `${BIN} help tool approve`, `${BIN} help --json`],
    async run(ctx) {
      if (ctx.values.markdown) return { raw: renderMarkdown() };
      if (ctx.positionals.length) {
        const found = lookup(ctx.positionals);
        if (found.cmd && found.used === ctx.positionals.length) {
          return { data: manifestEntry(found.cmd), text: renderCommandHelp(found.cmd) };
        }
        if (found.group) return { data: manifest().commands.filter((c) => c.command.startsWith(found.group + ' ')), text: renderGroupHelp(found.group) };
        throw unknownCommand(ctx.positionals);
      }
      return { data: manifest(), text: renderOverview() };
    }
  },
  {
    name: 'version',
    group: 'meta',
    summary: 'Print the CLI version.',
    examples: [`${BIN} version`],
    async run() {
      return { data: { version: APP_VERSION, node: process.versions.node }, text: APP_VERSION };
    }
  }
];

function doctorResult(checks) {
  const failed = checks.filter((c) => c.level === 'error').length;
  const icon = { ok: '✓', info: '·', warn: '!', error: '✗' };
  return {
    exitCode: failed ? EXIT.FAIL : EXIT.OK,
    data: { ok: failed === 0, checks },
    text: lines(
      checks.map((c) => `${icon[c.level]} ${c.check.padEnd(22)} ${c.message}${c.fix ? `\n  ${''.padEnd(22)} fix: ${c.fix}` : ''}`),
      '',
      failed ? `${failed} problem(s) found.` : 'No problems found.'
    )
  };
}

async function profileServers(client, values) {
  if (!values?.length) return [];
  const ids = [...new Set(values.flatMap((x) => x.split(',')).map((x) => x.trim()).filter(Boolean))];
  const known = new Set((await client.state()).servers.map((s) => s.id));
  for (const id of ids) {
    checkId(id);
    if (!known.has(id)) throw usageError(`Unknown connection "${id}".`, `Run \`${BIN} server list\`.`);
  }
  return ids;
}

const settingsText = (s) =>
  lines(
    `log-limit     ${s.logLimit}`,
    `log-details   ${s.logDetails ? 'on' : 'off'}`,
    `idle-minutes  ${s.idleMinutes}`,
    `strict-drift  ${s.strictSchemaDrift ? 'on' : 'off'}`
  );

const logText = (entries) =>
  entries
    .map((e) =>
      [
        String(e.at || '').replace('T', ' ').replace(/\.\d+Z$/, 'Z'),
        String(e.status || '').padEnd(7),
        String(e.source || '').padEnd(10),
        String(e.action || '').padEnd(11),
        e.target || '',
        e.durationMs !== undefined ? `${e.durationMs}ms` : '',
        e.detail ? '— ' + truncate(e.detail, 80) : ''
      ]
        .filter(Boolean)
        .join('  ')
    )
    .join('\n');

// ---------------------------------------------------------------------------
// stdio bridge & shutdown
// ---------------------------------------------------------------------------

function onShutdown(fn) {
  let closed = false;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
      if (closed) return;
      closed = true;
      try {
        await fn();
      } finally {
        process.exit(0);
      }
    });
  }
}

async function runStdioBridge() {
  const [{ StdioServerTransport }, { ToolListChangedNotificationSchema }, { createMcp, httpClient, newClient, safeClose }] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/stdio.js'),
    import('@modelcontextprotocol/sdk/types.js'),
    import('./catalog.mjs')
  ]);
  const { portFromEnv } = await import('./config.mjs');
  let secret;
  try {
    secret = JSON.parse(fs.readFileSync(path.join(dirFromEnv(), 'config.json'), 'utf8')).token;
  } catch {
    throw new CliError('Start MCP Shelf first (mcp-shelf start).', { code: EXIT.UNREACHABLE });
  }
  if (!/^[a-f0-9]{64}$/.test(secret || '')) throw new CliError('Invalid local gateway token.');
  const c = newClient();
  await c.connect(httpClient('http://127.0.0.1:' + portFromEnv() + '/mcp', { Authorization: 'Bearer ' + secret }), { timeout: 5000 });
  const s = createMcp(
    (r) => c.listTools(r.params || {}, { timeout: 60_000 }),
    (params, e) => c.callTool(params, undefined, { timeout: 140_000, signal: e.signal }),
    { instructions: c.getInstructions(), listChanged: true }
  );
  await s.connect(new StdioServerTransport());
  c.setNotificationHandler(ToolListChangedNotificationSchema, () => s.sendToolListChanged());
  process.stdin.once('end', () => void safeClose(c));
  onShutdown(async () => {
    await safeClose(s);
    await safeClose(c);
  });
}

// ---------------------------------------------------------------------------
// Help, manifest & Markdown reference (all generated from COMMANDS)
// ---------------------------------------------------------------------------

const GLOBAL_OPTIONS = {
  json: { type: 'boolean', desc: 'Machine-readable JSON on stdout. Errors become {"error":{message,exitCode,hint}}.' },
  gateway: { type: 'string', value: 'URL', desc: 'Target MCP Shelf (default: MCP_SHELF_URL, then the `login` default, then http://127.0.0.1:$MCP_SHELF_PORT).' },
  help: { type: 'boolean', short: 'h', desc: 'Show help for the command.' }
};

const ALIASES = { servers: 'server', connection: 'server', connections: 'server', tools: 'tool', profiles: 'profile', descriptions: 'meta', backup: 'export', '--version': 'version', '-v': 'version' };

export const ENV_VARS = {
  MCP_SHELF_URL: 'Target gateway URL for admin commands.',
  MCP_SHELF_ADMIN_PASSWORD: 'Remote-mode admin password; the CLI signs in automatically when it is set.',
  MCP_SHELF_HOME: 'Data directory (config.json, oauth/, server.pid, cli-sessions.json). Default ~/.config/mcp-shelf.',
  MCP_SHELF_PORT: 'Local gateway port. Default 8787.'
};

const EXIT_DOCS = {
  0: 'Success.',
  1: 'Operation failed (API error, failing doctor check, or tool returned isError).',
  2: 'Usage error (unknown command or option, missing --yes, invalid value).',
  3: 'Gateway unreachable (start it with `mcp-shelf start` or check --gateway).',
  4: 'Authentication required or rejected (run `mcp-shelf login`).'
};

const visible = () => COMMANDS.filter((c) => !c.hidden);
const BY_NAME = new Map(COMMANDS.map((c) => [c.name, c]));
const GROUP_WORDS = new Set(COMMANDS.filter((c) => c.name.includes(' ')).map((c) => c.name.split(' ')[0]));

function usageOf(cmd) {
  if (cmd.usage !== undefined) return `${BIN} ${cmd.name} ${cmd.usage}`.trim();
  const args = (cmd.args || []).map((a) => {
    const n = `<${a.name}>${a.variadic ? '...' : ''}`;
    return a.required ? n : `[${n}]`;
  });
  const opts = Object.keys(cmd.options || {}).length ? '[options]' : '';
  return [BIN, cmd.name, ...args, opts].filter(Boolean).join(' ');
}

const flagOf = (name, o) => `${o.short ? `-${o.short}, ` : ''}--${name}${o.type === 'string' ? ` <${o.value || 'value'}>` : ''}`;

function renderCommandHelp(cmd) {
  const opts = Object.entries(cmd.options || {});
  const width = Math.max(0, ...opts.map(([n, o]) => flagOf(n, o).length));
  return lines(
    `Usage: ${usageOf(cmd)}`,
    '',
    cmd.summary,
    cmd.details ? ['', cmd.details] : null,
    opts.length ? ['', 'Options:', opts.map(([n, o]) => `  ${flagOf(n, o).padEnd(width)}  ${o.desc}${o.multiple ? ' (repeatable)' : ''}`)] : null,
    cmd.examples?.length ? ['', 'Examples:', cmd.examples.map((e) => '  ' + e)] : null,
    '',
    'Global: --json, --gateway <URL>, -h/--help'
  );
}

function renderGroupHelp(word) {
  const cmds = visible().filter((c) => c.name === word || c.name.startsWith(word + ' '));
  const width = Math.max(...cmds.map((c) => c.name.length));
  return lines(`Commands under "${word}":`, cmds.map((c) => `  ${BIN} ${c.name.padEnd(width)}  ${c.summary}`), '', `Run \`${BIN} help ${word} <subcommand>\` for options.`);
}

function renderOverview() {
  const width = Math.max(...visible().map((c) => c.name.length));
  return lines(
    `MCP Shelf CLI ${APP_VERSION} — every workbench action, scriptable by humans and AI agents.`,
    '',
    `Usage: ${BIN} <command> [options] [--json] [--gateway URL]`,
    GROUPS.map(([g, title]) => {
      const cmds = visible().filter((c) => c.group === g);
      return cmds.length ? ['', `${title}:`, cmds.map((c) => `  ${c.name.padEnd(width)}  ${c.summary}`)] : null;
    }),
    '',
    'Global options:',
    Object.entries(GLOBAL_OPTIONS).map(([n, o]) => `  ${flagOf(n, o).padEnd(16)}  ${o.desc}`),
    '',
    'Exit codes: 0 ok · 1 failed · 2 usage error · 3 gateway unreachable · 4 auth required',
    '',
    `\`${BIN} help <command>\` shows options and examples. \`${BIN} help --json\` prints a machine-readable manifest.`,
    `Running \`${BIN}\` with no command starts the gateway in the foreground (same as \`${BIN} serve\`).`
  );
}

function manifestEntry(cmd) {
  return {
    command: cmd.name,
    group: cmd.group,
    summary: cmd.summary,
    ...(cmd.details ? { details: cmd.details } : {}),
    usage: usageOf(cmd),
    args: (cmd.args || []).map((a) => ({ name: a.name, required: Boolean(a.required), variadic: Boolean(a.variadic) })),
    options: Object.entries(cmd.options || {}).map(([n, o]) => ({
      flag: '--' + n,
      ...(o.short ? { short: '-' + o.short } : {}),
      type: o.type,
      ...(o.multiple ? { multiple: true } : {}),
      ...(o.value ? { value: o.value } : {}),
      description: o.desc
    })),
    destructive: Boolean(cmd.options?.yes),
    examples: cmd.examples || []
  };
}

function manifest() {
  return {
    name: BIN,
    version: APP_VERSION,
    description: 'CLI for the MCP Shelf gateway. Admin commands call the same REST API as the web workbench.',
    conventions: {
      json: 'Add --json to any command for structured stdout. Errors in --json mode are printed to stdout as {"error":{...}} with a non-zero exit code.',
      destructive: 'Commands that delete, rotate or replace data refuse to run without --yes.',
      secrets: 'Passwords and Bearer tokens are read from stdin, files or environment variables, never from flag values.',
      target: 'Admin commands target --gateway, then MCP_SHELF_URL, then the `login` default, then http://127.0.0.1:$MCP_SHELF_PORT.'
    },
    globalOptions: Object.entries(GLOBAL_OPTIONS).map(([n, o]) => ({ flag: '--' + n, type: o.type, description: o.desc })),
    env: ENV_VARS,
    exitCodes: EXIT_DOCS,
    commands: visible().map(manifestEntry)
  };
}

export function renderMarkdown() {
  const out = [
    '# MCP Shelf CLI reference',
    '',
    `> Generated by \`${BIN} help --markdown\` (v${APP_VERSION}). Do not edit by hand.`,
    '',
    'Admin commands call the same REST API as the web workbench, so approval locks, cache invalidation and `tools/list_changed` notifications behave exactly as in the UI.',
    '',
    '## Conventions',
    '',
    ...Object.entries(manifest().conventions).map(([k, v]) => `- **${k}**: ${v}`),
    '',
    '## Global options',
    '',
    '| Option | Description |',
    '|---|---|',
    ...Object.entries(GLOBAL_OPTIONS).map(([n, o]) => `| \`${flagOf(n, o)}\` | ${o.desc.replaceAll('|', '\\|')} |`),
    '',
    '## Environment',
    '',
    '| Variable | Purpose |',
    '|---|---|',
    ...Object.entries(ENV_VARS).map(([k, v]) => `| \`${k}\` | ${v} |`),
    '',
    '## Exit codes',
    '',
    '| Code | Meaning |',
    '|---|---|',
    ...Object.entries(EXIT_DOCS).map(([k, v]) => `| ${k} | ${v} |`),
    ''
  ];
  for (const [g, title] of GROUPS) {
    const cmds = visible().filter((c) => c.group === g);
    if (!cmds.length) continue;
    out.push(`## ${title}`, '');
    for (const c of cmds) {
      out.push(`### \`${BIN} ${c.name}\``, '', c.summary + (c.details ? ' ' + c.details : ''), '', '```sh', usageOf(c), '```', '');
      const opts = Object.entries(c.options || {});
      if (opts.length) {
        out.push('| Option | Description |', '|---|---|');
        for (const [n, o] of opts) out.push(`| \`${flagOf(n, o)}\` | ${o.desc.replaceAll('|', '\\|')}${o.multiple ? ' (repeatable)' : ''} |`);
        out.push('');
      }
      if (c.examples?.length) out.push('```sh', ...c.examples, '```', '');
    }
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

function lookup(words) {
  const w = words.map((x, i) => (i === 0 ? ALIASES[x] || x : x));
  if (w.length >= 2 && BY_NAME.has(`${w[0]} ${w[1]}`)) return { cmd: BY_NAME.get(`${w[0]} ${w[1]}`), used: 2 };
  if (w.length >= 1 && BY_NAME.has(w[0])) return { cmd: BY_NAME.get(w[0]), used: 1 };
  if (GROUP_WORDS.has(w[0])) return { group: w[0], used: 1 };
  return {};
}

function unknownCommand(words) {
  const tried = words.slice(0, 2).join(' ');
  const pool = visible().map((c) => c.name);
  const near = pool.filter((n) => n.startsWith(words[0]) || n.includes(words[words.length - 1] || '\0')).slice(0, 5);
  return usageError(`Unknown command "${tried}".`, near.length ? `Did you mean: ${near.join(', ')}? Run \`${BIN} help\`.` : `Run \`${BIN} help\`.`);
}

function toParseArgs(options) {
  return Object.fromEntries(
    Object.entries(options).map(([n, o]) => [n, { type: o.type, ...(o.multiple ? { multiple: true } : {}), ...(o.short ? { short: o.short } : {}) }])
  );
}

/**
 * Run the CLI. Resolves to an exit code, or null for long-running commands
 * (serve, stdio, demo) that keep the process alive.
 */
export async function runCli(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const dashdash = argv.indexOf('--');
  const json = (dashdash >= 0 ? argv.slice(0, dashdash) : argv).includes('--json');
  const write = (stream, text) => stream.write(text.endsWith('\n') ? text : text + '\n');
  try {
    const dd = argv.indexOf('--');
    const passthrough = dd >= 0 ? argv.slice(dd + 1) : [];
    const head = dd >= 0 ? argv.slice(0, dd) : argv;
    // Global flags may precede the command words.
    const lead = [];
    let i = 0;
    while (i < head.length && head[i].startsWith('-') && !ALIASES[head[i]]) {
      lead.push(head[i]);
      if (head[i] === '--gateway' && i + 1 < head.length) lead.push(head[++i]);
      i++;
    }
    const words = head.slice(i);
    let cmd;
    let rest;
    if (!words.length) {
      // Bare `mcp-shelf` (Docker CMD) serves; global flags alone show help instead of blocking.
      const servesOnly = lead.every((x) => !/^(?:-h|--help|--json|--gateway)(?:=|$)/.test(x));
      cmd = BY_NAME.get(servesOnly ? 'serve' : 'help');
      rest = lead;
    } else {
      const found = lookup(words);
      if (found.group && !found.cmd) {
        const sub = words[1];
        if (sub && !sub.startsWith('-')) throw unknownCommand(words);
        const groupCmds = manifest().commands.filter((c) => c.command === found.group || c.command.startsWith(found.group + ' '));
        write(stdout, json ? JSON.stringify(groupCmds, null, 2) : renderGroupHelp(found.group));
        return EXIT.OK;
      }
      if (!found.cmd) throw unknownCommand(words);
      cmd = found.cmd;
      rest = [...lead, ...words.slice(found.used)];
    }
    let parsed;
    try {
      parsed = parseArgs({ args: rest, options: toParseArgs({ ...GLOBAL_OPTIONS, ...(cmd.options || {}) }), allowPositionals: true, strict: true });
    } catch (err) {
      throw usageError(err.message.replace(/\. To specify a positional argument.*$/s, '.'), `Run \`${BIN} help ${cmd.name}\`.`);
    }
    const { values, positionals } = parsed;
    if (values.help && cmd.name !== 'help') {
      write(stdout, json ? JSON.stringify(manifestEntry(cmd), null, 2) : renderCommandHelp(cmd));
      return EXIT.OK;
    }
    const specArgs = cmd.args || [];
    const required = specArgs.filter((a) => a.required).length;
    const variadic = specArgs.some((a) => a.variadic);
    if (positionals.length < required) throw usageError(`Missing <${specArgs[positionals.length].name}>.`, `Usage: ${usageOf(cmd)}`);
    if (!variadic && positionals.length > specArgs.length) {
      throw usageError(`Unexpected argument "${positionals[specArgs.length]}".`, `Usage: ${usageOf(cmd)}`);
    }
    if (passthrough.length && !['server add', 'server update'].includes(cmd.name)) {
      throw usageError('Arguments after `--` are only accepted by `server add` and `server update`.');
    }
    const dir = dirFromEnv();
    let target;
    let client;
    const ctx = {
      values,
      positionals,
      passthrough,
      json: Boolean(values.json),
      dir,
      target: () => (target ??= resolveTarget(values.gateway, dir)),
      client: () => (client ??= new AdminClient({ url: ctx.target().url, dir }))
    };
    const result = await cmd.run(ctx);
    if (result?.keepAlive) return null;
    if (result?.raw !== undefined) stdout.write(result.raw);
    else if (ctx.json) write(stdout, JSON.stringify(result?.data ?? null, null, 2));
    else if (result?.text) write(stdout, result.text);
    return result?.exitCode ?? EXIT.OK;
  } catch (err) {
    const e = err instanceof CliError ? err : new CliError(err?.message || String(err));
    if (json) {
      write(stdout, JSON.stringify({ error: { message: e.message, exitCode: e.exitCode, ...(e.status ? { status: e.status } : {}), ...(e.hint ? { hint: e.hint } : {}), ...(e.data ? { data: e.data } : {}) } }, null, 2));
    } else {
      write(stderr, `${BIN}: ${e.message}${e.hint ? `\nhint: ${e.hint}` : ''}`);
    }
    return e.exitCode;
  }
}
