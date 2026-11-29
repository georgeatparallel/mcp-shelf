import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { launch, httpClient, demoSource } from '../src/main.mjs';
import { ShelfOAuthServer } from '../src/oauth_server.mjs';

test('refreshing a legacy grant with the wrong access profile requires reauthorization', async () => {
  const origin = 'https://mcp.example.com';
  const clientId = 'test-legacy-client';
  const oauth = new ShelfOAuthServer({
    cfg: { get: () => ({ profiles: [{ id: 'muse' }] }) },
    accessTtlSeconds: 3600
  });
  oauth.clients.set(clientId, { client_id: clientId });
  const now = Date.now();
  const resource = origin + '/mcp/muse';
  const legacyTokens = oauth._issueTokens(randomBytes(16).toString('hex'), {
    clientId, resource, profileId: null, exp: now + 3600_000
  }, now);
  const form = new URLSearchParams({
    grant_type: 'refresh_token', client_id: clientId, resource, refresh_token: legacyTokens.refresh_token
  });
  const request = Readable.from([Buffer.from(form.toString())]);
  request.headers = { 'content-type': 'application/x-www-form-urlencoded' };
  await assert.rejects(oauth.handleToken(request, origin), { oauthError: 'invalid_grant' });
});

test('MCP Shelf built-in OAuth 2.1 + PKCE S256 server (discovery, DCR, password check, PKCE verify, scoped token)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelf-oauth-srv-'));
  const ttlEnv = process.env.MCP_SHELF_OAUTH_ACCESS_TTL_SECONDS;
  delete process.env.MCP_SHELF_OAUTH_ACCESS_TTL_SECONDS;
  t.after(() => {
    if (ttlEnv !== undefined) process.env.MCP_SHELF_OAUTH_ACCESS_TTL_SECONDS = ttlEnv;
  });
  const storeDir = path.join(dir, 'oauth');
  const storePath = path.join(storeDir, '_server.json');
  const legacyToken = 'legacy-access-token';
  const legacyHash = createHash('sha256').update(legacyToken).digest('hex');
  const legacyExpiry = Date.now() + 30 * 24 * 60 * 60 * 1000;
  fs.mkdirSync(storeDir, { mode: 0o700 });
  fs.writeFileSync(storePath, JSON.stringify({
    version: 1,
    clients: { 'legacy-client': { client_id: 'legacy-client', redirect_uris: ['http://127.0.0.1:19999/cb'] } },
    tokens: { [legacyHash]: { clientId: 'legacy-client', profileId: null, exp: legacyExpiry } }
  }), { mode: 0o600 });
  const app = await launch({
    dir,
    port: 0,
    mode: 'remote',
    host: '127.0.0.1',
    adminPassword: 'super-strong-admin-pass-123'
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. Unauthenticated /mcp returns 401 with RFC 9728 resource_metadata pointer
  const unauth = await fetch(app.url + '/mcp', { method: 'POST' });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get('www-authenticate') || '', /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/);
  assert.equal((await unauth.json()).error, 'Bearer token required.');

  // 2. Discover Protected Resource Metadata & Authorization Server Metadata
  const prm = await (await fetch(app.url + '/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(prm.resource, app.url + '/mcp');
  assert.deepEqual(prm.authorization_servers, [app.url]);

  const asm = await (await fetch(app.url + '/.well-known/oauth-authorization-server')).json();
  assert.equal(asm.issuer, app.url);
  assert.equal(asm.authorization_endpoint, app.url + '/oauth/authorize');
  assert.equal(asm.token_endpoint, app.url + '/oauth/token');
  assert.equal(asm.registration_endpoint, app.url + '/oauth/register');
  assert.deepEqual(asm.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(asm.grant_types_supported, ['authorization_code', 'refresh_token']);

  // 3. Dynamic Client Registration rejects unsafe redirect_uri (including non-loopback http://) and accepts loopback
  for (const badUri of ['javascript:alert(1)', 'http://attacker.example/cb', 'blob:https://example.com/1']) {
    const badReg = await fetch(asm.registration_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Bad', redirect_uris: [badUri] })
    });
    assert.equal(badReg.status, 400, `must reject ${badUri}`);
  }

  const regRes = await fetch(asm.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test OAuth Agent', redirect_uris: ['http://127.0.0.1:19999/cb'] })
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();
  assert.ok(client.client_id.startsWith('shelf_cli_'));

  // Configure two upstreams and a scoped profile via authenticated admin API
  const loginRes = await fetch(app.url + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'super-strong-admin-pass-123' })
  });
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  const st = await (await fetch(app.url + '/api/state', { headers: { Cookie: cookie } })).json();
  const api = (p, m, b) =>
    fetch(app.url + '/api/' + p, {
      method: m,
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-Shelf-CSRF': st.csrf },
      body: JSON.stringify(b)
    });
  await api('servers', 'POST', demoSource(['echo']));
  await api('servers', 'POST', { ...demoSource(['add']), id: 'other', label: 'Other Demo' });
  await api('profiles', 'POST', { id: 'only-demo', label: 'Only Demo', servers: ['demo'] });

  // 4. GET /oauth/authorize renders form with nonce
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const authUrl = new URL(asm.authorization_endpoint);
  authUrl.searchParams.set('client_id', client.client_id);
  authUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:19999/cb');
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', 'xyz-state');

  const formHtml = await (await fetch(authUrl)).text();
  const nonce = /name="nonce"\s+value="([^"]+)"/.exec(formHtml)?.[1];
  assert.ok(nonce, 'authorize form includes CSRF nonce');
  // Consent shows where the code goes, labels the client name as self-declared, and has no default scope.
  assert.match(formHtml, /sent to <strong class="mono">http:\/\/127\.0\.0\.1:19999<\/strong>/);
  assert.match(formHtml, /self-declared/);
  assert.doesNotMatch(formHtml, /non-local address/);
  assert.match(formHtml, /<select name="profile_id" required><option value="" disabled selected>/);
  assert.match(formHtml, /value="__master__"/);
  assert.match(formHtml, /Sign in to the MCP Shelf admin console/);
  const unknownScope = await fetch(asm.authorization_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ nonce, decision: 'approve', password: 'super-strong-admin-pass-123', profile_id: 'missing' })
  });
  assert.equal(unknownScope.status, 400);
  assert.match(await unknownScope.text(), /Choose an access scope/);

  for (const origin of ['null', 'https://other-client.example']) {
    const foreignSubmit = await fetch(asm.authorization_endpoint, {
      method: 'POST',
      headers: { Origin: origin },
      body: new URLSearchParams({ nonce, decision: 'deny' })
    });
    assert.equal(foreignSubmit.status, 403, `must reject form Origin ${origin}`);
  }

  // Wrong password rejected (401)
  const badApprove = await fetch(asm.authorization_endpoint, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ nonce, decision: 'approve', password: 'wrong-password', profile_id: 'only-demo' })
  });
  assert.equal(badApprove.status, 401);
  const retryNonce = /name="nonce"\s+value="([^"]+)"/.exec(await badApprove.text())?.[1];
  assert.ok(retryNonce);

  // Correct password issues 302 redirect with authorization code
  const okApprove = await fetch(asm.authorization_endpoint, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      nonce: retryNonce,
      decision: 'approve',
      password: 'super-strong-admin-pass-123',
      profile_id: 'only-demo'
    })
  });
  assert.equal(okApprove.status, 302);
  const loc = new URL(okApprove.headers.get('location'));
  assert.equal(loc.searchParams.get('state'), 'xyz-state');
  const code = loc.searchParams.get('code');
  assert.ok(code.startsWith('code_'));

  // 5. Wrong PKCE verifier rejected (and code is single-use, so let's test good verifier directly first on a fresh code, or test bad verifier on a second code)
  const formHtml2 = await (await fetch(authUrl)).text();
  const nonce2 = /name="nonce"\s+value="([^"]+)"/.exec(formHtml2)?.[1];
  const okApprove2 = await fetch(asm.authorization_endpoint, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      nonce: nonce2,
      decision: 'approve',
      password: 'super-strong-admin-pass-123',
      profile_id: 'only-demo'
    })
  });
  const badCode = new URL(okApprove2.headers.get('location')).searchParams.get('code');
  const badTok = await fetch(asm.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: badCode,
      client_id: client.client_id,
      redirect_uri: 'http://127.0.0.1:19999/cb',
      code_verifier: 'wrong-pkce-verifier'
    })
  });
  assert.equal(badTok.status, 400);

  // Good PKCE verifier exchanges for access_token bound to `only-demo` profile
  const tokRes = await fetch(asm.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: client.client_id,
      redirect_uri: 'http://127.0.0.1:19999/cb',
      code_verifier: verifier
    })
  });
  assert.equal(tokRes.status, 200);
  const tokData = await tokRes.json();
  assert.equal(tokData.token_type, 'Bearer');
  assert.ok(tokData.access_token.length === 64);
  assert.equal(tokData.expires_in, 86400);
  assert.ok(tokData.refresh_token);
  assert.equal(tokRes.headers.get('cache-control'), 'no-store');
  assert.equal(tokRes.headers.get('pragma'), 'no-cache');

  // 6. Connect MCP client with OAuth access_token — strictly scoped to `only-demo`
  const mcpClient = new Client({ name: 'oauth-mcp-client', version: '1' });
  t.after(() => mcpClient.close());
  await mcpClient.connect(httpClient(app.url + '/mcp', { Authorization: 'Bearer ' + tokData.access_token }));
  const listed = (await mcpClient.callTool({ name: 'list_mcps', arguments: {} })).structuredContent;
  assert.deepEqual(listed.servers.map((s) => s.id), ['demo']);
  const blockedOther = await mcpClient.callTool({
    name: 'call_tool',
    arguments: { tool_id: 'other/add', arguments: { a: 1, b: 2 } }
  });
  assert.equal(blockedOther.isError, true);
  const echoed = (
    await mcpClient.callTool({
      name: 'call_tool',
      arguments: { tool_id: 'demo/echo', arguments: { text: 'oauth-works' } }
    })
  ).structuredContent;
  assert.deepEqual(echoed, { echo: 'oauth-works' });
  await mcpClient.close();

  // 7. Persisted OAuth clients & SHA-256-hashed tokens survive full server restart
  assert.equal(fs.statSync(storePath).mode & 0o777, 0o600);
  const rawStore = fs.readFileSync(storePath, 'utf8');
  assert.ok(!rawStore.includes(tokData.access_token), 'raw access_token must not be stored in plaintext');
  assert.ok(!rawStore.includes(tokData.refresh_token), 'raw refresh_token must not be stored in plaintext');
  assert.equal(JSON.parse(rawStore).tokens[legacyHash].exp, legacyExpiry);

  await app.close();
  const restarted = await launch({
    dir,
    port: 0,
    mode: 'remote',
    host: '127.0.0.1',
    adminPassword: 'super-strong-admin-pass-123'
  });
  t.after(() => restarted.close());

  const mcpAfterRestart = new Client({ name: 'oauth-mcp-client-restarted', version: '1' });
  t.after(() => mcpAfterRestart.close());
  await mcpAfterRestart.connect(httpClient(restarted.url + '/mcp', { Authorization: 'Bearer ' + tokData.access_token }));
  const echoedAfter = (
    await mcpAfterRestart.callTool({
      name: 'call_tool',
      arguments: { tool_id: 'demo/echo', arguments: { text: 'survived-restart' } }
    })
  ).structuredContent;
  assert.deepEqual(echoedAfter, { echo: 'survived-restart' });
  await mcpAfterRestart.close();

  const bearerGet = async (resource, token) => {
    const response = await fetch(restarted.url + resource, {
      headers: { Authorization: 'Bearer ' + token, Accept: 'text/event-stream' }
    });
    await response.body?.cancel();
    return response;
  };
  assert.equal((await bearerGet('/mcp', legacyToken)).status, 200, 'legacy access token still authenticates');
  const refresh = (refresh_token, overrides = {}) => fetch(restarted.url + '/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token, ...overrides })
  });
  for (const [overrides, error] of [
    [{ client_id: 'legacy-client' }, 'invalid_grant'],
    [{ scope: 'mcp:admin' }, 'invalid_scope'],
    [{ resource: restarted.url + '/mcp/other' }, 'invalid_target']
  ]) {
    const rejected = await refresh(tokData.refresh_token, overrides);
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).error, error);
  }
  const suffix = tokData.refresh_token.endsWith('a') ? 'b' : 'a';
  const forged = await refresh(tokData.refresh_token.slice(0, -1) + suffix);
  assert.equal(forged.status, 400);

  const rotatedResponse = await refresh(tokData.refresh_token);
  assert.equal(rotatedResponse.status, 200);
  const rotated = await rotatedResponse.json();
  assert.notEqual(rotated.access_token, tokData.access_token);
  assert.notEqual(rotated.refresh_token, tokData.refresh_token);
  assert.equal((await bearerGet('/mcp/only-demo', rotated.access_token)).status, 200);
  // A refreshed pair supersedes the grant's earlier access token.
  assert.equal((await bearerGet('/mcp/only-demo', tokData.access_token)).status, 401);
  assert.equal((await bearerGet('/mcp/other', rotated.access_token)).status, 401);

  // 8. Rotating profile token revokes profile-scoped OAuth access tokens, and logout revokes session cookie
  const reLogin = await fetch(restarted.url + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'super-strong-admin-pass-123' })
  });
  const reCookie = (reLogin.headers.get('set-cookie') || '').split(';')[0];
  const reSt = await (await fetch(restarted.url + '/api/state', { headers: { Cookie: reCookie } })).json();

  const otherGrantUrl = new URL(authUrl.pathname + authUrl.search, restarted.url);
  const profileResource = restarted.url + '/mcp/only-demo';
  otherGrantUrl.searchParams.set('resource', profileResource);
  // The requested profile is locked by the resource, even before admin login.
  const anotherForm = await (await fetch(otherGrantUrl)).text();
  assert.match(anotherForm, /<strong>only-demo<\/strong>/);
  assert.doesNotMatch(anotherForm, /Master scope|name="profile_id"/);
  const anotherNonce = /name="nonce"\s+value="([^"]+)"/.exec(anotherForm)?.[1];
  assert.ok(anotherNonce);
  const anotherApproval = await fetch(restarted.url + '/oauth/authorize', {
    method: 'POST', redirect: 'manual',
    body: new URLSearchParams({ nonce: anotherNonce, decision: 'approve', password: 'super-strong-admin-pass-123' })
  });
  assert.equal(anotherApproval.status, 302);
  const anotherCode = new URL(anotherApproval.headers.get('location')).searchParams.get('code');
  const anotherExchange = await fetch(restarted.url + '/oauth/token', {
    method: 'POST', body: new URLSearchParams({
      grant_type: 'authorization_code', code: anotherCode, client_id: client.client_id,
      redirect_uri: 'http://127.0.0.1:19999/cb', code_verifier: verifier, resource: profileResource
    })
  });
  assert.equal(anotherExchange.status, 200);
  const otherGrant = await anotherExchange.json();
  assert.equal((await bearerGet('/mcp/only-demo', otherGrant.access_token)).status, 200);
  const wrongAudience = await fetch(restarted.url + '/mcp', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + otherGrant.access_token }
  });
  assert.equal(wrongAudience.status, 401);
  assert.match(wrongAudience.headers.get('www-authenticate'), /error="invalid_token"/);
  assert.equal((await wrongAudience.json()).error, 'Invalid bearer token.');
  const scopedClient = new Client({ name: 'oauth-profile-resource', version: '1' });
  t.after(() => scopedClient.close());
  await scopedClient.connect(httpClient(profileResource, { Authorization: 'Bearer ' + otherGrant.access_token }));
  assert.ok((await scopedClient.listTools()).tools.some(tool => tool.name === 'search_tool'));
  const scopedList = await scopedClient.callTool({ name: 'list_mcps', arguments: {} });
  assert.deepEqual(scopedList.structuredContent.servers.map(server => server.id), ['demo']);
  await scopedClient.close();

  const foreignOrigin = await fetch(profileResource, {
    headers: { Origin: 'https://other-client.example', Authorization: 'Bearer ' + otherGrant.access_token }
  });
  assert.equal(foreignOrigin.status, 403);
  assert.equal((await foreignOrigin.json()).error, 'Origin not allowed.');

  const unscopedUrl = new URL(otherGrantUrl);
  unscopedUrl.searchParams.delete('resource');
  const unscopedForm = await (await fetch(unscopedUrl)).text();
  const unscopedNonce = /name="nonce"\s+value="([^"]+)"/.exec(unscopedForm)?.[1];
  assert.ok(unscopedNonce);
  const unscopedApproval = await fetch(unscopedUrl.origin + '/oauth/authorize', {
    method: 'POST', redirect: 'manual',
    body: new URLSearchParams({ nonce: unscopedNonce, decision: 'approve', password: 'super-strong-admin-pass-123' })
  });
  assert.equal(unscopedApproval.status, 302);
  const unscopedCode = new URL(unscopedApproval.headers.get('location')).searchParams.get('code');
  const misboundExchange = await fetch(restarted.url + '/oauth/token', {
    method: 'POST', body: new URLSearchParams({
      grant_type: 'authorization_code', code: unscopedCode, client_id: client.client_id,
      redirect_uri: 'http://127.0.0.1:19999/cb', code_verifier: verifier, resource: profileResource
    })
  });
  assert.equal(misboundExchange.status, 400);
  assert.equal((await misboundExchange.json()).error, 'invalid_target');

  const replay = await refresh(tokData.refresh_token);
  assert.equal(replay.status, 400);
  assert.equal((await replay.json()).error, 'invalid_grant');
  assert.equal((await bearerGet('/mcp/only-demo', rotated.access_token)).status, 401);
  assert.equal((await refresh(rotated.refresh_token)).status, 400);
  assert.equal((await bearerGet('/mcp/only-demo', otherGrant.access_token)).status, 200);

  const rotRes = await fetch(restarted.url + '/api/profiles/only-demo/rotate', {
    method: 'POST',
    headers: { Cookie: reCookie, 'X-Shelf-CSRF': reSt.csrf }
  });
  assert.equal(rotRes.status, 200);
  const revokedMcp = await fetch(restarted.url + '/mcp', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tokData.access_token }
  });
  assert.equal(revokedMcp.status, 401);
  assert.equal((await bearerGet('/mcp/only-demo', otherGrant.access_token)).status, 401);
  assert.equal((await refresh(otherGrant.refresh_token)).status, 400);

  // Blocked protected env var names (MCP_SHELF_ADMIN_PASSWORD)
  const blockedEnv = await fetch(restarted.url + '/api/servers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: reCookie, 'X-Shelf-CSRF': reSt.csrf },
    body: JSON.stringify({
      id: 'leak-test',
      label: 'Leak',
      transport: 'http',
      url: 'https://mcp.exa.ai/mcp',
      authMode: 'bearer',
      bearerEnv: 'MCP_SHELF_ADMIN_PASSWORD'
    })
  });
  assert.equal(blockedEnv.status, 400);

  // Reflected HTML injection in /api/oauth/callback is escaped and has no inline style
  const cbHtml = await (
    await fetch(restarted.url + '/api/oauth/callback?error=' + encodeURIComponent('<img src=x onerror=alert(1)>'))
  ).text();
  assert.ok(!cbHtml.includes('<img '), 'callback HTML must escape error param');
  assert.ok(!cbHtml.includes('style='), 'callback HTML must not use inline style');

  // Logout immediately revokes the session cookie server-side
  await fetch(restarted.url + '/api/auth/logout', {
    method: 'POST',
    headers: { Cookie: reCookie, 'X-Shelf-CSRF': reSt.csrf }
  });
  const afterLogout = await fetch(restarted.url + '/api/state', { headers: { Cookie: reCookie } });
  assert.equal(afterLogout.status, 401);
});

test('Remote mode behind HTTPS reverse proxy (Host, Origin, X-Forwarded-Proto, Secure cookie, OAuth metadata)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelf-proxy-'));
  const app = await launch({
    dir,
    port: 0,
    mode: 'remote',
    host: '127.0.0.1',
    publicUrl: 'https://mcp.example.com',
    adminPassword: 'proxy-strong-password-123'
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Use node:http so we can set an explicit Host header (undici fetch overrides Host)
  const { default: http } = await import('node:http');
  const port = Number(new URL(app.url).port);
  const req = (method, reqPath, headers = {}, body = null) =>
    new Promise((resolve, reject) => {
      const r = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      r.on('error', reject);
      if (body) r.write(body);
      r.end();
    });

  // 1. Unknown Host rejected with 403 when MCP_SHELF_PUBLIC_URL is set
  const badHost = await req('GET', '/healthz', { Host: 'evil.attacker.test' });
  assert.equal(badHost.status, 403);

  // 2. Matching Host + X-Forwarded-Proto: https succeeds on /healthz and OAuth metadata uses publicUrl
  const okHealth = await req('GET', '/healthz', { Host: 'mcp.example.com', 'X-Forwarded-Proto': 'https' });
  assert.equal(okHealth.status, 200);

  const asmRes = await req('GET', '/.well-known/oauth-authorization-server', {
    Host: 'mcp.example.com',
    'X-Forwarded-Proto': 'https'
  });
  assert.equal(asmRes.status, 200);
  const asm = JSON.parse(asmRes.body);
  assert.equal(asm.issuer, 'https://mcp.example.com');
  assert.equal(asm.authorization_endpoint, 'https://mcp.example.com/oauth/authorize');

  // 3. Login over reverse proxy sets Secure + HttpOnly + SameSite=Strict cookie
  const loginRes = await req(
    'POST',
    '/api/auth/login',
    {
      Host: 'mcp.example.com',
      Origin: 'https://mcp.example.com',
      'X-Forwarded-Proto': 'https',
      'Content-Type': 'application/json'
    },
    JSON.stringify({ password: 'proxy-strong-password-123' })
  );
  assert.equal(loginRes.status, 200);
  const setCookie = String(loginRes.headers['set-cookie']?.[0] || '');
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  assert.match(setCookie, /Secure/i);

  // 4. Reverse proxy rewriting Host to loopback while browser sends publicUrl Origin must succeed
  const rewrittenHostLogin = await req(
    'POST',
    '/api/auth/login',
    {
      Host: `127.0.0.1:${port}`,
      Origin: 'https://mcp.example.com',
      'X-Forwarded-Proto': 'https',
      'Content-Type': 'application/json'
    },
    JSON.stringify({ password: 'proxy-strong-password-123' })
  );
  assert.equal(rewrittenHostLogin.status, 200);

  // 5. Cross-origin request rejected with 403
  const badOrigin = await req('GET', '/api/state', {
    Host: 'mcp.example.com',
    Origin: 'https://evil.attacker.test',
    Cookie: setCookie.split(';')[0]
  });
  assert.equal(badOrigin.status, 403);
});
