import {
  LOCALES,
  applyStaticTranslations,
  detectLocale,
  getLocale,
  setLocale,
  t
} from './i18n.js';

const $ = (s) => document.querySelector(s);

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'on') {
      for (const [event, fn] of Object.entries(v)) e.addEventListener(event, fn);
    } else if (['value', 'checked', 'disabled', 'open'].includes(k)) {
      e[k] = v;
    } else if (v !== undefined && v !== null) {
      e.setAttribute(k, v);
    }
  }
  e.append(...children.flat(Infinity).filter((x) => x != null));
  return e;
}

// `key` is a stable identifier (data-key) used to restore focus to the logically
// same control after a re-render replaces the DOM node.
const btn = (label, onclick, css = '', key) =>
  el('button', { type: 'button', class: css, 'data-key': key, on: { click: onclick } }, label);
const pill = (label, cls = '') => el('span', { class: 'pill ' + cls }, label);
const actions = (...children) => el('div', { class: 'actions' }, children);
const panel = (title, extra, ...children) =>
  el(
    'section',
    { class: 'panel' },
    el('header', { class: 'panel-head' }, el('h2', {}, title), extra),
    children
  );
const empty = (label, desc, cta) =>
  el('div', { class: 'blank' }, el('b', {}, label), el('div', {}, desc), cta);
const hero = (code, title, sub, cta) =>
  el(
    'header',
    { class: 'hero' },
    el('div', {}, el('div', { class: 'kicker' }, code), el('h1', {}, title), el('p', {}, sub)),
    cta
  );
const hint = (text) => el('p', { class: 'hint' }, text);

const routeKeys = {
  sources: 'nav.sources',
  tools: 'nav.tools',
  logs: 'nav.logs',
  meta: 'nav.meta',
  clients: 'nav.clients'
};

const statusKeys = {
  ready: 'status.ready',
  stale: 'status.stale',
  disabled: 'status.disabled',
  idle: 'status.idle',
  error: 'status.error'
};
const statusStyles = { ready: 'ok', stale: 'warn', error: 'bad' };

const logStatuses = {
  ok: ['log.ok', 'ok'],
  blocked: ['log.blocked', 'warn'],
  invalid: ['log.invalid', 'warn'],
  upstream_error: ['log.upstream_error', 'bad'],
  error: ['log.error', 'bad']
};

let state;
let logs = [];
let view = Object.hasOwn(routeKeys, location.hash.slice(1)) ? location.hash.slice(1) : 'sources';
let viewNavigation = 0;
let q = '';
let filter = '';
let allowOnly = false;
let logSourceFilter = '';
let logAutoRefresh = false;
let logPollTimer = null;
let discoveryTimer;
let toastTimer;
let editing;
let originButton;
let busy = false;
let needsLogin = false;
let pendingFocusKey;

const expandedTools = new Set();
const tryArgsCache = new Map();
const tryResults = new Map();
// Unsaved override-description drafts keyed by tool_id; survive re-renders until saved.
const descDrafts = new Map();
// Activity log entries whose payload <details> the user opened, keyed by log id.
const openLogDetails = new Set();

async function request(route, method = 'GET', data) {
  const r = await fetch('/api/' + route, {
    method,
    headers: {
      ...(method !== 'GET' && state?.csrf ? { 'X-Shelf-CSRF': state.csrf } : {}),
      ...(data !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    body: data === undefined ? undefined : JSON.stringify(data)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const fallback = `${r.status} ${r.statusText}`.trim() || t('toast.requestFailed');
    const err = Error((j && typeof j.error === 'string' && j.error) || fallback);
    err.status = r.status;
    err.authRequired = !!j?.auth_required;
    if (r.status === 401 && err.authRequired) {
      // Session expired or missing: switch to the sign-in screen once and let callers
      // stop silently (err.handled) instead of toasting.
      err.handled = true;
      if (!needsLogin) renderLogin();
    }
    throw err;
  }
  return j;
}

function failToast(err) {
  if (!err?.handled) toast(err?.message || t('toast.requestFailed'), true);
}

function findByKey(root, key) {
  if (!key) return null;
  return [...root.querySelectorAll('[data-key]')].find((node) => node.dataset.key === key) || null;
}

// Re-render `container` via `fn` while keeping focus (and caret) on the logically
// same control, identified by its data-key, if the focused node was replaced.
function preserveFocus(container, fn) {
  const active = document.activeElement;
  const activeKey = active && container.contains(active) ? active.dataset?.key : undefined;
  const key = pendingFocusKey || activeKey;
  pendingFocusKey = undefined;
  let caret = null;
  if (activeKey && typeof active.selectionStart === 'number') {
    caret = [active.selectionStart, active.selectionEnd];
  }
  fn();
  if (!key || (active?.isConnected && key === activeKey)) return;
  const next = findByKey(container, key);
  if (!next) return;
  next.focus({ preventScroll: true });
  if (caret && key === activeKey && typeof next.setSelectionRange === 'function') {
    try {
      next.setSelectionRange(caret[0], caret[1]);
    } catch {}
  }
}

function updateInstanceChrome() {
  const mode = needsLogin ? 'remote' : state?.mode;
  if (!mode) return;
  const remote = mode === 'remote';
  const tag = $('#instance-tag');
  if (tag) {
    const prefix = remote ? t('top.remote') : t(state.demo ? 'top.localDemo' : 'top.local');
    tag.textContent = needsLogin || (remote && state.publicUrl) ? prefix : `${prefix} · :${state.port}`;
    tag.parentElement.hidden = false;
  }
  const modeLabel = $('#mode-label');
  if (modeLabel) {
    modeLabel.textContent = t(remote ? 'footer.remote' : 'footer.local');
  }
  const versionLabel = $('#app-version');
  if (versionLabel && !needsLogin && state?.version) {
    versionLabel.textContent = `v${state.version}`;
  }
}

const summaryStateRoute = 'state?tools=names';

function applyState(next) {
  state = next;
  needsLogin = false;
  updateInstanceChrome();
}

async function load(route = 'state') {
  applyState(await request(route));
}

function syncDiscovery() {
  clearTimeout(discoveryTimer);
  const discoveryPending = state?.startupDiscoveryPending || state?.servers.some((s) => s.status === 'stale');
  if (needsLogin || !discoveryPending || !['sources', 'tools'].includes(view)) return;

  const canRefresh = () =>
    !busy && !needsLogin && !document.hidden && !document.querySelector('dialog[open]') &&
    !document.activeElement?.closest('.tool textarea');
  discoveryTimer = setTimeout(async () => {
    if (canRefresh()) {
      const previous = state;
      try {
        const next = await request(previous.toolNamesOnly ? summaryStateRoute : 'state');
        const changed = next.startupDiscoveryPending !== previous.startupDiscoveryPending ||
          next.servers.length !== previous.servers.length ||
          next.servers.some((s, i) => {
            const old = previous.servers[i];
            return s.id !== old.id || s.status !== old.status || s.tools.length !== old.tools.length;
          });
        if (state === previous && changed && canRefresh()) {
          state = next;
          if (view === 'tools') preserveFocus($('#content'), () => toolRows($('#tool-results')));
          if (view === 'sources') render();
        }
      } catch {
        // 401 is handled centrally by request(); other errors retry on the next tick.
      }
    }
    syncDiscovery();
  }, 2000);
}

async function loadLogs() {
  const res = await request('logs');
  logs = res.logs || [];
}

function toast(message, bad = false) {
  const node = $('#toast');
  node.textContent = message;
  node.className = bad ? 'err' : '';
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, 4000);
}

async function reloadView() {
  await load();
  if (view === 'logs') await loadLogs();
  render();
}

async function run(e, fn, message) {
  const target = e?.currentTarget;
  if (busy) {
    pendingFocusKey = undefined;
    toast(t('toast.busy'));
    return;
  }
  busy = true;
  if (target) target.disabled = true;
  pendingFocusKey = pendingFocusKey || target?.dataset?.key;
  try {
    let out;
    try {
      out = await fn();
    } catch (err) {
      if (err.handled) return;
      try {
        await reloadView();
      } catch {}
      toast(err.message, true);
      return;
    }
    const msg = typeof message === 'function' ? message(out) : message;
    try {
      await reloadView();
    } catch (err) {
      // The action itself succeeded; only the follow-up refresh failed.
      if (err.handled) return;
      toast(msg ? t('toast.reloadFailed', { message: msg, error: err.message }) : err.message, true);
      return;
    }
    if (msg) toast(msg);
  } finally {
    busy = false;
    pendingFocusKey = undefined;
    if (target) target.disabled = false;
  }
}

// Button that disables itself while `fn` runs and toasts any error.
const asyncBtn = (label, fn, cls = '', key) =>
  btn(
    label,
    async (e) => {
      const target = e.currentTarget;
      target.disabled = true;
      try {
        await fn(e);
      } catch (err) {
        failToast(err);
      } finally {
        target.disabled = false;
      }
    },
    cls,
    key
  );

const update = ({ tools, status, error, missingEnvKeys, oauthStatus, ...s }, more) =>
  request('servers/' + s.id, 'PUT', { ...s, ...more });

function skeletonFromSchema(schema) {
  if (!schema || typeof schema !== 'object' || !schema.properties) return '{}';
  const obj = {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (!required.has(key) && Object.keys(schema.properties).length > 5) continue;
    const tp = Array.isArray(prop?.type) ? prop.type[0] : prop?.type;
    if (prop?.default !== undefined) obj[key] = prop.default;
    else if (Array.isArray(prop?.enum) && prop.enum.length) obj[key] = prop.enum[0];
    else if (tp === 'string') obj[key] = '';
    else if (tp === 'number' || tp === 'integer') obj[key] = 0;
    else if (tp === 'boolean') obj[key] = false;
    else if (tp === 'array') obj[key] = [];
    else if (tp === 'object') obj[key] = {};
    else obj[key] = '';
  }
  return JSON.stringify(obj, null, 2);
}

function annotationBadges(annotations) {
  if (!annotations || typeof annotations !== 'object') return [];
  const badges = [];
  if (annotations.readOnlyHint === true) {
    badges.push(el('span', { class: 'badge', title: t('tools.badge.readOnlyTip') }, t('tools.badge.readOnly')));
  }
  if (annotations.destructiveHint === true) {
    badges.push(
      el('span', { class: 'badge warn', title: t('tools.badge.destructiveTip') }, t('tools.badge.destructive'))
    );
  }
  if (annotations.idempotentHint === true) {
    badges.push(
      el('span', { class: 'badge', title: t('tools.badge.idempotentTip') }, t('tools.badge.idempotent'))
    );
  }
  return badges;
}

function sources() {
  const all = state.servers;
  const hasEnabled = all.some((s) => s.enabled);
  const metrics = el(
    'div',
    { class: 'metrics' },
    [
      [t('sources.metric.servers'), all.length],
      [
        t('sources.metric.tools'),
        all
          .filter((s) => s.enabled)
          .reduce((n, s) => n + s.tools.filter((tl) => s.allowlist.includes(tl.name)).length, 0)
      ],
      [t('sources.metric.meta'), state.meta.length]
    ].map(([l, n]) => el('div', { class: 'metric' }, l, el('b', {}, String(n).padStart(2, '0'))))
  );

  const rows = all.map((s) => {
    const allowedCount = s.tools.filter((tl) => s.allowlist.includes(tl.name)).length;
    return el(
      'article',
      { class: 'row' },
      el(
        'div',
        { class: 'row-main' },
        el('span', { class: 'symbol' }, s.transport === 'stdio' ? '⌘' : '↗'),
        el(
          'div',
          {},
          el('h3', {}, s.label),
          el(
            'div',
            { class: 'sub mono' },
            t('sources.metaLine', {
              id: s.id,
              transport: { stdio: 'stdio', http: 'Streamable HTTP', sse: 'HTTP+SSE' }[s.transport],
              discovered: s.tools.length,
              allowed: allowedCount
            })
          ),
          s.description ? el('p', {}, s.description) : null,
          s.missingEnvKeys?.length
            ? el('div', { class: 'warn-note' }, t('sources.missingEnv', { keys: s.missingEnvKeys.join(', ') }))
            : null,
          s.error ? el('div', { class: 'err' }, s.error) : null
        )
      ),
      actions(
        pill(t(statusKeys[s.status] || 'status.idle'), statusStyles[s.status]),
        s.oauthStatus
          ? pill(
              s.oauthStatus === 'connected' ? t('sources.oauthConnected') : t('sources.oauthRequired'),
              s.oauthStatus === 'connected' ? 'ok' : 'warn'
            )
          : null,
        s.enabled && s.authMode === 'oauth' && s.oauthStatus !== 'connected'
          ? asyncBtn(
              t('sources.oauthSignIn'),
              async () => {
                const res = await request('servers/' + s.id + '/oauth/start', 'POST');
                if (res.status === 'authorized') {
                  await load();
                  render();
                  toast(t('toast.oauthAuthorized'));
                } else if (res.authorizeUrl) {
                  const u = new URL(res.authorizeUrl);
                  const safe =
                    u.protocol === 'https:' ||
                    (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname));
                  if (!safe) throw new Error(t('toast.oauthUnsafeUrl'));
                  window.open(u.href, '_blank', 'noopener,noreferrer');
                  toast(t('toast.oauthStarted'));
                }
              },
              'mini primary',
              'oauth:' + s.id
            )
          : null,
        s.authMode === 'oauth' && s.oauthStatus === 'connected'
          ? btn(
              t('sources.oauthSignOut'),
              (e) => run(e, () => request('servers/' + s.id + '/oauth/logout', 'POST'), t('toast.oauthCleared')),
              'mini',
              'oauth:' + s.id
            )
          : null,
        s.enabled
          ? btn(
              t('sources.refresh'),
              (e) => run(e, () => request('servers/' + s.id + '/refresh', 'POST'), t('toast.refreshed')),
              'mini',
              'refresh:' + s.id
            )
          : null,
        btn(t('sources.edit'), (e) => openEditor(s, e.currentTarget), 'mini', 'edit:' + s.id),
        btn(
          s.enabled ? t('sources.disable') : t('sources.enable'),
          (e) =>
            run(
              e,
              () => update(s, { enabled: !s.enabled }),
              s.enabled ? t('toast.disabled') : t('toast.enabled')
            ),
          'mini',
          'toggle:' + s.id
        )
      )
    );
  });

  const panelExtra = actions(
    el('span', { class: 'sub' }, t('sources.count', { count: all.length })),
    asyncBtn(
      t('backup.download'),
      async () => {
        const data = await request('backup');
        const blob = new Blob([JSON.stringify(data) + '\n'], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = el('a', { href: url, download: 'mcp-shelf-backup.json', hidden: '' });
        document.body.append(link);
        link.click();
        link.remove();
        // Revoke later: some browsers start the download asynchronously after click().
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        toast(t('backup.downloaded'));
      },
      'mini',
      'backup-download'
    ),
    btn(t('backup.restore'), (e) => openRestore(e.currentTarget), 'mini', 'backup-restore'),
    hasEnabled
      ? btn(
          t('sources.refreshAll'),
          (e) =>
            run(
              e,
              () => request('servers/refresh-all', 'POST'),
              (res) => {
                const okCount = (res.results || []).filter((r) => r.status === 'ready').length;
                return t('toast.refreshedAll', { total: res.results?.length || 0, ready: okCount });
              }
            ),
          'mini',
          'refresh-all'
        )
      : null
  );

  return [
    hero(
      t('sources.kicker'),
      t('sources.title'),
      t('sources.sub'),
      actions(
        btn(t('import.open'), (e) => openImport(e.currentTarget), '', 'import-open'),
        btn(t('sources.templates'), (e) => openTemplates(e.currentTarget), '', 'templates-open'),
        btn(t('sources.add'), (e) => openEditor(null, e.currentTarget), 'primary', 'add-source')
      )
    ),
    metrics,
    panel(
      t('sources.panel'),
      panelExtra,
      rows.length
        ? rows
        : empty(
            t('sources.emptyTitle'),
            t('sources.emptyDesc'),
            btn(t('sources.templates'), (e) => openTemplates(e.currentTarget), 'primary')
          )
    ),
    hint(t('sources.hint'))
  ];
}

// Applies an allow/revoke to many tools. The server's PUT expects the full source
// object, so re-read state first and build each PUT from fresh server objects instead
// of the (possibly stale) objects captured when the catalog was rendered.
async function batchToggle(rows, allow) {
  await load();
  const byServer = new Map();
  for (const { s: stale, tl } of rows) {
    const s = state.servers.find((x) => x.id === stale.id);
    if (!s?.enabled) continue;
    const set = byServer.get(s.id) || { s, names: new Set(s.allowlist) };
    if (allow) set.names.add(tl.name);
    else set.names.delete(tl.name);
    byServer.set(s.id, set);
  }
  for (const { s, names } of byServer.values()) {
    const next = [...names];
    if (next.length !== s.allowlist.length || next.some((x) => !s.allowlist.includes(x))) {
      await update(s, { allowlist: next });
    }
  }
}

function toolCard(s, tl) {
  const has = s.allowlist.includes(tl.name);
  const isOpen = expandedTools.has(tl.tool_id);
  const area = el('textarea', {
    'aria-label': t('tools.customDescAria', { toolId: tl.tool_id }),
    'data-key': 'desc:' + tl.tool_id,
    value: descDrafts.has(tl.tool_id) ? descDrafts.get(tl.tool_id) : s.overrides[tl.name] || '',
    maxlength: 2400,
    rows: 3,
    placeholder: t('tools.customDescPlaceholder'),
    on: {
      input: (e) => {
        descDrafts.set(tl.tool_id, e.target.value);
      }
    }
  });

  const defaultArgs = tryArgsCache.has(tl.tool_id)
    ? tryArgsCache.get(tl.tool_id)
    : skeletonFromSchema(tl.inputSchema);
  let tryBtn;
  const tryInput = el('textarea', {
    'aria-label': t('tools.tryAria', { toolId: tl.tool_id }),
    'data-key': 'try:' + tl.tool_id,
    class: 'mono',
    rows: 3,
    value: defaultArgs,
    on: {
      input: (e) => {
        tryArgsCache.set(tl.tool_id, e.target.value);
      },
      keydown: (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          tryBtn?.click();
        }
      }
    }
  });

  const resultBox = el('div');
  const renderTryResult = () => {
    const res = tryResults.get(tl.tool_id);
    if (!res) {
      resultBox.replaceChildren();
      return;
    }
    const isErr = res.isError || res.result?.isError;
    resultBox.replaceChildren(
      el(
        'div',
        { class: 'try-result' + (isErr ? ' err' : '') },
        el(
          'div',
          {},
          el('strong', {}, isErr ? t('tools.tryErr') : t('tools.tryOk')),
          res.durationMs != null ? ` · ${res.durationMs} ms` : ''
        ),
        el('pre', {}, typeof res.body === 'string' ? res.body : JSON.stringify(res.body, null, 2))
      )
    );
  };
  renderTryResult();

  const resetArgsBtn = btn(
    t('tools.tryReset'),
    () => {
      const sk = skeletonFromSchema(tl.inputSchema);
      tryInput.value = sk;
      tryArgsCache.set(tl.tool_id, sk);
    },
    'mini',
    'try-reset:' + tl.tool_id
  );

  tryBtn = btn(
    t('tools.tryRun'),
    async (e) => {
      let parsedArgs;
      try {
        parsedArgs = JSON.parse(tryInput.value.trim() || '{}');
        if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
          throw Error(t('tools.tryMustObj'));
        }
      } catch (err) {
        tryResults.set(tl.tool_id, {
          isError: true,
          body: t('tools.tryInvalidJson', { error: err.message })
        });
        renderTryResult();
        return;
      }
      const target = e.currentTarget;
      target.disabled = true;
      try {
        const res = await request('tools/test', 'POST', {
          tool_id: tl.tool_id,
          arguments: parsedArgs
        });
        tryResults.set(tl.tool_id, {
          isError: !!res.result?.isError,
          durationMs: res.durationMs,
          result: res.result,
          body: res.result?.structuredContent ?? res.result?.content ?? res.result
        });
        renderTryResult();
      } catch (err) {
        if (err.handled) return;
        tryResults.set(tl.tool_id, { isError: true, body: err.message });
        renderTryResult();
      } finally {
        target.disabled = false;
      }
    },
    'mini',
    'try-run:' + tl.tool_id
  );

  const detailsEl = el(
    'details',
    {
      open: isOpen,
      on: {
        toggle: (e) => {
          if (e.currentTarget.open) expandedTools.add(tl.tool_id);
          else expandedTools.delete(tl.tool_id);
        }
      }
    },
    el('summary', { 'data-key': 'details:' + tl.tool_id }, t('tools.details')),
    el(
      'p',
      { class: 'sub' },
      tl.schemaHash
        ? t('tools.inputSchemaHash', { hash: tl.schemaHash })
        : t('tools.inputSchema')
    ),
    el('pre', { class: 'snippet' }, JSON.stringify(tl.inputSchema, null, 2)),
    tl.outputSchema
      ? el(
          'div',
          {},
          el('p', { class: 'sub' }, t('tools.outputSchema')),
          el('pre', { class: 'snippet' }, JSON.stringify(tl.outputSchema, null, 2))
        )
      : null,
    el('label', {}, t('tools.customDesc'), area),
    btn(
      t('tools.saveDesc'),
      (e) =>
        run(
          e,
          async () => {
            await update(s, { overrides: { ...s.overrides, [tl.name]: area.value } });
            descDrafts.delete(tl.tool_id);
          },
          t('toast.descSaved')
        ),
      'mini',
      'save-desc:' + tl.tool_id
    ),
    s.enabled
      ? el(
          'div',
          { class: 'try-box' },
          el(
            'div',
            { class: 'try-head' },
            el('span', { class: 'sub' }, t('tools.tryTitle')),
            actions(resetArgsBtn, tryBtn)
          ),
          tryInput,
          resultBox
        )
      : null
  );

  // Only inline data: image icons are rendered; remote icon URLs are ignored so the
  // admin UI never makes third-party requests (CSP is img-src 'self' data:).
  const icon = Array.isArray(tl.icons)
    ? tl.icons.find((i) => typeof i?.src === 'string' && i.src.startsWith('data:image/'))
    : undefined;
  const allowed = has && s.enabled && !tl.schemaDrifted;

  return el(
    'article',
    { class: 'tool' },
    el(
      'div',
      { class: 'tool-top' },
      el(
        'div',
        {},
        el(
          'div',
          { class: 'tool-title' },
          icon ? el('img', { class: 'tool-icon', src: icon.src, alt: '' }) : null,
          el('h2', { class: 'mono' }, tl.tool_id),
          tl.title ? el('span', { class: 'sub' }, tl.title) : null,
          tl.schemaDrifted
            ? el('span', { class: 'pill warn', title: t('tools.schemaDriftedTip') }, t('tools.schemaDrifted'))
            : null,
          ...annotationBadges(tl.annotations)
        ),
        el('p', {}, tl.description || t('tools.noDesc'))
      ),
      actions(
        pill(allowed ? t('tools.allowed') : t('tools.blocked'), allowed ? 'ok' : tl.schemaDrifted ? 'warn' : ''),
        tl.schemaDrifted
          ? btn(
              t('tools.reapprove'),
              (e) => run(e, () => update(s, { reapproveTool: tl.name }), t('toast.reapproved')),
              'mini primary',
              'reapprove:' + tl.tool_id
            )
          : null,
        btn(
          has ? t('tools.revoke') : t('tools.allow'),
          (e) =>
            run(
              e,
              () =>
                update(s, {
                  allowlist: has
                    ? s.allowlist.filter((n) => n !== tl.name)
                    : [...s.allowlist, tl.name]
                }),
              has ? t('toast.revoked') : t('toast.allowed')
            ),
          'mini',
          'allow:' + tl.tool_id
        )
      )
    ),
    detailsEl
  );
}

function toolRows(body) {
  const needle = q.trim().normalize('NFKC').toLowerCase();
  const connections = state.servers.filter((s) => !filter || s.id === filter);
  const rows = connections
    .flatMap((s) => s.tools.map((tl) => ({ s, tl })))
    .filter(
      ({ s, tl }) =>
        (!allowOnly || (s.enabled && s.allowlist.includes(tl.name))) &&
        (!needle ||
          (tl.tool_id + ' ' + tl.description + ' ' + s.label)
            .normalize('NFKC')
            .toLowerCase()
            .includes(needle))
    );

  const missingApprovals = connections.filter((s) => s.enabled).reduce((count, s) => {
    const discovered = new Set(s.tools.map((tl) => tl.name));
    return count + s.allowlist.filter((name) => !discovered.has(name)).length;
  }, 0);
  const isReading = state.startupDiscoveryPending && missingApprovals > 0;
  const discoveryNote = isReading
    ? t('tools.readingApproved')
    : allowOnly && missingApprovals
      ? t('tools.approvedUnavailable', { count: missingApprovals })
      : '';

  const countLabel =
    rows.length > 300
      ? t('tools.countCapped', { count: rows.length })
      : t('tools.count', { count: rows.length });
  const enabledRows = rows.filter(({ s }) => s.enabled);
  const canAllowAny = enabledRows.some(({ s, tl }) => !s.allowlist.includes(tl.name));
  const canRevokeAny = enabledRows.some(({ s, tl }) => s.allowlist.includes(tl.name));

  const headExtra = actions(
    el('span', { class: 'sub' }, countLabel),
    canAllowAny
      ? btn(
          t('tools.allowAll'),
          (e) => {
            if (!confirm(t('tools.confirmAllowAll', { count: enabledRows.length }))) return;
            run(e, () => batchToggle(enabledRows, true), t('toast.batchAllowed'));
          },
          'mini',
          'allow-all'
        )
      : null,
    canRevokeAny
      ? btn(
          t('tools.revokeAll'),
          (e) => {
            if (!confirm(t('tools.confirmRevokeAll'))) return;
            run(e, () => batchToggle(enabledRows, false), t('toast.batchRevoked'));
          },
          'mini',
          'revoke-all'
        )
      : null
  );

  body.replaceChildren(
    panel(
      t('tools.panel'),
      headExtra,
      discoveryNote ? el('p', { class: 'inside sub', role: 'status' }, discoveryNote) : null,
      rows.length
        ? rows.slice(0, 300).map(({ s, tl }) => toolCard(s, tl))
        : !isReading ? empty(t('tools.emptyTitle'), t('tools.emptyDesc')) : null
    )
  );
}

function tools() {
  const body = el('div', { id: 'tool-results' });
  toolRows(body);
  const input = el('input', {
    type: 'search',
    'aria-label': t('tools.searchAria'),
    'data-key': 'tools-search',
    placeholder: t('tools.searchPlaceholder'),
    value: q,
    on: {
      input: (e) => {
        q = e.target.value;
        toolRows(body);
      }
    }
  });
  const select = el(
    'select',
    {
      'aria-label': t('tools.filterServerAria'),
      'data-key': 'tools-filter',
      on: {
        change: (e) => {
          filter = e.target.value;
          toolRows(body);
        }
      }
    },
    el('option', { value: '' }, t('tools.allServers')),
    state.servers.map((s) => el('option', { value: s.id }, s.label))
  );
  select.value = filter;
  const allowed = el(
    'label',
    { class: 'check' },
    el('input', {
      type: 'checkbox',
      'data-key': 'tools-allow-only',
      checked: allowOnly,
      on: {
        change: (e) => {
          allowOnly = e.target.checked;
          toolRows(body);
        }
      }
    }),
    t('tools.allowOnly')
  );
  return [
    hero(t('tools.kicker'), t('tools.title'), t('tools.sub')),
    el('div', { class: 'filters' }, input, select, allowed),
    body
  ];
}

const logsSignature = (list) => `${list.length}:${list[0]?.id ?? ''}`;

// True while the user is working inside the content area (choosing an option,
// typing, or selecting log text to copy), so polling should not touch the DOM.
function userIsInteracting() {
  const content = $('#content');
  const active = document.activeElement;
  if (active && content.contains(active) && active.matches('select, textarea, input:not([type=checkbox])')) {
    return true;
  }
  const sel = document.getSelection();
  return !!(sel && !sel.isCollapsed && sel.anchorNode && content.contains(sel.anchorNode));
}

function syncLogPolling() {
  clearInterval(logPollTimer);
  logPollTimer = null;
  if (view === 'logs' && logAutoRefresh && !needsLogin) {
    logPollTimer = setInterval(async () => {
      if (document.hidden || view !== 'logs' || busy || needsLogin || userIsInteracting()) return;
      const before = logsSignature(logs);
      const wasEmpty = logs.length === 0;
      try {
        await loadLogs();
      } catch {
        return; // 401 is handled centrally; transient errors retry next tick.
      }
      if (view !== 'logs' || logsSignature(logs) === before) return;
      // The hero's Clear button depends on whether any entries exist.
      if (wasEmpty !== (logs.length === 0) || !$('#log-list')) render();
      else updateLogList();
    }, 3000);
  }
}

function formatLogTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString(getLocale(), { hour12: false });
  } catch {
    return iso;
  }
}

function logRow(item) {
  const [labelKey, cls] = logStatuses[item.status] || [item.status, ''];
  const hasPayload = Boolean(item.argsPreview || item.resultPreview);
  const canReplay = item.action === 'call_tool' && item.argsPreview;
  return el(
    'article',
    { class: 'log-row' },
    el(
      'div',
      { class: 'log-row-head' },
      el(
        'div',
        { class: 'log-main' },
        el(
          'div',
          { class: 'log-title' },
          pill(item.source === 'playground' ? t('log.source.playground') : t('log.source.agent')),
          el('strong', { class: 'mono' }, item.action),
          el('code', { class: 'sub' }, item.target)
        ),
        item.detail ? el('div', { class: 'sub' }, item.detail) : null
      ),
      el(
        'div',
        { class: 'log-meta' },
        pill(t(labelKey), cls),
        el('span', { class: 'mono' }, `${item.durationMs} ms`),
        el('span', { class: 'mono' }, formatLogTime(item.at))
      )
    ),
    hasPayload
      ? el(
          'details',
          {
            class: 'log-details',
            open: openLogDetails.has(item.id),
            on: {
              toggle: (e) => {
                if (e.currentTarget.open) openLogDetails.add(item.id);
                else openLogDetails.delete(item.id);
              }
            }
          },
          el('summary', { 'data-key': 'log-details:' + item.id }, t('logs.detailsToggle')),
          item.argsPreview
            ? el('div', {}, el('div', { class: 'sub' }, t('logs.argsLabel')), el('pre', { class: 'snippet' }, item.argsPreview))
            : null,
          item.resultPreview
            ? el(
                'div',
                {},
                el('div', { class: 'sub' }, t('logs.resultLabel')),
                el('pre', { class: 'snippet' }, item.resultPreview)
              )
            : null,
          // Replay only exact argument previews: a redacted or truncated preview would
          // replay different arguments than the original call.
          canReplay && item.argsLossy === false
            ? btn(
                t('logs.replay'),
                () => {
                  tryArgsCache.set(item.target, item.argsPreview);
                  expandedTools.add(item.target);
                  q = item.target;
                  void switchView('tools');
                },
                'mini',
                'log-replay:' + item.id
              )
            : canReplay
              ? el('p', { class: 'sub log-replay-note' }, t('logs.replayUnavailable'))
              : null
        )
      : null
  );
}

const filteredLogs = () => logs.filter((item) => !logSourceFilter || item.source === logSourceFilter);
const logCountText = (filtered) => t('logs.count', { shown: filtered.length, total: logs.length });

function logListChildren(filtered) {
  return filtered.length ? filtered.map(logRow) : [empty(t('logs.emptyTitle'), t('logs.emptyDesc'))];
}

// Re-render only the log list and its counter, keeping the settings bar, filters and
// open payload panels intact.
function updateLogList() {
  const list = $('#log-list');
  if (!list) return;
  const filtered = filteredLogs();
  preserveFocus(list, () => list.replaceChildren(...logListChildren(filtered)));
  const count = $('#log-count');
  if (count) count.textContent = logCountText(filtered);
}

// Selects may not contain the stored value (e.g. a logLimit set via the API);
// show it as an extra option instead of a blank select.
function ensureOption(select, value, label = String(value)) {
  const v = String(value);
  if (![...select.options].some((o) => o.value === v)) select.append(el('option', { value: v }, label));
  select.value = v;
}

function logsView() {
  const filtered = filteredLogs();

  const sourceSelect = el(
    'select',
    {
      'aria-label': t('logs.filterAria'),
      'data-key': 'logs-source',
      class: 'auto-select',
      on: {
        change: (e) => {
          logSourceFilter = e.target.value;
          updateLogList();
        }
      }
    },
    el('option', { value: '' }, t('logs.allSources')),
    el('option', { value: 'agent' }, t('logs.onlyAgent')),
    el('option', { value: 'playground' }, t('logs.onlyPlayground'))
  );
  sourceSelect.value = logSourceFilter;

  const currentSettings = state.settings || { logLimit: 200, logDetails: false, idleMinutes: 10 };
  const saveSetting = (e, patch) =>
    run(e, () => request('settings', 'PUT', patch), t('toast.settingsSaved'));

  const limitSelect = el(
    'select',
    {
      class: 'auto-select',
      'aria-label': t('logs.maxEntries'),
      'data-key': 'setting-logLimit',
      on: { change: (e) => saveSetting(e, { logLimit: Number(e.target.value) }) }
    },
    el('option', { value: '0' }, t('logs.disabled')),
    el('option', { value: '50' }, '50'),
    el('option', { value: '200' }, '200'),
    el('option', { value: '500' }, '500'),
    el('option', { value: '1000' }, '1000')
  );
  ensureOption(limitSelect, currentSettings.logLimit);

  const idleSelect = el(
    'select',
    {
      class: 'auto-select',
      'aria-label': t('logs.idleLabel'),
      'data-key': 'setting-idleMinutes',
      on: { change: (e) => saveSetting(e, { idleMinutes: Number(e.target.value) }) }
    },
    el('option', { value: '0' }, t('logs.idleOff')),
    el('option', { value: '5' }, t('logs.idleMin', { m: 5 })),
    el('option', { value: '10' }, t('logs.idleMin', { m: 10 })),
    el('option', { value: '30' }, t('logs.idleMin', { m: 30 })),
    el('option', { value: '60' }, t('logs.idleMin', { m: 60 }))
  );
  ensureOption(idleSelect, currentSettings.idleMinutes, t('logs.idleMin', { m: currentSettings.idleMinutes }));

  const detailsCheck = el(
    'label',
    { class: 'check' },
    el('input', {
      type: 'checkbox',
      'data-key': 'setting-logDetails',
      checked: currentSettings.logDetails,
      on: { change: (e) => saveSetting(e, { logDetails: e.target.checked }) }
    }),
    t('logs.recordDetails')
  );

  const driftCheck = el(
    'label',
    { class: 'check' },
    el('input', {
      type: 'checkbox',
      'data-key': 'setting-strictSchemaDrift',
      checked: currentSettings.strictSchemaDrift !== false,
      on: { change: (e) => saveSetting(e, { strictSchemaDrift: e.target.checked }) }
    }),
    t('logs.strictDrift')
  );

  const settingsBar = el(
    'div',
    { class: 'settings-bar' },
    el('label', { class: 'settings-field' }, t('logs.maxEntries'), limitSelect),
    detailsCheck,
    el('label', { class: 'settings-field' }, t('logs.idleLabel'), idleSelect),
    driftCheck
  );

  const autoCheck = el(
    'label',
    { class: 'check' },
    el('input', {
      type: 'checkbox',
      'data-key': 'logs-auto',
      checked: logAutoRefresh,
      on: {
        change: (e) => {
          logAutoRefresh = e.target.checked;
          syncLogPolling();
        }
      }
    }),
    t('logs.autoRefresh')
  );

  return [
    hero(
      t('logs.kicker'),
      t('logs.title'),
      t('logs.sub'),
      actions(
        autoCheck,
        btn(t('logs.refresh'), (e) => run(e, () => loadLogs(), t('toast.logsRefreshed')), '', 'logs-refresh'),
        logs.length
          ? btn(
              t('logs.clear'),
              (e) => {
                pendingFocusKey = 'logs-refresh';
                run(e, () => request('logs', 'DELETE'), t('toast.logsCleared'));
              },
              'danger',
              'logs-clear'
            )
          : null
      )
    ),
    settingsBar,
    panel(
      t('logs.panel'),
      actions(sourceSelect, el('span', { class: 'sub', id: 'log-count' }, logCountText(filtered))),
      el('div', { id: 'log-list' }, logListChildren(filtered))
    )
  ];
}

function meta() {
  const areas = {};
  const cards = state.meta.map((m) => {
    const input = el('textarea', {
      'aria-label': m.name,
      rows: 3,
      maxlength: 2400,
      value: state.descriptions[m.name]
    });
    areas[m.name] = input;
    return panel(
      m.title,
      el('code', { class: 'sub' }, m.name),
      el(
        'div',
        { class: 'inside' },
        el('p', {}, m.name === 'call_tool' ? t('meta.callToolNote') : t('meta.otherNote')),
        input
      )
    );
  });
  const save = btn(
    t('meta.save'),
    (e) =>
      run(
        e,
        () =>
          request(
            'descriptions',
            'PUT',
            Object.fromEntries(Object.entries(areas).map(([k, v]) => [k, v.value]))
          ),
        t('toast.metaSaved')
      ),
    'primary',
    'meta-save'
  );
  const fill = btn(
    t('meta.reset'),
    () => {
      for (const [k, v] of Object.entries(areas)) v.value = state.defaults[k];
      toast(t('toast.metaFilled'));
    },
    '',
    'meta-reset'
  );
  const reminderPanel = panel(
    t('meta.reminderTitle'),
    pill(t('meta.fingerprint', { fp: state.fingerprint || '—' }), 'ok'),
    el(
      'div',
      { class: 'inside' },
      el('p', {}, t('meta.reminderDesc')),
      el('pre', { class: 'snippet' }, state.serverReminder || t('meta.reminderEmpty'))
    )
  );
  return [
    hero(t('meta.kicker'), t('meta.title'), t('meta.sub'), save),
    el('div', { class: 'stack' }, reminderPanel, ...cards),
    hint(t('meta.hint')),
    fill
  ];
}

function copyEndpoint(url, key) {
  return btn(
    t('clients.copyEndpoint'),
    async () => {
      try {
        await navigator.clipboard.writeText(url);
        toast(t('toast.copied'));
      } catch {
        toast(t('toast.copyFailed'), true);
      }
    },
    'mini primary',
    key
  );
}

function clients() {
  const remoteUrl = state.remoteEndpoint;
  const tokenBox = el('div');
  const setupPanel = panel(
    t('clients.setupTitle'),
    actions(
      copyEndpoint(remoteUrl, 'copy-endpoint'),
      state.mode === 'remote'
        ? asyncBtn(
            t('clients.logout'),
            async () => {
              await request('auth/logout', 'POST');
              location.reload();
            },
            'mini',
            'logout'
          )
        : null
    ),
    el(
      'div',
      { class: 'inside' },
      el('pre', { class: 'snippet' }, remoteUrl),
      el('p', {}, t('clients.authHint')),
      el(
        'div',
        { class: 'token-controls' },
        actions(
          asyncBtn(
            t('clients.showToken'),
            async () => {
              const res = await request('token', 'POST');
              tokenBox.replaceChildren(el('pre', { class: 'snippet' }, res.token));
              try {
                await navigator.clipboard.writeText(res.token);
                toast(t('toast.tokenCopied'));
              } catch {
                toast(t('toast.tokenShown'));
              }
            },
            'mini',
            'token-show'
          ),
          asyncBtn(
            t('clients.rotateToken'),
            async () => {
              if (!confirm(t('clients.confirmRotate'))) return;
              const res = await request('token/rotate', 'POST');
              tokenBox.replaceChildren(el('pre', { class: 'snippet' }, res.token));
              toast(t('toast.tokenRotated'));
            },
            'mini danger',
            'token-rotate'
          )
        ),
        tokenBox
      )
    )
  );

  const profilesList = state.profiles || [];
  const profileRows = profilesList.map((pr) => {
    const scopeLabel = pr.scope === 'all'
      ? t('profiles.allServers')
      : pr.servers.join(', ') || t('profiles.noServers');
    const endpoint = remoteUrl + '/' + pr.id;
    const tokOut = el('div');
    return el(
      'article',
      { class: 'row' },
      el(
        'div',
        { class: 'row-main' },
        el('span', { class: 'symbol' }, '◎'),
        el(
          'div',
          {},
          el('h3', {}, pr.label),
          el('div', { class: 'sub mono' }, `${pr.id} · ${scopeLabel}`),
          pr.description ? el('p', {}, pr.description) : null,
          tokOut
        )
      ),
      actions(
        copyEndpoint(endpoint, 'profile-copy:' + pr.id),
        asyncBtn(
          t('profiles.copyToken'),
          async () => {
            const res = await request(`profiles/${pr.id}/token`, 'POST');
            tokOut.replaceChildren(el('pre', { class: 'snippet' }, `${endpoint}\nAuthorization: Bearer ${res.token}`));
            try {
              await navigator.clipboard.writeText(res.token);
            } catch {}
            toast(t('toast.profileTokenCopied'));
          },
          'mini',
          'profile-token:' + pr.id
        ),
        asyncBtn(
          t('profiles.rotate'),
          async () => {
            if (!confirm(t('clients.confirmRotate'))) return;
            const res = await request(`profiles/${pr.id}/rotate`, 'POST');
            tokOut.replaceChildren(el('pre', { class: 'snippet' }, res.token));
            toast(t('toast.profileRotated'));
          },
          'mini',
          'profile-rotate:' + pr.id
        ),
        btn(t('profiles.edit'), (e) => openProfileEditor(pr, e.currentTarget), 'mini', 'profile-edit:' + pr.id),
        btn(
          t('profiles.delete'),
          (e) => {
            if (!confirm(t('profiles.confirmDelete', { id: pr.id }))) return;
            pendingFocusKey = 'profile-add';
            run(e, () => request('profiles/' + pr.id, 'DELETE'), t('toast.profileDeleted'));
          },
          'mini danger',
          'profile-delete:' + pr.id
        )
      )
    );
  });

  const profilesPanel = panel(
    t('profiles.title'),
    btn(t('profiles.add'), (e) => openProfileEditor(null, e.currentTarget), 'mini primary', 'profile-add'),
    el('div', { class: 'inside' }, el('p', {}, t('profiles.sub'))),
    profileRows.length ? profileRows : el('div', { class: 'inside' }, el('p', { class: 'sub' }, t('profiles.empty')))
  );

  return [
    hero(t('clients.kicker'), t('clients.title'), t('clients.sub')),
    el('div', { class: 'stack' }, setupPanel, profilesPanel)
  ];
}

function render() {
  if (needsLogin) {
    renderLogin();
    return;
  }
  $('#crumb').textContent = t(routeKeys[view]);
  for (const b of document.querySelectorAll('nav button')) {
    if (b.dataset.view === view) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  const views = { sources, tools, logs: logsView, meta, clients };
  const content = $('#content');
  preserveFocus(content, () => content.replaceChildren(...views[view]()));
  content.removeAttribute('aria-busy');
  syncDiscovery();
}

// Dialogs remember the control that opened them by node and by data-key, so focus can
// return to the logically same control even after a save re-rendered the view.
let originKey;
function rememberOrigin(button) {
  originButton = button;
  originKey = button?.dataset?.key;
}
function returnFocus() {
  if (originButton?.isConnected) originButton.focus();
  else findByKey(document, originKey)?.focus();
}

// Connection editor dialog
const dialog = $('#dialog');
const form = $('#form');
const f = (name) => form.elements.namedItem(name);
const headerList = $('#headers-list');

function addHeader(name = '', saved = false) {
  const nameInput = el('input', { type: 'text', maxlength: 80, placeholder: 'x-api-key' });
  nameInput.value = name;
  const valueInput = el('input', {
    type: 'password', maxlength: 8192, autocomplete: 'new-password',
    placeholder: saved ? t('dialog.headerSaved') : ''
  });
  const row = el('div', { class: 'header-row' }, [
    el('label', {}, [t('dialog.headerName'), nameInput]),
    el('label', {}, [t('dialog.headerValue'), valueInput]),
    btn(t('dialog.removeHeader'), () => row.remove())
  ]);
  headerList.append(row);
  return nameInput;
}

$('#add-header').onclick = () => addHeader().focus();

function transport() {
  const type = f('transport').value;
  const std = type === 'stdio';
  const sse = type === 'sse';
  const isPrivate = f('privateUrl').checked;
  $('#stdio').hidden = !std;
  $('#http').hidden = std;
  $('#headers-wrap').hidden = type !== 'http';
  f('toolTimeoutSeconds').disabled = std;
  f('command').required = std;
  f('url').required = !std && !(isPrivate && editing?.privateUrl);
  f('url').type = isPrivate ? 'password' : 'text';
  f('url').autocomplete = isPrivate ? 'new-password' : 'off';
  f('url').placeholder = isPrivate && editing?.privateUrl ? '' : sse ? 'https://example.com/sse' : 'https://example.com/mcp';
  f('url').setAttribute('aria-describedby', isPrivate ? 'private-url-hint' : 'http-url-hint');
  $('#http-url-hint').hidden = isPrivate;
  $('#private-url-hint').hidden = !isPrivate;
  const urlLabel = $('#connection-url-label');
  urlLabel.dataset.i18n = sse ? 'dialog.sseUrl' : 'dialog.url';
  urlLabel.textContent = t(urlLabel.dataset.i18n);
  const useBearer = !std && f('authMode').value === 'bearer';
  const tokenStored = editing?.bearerTokenStored;
  $('#bearer-wrap').hidden = !useBearer;
  $('#bearer-saved-hint').hidden = !tokenStored;
  f('bearerToken').required = useBearer && !tokenStored;
  f('bearerToken').setAttribute('aria-describedby', tokenStored ? 'bearer-hint bearer-saved-hint' : 'bearer-hint');
}

function openEditor(s, button, isPrefill = false) {
  editing = isPrefill ? null : s;
  rememberOrigin(button);
  form.reset();
  f('id').readOnly = !!editing;
  for (const k of ['id', 'label', 'description', 'transport', 'command', 'cwd', 'url', 'authMode']) {
    if (s?.[k]) f(k).value = s[k];
  }
  if (!s?.authMode) f('authMode').value = s?.bearerEnv ? 'bearer' : 'none';
  if (s?.bearerEnv) f('bearerToken').value = '${' + s.bearerEnv + '}';
  f('privateUrl').checked = s?.privateUrl === true;
  f('enabled').checked = s ? s.enabled : true;
  f('args').value = s?.args ? JSON.stringify(s.args) : '';
  f('envKeys').value = s?.envKeys?.join(', ') || '';
  f('toolTimeoutSeconds').value = s?.toolTimeoutSeconds || '';
  headerList.replaceChildren();
  const headerFields = Object.entries(s?.headerFields ?? {});
  for (const [name, saved] of headerFields) addHeader(name, saved);
  $('#headers-wrap').open = headerFields.length > 0;
  if (headerFields.length === 1 && !headerFields[0][1]) {
    headerList.querySelector('input[type=password]').setAttribute('data-pending', '');
  }
  $('#form-title').textContent = editing ? t('dialog.editTitle') : t('dialog.addTitle');
  $('#error').textContent = '';
  $('#delete-source')?.remove();
  if (editing) {
    const remove = btn(
      t('dialog.delete'),
      (e) => {
        if (confirm(t('dialog.confirmDelete'))) {
          dialog.close();
          // The edited row disappears, so land focus on a control that always exists.
          pendingFocusKey = 'add-source';
          originKey = 'add-source';
          void run(e, () => request('servers/' + editing.id, 'DELETE'), t('toast.deleted'));
        }
      },
      'danger'
    );
    remove.id = 'delete-source';
    $('#cancel').before(remove);
  }
  transport();
  dialog.showModal();
  // Start on the first editable field rather than the close button.
  (headerList.querySelector('[data-pending]') || (editing ? f('label') : f('id'))).focus();
}

$('#x').onclick = $('#cancel').onclick = () => dialog.close();
dialog.addEventListener('close', () => {
  f('bearerToken').value = '';
  headerList.replaceChildren();
  returnFocus();
});
f('transport').addEventListener('change', transport);
f('authMode').addEventListener('change', transport);
f('privateUrl').addEventListener('change', transport);

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const error = $('#error');
  error.textContent = '';
  let args = [];
  if (f('transport').value === 'stdio') {
    try {
      args = JSON.parse(f('args').value || '[]');
      if (!Array.isArray(args) || args.some((x) => typeof x !== 'string')) throw Error();
    } catch {
      error.textContent = t('dialog.argsError');
      return;
    }
  }
  const data = {
    ...Object.fromEntries(
      ['id', 'label', 'description', 'transport', 'command', 'cwd', 'url', 'authMode'].map((k) => [
        k,
        f(k).value
      ])
    ),
    args,
    envKeys: f('envKeys').value.split(/[,\s]+/).filter(Boolean),
    privateUrl: f('privateUrl').checked,
    enabled: f('enabled').checked
  };
  if (data.transport !== 'stdio' && data.authMode === 'bearer') data.bearerToken = f('bearerToken').value;
  if (data.transport !== 'stdio') data.toolTimeoutSeconds = f('toolTimeoutSeconds').valueAsNumber || 30;
  if (data.transport === 'http') {
    const entries = new Map();
    for (const row of headerList.children) {
      const [nameInput, valueInput] = row.querySelectorAll('input');
      const name = nameInput.value.trim().toLowerCase();
      if (!name && !valueInput.value) continue;
      if (!name || entries.has(name)) {
        error.textContent = t('dialog.headerNameError');
        return;
      }
      entries.set(name, valueInput.value || null);
    }
    data.headers = Object.fromEntries(entries);
  }
  const submit = form.querySelector('[type=submit]');
  submit.disabled = true;
  try {
    const r = await (editing ? update(editing, data) : request('servers', 'POST', data));
    const discover = data.enabled && (!editing || r.permissions_reset || !editing.enabled) &&
      Object.values(data.headers ?? {}).some((value) => value !== null);
    dialog.close();
    let discoveryError;
    if (discover) {
      try {
        await request('servers/' + data.id + '/refresh', 'POST');
      } catch (err) {
        discoveryError = err;
      }
    }
    await load();
    render();
    returnFocus();
    if (discoveryError) toast(t('toast.savedDiscoveryError', { error: discoveryError.message }), true);
    else toast(r.permissions_reset ? t('toast.savedReset') : t('toast.saved'));
  } catch (err) {
    if (err.handled) return;
    if (dialog.open) error.textContent = err.message;
    else toast(err.message, true);
  } finally {
    submit.disabled = false;
  }
});

const importDialog = $('#import-dialog');
const importForm = $('#import-form');
const importJson = $('#import-json');
const importError = $('#import-error');

function openImport(button) {
  rememberOrigin(button);
  importForm.reset();
  importError.textContent = '';
  importDialog.showModal();
  importJson.focus();
}

$('#import-x').onclick = $('#import-cancel').onclick = () => importDialog.close();
importDialog.addEventListener('close', () => {
  importForm.reset();
  returnFocus();
});

importForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  importError.textContent = '';
  let payload;
  try {
    payload = JSON.parse(importJson.value);
  } catch {
    importError.textContent = t('import.invalidJson');
    return;
  }
  const submit = importForm.querySelector('[type=submit]');
  submit.disabled = true;
  try {
    const { imported } = await request('servers/import', 'POST', {
      mcpServers: payload?.mcpServers,
      protectRemoteUrls: $('#import-protect-urls').checked
    });
    importDialog.close();
    await load();
    render();
    returnFocus();
    toast(t('import.saved', { count: imported }));
  } catch (err) {
    if (err.handled) return;
    if (importDialog.open) importError.textContent = err.message;
    else toast(err.message, true);
  } finally {
    submit.disabled = false;
  }
});

// Curated templates dialog
const templatesDialog = $('#templates-dialog');
const templatesList = $('#templates-list');

function openTemplates(button) {
  rememberOrigin(button);
  const existingIds = new Set((state.servers || []).map((s) => s.id));
  templatesList.replaceChildren(
    ...(state.templates || []).map((tpl) => {
      const exists = existingIds.has(tpl.id);
      return el(
        'div',
        { class: 'template-card' },
        el(
          'div',
          { class: 'template-card-head' },
          el('strong', {}, tpl.label),
          pill(tpl.transport === 'http' ? (tpl.authMode === 'oauth' ? 'HTTP · OAuth' : 'HTTP') : 'stdio')
        ),
        el('p', {}, tpl.description),
        actions(
          exists
            ? pill(t('templates.added'), 'ok')
            : btn(
                t('templates.use'),
                () => {
                  templatesDialog.close();
                  openEditor(tpl, button, true);
                },
                'mini primary'
              )
        )
      );
    })
  );
  templatesDialog.showModal();
  templatesList.querySelector('button')?.focus();
}

$('#templates-x').onclick = $('#templates-close').onclick = () => templatesDialog.close();
templatesDialog.addEventListener('close', () => returnFocus());

// Access Profile editor dialog
const profileDialog = $('#profile-dialog');
const profileForm = $('#profile-form');
const pf = (name) => profileForm.elements.namedItem(name);
let editingProfile = null;

function openProfileEditor(pr, button) {
  editingProfile = pr;
  rememberOrigin(button);
  profileForm.reset();
  pf('id').readOnly = !!pr;
  pf('scope').value = pr?.scope || 'selected';
  updateProfileScope();
  if (pr) {
    pf('id').value = pr.id;
    pf('label').value = pr.label || '';
    pf('description').value = pr.description || '';
  }
  $('#profile-title').textContent = pr ? t('profiles.dialogEdit') : t('profiles.dialogAdd');
  $('#profile-error').textContent = '';
  const selected = new Set(pr?.servers || []);
  $('#profile-servers').replaceChildren(
    ...(state.servers || []).map((s) =>
      el(
        'label',
        { class: 'check' },
        el('input', { type: 'checkbox', name: 'srv', value: s.id, checked: selected.has(s.id) }),
        `${s.label} (${s.id})`
      )
    )
  );
  profileDialog.showModal();
  (pr ? pf('label') : pf('id')).focus();
}

function updateProfileScope() {
  $('#profile-server-fields').hidden = pf('scope').value !== 'selected';
}

pf('scope').addEventListener('change', updateProfileScope);
$('#profile-x').onclick = $('#profile-cancel').onclick = () => profileDialog.close();
profileDialog.addEventListener('close', () => returnFocus());

profileForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const errNode = $('#profile-error');
  errNode.textContent = '';
  const servers = [...profileForm.querySelectorAll('input[name="srv"]:checked')].map((x) => x.value);
  const payload = {
    id: pf('id').value,
    label: pf('label').value,
    description: pf('description').value,
    scope: pf('scope').value,
    servers
  };
  const submit = profileForm.querySelector('[type=submit]');
  submit.disabled = true;
  try {
    if (editingProfile) {
      await request('profiles/' + editingProfile.id, 'PUT', payload);
    } else {
      await request('profiles', 'POST', payload);
    }
    profileDialog.close();
    await load();
    render();
    returnFocus();
    toast(t('toast.profileSaved'));
  } catch (err) {
    if (err.handled) return;
    if (profileDialog.open) errNode.textContent = err.message;
    else toast(err.message, true);
  } finally {
    submit.disabled = false;
  }
});

const restoreDialog = $('#restore-dialog');
const restoreForm = $('#restore-form');
const restoreFile = $('#restore-file');
const restoreError = $('#restore-error');

function openRestore(button) {
  rememberOrigin(button);
  restoreForm.reset();
  restoreError.textContent = '';
  restoreDialog.showModal();
  restoreFile.focus();
}

$('#restore-x').onclick = $('#restore-cancel').onclick = () => restoreDialog.close();
restoreDialog.addEventListener('close', () => returnFocus());

restoreForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const file = restoreFile.files[0];
  if (!file || !confirm(t('backup.confirm'))) return;
  const submit = restoreForm.querySelector('[type=submit]');
  submit.disabled = true;
  restoreError.textContent = '';
  try {
    const raw = await file.text();
    let backup;
    try {
      backup = JSON.parse(raw);
    } catch {
      throw new Error(t('backup.invalidJson'));
    }
    await request('restore', 'POST', backup);
    restoreDialog.close();
    await load();
    render();
    returnFocus();
    toast(t('backup.restored'));
  } catch (err) {
    if (err.handled) return;
    if (restoreDialog.open) restoreError.textContent = err.message;
    else toast(err.message, true);
  } finally {
    submit.disabled = false;
  }
});

// Language switcher
const langSelect = $('#lang-select');
for (const loc of LOCALES) {
  langSelect.append(el('option', { value: loc.code }, loc.label));
}
langSelect.addEventListener('change', async (e) => {
  await setLocale(e.target.value, true);
  applyStaticTranslations();
  updateInstanceChrome();
  if (state || needsLogin) render();
});

async function switchView(nextView, pushHash = true) {
  if (!Object.hasOwn(routeKeys, nextView) || !state || needsLogin) return;
  const navigation = ++viewNavigation;
  if (nextView === 'tools' && state.toolNamesOnly) {
    try {
      const next = await request('state');
      if (navigation !== viewNavigation || needsLogin) return;
      if (state.toolNamesOnly) applyState(next);
    } catch (err) {
      if (navigation === viewNavigation) failToast(err);
      return;
    }
  }
  view = nextView;
  if (pushHash && location.hash !== '#' + view) {
    history.replaceState(null, '', '#' + view);
  }
  if (view === 'logs') {
    try {
      await loadLogs();
    } catch (err) {
      failToast(err);
      if (err.handled) return;
    }
  }
  syncLogPolling();
  render();
}

document.querySelector('nav').addEventListener('click', (e) => {
  const b = e.target.closest('[data-view]');
  if (b) void switchView(b.dataset.view);
});

window.addEventListener('hashchange', () => {
  const next = location.hash.slice(1);
  if (Object.hasOwn(routeKeys, next)) {
    void switchView(next, false);
  }
});

document.addEventListener('keydown', (e) => {
  if (
    e.key === '/' &&
    view === 'tools' &&
    !dialog.open &&
    !importDialog.open &&
    !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)
  ) {
    e.preventDefault();
    document.querySelector('input[type="search"]')?.focus();
  }
});

function renderLogin() {
  needsLogin = true;
  clearInterval(logPollTimer);
  logPollTimer = null;
  clearTimeout(discoveryTimer);
  for (const open of document.querySelectorAll('dialog[open]')) open.close();
  updateInstanceChrome();
  const pwd = el('input', {
    type: 'password',
    required: true,
    autocomplete: 'current-password',
    placeholder: t('login.placeholder')
  });
  const errEl = el('p', { class: 'err', role: 'alert' });
  const submit = el('button', { type: 'submit', class: 'primary' }, t('login.submit'));
  const loginForm = el(
    'form',
    {
      class: 'login-card',
      on: {
        submit: async (e) => {
          e.preventDefault();
          errEl.textContent = '';
          submit.disabled = true;
          try {
            await request('auth/login', 'POST', { password: pwd.value });
            await boot();
          } catch (err) {
            errEl.textContent = err.message;
          } finally {
            submit.disabled = false;
          }
        }
      }
    },
    el('div', { class: 'kicker' }, t('login.kicker')),
    el('h2', {}, t('login.title')),
    el('p', { class: 'sub' }, t('login.sub')),
    el('label', {}, t('login.password'), pwd),
    errEl,
    actions(submit)
  );
  $('#crumb').textContent = t('login.title');
  $('#content').replaceChildren(el('div', { class: 'login-wrap' }, loginForm));
  $('#content').removeAttribute('aria-busy');
  pwd.focus();
}

async function boot() {
  const initialLang = detectLocale();
  await setLocale(initialLang, false);
  langSelect.value = getLocale();
  applyStaticTranslations();
  try {
    await load(view === 'tools' ? 'state' : summaryStateRoute);
    if (view === 'logs') await loadLogs();
    syncLogPolling();
    render();
  } catch (e) {
    if (e.status === 401 || e.authRequired) {
      if (!needsLogin) renderLogin();
    } else {
      $('#content').replaceChildren(
        empty(t('error.offlineTitle'), e.message, btn(t('error.retry'), () => location.reload()))
      );
    }
  }
}

await boot();
