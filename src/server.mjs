import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHash, createHmac, scrypt, scryptSync } from 'node:crypto';
import { promisify } from 'node:util';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

const scryptAsync = promisify(scrypt);
const escHtml = (s) =>
  String(s || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
import { McpError, ErrorCode, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import {
  APP_VERSION,
  BUILTIN_TEMPLATES,
  adminPasswordFromEnv,
  createBackup,
  defaults,
  demoSource,
  descriptions,
  dirFromEnv,
  fail,
  hostFromEnv,
  importConnections,
  modeFromEnv,
  normalizeSettings,
  oauthAccessTtlSecondsFromEnv,
  openConfig,
  portFromEnv,
  profile as parseProfile,
  publicUrlFromEnv,
  rec,
  restoreBackup,
  same,
  signature,
  token,
  toolId
} from './config.mjs';
import { answer, Catalog, checks, createMcp, meta, safeClose } from './catalog.mjs';
import { OAuthStore } from './oauth.mjs';
import { ShelfOAuthServer } from './oauth_server.mjs';
import { TaskManager } from './tasks.mjs';

const MAX_MCP_EVENT_STREAMS = 128;
const MCP_EVENT_HEARTBEAT_MS = 20_000;
const TOOL_LIST_CHANGED = {
  jsonrpc: '2.0',
  method: 'notifications/tools/list_changed'
};

const security = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
};

async function readBody(req, limit = 1_048_576) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
    throw fail('Expected application/json', 415);
  }
  if (Number(req.headers['content-length']) > limit) {
    req.resume();
    throw fail('Request too large', 413);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw fail('Request too large', 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw fail('Invalid JSON');
  }
}

const assetDefs = {
  '/style.css': ['style.css', 'text/css'],
  '/app.js': ['app.js', 'text/javascript'],
  '/i18n.js': ['i18n.js', 'text/javascript'],
  '/icon.svg': ['icon.svg', 'image/svg+xml']
};

const assetCache = new Map(
  Object.entries(assetDefs).map(([route, [file, type]]) => [
    route,
    { type: type + '; charset=utf-8', bytes: fs.readFileSync(new URL('../ui/' + file, import.meta.url)) }
  ])
);

// Preload all locale packs from ui/locales/*.js automatically
const localesDir = new URL('../ui/locales/', import.meta.url);
if (fs.existsSync(localesDir)) {
  for (const file of fs.readdirSync(localesDir)) {
    if (/^[A-Za-z0-9_-]+\.js$/.test(file)) {
      assetCache.set('/locales/' + file, {
        type: 'text/javascript; charset=utf-8',
        bytes: fs.readFileSync(new URL(file, localesDir))
      });
    }
  }
}

// Keep the module graph under one content-derived URL so relative imports share its revision.
const assetHash = createHash('sha256');
for (const [route, { bytes }] of assetCache) {
  assetHash.update(route).update('\0').update(bytes).update('\0');
}
const assetRevision = assetHash.digest('hex').slice(0, 16);
const indexHtml = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8')
  .replaceAll('__ASSET_BASE__', '/assets/' + assetRevision);

const SESSION_COOKIE = 'mcp_shelf_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS = 10;

function parseCookies(header) {
  const out = Object.create(null);
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

/**
 * Admin session state lives in its own 0600 file so the HMAC key never depends on
 * credentials that are handed to MCP clients (the gateway token, profile tokens).
 */
function openSessionStore(dir) {
  const file = dir ? path.join(dir, 'oauth', '_session.json') : null;
  let key = '';
  const revoked = new Map();
  if (file) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof raw.key === 'string' && /^[0-9a-f]{64}$/.test(raw.key)) key = raw.key;
      if (key && raw.revoked && typeof raw.revoked === 'object') {
        const now = Date.now();
        for (const [nonce, exp] of Object.entries(raw.revoked)) {
          if (/^[0-9a-f]{24}$/.test(nonce) && typeof exp === 'number' && exp > now) revoked.set(nonce, exp);
        }
      }
    } catch {
      // Missing or unreadable state starts a fresh key (existing sessions sign in again).
    }
  }
  const save = () => {
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${token()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify({ version: 1, key, revoked: Object.fromEntries(revoked) }) + '\n', {
        flag: 'wx',
        mode: 0o600
      });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  };
  if (!key) {
    key = token();
    save();
  }
  return { key: Buffer.from(key, 'hex'), revoked, save };
}

const MAX_CONCURRENT_PASSWORD_CHECKS = 4;
const MAX_QUEUED_PASSWORD_CHECKS = 32;

function createAuth(adminPassword, { trustProxy = false, dir = null } = {}) {
  const salt = 'mcp-shelf-auth-v1';
  const expectedHash = adminPassword ? scryptSync(adminPassword, salt, 32).toString('hex') : '';
  const sessions = openSessionStore(dir);
  // Bind sessions to the configured admin password: changing it signs every browser out.
  const sessionKey = createHmac('sha256', sessions.key).update('session-key-v2:' + expectedHash).digest();
  const attempts = new Map();
  const revokedSessions = sessions.revoked;
  let activeChecks = 0;
  const waiting = [];

  const clientKey = (req) => {
    if (trustProxy && req.headers['x-forwarded-for']) {
      // Rightmost entry is appended by the trusted reverse proxy
      const parts = String(req.headers['x-forwarded-for'])
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length) return parts[parts.length - 1];
    }
    return String(req.socket?.remoteAddress || 'unknown');
  };

  const pruneAttempts = (now) => {
    for (const [k, v] of attempts) {
      if (now - v.since > LOGIN_WINDOW_MS) attempts.delete(k);
    }
    while (attempts.size >= 500) {
      attempts.delete(attempts.keys().next().value);
    }
  };

  const verifyPassword = async (candidate) => {
    if (typeof candidate !== 'string' || !expectedHash || candidate.length > 256) return false;
    // Bound concurrent scrypt work so unauthenticated requests cannot saturate the CPU.
    if (activeChecks >= MAX_CONCURRENT_PASSWORD_CHECKS) {
      if (waiting.length >= MAX_QUEUED_PASSWORD_CHECKS) throw fail('Too many sign-in attempts. Try again later.', 429);
      await new Promise((resolve) => waiting.push(resolve));
    } else {
      activeChecks++;
    }
    try {
      const h = (await scryptAsync(candidate, salt, 32)).toString('hex');
      return same(h, expectedHash);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else activeChecks--;
    }
  };

  /**
   * Check a password under the per-client failure budget. The attempt is reserved
   * synchronously before any await, so concurrent requests cannot exceed the budget.
   * Returns 'ok', 'invalid', or 'limited'.
   */
  const tryPassword = async (req, candidate) => {
    const k = clientKey(req);
    const now = Date.now();
    let entry = attempts.get(k);
    if (!entry || now - entry.since > LOGIN_WINDOW_MS) {
      pruneAttempts(now);
      entry = { count: 0, since: now };
      attempts.set(k, entry);
    }
    if (entry.count >= LOGIN_MAX_FAILS) return 'limited';
    entry.count++;
    if (!(await verifyPassword(candidate))) return 'invalid';
    if (attempts.get(k) === entry) attempts.delete(k);
    return 'ok';
  };

  const signSession = () => {
    const payload = `${Date.now() + SESSION_TTL_MS}.${token().slice(0, 24)}`;
    const sig = createHmac('sha256', sessionKey).update(payload).digest('hex');
    return `${payload}.${sig}`;
  };

  const parseSession = (req) => {
    const raw = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!raw) return null;
    const parts = raw.split('.');
    if (parts.length !== 3) return null;
    const [expStr, nonce, sig] = parts;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || Date.now() > exp) return null;
    const expected = createHmac('sha256', sessionKey).update(`${expStr}.${nonce}`).digest('hex');
    return same(sig, expected) ? { exp, nonce } : null;
  };

  const revokeSession = (req) => {
    // Only authentic sessions are recorded, so forged cookies cannot flush real revocations.
    const session = parseSession(req);
    if (!session || revokedSessions.has(session.nonce)) return;
    const now = Date.now();
    for (const [k, e] of revokedSessions) {
      if (now > e) revokedSessions.delete(k);
    }
    while (revokedSessions.size >= 500) {
      revokedSessions.delete(revokedSessions.keys().next().value);
    }
    revokedSessions.set(session.nonce, session.exp);
    sessions.save();
  };

  const verifySession = (req) => {
    const session = parseSession(req);
    return Boolean(session && !revokedSessions.has(session.nonce));
  };

  return { clientKey, tryPassword, signSession, revokeSession, verifySession };
}

export async function launch({
  dir = dirFromEnv(),
  port = portFromEnv(),
  demo = false,
  mode = modeFromEnv(),
  host = hostFromEnv(mode),
  publicUrl = publicUrlFromEnv(),
  adminPassword = adminPasswordFromEnv()
} = {}) {
  const isLoopbackHost = ['127.0.0.1', '::1', 'localhost'].includes(host);
  const isRemote = mode === 'remote' || !isLoopbackHost;
  if (isRemote && adminPassword.length < 12) {
    throw new Error(
      'Remote mode requires MCP_SHELF_ADMIN_PASSWORD with at least 12 characters to protect the admin console.'
    );
  }
  const accessTtlSeconds = oauthAccessTtlSecondsFromEnv();

  const cfg = openConfig(dir);
  const oauthStore = new OAuthStore(dir, () =>
    (publicUrl || `http://127.0.0.1:${server.address().port}`) + '/api/oauth/callback'
  );
  const cat = new Catalog(cfg, oauthStore);
  const tasks = new TaskManager();
  const csrf = token();
  const startedAt = Date.now();
  const trustProxy = String(process.env.MCP_SHELF_TRUST_PROXY || '').toLowerCase() === 'true';
  const auth = isRemote ? createAuth(adminPassword, { trustProxy, dir }) : null;
  const oauthServer = new ShelfOAuthServer({
    cfg,
    auth,
    isRemote,
    accessTtlSeconds,
    dir,
    clientKey: auth?.clientKey
  });
  const publicHost = publicUrl ? new URL(publicUrl).host : '';
  const publicOrigin = publicUrl ? new URL(publicUrl).origin : '';

  const resolveAccess = (authHeader, expectedProfileId = null, resource = null) => {
    const raw = String(authHeader || '');
    if (!raw.startsWith('Bearer ')) return null;
    const tok = raw.slice(7);
    if (!expectedProfileId && same(tok, cfg.get().token)) {
      return { profile: null, rawToken: tok };
    }
    for (const pr of cfg.get().profiles || []) {
      if (expectedProfileId && pr.id !== expectedProfileId) continue;
      if (same(tok, pr.token)) return { profile: pr, rawToken: tok };
    }
    const oauthHit = oauthServer.resolveToken(tok);
    if (oauthHit) {
      if (expectedProfileId && oauthHit.profile?.id !== expectedProfileId) return null;
      if (resource && oauthHit.resource && oauthHit.resource !== resource) return null;
      return { profile: oauthHit.profile, rawToken: tok };
    }
    return null;
  };

  // Each standalone GET is a separate subscription. POST remains sessionless.
  const toolStreams = new Set();
  const refreshToolStreams = () => {
    for (const refresh of toolStreams) refresh();
  };
  const unsubscribeToolStreams = cat.onChange(refreshToolStreams);

  const openToolStream = (req, res, access, authenticate) => {
    let last = cat.fingerprint(access.profile);
    const write = (data) => {
      if (!res.destroyed && !res.writableEnded && !res.write(data)) res.destroy();
    };
    const refresh = () => {
      try {
        const current = authenticate();
        if (!current) {
          res.end();
          return false;
        }
        const next = cat.fingerprint(current.profile);
        if (next !== last) {
          last = next;
          write(`event: message\ndata: ${JSON.stringify(TOOL_LIST_CHANGED)}\n\n`);
        }
        return !res.destroyed;
      } catch {
        res.destroy();
        return false;
      }
    };

    req.setTimeout(0);
    res.setTimeout(0);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no'
    });
    const keepAlive = setInterval(() => {
      if (refresh()) write(': ping\n\n');
    }, MCP_EVENT_HEARTBEAT_MS);
    keepAlive.unref();
    toolStreams.add(refresh);
    res.once('close', () => {
      clearInterval(keepAlive);
      toolStreams.delete(refresh);
    });
    write(': connected\n\n');
  };

  const buildMcpServer = (activeProfile) => {
    const profileId = activeProfile?.id || null;
    return createMcp(
      () => ({ tools: cat.metaTools(cfg.get().descriptions, activeProfile) }),
      async (params, extra) => {
        const { name, arguments: a = {}, task: taskParams } = params;
        const validate = checks.get(name);
        if (!validate?.(a)) {
          throw new McpError(ErrorCode.InvalidParams, 'Unknown meta-tool or invalid arguments.');
        }
        if (name === 'list_mcps') return answer(await cat.list(a, activeProfile));
        if (name === 'search_tool') return answer(await cat.search(a, activeProfile));
        if (taskParams && typeof taskParams === 'object') {
          const created = tasks.start({
            toolId: a.tool_id,
            profileId,
            ttl: taskParams.ttl,
            run: (signal) => cat.call(a, { signal }, activeProfile, 300_000)
          });
          return { task: created };
        }
        return cat.call(a, extra, activeProfile);
      },
      {
        instructions: cat.metaInstructions(activeProfile),
        listChanged: true,
        taskHandlers: {
          get: (id) => tasks.get(id, profileId),
          result: (id, signal) => tasks.result(id, profileId, signal),
          list: () => tasks.list(profileId),
          cancel: (id) => tasks.cancel(id, profileId)
        }
      }
    );
  };

  if (demo && !cfg.get().servers.some((s) => s.id === 'demo')) {
    cfg.save({ ...cfg.get(), servers: [...cfg.get().servers, demoSource(['echo', 'add'])] });
  }

  const isHttpsReq = (req) =>
    publicUrl.startsWith('https://') ||
    (trustProxy && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https');

  const sessionCookieHeader = (req, value, maxAgeSec) => {
    const parts = [
      `${SESSION_COOKIE}=${value}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${maxAgeSec}`
    ];
    if (isHttpsReq(req)) parts.push('Secure');
    return parts.join('; ');
  };

  let warnedProxy = false;
  const server = http.createServer(async (req, res) => {
    if (isRemote && !trustProxy && !warnedProxy && req.headers['x-forwarded-for']) {
      warnedProxy = true;
      console.error(
        'MCP Shelf: requests arrive through a reverse proxy but MCP_SHELF_TRUST_PROXY is not enabled. ' +
          'Sign-in rate limits are shared by every client and HTTPS is not detected. ' +
          'Set MCP_SHELF_TRUST_PROXY=true when the port is reachable only through your proxy.'
      );
    }
    for (const [k, v] of Object.entries(security)) res.setHeader(k, v);
    if (isHttpsReq(req)) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    const json = (code, x) => {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(x));
      }
    };

    const p = server.address().port;
    const h = req.headers.host;
    const localHosts = ['127.0.0.1:' + p, 'localhost:' + p, '[::1]:' + p];
    if (!h || /[\s/\\]/.test(h)) {
      return json(403, { error: 'Host not allowed.' });
    }
    if (!isRemote) {
      if (!localHosts.includes(h)) return json(403, { error: 'Host not allowed.' });
      if (req.headers.origin && req.headers.origin !== 'http://' + h) {
        return json(403, { error: 'Origin not allowed.' });
      }
    } else {
      const fwdHost = trustProxy
        ? String(req.headers['x-forwarded-host'] || '').split(',')[0].trim()
        : '';
      const safeFwdHost = fwdHost && !/[\s/\\]/.test(fwdHost) ? fwdHost : '';
      if (publicHost && h !== publicHost && !localHosts.includes(h)) {
        return json(403, { error: 'Host not allowed.' });
      }
      const allowedOrigins = ['http://' + h, 'https://' + h];
      if (publicOrigin) allowedOrigins.push(publicOrigin);
      if (trustProxy && !publicHost && safeFwdHost) {
        allowedOrigins.push('http://' + safeFwdHost, 'https://' + safeFwdHost);
      }
      if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) {
        return json(403, { error: 'Origin not allowed.' });
      }
    }

    try {
      if (!req.url.startsWith('/') || req.url.startsWith('//')) throw fail('Invalid URL.');
      const url = new URL(req.url, 'http://' + h);
      const route = url.pathname;
      const method = req.method;

      // OAuth 2.1 callback endpoint (invoked by browser redirect from upstream auth server)
      if (method === 'GET' && route === '/api/oauth/callback') {
        const u = new URL(req.url, 'http://' + h);
        const code = u.searchParams.get('code');
        const stParam = u.searchParams.get('state');
        const errParam = u.searchParams.get('error');
        const html = (title, msg, ok = true) => {
          res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
              `<title>${escHtml(title)} · MCP Shelf</title><link rel="stylesheet" href="/style.css"></head>` +
              `<body><div class="login-wrap"><div class="login-card"><div class="kicker">MCP OAUTH 2.1</div>` +
              `<h2>${escHtml(title)}</h2><p class="sub">${escHtml(msg)}</p>` +
              `<div class="actions"><a class="btn primary" href="/">Return to MCP Shelf</a></div></div></div></body></html>`
          );
        };
        if (errParam) return html('OAuth Authorization Denied', `Upstream returned error: ${errParam}`, false);
        if (!code || !stParam) return html('Invalid OAuth Callback', 'Missing code or state parameter.', false);
        try {
          const { serverId: sid } = await oauthStore.finishAuth(stParam, code);
          const srv = cfg.get().servers.find((s) => s.id === sid);
          if (srv && srv.enabled) void cat.refresh(srv, true);
          return html('OAuth Connected', `Successfully authorized "${sid}". You can close this tab and return to MCP Shelf.`);
        } catch (err) {
          return html('OAuth Failed', err.message || 'Token exchange failed.', false);
        }
      }

      const fwdHostRaw = trustProxy
        ? String(req.headers['x-forwarded-host'] || '').split(',')[0].trim()
        : '';
      const effectiveHost = fwdHostRaw && !/[\s/\\]/.test(fwdHostRaw) ? fwdHostRaw : h;
      const reqOrigin = publicUrl || `${isHttpsReq(req) ? 'https' : 'http'}://${effectiveHost}`;

      // MCP Shelf's own OAuth 2.1 + PKCE Server endpoints (RFC 9728, RFC 8414, RFC 7591)
      if (method === 'GET' && route.startsWith('/.well-known/oauth-protected-resource')) {
        const suffix = route.slice('/.well-known/oauth-protected-resource'.length) || '/mcp';
        return json(200, oauthServer.protectedResourceMetadata(reqOrigin, suffix));
      }
      if (method === 'GET' && route === '/.well-known/oauth-authorization-server') {
        return json(200, oauthServer.authorizationServerMetadata(reqOrigin));
      }
      if (method === 'POST' && route === '/oauth/register') {
        return json(201, await oauthServer.handleRegister(req));
      }
      if (method === 'GET' && route === '/oauth/authorize') {
        const html = oauthServer.renderAuthorizePage(req, new URL(req.url, 'http://' + h), reqOrigin);
        // A native form POST needs a same-origin policy to send a non-null Origin.
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'same-origin' });
        return res.end(html);
      }
      if (method === 'POST' && route === '/oauth/authorize') {
        const result = await oauthServer.handleAuthorizeSubmit(req);
        if (result.retry) {
          const retryUrl = new URL('/oauth/authorize', 'http://' + h);
          retryUrl.searchParams.set('client_id', result.flow.clientId);
          retryUrl.searchParams.set('redirect_uri', result.flow.redirectUri);
          retryUrl.searchParams.set('response_type', 'code');
          retryUrl.searchParams.set('code_challenge', result.flow.codeChallenge);
          retryUrl.searchParams.set('code_challenge_method', 'S256');
          if (result.flow.state) retryUrl.searchParams.set('state', result.flow.state);
          if (result.flow.resource) retryUrl.searchParams.set('resource', result.flow.resource);
          const html = oauthServer.renderAuthorizePage(req, retryUrl, reqOrigin, result.error || 'Invalid admin password.');
          res.writeHead(result.error ? 400 : 401, { 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'same-origin' });
          return res.end(html);
        }
        // Finish native form submissions on Shelf before navigating to the registered client callback.
        // Browsers may enforce form-action 'self' on redirects of the POST itself.
        if (String(req.headers.accept || '').includes('text/html')) {
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            Refresh: `0; url=${result.redirect}`
          });
          return res.end(
            `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
              `<title>MCP Shelf OAuth</title><link rel="stylesheet" href="/style.css"></head>` +
              `<body><div class="login-wrap"><div class="login-card"><a class="btn primary" href="${escHtml(result.redirect)}">Continue to your MCP client</a></div></div></body></html>`
          );
        }
        res.writeHead(302, { Location: result.redirect });
        return res.end();
      }
      if (method === 'POST' && route === '/oauth/token') {
        res.setHeader('Pragma', 'no-cache');
        return json(200, await oauthServer.handleToken(req, reqOrigin));
      }

      // MCP Streamable HTTP endpoint (supports /mcp and profile-scoped /mcp/<profile_id>)
      const mcpMatch = /^\/mcp(?:\/([a-z][a-z0-9_-]{0,47}))?$/.exec(route);
      if (mcpMatch) {
        const expectedProfileId = mcpMatch[1] || null;
        const authenticate = () => resolveAccess(req.headers.authorization, expectedProfileId, reqOrigin + route);
        const access = authenticate();
        if (!access) {
          const hasBearerToken = req.headers.authorization?.startsWith('Bearer ');
          const invalidToken = hasBearerToken ? 'error="invalid_token", ' : '';
          res.setHeader(
            'WWW-Authenticate',
            `Bearer ${invalidToken}resource_metadata="${reqOrigin}/.well-known/oauth-protected-resource${route}"`
          );
          return json(401, { error: hasBearerToken ? 'Invalid bearer token.' : 'Bearer token required.' });
        }
        if (method === 'GET') {
          const accept = String(req.headers.accept || '').toLowerCase();
          if (!accept.split(',').some((type) => type.split(';', 1)[0].trim() === 'text/event-stream')) {
            return json(406, { error: 'Accept text/event-stream to open an MCP event stream.' });
          }
          const protocol = req.headers['mcp-protocol-version'];
          if (protocol !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.includes(protocol)) {
            return json(400, { error: 'Unsupported MCP protocol version.' });
          }
          if (toolStreams.size >= MAX_MCP_EVENT_STREAMS) {
            return json(503, { error: 'MCP event stream capacity reached.' });
          }
          return openToolStream(req, res, access, authenticate);
        }
        if (method !== 'POST') {
          res.setHeader('Allow', 'GET, POST');
          return json(405, { error: 'Use Streamable HTTP GET or POST.' });
        }
        const request = await readBody(req);
        const mcp = buildMcpServer(access.profile);
        const tr = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true
        });
        await mcp.connect(tr);
        res.once('close', () => {
          void safeClose(mcp);
        });
        await tr.handleRequest(req, res, request);
        return;
      }

      // Health check endpoint (loopback Host-restricted, no secrets)
      if (method === 'GET' && route === '/healthz') {
        return json(200, {
          ok: true,
          version: APP_VERSION,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000)
        });
      }

      if (method === 'GET') {
        if (route === '/') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          return res.end(indexHtml);
        }
        const versioned = /^\/assets\/([a-f0-9]{16})(\/.+)$/.exec(route);
        const asset = assetCache.get(versioned ? versioned[2] : route);
        if (asset) {
          // Open tabs can still load assets after an upgrade. Only the current revision is cacheable.
          if (versioned?.[1] === assetRevision) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
          res.writeHead(200, { 'Content-Type': asset.type });
          return res.end(asset.bytes);
        }
      }

      if (!route.startsWith('/api/')) return json(404, { error: 'Not found.' });
      if (
        req.headers['sec-fetch-site'] &&
        !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])
      ) {
        return json(403, { error: 'Cross-site request denied.' });
      }

      // Auth endpoints (always accessible in remote mode so the UI can sign in/out)
      if (method === 'GET' && route === '/api/auth/me') {
        return json(200, {
          mode: isRemote ? 'remote' : 'local',
          authenticated: !isRemote || auth.verifySession(req),
          publicUrl: publicUrl || ''
        });
      }

      if (method === 'POST' && route === '/api/auth/login') {
        if (!isRemote) return json(200, { ok: true, mode: 'local' });
        const payload = await readBody(req);
        const outcome = await auth.tryPassword(req, rec(payload) ? payload.password : undefined);
        if (outcome === 'limited') {
          return json(429, { error: 'Too many sign-in attempts. Try again in 15 minutes.' });
        }
        if (outcome !== 'ok') return json(401, { error: 'Incorrect admin password.' });
        res.setHeader('Set-Cookie', sessionCookieHeader(req, auth.signSession(), SESSION_TTL_MS / 1000));
        return json(200, { ok: true });
      }

      if (method === 'POST' && route === '/api/auth/logout') {
        if (isRemote) {
          auth.revokeSession(req);
          res.setHeader('Set-Cookie', sessionCookieHeader(req, '', 0));
        }
        return json(200, { ok: true });
      }

      if (isRemote && !auth.verifySession(req)) {
        return json(401, { error: 'Sign in to the admin console first.', auth_required: true });
      }

      if (method !== 'GET' && !same(req.headers['x-shelf-csrf'], csrf)) {
        return json(403, { error: 'Missing admin CSRF token.' });
      }

      if (method === 'GET' && route === '/api/state') {
        const toolNamesOnly = url.searchParams.get('tools') === 'names';
        const remoteEndpoint = publicUrl
          ? publicUrl + '/mcp'
          : (isHttpsReq(req) ? 'https://' : 'http://') + h + '/mcp';
        return json(200, {
          csrf,
          port: p,
          mode: isRemote ? 'remote' : 'local',
          publicUrl: publicUrl || '',
          remoteEndpoint,
          demo,
          startupDiscoveryPending: cat.startupDiscoveryPending,
          ...(toolNamesOnly ? { toolNamesOnly: true } : {}),
          servers: cat.snapshot({ toolNamesOnly }),
          profiles: (cfg.get().profiles || []).map(({ token: _tok, ...rest }) => rest),
          templates: BUILTIN_TEMPLATES,
          version: APP_VERSION,
          defaults,
          descriptions: cfg.get().descriptions,
          settings: cfg.get().settings,
          meta: meta.map(({ name, title }) => ({ name, title })),
          logCount: cat.logs.length,
          fingerprint: cat.fingerprint(),
          serverReminder: cat.serverReminder()
        });
      }

      if (method === 'GET' && route === '/api/tasks') {
        return json(200, { tasks: tasks.snapshot() });
      }

      const taskCancelMatch = /^\/api\/tasks\/(task_[0-9a-f]{20})\/cancel$/.exec(route);
      if (taskCancelMatch && method === 'POST') {
        try {
          return json(200, { task: tasks.cancel(taskCancelMatch[1]) });
        } catch (err) {
          throw fail(err.message, 404);
        }
      }

      // Access Profiles CRUD (multi-machine / multi-project scoped credentials)
      if (method === 'POST' && route === '/api/profiles') {
        const data = await readBody(req);
        if (!rec(data)) throw fail('Invalid profile payload.');
        const next = parseProfile({ ...data, scope: data.scope === undefined ? 'selected' : data.scope });
        const now = cfg.get();
        if ((now.profiles || []).length >= 30) throw fail('Maximum 30 access profiles allowed.');
        if ((now.profiles || []).some((pr) => pr.id === next.id)) {
          throw fail('Profile ID already exists.', 409);
        }
        cfg.save({ ...now, profiles: [...(now.profiles || []), next] });
        return json(201, { ok: true, profile: { ...next, token: undefined }, token: next.token });
      }

      const profMatch = /^\/api\/profiles\/([a-z][a-z0-9_-]{0,47})(\/(?:token|rotate))?$/.exec(route);
      if (profMatch) {
        const [, pid, sub] = profMatch;
        const editing = !sub && method === 'PUT';
        const data = editing ? await readBody(req) : undefined;
        const now = cfg.get();
        const existing = (now.profiles || []).find((pr) => pr.id === pid);
        if (!existing) throw fail('Profile not found.', 404);
        if (sub === '/token' && method === 'POST') {
          return json(200, { token: existing.token });
        }
        if (sub === '/rotate' && method === 'POST') {
          const nextTok = token();
          const updated = { ...existing, token: nextTok };
          cfg.save({ ...now, profiles: now.profiles.map((pr) => (pr.id === pid ? updated : pr)) });
          oauthServer.revokeByProfile(pid);
          refreshToolStreams();
          return json(200, { ok: true, token: nextTok });
        }
        if (editing) {
          if (!rec(data)) throw fail('Invalid profile payload.');
          const scope = data.scope === undefined
            ? (Object.hasOwn(data, 'servers') ? 'selected' : existing.scope)
            : data.scope;
          const updated = parseProfile({ ...existing, ...data, scope, id: pid, token: existing.token });
          cfg.save({ ...now, profiles: now.profiles.map((pr) => (pr.id === pid ? updated : pr)) });
          refreshToolStreams();
          return json(200, { ok: true });
        }
        if (!sub && method === 'DELETE') {
          cfg.save({ ...now, profiles: now.profiles.filter((pr) => pr.id !== pid) });
          oauthServer.revokeByProfile(pid);
          refreshToolStreams();
          return json(200, { ok: true });
        }
      }

      if (method === 'POST' && route === '/api/token') {
        return json(200, { token: cfg.get().token });
      }

      if (method === 'POST' && route === '/api/token/rotate') {
        const nextToken = token();
        cfg.save({ ...cfg.get(), token: nextToken });
        oauthServer.revokeByProfile(null);
        refreshToolStreams();
        return json(200, { ok: true, token: nextToken });
      }

      if (method === 'GET' && route === '/api/logs') {
        const limit = cfg.get().settings?.logLimit ?? 200;
        return json(200, { logs: limit > 0 ? cat.getLogs(limit) : [], settings: cfg.get().settings });
      }

      if (method === 'DELETE' && route === '/api/logs') {
        cat.clearLogs();
        return json(200, { ok: true });
      }

      if (method === 'PUT' && route === '/api/settings') {
        const next = normalizeSettings({ ...cfg.get().settings, ...(await readBody(req)) });
        cfg.save({ ...cfg.get(), settings: next });
        cat.applySettings();
        return json(200, { ok: true, settings: next });
      }

      if (method === 'GET' && route === '/api/backup') {
        return json(200, createBackup(cfg.get()));
      }

      if (method === 'POST' && route === '/api/restore') {
        const backup = await readBody(req, 48 * 1024 * 1024);
        const previous = cfg.get();
        const next = restoreBackup(backup, previous);
        const connections = new Map(next.servers.map((item) => [item.id, item]));
        const profiles = new Set(next.profiles.map((item) => item.id));
        cfg.save(next);
        for (const old of previous.servers) {
          const restored = connections.get(old.id);
          const changed = !restored || signature(restored) !== signature(old);
          if (changed) oauthStore.clear(old.id);
          if (changed || restored.enabled !== old.enabled) cat.invalidate(old.id);
        }
        for (const old of previous.profiles) {
          if (!profiles.has(old.id)) oauthServer.revokeByProfile(old.id);
        }
        cat.applySettings();
        cat.notifyIfChanged();
        refreshToolStreams();
        return json(200, { ok: true });
      }

      if (method === 'PUT' && route === '/api/descriptions') {
        const next = descriptions(await readBody(req));
        cfg.save({ ...cfg.get(), descriptions: next });
        cat.notifyIfChanged();
        return json(200, { ok: true });
      }

      if (method === 'POST' && route === '/api/tools/test') {
        const payload = await readBody(req);
        if (!rec(payload) || typeof payload.tool_id !== 'string' || !toolId.test(payload.tool_id)) {
          throw fail('Invalid tool_id.');
        }
        const args = payload.arguments === undefined ? {} : payload.arguments;
        if (!rec(args)) throw fail('Arguments must be a JSON object.');
        const start = Date.now();
        const result = await cat.testCall({ tool_id: payload.tool_id, arguments: args });
        return json(200, { result, durationMs: Date.now() - start });
      }

      if (method === 'POST' && route === '/api/servers/refresh-all') {
        const results = await cat.refreshAll();
        return json(200, { ok: true, results });
      }

      if (method === 'POST' && route === '/api/servers/import') {
        const payload = await readBody(req);
        const now = cfg.get();
        const connections = importConnections(payload, now.servers, cfg.prepareSource);
        cfg.save({ ...now, servers: [...now.servers, ...connections] });
        cat.notifyIfChanged();
        return json(201, { imported: connections.length });
      }

      if (method === 'POST' && ['/api/demo', '/api/servers'].includes(route)) {
        const next = route === '/api/demo' ? demoSource([]) : cfg.prepareSource(await readBody(req));
        const now = cfg.get();
        if (now.servers.length >= 40) throw fail('Maximum 40 connections allowed.');
        if (now.servers.some((s) => s.id === next.id)) throw fail('Connection ID already exists.', 409);
        cfg.save({ ...now, servers: [...now.servers, next] });
        cat.notifyIfChanged();
        if (route === '/api/demo') {
          const r = await cat.refresh(next, true);
          if (r.status !== 'ready') throw fail(r.error, 502);
        }
        return json(201, { ok: true });
      }

      const match = /^\/api\/servers\/([a-z][a-z0-9_-]{0,47})(\/(?:refresh|oauth\/start|oauth\/logout))?$/.exec(route);
      if (match) {
        const [, id, action] = match;
        const data = method === 'PUT' ? await readBody(req) : null;
        const now = cfg.get();
        const old = now.servers.find((s) => s.id === id);
        if (!old) throw fail('Connection not found.', 404);
        if (action === '/refresh' && method === 'POST') {
          if (!old.enabled) throw fail('Enable connection first.', 409);
          const r = await cat.refresh(old, true);
          if (r.status !== 'ready') throw fail(r.error, 502);
          return json(200, { ok: true });
        }
        if (action === '/oauth/start' && method === 'POST') {
          if (old.authMode !== 'oauth') {
            throw fail('Connection is not configured for OAuth.', 400);
          }
          const callbackBase = publicUrl || `${isHttpsReq(req) ? 'https' : 'http'}://${h}`;
          const result = await oauthStore.startAuth({ ...old, url: cfg.resolveEndpoint(old) }, callbackBase + '/api/oauth/callback');
          if (result.status === 'authorized' && old.enabled) void cat.refresh(old, true);
          return json(200, result);
        }
        if (action === '/oauth/logout' && method === 'POST') {
          oauthStore.clear(id);
          cat.invalidate(id);
          return json(200, { ok: true });
        }
        if (!action && method === 'DELETE') {
          cfg.save({ ...now, servers: now.servers.filter((s) => s.id !== id) });
          oauthStore.clear(id);
          cat.invalidate(id);
          cat.notifyIfChanged();
          return json(200, { ok: true });
        }
        if (!action && method === 'PUT') {
          let next = cfg.prepareSource({ ...data, id }, old);
          const changed = signature(next) !== signature(old);
          if (changed) {
            next = { ...next, allowlist: [], approvedHashes: Object.create(null), overrides: Object.create(null) };
          } else {
            // Auto-lock schemaHash for newly approved or explicitly re-approved tools
            const hashes = Object.assign(Object.create(null), old.approvedHashes || {}, next.approvedHashes || {});
            for (const toolNameStr of next.allowlist) {
              const curHash = cat.currentHash(id, toolNameStr);
              if (curHash && (!hashes[toolNameStr] || data?.reapproveTool === toolNameStr)) {
                hashes[toolNameStr] = curHash;
              }
            }
            for (const k of Object.keys(hashes)) {
              if (!next.allowlist.includes(k)) delete hashes[k];
            }
            next = { ...next, approvedHashes: hashes };
          }
          cfg.save({ ...now, servers: now.servers.map((s) => (s.id === id ? next : s)) });
          if (changed || old.enabled !== next.enabled) cat.invalidate(id);
          cat.notifyIfChanged();
          return json(200, { ok: true, permissions_reset: changed });
        }
      }

      return json(404, { error: 'Not found.' });
    } catch (e) {
      if (e.oauthError) return json(e.status, { error: e.oauthError, error_description: e.message });
      return json(e.status || 500, { error: e.status ? e.message : 'Request failed.' });
    }
  });

  // Limit time spent receiving an incoming request. Upstream calls are timed separately.
  server.requestTimeout = 65_000;
  server.headersTimeout = 10_000;

  await new Promise((ok, no) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        no(
          new Error(
            `Port ${host}:${port} is already in use. Stop the running MCP Shelf instance or choose another port with MCP_SHELF_PORT=<port>.`
          )
        );
      } else {
        no(err);
      }
    });
    server.listen(port, host, ok);
  });

  cat.startApprovedDiscovery();

  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  return {
    server,
    config: cfg,
    catalog: cat,
    mode: isRemote ? 'remote' : 'local',
    url: 'http://' + displayHost + ':' + server.address().port,
    close: async () => {
      unsubscribeToolStreams();
      const p = new Promise((r) => server.close(r));
      server.closeAllConnections();
      tasks.close();
      await cat.close();
      await p;
    }
  };
}
