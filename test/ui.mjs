import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { chromium } from 'playwright-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { launch, httpClient } from '../src/main.mjs';
import { profile as parseProfile } from '../src/config.mjs';

function detectBrowser() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome'
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelf-ui-'));
const app = await launch({ dir, port: 0, demo: true });
const c = new Client({ name: 'ui-test', version: '1' });
let browser;
let oauthApp;

try {
  browser = await chromium.launch({ headless: true, executablePath: detectBrowser() });
  const p = await browser.newPage({ viewport: { width: 1360, height: 880 } });
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));

  // Default locale is English
  await p.goto(app.url);
  await p.getByRole('heading', { name: 'Connections', exact: true }).waitFor();
  assert.equal(await p.title(), 'MCP Shelf · Tool Workbench');
  assert.equal(await p.locator('#mode-label').textContent(), 'Local instance');

  // Verify live i18n switching (en -> zh-CN -> en)
  await p.locator('#lang-select').selectOption('zh-CN');
  await p.getByRole('heading', { name: '连接管理', exact: true }).waitFor();
  assert.equal(await p.title(), 'MCP Shelf · 工具工作台');
  await p.locator('#lang-select').selectOption('en');
  await p.getByRole('heading', { name: 'Connections', exact: true }).waitFor();

  await p.getByText('Connected', { exact: true }).waitFor();

  let showCached = true;
  const cachedState = async route => {
    if (!showCached) return route.continue();
    const response = await route.fetch();
    const state = await response.json();
    state.servers.find(server => server.id === 'demo').status = 'stale';
    await route.fulfill({ response, json: state });
  };
  await p.route('**/api/state', cachedState);
  await p.reload();
  await p.getByText('Using cached tools · retrying', { exact: true }).waitFor();
  showCached = false;
  await p.getByText('Connected', { exact: true }).waitFor();
  await p.unroute('**/api/state', cachedState);

  // Simulate viewing the catalog while startup discovery is still completing.
  let showPending = true;
  let echoDiscovered = false;
  const startingState = async route => {
    if (!showPending) return route.continue();
    const response = await route.fetch();
    const state = await response.json();
    state.startupDiscoveryPending = true;
    state.servers = state.servers.map(server => ({
      ...server,
      tools: server.tools.filter(tool => echoDiscovered && tool.tool_id === 'demo/echo')
    }));
    await route.fulfill({ response, json: state });
  };
  await p.route('**/api/state', startingState);
  await p.goto(app.url + '/?startup-test#tools');
  await p.getByRole('status').getByText('Reading approved tools from upstream connections…').waitFor();
  await p.getByRole('checkbox', { name: 'Approved only' }).check();
  await p.getByRole('searchbox', { name: 'Search tools' }).fill('echo');
  echoDiscovered = true;
  await p.getByRole('heading', { name: 'demo/echo', exact: true }).waitFor();
  assert.ok(await p.getByText('Reading approved tools from upstream connections…', { exact: true }).isVisible());
  assert.equal(await p.locator('.tool').count(), 1);
  assert.equal(await p.getByRole('searchbox', { name: 'Search tools' }).inputValue(), 'echo');
  await p.getByRole('searchbox', { name: 'Search tools' }).fill('');
  showPending = false;
  await p.getByRole('heading', { name: 'demo/add', exact: true }).waitFor();
  await p.getByRole('checkbox', { name: 'Approved only' }).uncheck();
  await p.unroute('**/api/state', startingState);

  // Tools view: edit description (details stays open across save), search, and playground test
  await p.getByRole('button', { name: /Tool Catalog/ }).click();
  const echo = p.locator('.tool').filter({ has: p.getByRole('heading', { name: 'demo/echo', exact: true }) });
  await echo.getByText('Allowed', { exact: true }).waitFor();
  await echo.getByText('Schema & Playground', { exact: true }).click();
  await echo.getByRole('textbox', { name: 'Override description for demo/echo' }).fill('Echo <img src=x onerror=alert(1)>');
  await echo.getByRole('button', { name: 'Save Description', exact: true }).click();
  await echo.getByText('Echo <img src=x onerror=alert(1)>', { exact: true }).waitFor();
  assert.equal(await echo.locator('img').count(), 0);

  await p.getByRole('searchbox', { name: 'Search tools' }).fill('Echo');
  assert.equal(await p.locator('.tool').count(), 1);
  // Details remains open after save/filter
  await echo
    .getByRole('textbox', { name: 'Override description for demo/echo' })
    .fill('Echo a given string for end-to-end verification.');
  await echo.getByRole('button', { name: 'Save Description', exact: true }).click();
  await echo.getByText('Echo a given string for end-to-end verification.', { exact: true }).waitFor();

  // Playground test call
  await echo.getByRole('textbox', { name: 'JSON arguments for demo/echo' }).fill('{"text":"UI Playground"}');
  await echo.getByRole('button', { name: 'Run Tool', exact: true }).click();
  await echo.getByText('Succeeded', { exact: true }).waitFor();
  await echo.getByText('UI Playground').waitFor();

  await p.getByRole('searchbox', { name: 'Search tools' }).fill('');
  if (process.env.SHELF_SHOT) await p.screenshot({ path: process.env.SHELF_SHOT, fullPage: true });

  // Meta-tool descriptions
  await p.getByRole('button', { name: /Meta-Tools/ }).click();
  await p.getByRole('textbox', { name: 'search_tool', exact: true }).fill('Custom search description');
  await p.getByRole('button', { name: 'Save Descriptions' }).click();
  await p.getByText('Meta-tool descriptions saved', { exact: true }).waitFor();

  // Live MCP client verification
  await c.connect(httpClient(app.url + '/mcp', { Authorization: 'Bearer ' + app.config.get().token }));
  const listedTools = await c.listTools();
  assert.ok(listedTools.tools[1].description.startsWith('Custom search description'));
  assert.match(listedTools.tools[1].description, /Connected MCP servers:\n- demo \(2 tools\):/);
  assert.deepEqual(
    (await c.callTool({ name: 'call_tool', arguments: { tool_id: 'demo/echo', arguments: { text: 'UI → MCP' } } }))
      .structuredContent,
    { echo: 'UI → MCP' }
  );

  // Activity logs view
  await p.getByRole('button', { name: /Activity/ }).click();
  await p.getByRole('heading', { name: 'Activity Log', exact: true }).waitFor();
  assert.ok((await p.locator('.log-row').count()) >= 2);
  await p.getByRole('button', { name: 'Clear', exact: true }).click();
  await p.getByText('No activity yet', { exact: true }).waitFor();

  // Generic endpoint and explicit profile scope
  await p.getByRole('button', { name: /Connect Agents/ }).click();
  await p.getByRole('heading', { name: 'Streamable HTTP', exact: true }).waitFor();
  await p.getByText(app.url + '/mcp', { exact: true }).waitFor();
  await p.getByRole('button', { name: 'Copy URL', exact: true }).waitFor();
  await p.getByRole('button', { name: 'Show & Copy MCP Token', exact: true }).waitFor();
  assert.equal(await p.getByRole('tablist').count(), 0);
  await p.getByRole('button', { name: '+ New Profile' }).click();
  const pd = p.getByRole('dialog');
  await pd.getByLabel('Profile ID').fill('vps-demo');
  await pd.getByLabel('Display Name').fill('VPS Demo');
  assert.equal(await pd.getByLabel('Connection Access').inputValue(), 'selected');
  await pd.getByLabel('Connection Access').selectOption('all');
  await pd.getByLabel('Local Demo (demo)').waitFor({ state: 'hidden' });
  await pd.getByRole('button', { name: 'Save Profile' }).click();
  const profile = p.locator('article').filter({ hasText: 'VPS Demo' });
  await profile.getByText(/All enabled connections/).waitFor();
  await profile.getByRole('button', { name: 'Edit', exact: true }).click();
  await pd.getByLabel('Connection Access').selectOption('selected');
  await pd.getByLabel('Local Demo (demo)').waitFor();
  await pd.getByRole('button', { name: 'Save Profile' }).click();
  await profile.getByText(/No connection access/).waitFor();

  await p.setViewportSize({ width: 390, height: 844 });
  assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  // Curated Templates dialog (Exa Search)
  await p.getByRole('button', { name: /Connections/ }).click();
  await p.getByRole('button', { name: 'Templates', exact: true }).click();
  const td = p.getByRole('dialog');
  await td.getByText('Exa Search (Free)', { exact: true }).waitFor();
  await td.getByRole('button', { name: 'Cancel', exact: true }).click();
  await p.getByRole('button', { name: /Add Connection/ }).click();
  const d = p.getByRole('dialog');
  await d.getByLabel('Connection ID').fill('sleeping-http');
  await d.getByLabel('Display Name').fill('Test Server');
  await d.getByLabel('Transport').selectOption('http');
  const queryUrl = 'http://127.0.0.1:9/mcp?bouquet=ptc';
  await d.getByLabel('Streamable HTTP URL').fill(queryUrl);
  await d.getByText('Use public query options only. Set credentials under Authentication.').waitFor();
  await d.getByLabel('Authentication').selectOption({ label: 'Bearer token' });
  const tokenField = d.getByLabel('Bearer token', { exact: true });
  await d.getByText(/\$\{MY_MCP_TOKEN\}/).waitFor();
  assert.equal(await tokenField.getAttribute('type'), 'password');
  const token = 'ui-fixture-bearer-token';
  await tokenField.fill(token);
  await d.getByLabel('Enable connection').uncheck();
  await d.getByRole('button', { name: 'Save Connection' }).click();
  await p.getByText('Test Server', { exact: true }).waitFor();
  assert.equal(await p.getByText('Disabled', { exact: true }).count(), 1);
  const httpRow = p.locator('.row').filter({ has: p.getByRole('heading', { name: 'Test Server', exact: true }) });
  await httpRow.getByRole('button', { name: 'Edit', exact: true }).click();
  assert.equal(await tokenField.inputValue(), '');
  await d.getByText('Leave blank to keep the saved token.').waitFor();
  await d.getByRole('button', { name: 'Save Connection' }).click();
  await d.waitFor({ state: 'hidden' });

  await p.getByRole('button', { name: 'Import JSON', exact: true }).click();
  const importDialog = p.getByRole('dialog', { name: 'Import MCP Server JSON' });
  const configInput = importDialog.getByLabel('MCP server configuration');
  await configInput.fill('{invalid');
  await importDialog.getByRole('button', { name: 'Import Connections' }).click();
  await importDialog.getByRole('alert').getByText('Enter valid JSON containing mcpServers.').waitFor();
  await configInput.fill(JSON.stringify({ mcpServers: {
    'sample-sse': { type: 'sse', url: 'https://example.com/private-path/sse?key=fixture', disabled: true }
  } }));
  assert.equal(await importDialog.getByLabel('Encrypt remote URLs').isChecked(), true);
  await importDialog.getByRole('button', { name: 'Import Connections' }).click();
  const sseRow = p.locator('.row').filter({ has: p.getByRole('heading', { name: 'sample-sse', exact: true }) });
  await sseRow.getByText(/HTTP\+SSE/).waitFor();
  await sseRow.getByRole('button', { name: 'Edit', exact: true }).click();
  const sseDialog = p.getByRole('dialog');
  assert.equal(await sseDialog.getByLabel('Transport').inputValue(), 'sse');
  assert.equal(await sseDialog.getByLabel('SSE endpoint URL').inputValue(), '');
  assert.equal(await sseDialog.getByLabel('Store URL as an encrypted credential').isChecked(), true);
  await sseDialog.getByText('Leave the URL blank when editing to keep the saved credential.').waitFor();
  await sseDialog.getByLabel('Transport').selectOption({ label: 'Remote endpoint · Streamable HTTP' });
  await sseDialog.getByLabel('Streamable HTTP URL').waitFor();
  await sseDialog.getByLabel('Transport').selectOption({ label: 'Remote endpoint · Legacy HTTP+SSE' });
  await sseDialog.getByLabel('SSE endpoint URL').waitFor();
  await sseDialog.getByRole('button', { name: 'Cancel', exact: true }).click();

  // Only Shelf backup files can be restored.
  const downloading = p.waitForEvent('download');
  await p.getByRole('button', { name: 'Download Backup', exact: true }).click();
  const downloaded = await downloading;
  const backupPath = await downloaded.path();
  const backup = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  assert.equal(backup.format, 'mcp-shelf-backup');
  assert.equal(backup.servers.find(s => s.id === 'sleeping-http').label, 'Test Server');
  assert.equal(backup.servers.find(s => s.id === 'sleeping-http').url, queryUrl);
  assert.match(backup.servers.find(s => s.id === 'sleeping-http').privateBearerToken, /^v1\./);
  assert.equal(JSON.stringify(backup).includes(token), false);

  await p.getByRole('button', { name: 'Restore Backup', exact: true }).click();
  const restore = p.getByRole('dialog');
  const file = restore.getByLabel('MCP Shelf backup file');
  const restoreButton = restore.getByRole('button', { name: 'Restore Backup', exact: true });
  await file.setInputFiles({
    name: 'external-mcp.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{"mcpServers":{}}')
  });
  p.once('dialog', dialog => dialog.accept());
  await restoreButton.click();
  await restore.getByRole('alert').getByText('Expected a supported MCP Shelf backup file.').waitFor();
  await file.setInputFiles(backupPath);
  p.once('dialog', dialog => dialog.accept());
  await restoreButton.click();
  await p.getByText('MCP Shelf backup restored.', { exact: true }).waitFor();

  const adminPassword = 'browser-test-password';
  oauthApp = await launch({ dir: path.join(dir, 'remote'), port: 0, mode: 'remote', host: '127.0.0.1', adminPassword });
  oauthApp.config.save({
    ...oauthApp.config.get(),
    profiles: [parseProfile({ id: 'browser-scope', scope: 'selected', servers: [] })]
  });
  await p.goto(oauthApp.url);
  await p.getByRole('heading', { name: 'Sign in to MCP Shelf', exact: true }).waitFor();
  assert.equal(await p.title(), 'MCP Shelf · Tool Workbench');
  assert.equal(await p.locator('#instance-tag').innerText(), 'Remote');
  assert.equal(await p.locator('#mode-label').textContent(), 'Remote instance');
  await p.locator('#lang-select').selectOption('zh-CN');
  await p.getByRole('heading', { name: '登录 MCP Shelf 管理台', exact: true }).waitFor();
  assert.equal(await p.title(), 'MCP Shelf · 工具工作台');
  assert.equal(await p.locator('aside header small').textContent(), '工具工作台');
  assert.equal(await p.locator('#instance-tag').innerText(), '远程实例');
  assert.equal(await p.locator('#mode-label').textContent(), '远程实例');

  // OAuth uses a native browser form, so Chromium controls the Origin header.
  const callback = app.url + '/healthz';
  const registration = await fetch(oauthApp.url + '/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Browser OAuth Test', redirect_uris: [callback] })
  });
  assert.equal(registration.status, 201);
  const { client_id: clientId } = await registration.json();
  const verifier = randomBytes(32).toString('base64url');
  const authorize = new URL(oauthApp.url + '/oauth/authorize');
  const profileResource = oauthApp.url + '/mcp/browser-scope';
  authorize.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: callback,
    response_type: 'code',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state: 'browser-oauth-state',
    resource: profileResource
  });
  await p.goto(authorize.href);
  const submit = async (password) => {
    await p.getByLabel('Admin Password').fill(password);
    const [response] = await Promise.all([
      p.waitForResponse((r) => r.url() === oauthApp.url + '/oauth/authorize' && r.request().method() === 'POST'),
      p.getByRole('button', { name: 'Authorize', exact: true }).click()
    ]);
    return response;
  };
  const retry = await submit('wrong-password');
  assert.equal(retry.status(), 401, `OAuth browser form sent Origin: ${await retry.request().headerValue('origin')}`);
  await p.getByRole('alert').getByText('Invalid admin password.').waitFor();
  await p.getByText('browser-scope', { exact: true }).waitFor();
  const [approved, redirected] = await Promise.all([
    submit(adminPassword),
    p.waitForResponse((r) => r.url().startsWith(callback + '?'))
  ]);
  assert.equal(approved.status(), 200);
  assert.equal(await approved.request().headerValue('origin'), oauthApp.url);
  assert.equal(redirected.status(), 200);
  assert.equal(await redirected.request().headerValue('referer'), null);
  const result = new URL(redirected.url());
  assert.equal(result.searchParams.get('state'), 'browser-oauth-state');
  const exchange = await fetch(oauthApp.url + '/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: result.searchParams.get('code'),
      client_id: clientId,
      redirect_uri: callback,
      code_verifier: verifier,
      resource: profileResource
    })
  });
  assert.equal(exchange.status, 200);
  const { access_token: accessToken } = await exchange.json();
  const toolList = await fetch(profileResource, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + accessToken,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  });
  assert.equal(toolList.status, 200);
  assert.ok((await toolList.json()).result.tools.some(tool => tool.name === 'search_tool'));

  assert.deepEqual(errors, []);
  console.log(
    'PASS Chromium browser: i18n (en/zh-CN), desktop/mobile layout, connection editor, backup/restore, permissions, descriptions, search, playground, activity logs, live MCP and OAuth authorization.'
  );
} finally {
  await browser?.close();
  await c.close();
  await oauthApp?.close();
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
