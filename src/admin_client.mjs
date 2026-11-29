import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PORT, dirFromEnv, token } from './config.mjs';

/** Process exit codes shared by every CLI command (documented in README and `help --json`). */
export const EXIT = Object.freeze({
  OK: 0,
  FAIL: 1,
  USAGE: 2,
  UNREACHABLE: 3,
  AUTH: 4
});

export class CliError extends Error {
  constructor(message, { code = EXIT.FAIL, status, hint, data } = {}) {
    super(message);
    this.exitCode = code;
    if (status !== undefined) this.status = status;
    if (hint) this.hint = hint;
    if (data !== undefined) this.data = data;
  }
}

const SESSION_FILE = 'cli-sessions.json';
const SESSION_COOKIE = 'mcp_shelf_session';

/** Normalize a Shelf base URL (origin plus optional reverse-proxy path prefix). */
export function normalizeUrl(raw, label = '--gateway') {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    throw new CliError(`Invalid ${label}: expected an http(s) URL such as http://127.0.0.1:8787.`, { code: EXIT.USAGE });
  }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) {
    throw new CliError(`Invalid ${label}: use a clean http(s) URL without credentials, query, or fragment.`, {
      code: EXIT.USAGE
    });
  }
  return u.origin + u.pathname.replace(/\/+$/, '');
}

export const localUrl = (port = process.env.MCP_SHELF_PORT || DEFAULT_PORT) => {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new CliError('Invalid MCP_SHELF_PORT.', { code: EXIT.USAGE });
  }
  return 'http://127.0.0.1:' + n;
};

/**
 * CLI session state for remote Shelf instances. Holds signed admin session cookies
 * (never passwords) in a 0600 file next to the local config.
 */
export function readSessions(dir = dirFromEnv()) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, SESSION_FILE), 'utf8'));
    const sessions = Object.create(null);
    const now = Date.now();
    if (raw && typeof raw.sessions === 'object') {
      for (const [url, s] of Object.entries(raw.sessions)) {
        if (s && typeof s.cookie === 'string' && /^[\w.-]{1,512}$/.test(s.cookie) && Number(s.expiresAt) > now) {
          sessions[url] = { cookie: s.cookie, expiresAt: Number(s.expiresAt) };
        }
      }
    }
    return { defaultUrl: typeof raw.defaultUrl === 'string' ? raw.defaultUrl : '', sessions };
  } catch {
    return { defaultUrl: '', sessions: Object.create(null) };
  }
}

export function writeSessions(data, dir = dirFromEnv()) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, SESSION_FILE);
  const temp = `${file}.${token()}.tmp`;
  try {
    fs.writeFileSync(
      temp,
      JSON.stringify({ version: 1, defaultUrl: data.defaultUrl || '', sessions: data.sessions || {} }, null, 2) + '\n',
      { flag: 'wx', mode: 0o600 }
    );
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** Resolve the target Shelf: --gateway > MCP_SHELF_URL > `mcp-shelf login` default > local loopback. */
export function resolveTarget(flagUrl, dir = dirFromEnv()) {
  if (flagUrl) return { url: normalizeUrl(flagUrl), source: '--gateway' };
  if (process.env.MCP_SHELF_URL) return { url: normalizeUrl(process.env.MCP_SHELF_URL, 'MCP_SHELF_URL'), source: 'MCP_SHELF_URL' };
  const saved = readSessions(dir);
  if (saved.defaultUrl) return { url: normalizeUrl(saved.defaultUrl, 'saved default URL'), source: 'login' };
  return { url: localUrl(), source: 'local' };
}

const unreachable = (url, cause) =>
  new CliError(`Cannot reach MCP Shelf at ${url}${cause ? ` (${cause})` : ''}.`, {
    code: EXIT.UNREACHABLE,
    hint: 'Start a local gateway with `mcp-shelf start`, or point the CLI at a running instance with --gateway / MCP_SHELF_URL.'
  });

function sessionCookieFrom(res) {
  const all = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || ''];
  for (const line of all) {
    const m = new RegExp(`(?:^|,\\s*)${SESSION_COOKIE}=([^;,\\s]*)`).exec(line);
    if (m && m[1]) {
      const age = /Max-Age=(\d+)/i.exec(line);
      return { cookie: m[1], expiresAt: Date.now() + (age ? Number(age[1]) : 86_400) * 1000 };
    }
  }
  return null;
}

/**
 * Thin client for the MCP Shelf admin REST API. Every CLI mutation goes through the
 * same endpoints as the web workbench, so approval locks, cache invalidation, OAuth
 * revocation and tools/list_changed notifications stay in one place (src/server.mjs).
 */
export class AdminClient {
  constructor({ url, password = process.env.MCP_SHELF_ADMIN_PASSWORD || '', dir = dirFromEnv(), timeoutMs = 75_000 } = {}) {
    this.url = normalizeUrl(url);
    this.password = password;
    this.dir = dir;
    this.timeoutMs = timeoutMs;
    this.csrf = '';
    this.cachedState = null;
    const saved = readSessions(dir).sessions[this.url];
    this.cookie = saved?.cookie || '';
    this.savedCookie = Boolean(saved);
    this.loggedIn = false;
  }

  async fetch(route, { method = 'GET', body, headers = {}, timeoutMs = this.timeoutMs } = {}) {
    const init = {
      method,
      headers: {
        Accept: 'application/json',
        ...(this.cookie ? { Cookie: `${SESSION_COOKIE}=${this.cookie}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    };
    let res;
    try {
      res = await fetch(this.url + route, init);
    } catch (err) {
      if (err?.name === 'TimeoutError') {
        throw new CliError(`Request to ${this.url}${route} timed out after ${Math.round(timeoutMs / 1000)}s.`);
      }
      throw unreachable(this.url, err?.cause?.code || err?.cause?.message || err?.message);
    }
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { error: text.slice(0, 300) || `${res.status} ${res.statusText}` };
    }
    return { res, json };
  }

  async health() {
    const { res, json } = await this.fetch('/healthz', { timeoutMs: 5_000 });
    if (!res.ok || json.ok !== true) throw unreachable(this.url, `healthz returned ${res.status}`);
    return json;
  }

  async me() {
    const { res, json } = await this.fetch('/api/auth/me', { timeoutMs: 10_000 });
    if (!res.ok) throw new CliError(json.error || `Unexpected ${res.status} from ${this.url}`, { status: res.status });
    return json;
  }

  /** Sign in with the admin password. Returns the new session (remote) or null (local mode). */
  async login(password = this.password) {
    if (!password) {
      throw new CliError('This MCP Shelf runs in remote mode and needs the admin password.', {
        code: EXIT.AUTH,
        hint: 'Set MCP_SHELF_ADMIN_PASSWORD, or run `mcp-shelf login --gateway <URL> --password-stdin`.'
      });
    }
    const { res, json } = await this.fetch('/api/auth/login', { method: 'POST', body: { password }, timeoutMs: 30_000 });
    if (!res.ok) {
      throw new CliError(json.error || `Sign-in failed (${res.status}).`, {
        code: res.status === 401 || res.status === 429 ? EXIT.AUTH : EXIT.FAIL,
        status: res.status
      });
    }
    if (json.mode === 'local') return null;
    const session = sessionCookieFrom(res);
    if (!session) throw new CliError('Sign-in succeeded but no session cookie was returned.', { code: EXIT.AUTH });
    this.cookie = session.cookie;
    this.loggedIn = true;
    this.csrf = '';
    return session;
  }

  async logout() {
    if (!this.cookie) return;
    await this.fetch('/api/auth/logout', { method: 'POST', timeoutMs: 10_000 }).catch(() => {});
    this.cookie = '';
  }

  forgetSavedSession() {
    const saved = readSessions(this.dir);
    if (saved.sessions[this.url]) {
      delete saved.sessions[this.url];
      writeSessions(saved, this.dir);
    }
    this.savedCookie = false;
  }

  async api(method, route, body, { retried = false, timeoutMs } = {}) {
    if (method !== 'GET' && !this.csrf) await this.state({ fresh: true });
    const { res, json } = await this.fetch('/api/' + route, {
      method,
      body,
      timeoutMs,
      headers: method !== 'GET' ? { 'X-Shelf-CSRF': this.csrf } : {}
    });
    if (res.status === 401 && json.auth_required) {
      const hadSaved = this.savedCookie && !this.loggedIn;
      if (hadSaved) this.forgetSavedSession();
      if (!retried && this.password && !this.loggedIn) {
        await this.login();
        return this.api(method, route, body, { retried: true, timeoutMs });
      }
      throw new CliError(hadSaved ? 'The saved admin session expired or was revoked.' : 'Sign in to this MCP Shelf first.', {
        code: EXIT.AUTH,
        status: 401,
        hint: `Run \`mcp-shelf login --gateway ${this.url} --password-stdin\` or set MCP_SHELF_ADMIN_PASSWORD.`
      });
    }
    if (res.status === 403 && /CSRF/i.test(json.error || '') && !retried) {
      // The CSRF token rotates when the gateway restarts.
      this.csrf = '';
      return this.api(method, route, body, { retried: true, timeoutMs });
    }
    if (!res.ok) {
      throw new CliError(json.error_description || json.error || `Request failed (${res.status}).`, { status: res.status });
    }
    return json;
  }

  async state({ fresh = false } = {}) {
    if (!fresh && this.cachedState) return this.cachedState;
    const st = await this.api('GET', 'state');
    this.csrf = st.csrf;
    this.cachedState = st;
    return st;
  }
}
