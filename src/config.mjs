import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const APP_NAME = 'mcp-shelf';
export const APP_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const CONFIG_VERSION = 2;
export const DEFAULT_PORT = 8787;
export const CLI_PATH = fileURLToPath(new URL('./main.mjs', import.meta.url));
export const DEFAULT_DIR = () => path.join(os.homedir(), '.config', APP_NAME);
export const dirFromEnv = () => path.resolve(process.env.MCP_SHELF_HOME || DEFAULT_DIR());

export function portFromEnv() {
  const n = Number(process.env.MCP_SHELF_PORT || DEFAULT_PORT);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error('Invalid MCP_SHELF_PORT');
  }
  return n;
}

export function modeFromEnv() {
  const m = String(process.env.MCP_SHELF_MODE || 'local').trim().toLowerCase();
  if (!['local', 'remote'].includes(m)) {
    throw new Error('Invalid MCP_SHELF_MODE (expected "local" or "remote")');
  }
  return m;
}

export function hostFromEnv(mode = modeFromEnv()) {
  const h = String(process.env.MCP_SHELF_HOST || '').trim();
  if (h) return h;
  return mode === 'remote' ? '0.0.0.0' : '127.0.0.1';
}

export function publicUrlFromEnv() {
  const raw = String(process.env.MCP_SHELF_PUBLIC_URL || '').trim();
  if (!raw) return '';
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('Invalid MCP_SHELF_PUBLIC_URL');
  }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) {
    throw new Error('MCP_SHELF_PUBLIC_URL must be a clean http(s) origin without credentials or query.');
  }
  return u.origin + u.pathname.replace(/\/+$/, '');
}

export const adminPasswordFromEnv = () => String(process.env.MCP_SHELF_ADMIN_PASSWORD || '');

export function oauthAccessTtlSecondsFromEnv() {
  const raw = String(process.env.MCP_SHELF_OAUTH_ACCESS_TTL_SECONDS ?? '86400').trim();
  const ttl = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(ttl) || ttl > 2_592_000) {
    throw new Error('MCP_SHELF_OAUTH_ACCESS_TTL_SECONDS must be an integer from 1 to 2592000.');
  }
  return ttl;
}

export const rec = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
export const serverId = /^[a-z][a-z0-9_-]{0,47}$/;
export const toolName = /^[A-Za-z0-9_.-]{1,128}$/;
export const envName = /^(?!(?:constructor|prototype|__proto__)$)[A-Za-z_][A-Za-z0-9_]*$/;
export const toolId = /^[a-z][a-z0-9_-]{0,47}\/[A-Za-z0-9_.-]{1,128}$/;
const sealedCredential = /^v1\.[\w-]{16}\.[\w-]{22}\.[\w-]{1,25000}$/;
const bearerEnvReference = /^\$\{([^{}]*)\}$/;
const headerName = /^[!#$%&'*+.^_`|~0-9a-z-]{1,80}$/;
const reservedHeaders = new Set([
  'accept', 'accept-encoding', 'authorization', 'connection', 'content-encoding',
  'content-length', 'content-type', 'cookie', 'expect', 'forwarded', 'host',
  'keep-alive', 'last-event-id', 'origin', 'set-cookie', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'via'
]);

function headerEntries(headers) {
  if (!rec(headers) || Object.keys(headers).length > 12) throw fail('Enter up to 12 custom headers as a JSON object.');
  const entries = new Map();
  for (const [rawName, value] of Object.entries(headers)) {
    const name = rawName.trim().toLowerCase();
    if (!headerName.test(name) || /^(?:mcp-|proxy-|sec-|x-forwarded-)/.test(name) || reservedHeaders.has(name)) {
      throw fail('A custom header name is invalid or reserved by HTTP, MCP, or authentication.');
    }
    if (entries.has(name)) throw fail('Custom header names must be unique.');
    entries.set(name, value);
  }
  return [...entries].sort(([a], [b]) => a.localeCompare(b));
}

export const token = () => randomBytes(32).toString('hex');
export const jsz = (x) => Buffer.byteLength(JSON.stringify(x));
export const same = (a, b) =>
  typeof a === 'string' &&
  a.length === b.length &&
  Buffer.byteLength(a) === Buffer.byteLength(b) &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));

export const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });

export const limited = (x, label, n, required = false) => {
  if (x === undefined && !required) return '';
  if (typeof x !== 'string' || x.length > n || x.includes('\0') || (required && !x.trim())) {
    throw fail('Invalid field: ' + label);
  }
  return x.trim();
};

export const array = (a, check, label, n) => {
  if (a === undefined) return [];
  if (!Array.isArray(a) || a.length > n || a.some((x) => typeof x !== 'string' || !check(x))) {
    throw fail('Invalid field: ' + label);
  }
  return a;
};

export const defaults = {
  list_mcps:
    'List enabled upstream MCP servers proxied by MCP Shelf and a preview of approved tools. Use MCP Shelf search_tool to discover tools and MCP Shelf call_tool to invoke them.',
  search_tool:
    'Search approved upstream MCP tools proxied by MCP Shelf by keyword or exact tool_id. Returns matching tools with their full inputSchema by default (pass include_schema=false for compact names only). Important: returned tool_ids (like "context7/query-docs") are NOT host tools — always invoke them through MCP Shelf call_tool({ tool_id, arguments }).',
  call_tool:
    'Proxy-invoke one approved upstream tool behind MCP Shelf using { tool_id, arguments } where tool_id is the exact "server/tool" ID and arguments match the inputSchema returned by MCP Shelf search_tool. Never guess parameter names. Obtain needed user approval for writes and never blindly retry a failed write.'
};

export const defaultSettings = {
  logLimit: 200,
  logDetails: false,
  idleMinutes: 10,
  strictSchemaDrift: true
};

export function normalizeSettings(v) {
  if (v === undefined || v === null) return { ...defaultSettings };
  if (!rec(v)) throw fail('Invalid settings object.');
  const logLimit = v.logLimit === undefined ? defaultSettings.logLimit : Number(v.logLimit);
  if (!Number.isInteger(logLimit) || logLimit < 0 || logLimit > 2000) {
    throw fail('logLimit must be an integer between 0 and 2000.');
  }
  const idleMinutes = v.idleMinutes === undefined ? defaultSettings.idleMinutes : Number(v.idleMinutes);
  if (!Number.isInteger(idleMinutes) || idleMinutes < 0 || idleMinutes > 1440) {
    throw fail('idleMinutes must be an integer between 0 and 1440.');
  }
  const logDetails = v.logDetails === undefined ? defaultSettings.logDetails : Boolean(v.logDetails);
  const strictSchemaDrift =
    v.strictSchemaDrift === undefined ? defaultSettings.strictSchemaDrift : Boolean(v.strictSchemaDrift);
  return { logLimit, logDetails, idleMinutes, strictSchemaDrift };
}

export function descriptions(v) {
  if (!rec(v)) throw fail('Invalid meta-tool descriptions.');
  return Object.fromEntries(
    Object.entries(defaults).map(([k, d]) => [k, limited(v[k], k, 2400) || d])
  );
}

const BLOCKED_ENV_NAMES = /^(?:MCP_SHELF_|NODE_OPTIONS$|LD_PRELOAD$|LD_LIBRARY_PATH$|DYLD_)/;
const isAllowedEnvName = (x) => envName.test(x) && !BLOCKED_ENV_NAMES.test(x);
const CREDENTIAL_QUERY_NAME =
  /(?:token|secret|password|passwd|authorization|cookie|credentials?|signature|(?:api|auth|access|private|secret|secretaccess|subscription)key(?:id)?|sessionid)$|^(?:ak|sk|key|auth|pwd|sig|jwt|bearer|session|code)$/;

function remoteUrl(value, isPrivate = false) {
  let url;
  try {
    url = new URL(limited(value, 'URL', 1800, true));
  } catch {
    throw fail('Enter a valid MCP URL.');
  }
  const allowedHttp = url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname));
  if (url.username || url.password || url.href.includes('#') || !allowedHttp) {
    throw fail('Use HTTPS or loopback HTTP with no user information or fragment.');
  }
  if (!isPrivate) {
    for (const name of url.searchParams.keys()) {
      const key = name.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '');
      if (CREDENTIAL_QUERY_NAME.test(key)) {
        throw fail('Protect the remote URL or configure credentials separately. Public URLs only support public query options.');
      }
    }
  }
  return url.href;
}

export function source(v) {
  if (!rec(v) || typeof v.id !== 'string' || !serverId.test(v.id)) {
    throw fail('Connection ID must start with a lowercase letter and contain only a-z, 0-9, -, _.');
  }
  const overrides = Object.create(null);
  const raw = v.overrides ?? {};
  if (!rec(raw) || Object.keys(raw).length > 500) {
    throw fail('Invalid tool description overrides.');
  }
  for (const [k, val] of Object.entries(raw)) {
    if (!toolName.test(k)) throw fail('Invalid tool name in overrides.');
    const d = limited(val, k, 2400);
    if (d) overrides[k] = d;
  }
  const approvedHashes = Object.create(null);
  const rawHashes = v.approvedHashes ?? {};
  if (!rec(rawHashes) || Object.keys(rawHashes).length > 500) {
    throw fail('Invalid approvedHashes map.');
  }
  for (const [k, val] of Object.entries(rawHashes)) {
    if (!toolName.test(k)) throw fail('Invalid tool name in approvedHashes.');
    if (typeof val === 'string' && /^[0-9a-f]{12}$/.test(val)) {
      approvedHashes[k] = val;
    }
  }
  const allowlist = [...new Set(array(v.allowlist, (x) => toolName.test(x), 'allowlist', 500))];
  // Keep approvedHashes pruned to tools currently in allowlist
  for (const k of Object.keys(approvedHashes)) {
    if (!allowlist.includes(k)) delete approvedHashes[k];
  }
  const common = {
    id: v.id,
    label: limited(v.label, 'label', 100) || v.id,
    description: limited(v.description, 'description', 1000),
    transport: v.transport,
    enabled: v.enabled === true,
    allowlist,
    approvedHashes,
    overrides
  };
  if (v.transport === 'stdio') {
    const command = limited(v.command, 'command', 1000, true);
    const cwd = limited(v.cwd, 'cwd', 1500);
    if (/[\r\n]/.test(command) || (cwd && !path.isAbsolute(cwd))) {
      throw fail('The command must be a single executable and the working directory must be an absolute path.');
    }
    return {
      ...common,
      command,
      cwd,
      args: array(v.args, (x) => x.length <= 4096 && !x.includes('\0'), 'args', 100),
      envKeys: [...new Set(array(v.envKeys, isAllowedEnvName, 'envKeys', 50))]
    };
  }
  if (v.transport !== 'http' && v.transport !== 'sse') {
    throw fail('Choose stdio, Streamable HTTP, or legacy HTTP+SSE.');
  }
  const privateEndpoint = v.privateEndpoint;
  if (privateEndpoint !== undefined && (
    typeof privateEndpoint !== 'string' || !sealedCredential.test(privateEndpoint)
  )) throw fail('Invalid encrypted remote URL.');
  const endpoint = privateEndpoint ? { url: '', privateEndpoint } : { url: remoteUrl(v.url) };
  const customHeaders = v.privateHeaders === undefined ? [] : headerEntries(v.privateHeaders);
  if (customHeaders.length && (v.transport !== 'http' || customHeaders.some(([, value]) =>
    value !== null && (typeof value !== 'string' || !sealedCredential.test(value))))) {
    throw fail('Invalid encrypted custom headers.');
  }
  const toolTimeoutSeconds = v.toolTimeoutSeconds;
  if (toolTimeoutSeconds !== undefined && (
    !Number.isInteger(toolTimeoutSeconds) || toolTimeoutSeconds < 30 || toolTimeoutSeconds > 120
  )) throw fail('Tool timeout must be a whole number from 30 to 120 seconds.');
  const bearerEnv = limited(v.bearerEnv, 'bearerEnv', 100);
  if (bearerEnv && !isAllowedEnvName(bearerEnv)) {
    throw fail('Invalid or protected Bearer environment variable name.');
  }
  const rawMode = v.authMode;
  const authMode =
    rawMode === 'oauth'
      ? 'oauth'
      : rawMode === 'bearer' || (!rawMode && bearerEnv)
        ? 'bearer'
        : 'none';
  const privateBearerToken = authMode === 'bearer' ? v.privateBearerToken : undefined;
  if (privateBearerToken !== undefined && (
    bearerEnv || typeof privateBearerToken !== 'string' || !sealedCredential.test(privateBearerToken)
  )) throw fail('Invalid encrypted Bearer token.');
  return {
    ...common,
    ...endpoint,
    authMode,
    ...(customHeaders.length ? { privateHeaders: Object.fromEntries(customHeaders) } : {}),
    ...(toolTimeoutSeconds !== undefined && toolTimeoutSeconds !== 30 ? { toolTimeoutSeconds } : {}),
    bearerEnv: authMode === 'bearer' ? bearerEnv : '',
    ...(privateBearerToken ? { privateBearerToken } : {})
  };
}

export function importConnections(payload, existing, prepareSource) {
  const entries = rec(payload) && Object.hasOwn(payload, 'mcpServers') ? payload.mcpServers : null;
  if (!rec(entries) || !Object.keys(entries).length) {
    throw fail('Expected a JSON object with at least one connection in mcpServers.');
  }
  if (existing.length + Object.keys(entries).length > 40) {
    throw fail('Maximum 40 connections allowed.');
  }
  const used = new Set(existing.map((server) => server.id));
  return Object.entries(entries).map(([name, entry]) => {
    const slug = name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    const id = (/^[a-z]/.test(slug) ? slug : 'mcp-' + slug).slice(0, 48);
    if (!slug || !rec(entry)) throw fail('Every mcpServers entry needs a name and a configuration object.');
    if (used.has(id)) throw fail(`Connection ID ${id} already exists.`, 409);
    if (id === 'mcp-shelf' || id === 'mcp_shelf') throw fail('The Shelf connection cannot be imported into itself.');

    try {
      if (entry.command !== undefined && entry.url !== undefined) {
        throw fail('Provide one executable or one remote URL.');
      }
      const transport = entry.type === 'streamable-http'
        ? 'http'
        : entry.type ?? (entry.command !== undefined ? 'stdio' : 'http');
      if ((transport === 'stdio' && entry.url !== undefined) ||
          (transport !== 'stdio' && entry.command !== undefined)) {
        throw fail('The connection fields do not match the declared transport.');
      }
      if (entry.env !== undefined && !rec(entry.env)) throw fail('env must be an object.');
      const args = array(entry.args, (arg) => arg.length <= 4096 && !arg.includes('\0'), 'arguments', 100);
      if (args.some((arg) => /^--(?:api[-_]?key|(?:access[-_]?)?token|password|secret|authorization|headers?)(?:=|$)/i.test(arg))) {
        throw fail('Use environment variables for credentials instead of command arguments.');
      }

      const connection = prepareSource({
        id,
        label: entry.label ?? name,
        description: entry.description,
        enabled: entry.enabled !== false && entry.disabled !== true,
        transport,
        command: entry.command,
        args,
        cwd: entry.cwd,
        envKeys: Object.keys(entry.env ?? {}),
        url: entry.url,
        headers: entry.headers,
        privateUrl: payload.protectRemoteUrls === true && transport !== 'stdio'
      });
      used.add(id);
      return connection;
    } catch (err) {
      if (!err.status) throw err;
      throw fail(`${id}: ${err.message}`, err.status);
    }
  });
}

export const signature = (s) =>
  JSON.stringify([
    s.transport, s.command, s.cwd, s.args, s.envKeys, s.privateEndpoint || s.url,
    s.authMode, s.bearerEnv, s.privateBearerToken, s.privateHeaders
  ]);

function endpointKey(dir, create) {
  const keyDir = path.join(dir, 'oauth');
  const file = path.join(keyDir, '_endpoint-key.json');
  if (create && !fs.existsSync(file)) {
    fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
    const temp = path.join(keyDir, '.key-' + token());
    try {
      fs.writeFileSync(temp, JSON.stringify({ key: token() }), { flag: 'wx', mode: 0o600 });
      fs.linkSync(temp, file);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    } finally {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
  }
  const { key } = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (typeof key !== 'string' || !/^[\da-f]{64}$/.test(key)) throw new Error('Invalid remote credential key');
  return Buffer.from(key, 'hex');
}

function sealCredential(dir, scope, value) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', endpointKey(dir, true), nonce);
  cipher.setAAD(Buffer.from(scope));
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return 'v1.' + [nonce, cipher.getAuthTag(), encrypted].map(part => part.toString('base64url')).join('.');
}

function openCredential(dir, scope, sealed) {
  const [nonce, tag, data] = sealed.split('.').slice(1).map(part => Buffer.from(part, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', endpointKey(dir, false), nonce);
  decipher.setAAD(Buffer.from(scope));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

function resolveEndpoint(dir, connection) {
  if (!connection.privateEndpoint) return connection.url;
  try {
    return openCredential(dir, connection.id, connection.privateEndpoint);
  } catch {
    throw fail('The saved remote URL is unavailable. Enter it again in Edit Connection.');
  }
}

function resolveBearerToken(dir, connection) {
  if (connection.privateBearerToken) {
    try {
      return openCredential(dir, `bearer:${connection.id}`, connection.privateBearerToken);
    } catch {
      throw fail('The saved Bearer token is unavailable. Enter it again in Edit Connection.');
    }
  }
  if (!connection.bearerEnv) return '';
  const value = process.env[connection.bearerEnv];
  if (!value) throw fail(`Missing Bearer environment variable: ${connection.bearerEnv}.`);
  return value;
}

const headerScope = (id, name, endpoint) => JSON.stringify(['header', id, name, endpoint]);

function resolveHeaders(dir, connection) {
  return Object.fromEntries(Object.entries(connection.privateHeaders ?? {}).map(([name, encrypted]) => {
    if (encrypted === null) throw fail('Enter the missing custom header values in Edit Connection.');
    try {
      return [name, openCredential(dir, headerScope(connection.id, name, connection.privateEndpoint || connection.url), encrypted)];
    } catch {
      throw fail('A saved custom header is unavailable. Enter its value again in Edit Connection.');
    }
  }));
}

function prepareHeaders(dir, v, previous, endpoint) {
  const saved = previous?.privateHeaders ?? {};
  const entries = v.headers === undefined
    ? Object.keys(saved).map((name) => [name, null])
    : headerEntries(v.headers);
  if (v.transport !== 'http') {
    if (v.headers !== undefined && entries.length) throw fail('Custom headers require Streamable HTTP.');
    return undefined;
  }
  const sameEndpoint = previous && (previous.privateEndpoint || previous.url) === endpoint;
  return Object.fromEntries(entries.map(([name, raw]) => {
    const encrypted = sameEndpoint && Object.hasOwn(saved, name) ? saved[name] : null;
    if (raw === null) return [name, encrypted];
    if (typeof raw !== 'string' || raw.length > 8192 || !/^[\x20-\x7e]+$/.test(raw) || !raw.trim()) {
      throw fail('Custom header values must contain 1 to 8192 printable ASCII characters.');
    }
    const value = raw.trim();
    const scope = headerScope(v.id, name, endpoint);
    if (encrypted) {
      try {
        if (same(openCredential(dir, scope, encrypted), value)) return [name, encrypted];
      } catch {
        // Entering a replacement can repair an unreadable saved value.
      }
    }
    return [name, sealCredential(dir, scope, value)];
  }));
}

function prepareBearer(dir, v, previous) {
  if (v.authMode !== 'bearer' || (v.transport !== 'http' && v.transport !== 'sse')) return {};
  const savedToken = previous?.privateBearerToken;
  if (v.bearerToken === undefined) return { privateBearerToken: v.bearerEnv ? undefined : savedToken };
  if (typeof v.bearerToken !== 'string' || v.bearerToken.length > 8192) throw fail('Invalid Bearer token.');
  const value = v.bearerToken.trim();
  if (!value && savedToken) return { bearerEnv: '', privateBearerToken: savedToken };
  const reference = bearerEnvReference.exec(value);
  if (reference) {
    if (!isAllowedEnvName(reference[1])) throw fail('Invalid or protected Bearer environment variable name.');
    return { bearerEnv: reference[1] };
  }
  if (!/^[\x21-\x7e]+$/.test(value)) throw fail('Enter a Bearer token or an environment variable reference.');
  if (savedToken) {
    try {
      if (same(resolveBearerToken(dir, previous), value)) return { bearerEnv: '', privateBearerToken: savedToken };
    } catch {
      // A replacement can repair a saved credential whose key was lost.
    }
  }
  return { bearerEnv: '', privateBearerToken: sealCredential(dir, `bearer:${v.id}`, value) };
}

export function profile(v) {
  if (!rec(v) || typeof v.id !== 'string' || !serverId.test(v.id)) {
    throw fail('Profile ID must start with a lowercase letter and contain only a-z, 0-9, -, _.');
  }
  if (v.scope !== 'all' && v.scope !== 'selected') {
    throw fail('Profile scope must be "all" or "selected".');
  }
  const servers = [...new Set(array(v.servers, (x) => serverId.test(x), 'Profile servers', 40))];
  const tok = typeof v.token === 'string' && /^[0-9a-f]{64}$/.test(v.token) ? v.token : token();
  return {
    id: v.id,
    label: limited(v.label, 'Profile label', 100) || v.id,
    description: limited(v.description, 'Profile description', 400),
    token: tok,
    scope: v.scope,
    servers: v.scope === 'all' ? [] : servers
  };
}

export const BUILTIN_TEMPLATES = [
  {
    id: 'exa',
    label: 'Exa Search (Free)',
    description: 'Free hosted Exa web search & code context MCP (no API key required).',
    transport: 'http',
    url: 'https://mcp.exa.ai/mcp',
    authMode: 'none',
    bearerEnv: '',
    enabled: true
  },
  {
    id: 'context7',
    label: 'Context7 Docs',
    description: 'Up-to-date documentation and code examples for libraries and frameworks.',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@upstash/context7-mcp'],
    envKeys: [],
    enabled: true
  },
  {
    id: 'sequential-thinking',
    label: 'Sequential Thinking',
    description: 'Dynamic structured reasoning and step-by-step problem breakdown.',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    envKeys: [],
    enabled: true
  },
  {
    id: 'filesystem',
    label: 'Local Filesystem',
    description: 'Read and inspect files inside an allowed local directory (edit path before saving).',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '/path/to/workspace'],
    envKeys: [],
    enabled: true
  },
  {
    id: 'playwright',
    label: 'Playwright Browser',
    description: 'Headless/headed browser automation and webpage inspection via Playwright.',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    envKeys: [],
    enabled: true
  },
  {
    id: 'github',
    label: 'GitHub (Remote OAuth)',
    description: 'Official remote GitHub MCP server using OAuth 2.1 browser sign-in.',
    transport: 'http',
    url: 'https://api.githubcopilot.com/mcp/',
    authMode: 'oauth',
    bearerEnv: '',
    enabled: true
  }
];

export const demoSource = (allowlist) =>
  source({
    id: 'demo',
    label: 'Local Demo',
    description: 'Offline echo and add tools for local verification.',
    transport: 'stdio',
    command: process.execPath,
    args: [CLI_PATH, 'demo-upstream'],
    enabled: true,
    allowlist
  });

export function openConfig(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'config.json');
  try {
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          version: CONFIG_VERSION,
          token: token(),
          descriptions: defaults,
          settings: defaultSettings,
          profiles: [],
          servers: []
        },
        null,
        2
      ) + '\n',
      { flag: 'wx', mode: 0o600 }
    );
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (
    (raw.version !== 1 && raw.version !== CONFIG_VERSION) ||
    !/^[0-9a-f]{64}$/.test(raw.token || '') ||
    !Array.isArray(raw.servers) ||
    raw.servers.length > 40
  ) {
    throw new Error('Invalid gateway config.');
  }
  const rawProfiles = raw.profiles === undefined ? [] : raw.profiles;
  if (!Array.isArray(rawProfiles) || rawProfiles.length > 30) {
    throw new Error('Invalid profiles in gateway config.');
  }
  let cfg = {
    ...raw,
    version: CONFIG_VERSION,
    descriptions: descriptions(raw.descriptions),
    settings: normalizeSettings(raw.settings),
    profiles: rawProfiles.map((entry) => {
      if (raw.version === 1 && rec(entry)) {
        const legacyServers = array(entry.servers, (x) => serverId.test(x), 'Profile servers', 40);
        return profile({ ...entry, scope: legacyServers.length ? 'selected' : 'all' });
      }
      return profile(entry);
    }),
    servers: raw.servers.map(source)
  };
  if (new Set(cfg.servers.map((s) => s.id)).size !== cfg.servers.length) {
    throw new Error('Duplicate connection IDs.');
  }
  if (new Set(cfg.profiles.map((p) => p.id)).size !== cfg.profiles.length) {
    throw new Error('Duplicate profile IDs.');
  }
  const store = {
    file,
    dir,
    get: () => cfg,
    prepareSource(v, previous) {
      if (!rec(v)) throw fail('Invalid connection configuration.');
      if (typeof v.id !== 'string' || !serverId.test(v.id)) throw fail('Invalid connection ID.');
      const privateUrl = v.privateUrl === true && (v.transport === 'http' || v.transport === 'sse');
      const keepPrivateUrl = v.url === '' || v.url === undefined;
      const privateEndpoint = privateUrl
        ? (keepPrivateUrl && previous?.privateEndpoint) || sealCredential(dir, v.id, remoteUrl(v.url, true))
        : undefined;
      const bearer = prepareBearer(dir, v, previous);
      const endpoint = v.transport === 'http' ? privateEndpoint || remoteUrl(v.url) : undefined;
      const privateHeaders = prepareHeaders(dir, v, previous, endpoint);
      return source({ ...v, privateEndpoint, privateHeaders, privateBearerToken: undefined, ...bearer });
    },
    resolveEndpoint: (connection) => resolveEndpoint(dir, connection),
    resolveBearerToken: (connection) => resolveBearerToken(dir, connection),
    resolveHeaders: (connection) => resolveHeaders(dir, connection),
    save(next) {
      const temp = path.join(dir, '.save-' + token());
      try {
        fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        fs.renameSync(temp, file);
      } finally {
        if (fs.existsSync(temp)) fs.unlinkSync(temp);
      }
      cfg = next;
    }
  };
  if (raw.version === 1) {
    // Keep the original inode so a downgrade has an exact, private snapshot.
    try {
      fs.linkSync(file, path.join(dir, 'config.v1.json'));
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    store.save(cfg);
  }
  return store;
}

const BACKUP_FORMAT = 'mcp-shelf-backup';
const BACKUP_VERSION = 1;

export function createBackup(config) {
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    descriptions: config.descriptions,
    settings: config.settings,
    profiles: config.profiles.map(({ token: _token, ...profile }) => profile),
    servers: config.servers
  };
}

export function restoreBackup(backup, current) {
  if (!rec(backup) || backup.format !== BACKUP_FORMAT || backup.version !== BACKUP_VERSION) {
    throw fail('Expected a supported MCP Shelf backup file.');
  }
  if (!Array.isArray(backup.servers) || backup.servers.length > 40 ||
      !Array.isArray(backup.profiles) || backup.profiles.length > 30 ||
      !rec(backup.descriptions) || !rec(backup.settings)) {
    throw fail('Invalid MCP Shelf backup.');
  }
  const servers = backup.servers.map(source);
  const profiles = backup.profiles.map((entry) => {
    if (!rec(entry)) throw fail('Invalid access profile in backup.');
    const existing = current.profiles.find((item) => item.id === entry.id);
    return profile({ ...entry, token: existing?.token });
  });
  if (new Set(servers.map((item) => item.id)).size !== servers.length ||
      new Set(profiles.map((item) => item.id)).size !== profiles.length) {
    throw fail('Duplicate connection or profile IDs in backup.');
  }
  return {
    ...current,
    descriptions: descriptions(backup.descriptions),
    settings: normalizeSettings(backup.settings),
    profiles,
    servers
  };
}
