# Changelog

All notable changes to this project will be documented in this file.

## [0.9.3] - 2026-12-02

- Configure custom headers for Streamable HTTP connections in the workbench, through JSON import, or through the CLI. Shelf encrypts the values, keeps them hidden on edit, and requires them again if the endpoint changes.
- Set a per-connection timeout of up to 120 seconds for remote tool calls. Existing connections keep the 30-second default.

## [0.9.2] - 2026-12-02

- Load workbench scripts and translations in parallel and let browsers reuse content-versioned static assets across visits.
- Open the workbench with connection status and tool names, then fetch full tool definitions when the Tool Catalog needs them. Existing admin API requests still return the full catalog by default.

## [0.9.1] - 2026-11-29

- Upgrade the Docker runtime image from `node:22-slim` to `node:24-slim` and tighten `.dockerignore`.
- Upgrade GitHub Actions workflows to native Node 24 actions (`actions/checkout@v7`, `actions/setup-node@v7`, and the Docker Buildx action suite), add Node 22 + 24 CI coverage, `npm pack --dry-run` verification, concurrency controls, job timeouts, and monthly Dependabot updates for Actions.

## [0.9.0] - 2026-11-29

### AI-native CLI

- Add a full `mcp-shelf` CLI that covers every workbench action: `start`/`stop`/`status`/`doctor`, `deploy docker`, `login`/`logout`, `server` (add, update, enable, disable, remove, refresh, OAuth), `templates`, `tool` (list, get, approve, revoke, reapprove, describe, call), `profile` (add, update, remove, token, rotate), `connect`, `token`, `export`/`import`/`restore`, `settings`, `meta`, `logs` and `tasks`.
- Admin commands use the workbench REST API, so approval locks, drift protection, cache invalidation and `tools/list_changed` notifications behave the same as in the UI.
- Every command supports `--json`. Errors in JSON mode use one envelope, and exit codes distinguish failures (1), usage errors (2), an unreachable gateway (3) and missing sign-in (4).
- `mcp-shelf help --json` prints a machine-readable manifest, and `docs/cli.md` is generated from the same command table. Tests fail if the reference falls out of date.
- Destructive commands require `--yes`. Passwords and tokens are read from stdin, files or environment variables, never from flag values. `connect` redacts tokens unless `--show-token`.
- `deploy docker` writes a remote-mode Compose bundle with a generated admin password in a `0600` `.env` and never prints it. `login` keeps only the signed session cookie in `cli-sessions.json` (`0600`) and revokes it on `logout`.
- `start` runs the gateway in the background with a pid file and log in the data directory. Running `mcp-shelf` with no command still starts the gateway in the foreground.

## [0.8.17] - 2026-11-29

### Security

- Sign admin sessions with a dedicated random key stored in `oauth/_session.json`. Earlier releases derived the key from the gateway MCP token, so anyone holding that token could forge an admin session. Upgrading signs every browser out once. Rotating the MCP token no longer signs admins out. Changing the admin password does.
- Persist sign-outs across restarts and record only authentic sessions.
- Enforce the sign-in failure budget under concurrent requests and cap concurrent password hashing. The same budget applies to the OAuth consent form.
- Extend the approval lock from the input schema to the full tool definition: output schema, title, description, and annotations. Key order no longer counts as a change. Existing approvals are upgraded in place the first time each catalog loads, as long as the input schema still matches.
- Show the redirect address on the OAuth consent page, warn about non-local addresses, and require an explicit access scope instead of defaulting to all connections.
- Make a refreshed OAuth token pair replace the grant's earlier access token.
- Remove the unused `/mcp-events` stream. `GET /mcp` and `GET /mcp/<profile>` deliver `notifications/tools/list_changed`.
- Load workbench tool icons only from inline `data:` images and tighten the image Content Security Policy.
- Warn at startup when remote requests arrive through a proxy without `MCP_SHELF_TRUST_PROXY`. The bundled `docker-compose.yml` now sets it.

### Fixes

- Keep idle hibernation from stopping a `stdio` process while it is still serving a tool call.
- Flag redacted or truncated call arguments in the activity log and offer Replay only for complete arguments.
- Return server messages in English.
- Accept `[::1]` as a local host.
- Workbench: keep unsaved description edits, focus, and open log entries across refreshes. Show the sign-in form when a session expires. Handle non-JSON error responses. Translate the remaining labels.
- Read the version from `package.json` in one place.

## [0.8.16] - 2026-11-29

- Keep the last successful tool catalog and schemas visible while an upstream refresh is in progress or has failed.
- Identify stale catalogs in tool search and the workbench. Retry refreshes in the background with backoff and replace the cached catalog when the upstream recovers.

## [0.8.15] - 2026-11-29

- Configure Bearer authentication for Streamable HTTP and legacy HTTP+SSE by pasting a token or entering an environment variable reference such as `${MY_MCP_TOKEN}`.
- Encrypt pasted Bearer tokens at rest and keep saved tokens hidden when editing a connection. Changing the token resets tool approvals for that connection.

## [0.8.14] - 2026-11-29

- Bind OAuth consent on a profile endpoint to the profile in its resource URL. Grants created with a mismatched profile now require reauthorization.
- Distinguish missing bearer credentials from invalid tokens in HTTP 401 responses.

## [0.8.13] - 2026-11-29

- Retry failed startup reads of approved connections up to three times in the background, waiting 5, 15, and 30 seconds between attempts.
- Show recovered tools in the workbench as each connection comes back, even while other connections are still retrying.

## [0.8.12] - 2026-11-29

- Read the tool catalogs of enabled connections with saved approvals in the background at startup.
- Update the workbench automatically when startup discovery finishes and show when approved tools are missing from upstream catalogs.

## [0.8.11] - 2026-11-29

- Connect to legacy HTTP+SSE upstreams from the connection editor.
- Import connections by pasting an `mcpServers` JSON object. Imported tools start with an empty approval list.
- Encrypt remote URLs that carry credentials in their path or query. The import dialog enables encryption by default.

## [0.8.10] - 2026-11-29

- Connect to Streamable HTTP endpoints with public URL query options, such as a hosted tool preset. Changing the URL, including its query string, resets the connection's existing tool approvals.

## [0.8.9] - 2026-11-28

- Use a deployment-neutral workbench title and show the remote instance labels on the sign-in page in English and Simplified Chinese.

## [0.8.8] - 2026-11-28

- Preview up to 20 upstream MCP servers in the gateway instructions and tool descriptions. Show compact server IDs when descriptions exceed the character budget and link to `list_mcps` for the remaining connections.

## [0.8.7] - 2026-11-28

- Replace third-party client configuration import with a versioned Shelf backup and restore workflow. Backups include connections, tool approvals, settings and access profiles. Authentication remains with the instance.
- Set up an upstream manually or from a template, test it, approve its tools and copy the standard Shelf endpoint.

## [0.8.6] - 2026-11-28

### Fixed

- **Configuration import**: Accept Antigravity's `serverUrl` and preserve multiline arrays and quoted values in Codex TOML. Report invalid connection fields before saving those entries.
- **Access profiles**: Choose all enabled connections or an explicit selection. An empty selection grants no access. The migration preserves legacy access and tokens.
- **Stable images**: Publish `stable` and `latest` from formal version tags only after same-commit CI passes.
- **Live tool definitions**: Streamable HTTP clients can receive standard `notifications/tools/list_changed` on the gateway and profile endpoints. The stdio bridge forwards the same notification. Model-facing summaries track configured approvals and remain stable across upstream probes.

### Changed

- **Connect Agents**: Show one Streamable HTTP endpoint with OAuth, Bearer token, and access-profile options.

## [0.8.5] - 2026-11-28

### Security
- **Client OAuth token lifetime and rotation**: New access tokens default to 24 hours and use `MCP_SHELF_OAUTH_ACCESS_TTL_SECONDS` for overrides. OAuth clients can renew with rotating refresh tokens that are bound to the original grant, expire after 30 days, and are revoked on reuse. Previously issued access tokens retain their original expiry.

## [0.8.4] - 2026-11-28

### Fixed
- **Upstream OAuth renewal**: Keep background Streamable HTTP connections on the OAuth authorization-code flow so stored refresh tokens renew expired access tokens. Concurrent calls share a refresh request for the same credentials. Transient failures preserve credentials, and missing or revoked credentials prompt for sign-in.

## [0.8.3] - 2026-11-27

### Fixed
- **Browser OAuth authorization**: Same-origin consent forms send the expected Origin, including after a password retry. Browser approvals continue to the registered client callback while enforcing the existing CSP and cross-origin request checks.

## [0.8.2] - 2026-11-27

### Security
- **HTML Escaping & CSP Compliance**: Escaped `/api/oauth/callback` HTML output and removed inline `style` attributes.
- **Strict OAuth 2.1 Redirect URI Validation**: Blocked non-loopback `http://` and unsafe custom schemes (`blob:`, `ftp:`, `ws:`, `wss:`, `about:`) in Dynamic Client Registration (`/oauth/register`).
- **Auth & Rate-Limit Hardening**: Switched password verification to async `scrypt` with length caps; gated `X-Forwarded-*` trust behind explicit `MCP_SHELF_TRUST_PROXY=true`; prevented rate-limit table global wipes; added server-side session revocation on `/api/auth/logout`; added HSTS header on HTTPS requests.
- **OAuth Server Hardening**: Rate-limited `/oauth/register`, bounded pending `forms`/`codes` and PKCE/state lengths, preserved clients with active tokens during eviction, moved store to `oauth/_server.json` (avoiding collision with upstream `id: "server"`), hid Access Profile names from unauthenticated `/oauth/authorize` pages in remote mode, and revoked scoped OAuth tokens when rotating master/profile tokens or deleting profiles.
- **Secret Isolation & Container Hardening**: Blocked `MCP_SHELF_*`, `NODE_OPTIONS`, and dynamic linker env vars from `envKeys`/`bearerEnv`; validated upstream `authorizeUrl` schemes (`https:` or loopback `http:`); kept `/app` read-only to `node` in `Dockerfile`; added `cap_drop: [ALL]` and `no-new-privileges:true` to `docker-compose.yml`; fixed `TaskManager.prune()` and capped concurrent async tasks.

## [0.8.1] - 2026-11-27

### Added
- **Persistent OAuth 2.1 Server Store**: Dynamically registered OAuth clients and issued access tokens are now persisted atomically to `<MCP_SHELF_HOME>/oauth/server.json` (`0600`) with tokens stored strictly as SHA-256 hashes (never plaintext), so connected OAuth MCP clients stay authenticated across container and server restarts.

### Fixed
- **Reverse-Proxy Origin & Host Handling**: Remote mode now accepts `MCP_SHELF_PUBLIC_URL`'s origin and valid `X-Forwarded-Host` headers when reverse proxies (Caddy, Nginx, Cloudflare Tunnel, Instabox) rewrite `Host` to loopback (`127.0.0.1`).
- **Docker Compose Default**: Left `MCP_SHELF_PUBLIC_URL` empty by default in `docker-compose.yml` to prevent unintended `403 Host not allowed` or `Secure` cookie mismatches during plain-HTTP/IP testing.

## [0.8.0] - 2026-11-27

### Added
- **Built-in OAuth 2.1 + PKCE Authorization Server** (`src/oauth_server.mjs`): Implements RFC 9728 Protected Resource Metadata, RFC 8414 Authorization Server Metadata, RFC 7591 Dynamic Client Registration, and S256 PKCE authorization with optional Access Profile scope selection — allowing OAuth-capable MCP clients to connect without copying Bearer tokens manually.
- **Legacy SSE Transport Compatibility**: Added `GET /sse` (`/sse/<profile_id>`) + `POST /messages` using official SDK `SSEServerTransport` with per-session Bearer/OAuth verification and live `tools/list_changed` notifications.
- **Expanded Modular Test Suite**: Added `test/transports.test.mjs` covering full OAuth 2.1 + PKCE server flows, Legacy SSE end-to-end calls, and profile isolation.

## [0.7.0] - 2026-11-27

### Added
- **Upstream OAuth 2.1 + PKCE Support** (`src/oauth.mjs`): Full `OAuthClientProvider` implementation with `0600` per-server token persistence, browser authorization redirect & `/api/oauth/callback` handling, and one-click Sign In / Sign Out controls in Connections.
- **MCP 2025-11-25 Async Tasks & Metadata** (`src/tasks.mjs`): Native `tasks/get`, `tasks/result`, `tasks/list`, `tasks/cancel` handlers for task-augmented `call_tool` calls (up to 5-minute background execution with cancellation), plus sanitized upstream `title` & `icons` rendering.
- **Access Profiles (Multi-Machine / Multi-VPS / Multi-Project Scopes)**: Create dedicated scoped Bearer tokens (`/mcp` or `/mcp/<profile_id>`) that only activate selected upstream MCP connections, with full UI management in Connect Agents.
- **Schema Drift Lock**: Auto-locks `schemaHash` upon tool approval; detects upstream parameter drift, flags tools with `Schema Changed` + one-click `Re-approve`, and blocks drifted invocations when strict drift lock is enabled.
- **Curated Classic MCP Templates**: Built-in one-click templates in Connections including **Exa Search (Free Hosted)**, **Context7 Docs**, **Sequential Thinking**, **Local Filesystem**, **Playwright Browser**, and **GitHub (Remote OAuth)**.

## [0.6.0] - 2026-11-27

### Added
- **Context & Scale Budgets**:
  - Bounded `serverReminder` character budget (`1400` chars in `initialize.instructions`, `480` chars in meta-tool descriptions with automatic compact fallback) so 40+ servers never exceed provider description limits.
  - Per-response `search_tool` schema byte budget (`16 KB`): high-relevance matches include full `inputSchema`, overflow matches gracefully degrade to compact metadata + `required_params`.
  - Upstream failure exponential backoff circuit breaker (`30s → 60s → 120s → 300s`) and stale-while-revalidate catalog refresh so dead upstreams never stall searches.
- **Configurable Activity Log & Redacted Payloads**:
  - Persistent `settings` (`logLimit`: `0 | 50 | 200 | 500 | 1000`, `logDetails`: boolean, `idleMinutes`: `0 | 5 | 10 | 30 | 60`) configurable right from the Activity view.
  - Optional detail recording automatically redacts sensitive keys (`token`, `secret`, `password`, `apiKey`, `authorization`, `cookie`) and lets you replay any `call_tool` directly in the Tool Catalog playground.
- **Stdio Idle Hibernation**: Idle `stdio` upstream child processes automatically sleep after `idleMinutes` while preserving their discovered tool catalog in memory, waking on demand when called.
- **Automated Multi-Arch Docker CI/CD & Release Channels**: Added `.github/workflows/docker.yml` publishing `linux/amd64` + `linux/arm64` images to `ghcr.io/zhangtyzzz/mcp-shelf` across `:alpha`, `:stable`, `:latest`, and SemVer tags, plus PR/Issue templates.

### Fixed
- Removed remaining inline `style` attributes in `ui/app.js` for zero CSP console warnings under `style-src 'self'`.

## [0.5.0] - 2026-11-27

### Added
- **Extensible Internationalization (i18n)**: Zero-dependency i18n framework (`ui/i18n.js` + `ui/locales/*.js`) defaulting to English (`en`) with built-in Simplified Chinese (`zh-CN`), live language switcher in the top bar, `localStorage` persistence, and auto-discovered locale packs on the server.
- **Bilingual Documentation**: English default `README.md`, full Chinese `README.zh-CN.md`, and English `CONTRIBUTING.md` with translation contributor guide.
- **Generic Discovery Improvements**: Server summary injected across all three meta-tool descriptions (`list_mcps`, `search_tool`, `call_tool`) plus a generic `how_to_call` hint in `search_tool` results.

## [0.4.0] - 2026-11-27

### Added
- **本地 / 远程双模式（`MCP_SHELF_MODE=local|remote`）**：远程模式强制要求 `MCP_SHELF_ADMIN_PASSWORD`（≥12 位），提供 `scrypt` 校验、防爆破限流、HMAC-SHA256 签名的 `HttpOnly; SameSite=Strict; Secure` Session Cookie、管理台玻璃登录页、远端 `https://.../mcp` 接入片段与 Bearer Token 按需查看/一键轮换。
- **Docker 与反代部署套件**：新增 `Dockerfile`（Node 22 slim 非 root 运行 + `/healthz` 健康检查）、`.dockerignore`、`docker-compose.yml` 与 `deploy/Caddyfile.example`。
- **Grok Build 原生集成**：管理台「接入 Agent」页新增 Grok Build 一键接入命令（本机 stdio 与远端 HTTP），新增 `test/grok.mjs` 自动化测试。
- **星光暖白 × 黛蓝釉色（Starlight Warm Stone × Nordic Slate）视觉打磨**：收敛高饱和色彩，提升 macOS 26 Liquid Glass 质感与长期阅读舒适度。

## [0.3.0] - 2026-11-27

### Added
- **动态服务摘要注入（Progressive Visibility）**：自动将当前已启用且含开放工具的上游连接以精简摘要（`- <id> (<N> tools): <description>`）注入 MCP `initialize` `instructions` 与 `list_mcps` / `search_tool` 描述，Agent 开局即可直观感知能力边界，同时避免全量工具 Schema 撑爆上下文。
- **一步搜索即得 Schema**：`search_tool` 默认直接随命中结果返回完整 `inputSchema` / `outputSchema`（传 `include_schema: false` 可切回精简列表），减少一轮工具调用往返。
- **热更新通知（`notifications/tools/list_changed`）**：新增 Bearer 鉴权的 `/mcp-events` SSE 事件通道与目录指纹检测；管理台修改连接、白名单或描述后，stdio Bridge 实时向客户端推送 `tools/list_changed`。
- **macOS 26 (Liquid Glass) 视觉设计**：重塑 Web 工作台为悬浮毛玻璃侧边栏、Apple System 语义色与胶囊控件风格，更新应用图标与元工具页「实时服务摘要预览」。
- **开源发布就绪**：补充 `LICENSE` (MIT)、`CONTRIBUTING.md`、`CHANGELOG.md`，支持 `mcp-shelf` CLI `bin` 入口。

## [0.2.0] - 2026-11-27

### Added
- 模块化后端拆分（`config.mjs`、`catalog.mjs`、`server.mjs`、`main.mjs`）。
- 一键导入/导出配置（支持 Claude / Antigravity / Cursor `mcpServers` JSON 与 Codex `config.toml`，绝不保存明文 Secret）。
- 工具在线试调（Playground，自动生成 Schema 骨架、支持 `Cmd/Ctrl + Enter` 快捷键）。
- 内存调用记录视图（`/api/logs`，支持自动刷新、按来源筛选与清空）。
- CJK 二元切词搜索兜底、Schema SHA-256 指纹、批量刷新/批量授权、`/healthz` 探活与缺失环境变量名预警。

### Fixed
- 修复 `server.requestTimeout`（原 20s）低于上游 `callTool` 超时（30s）的问题，调整为 65s。
- 改进上游连接失败与端口占用（`EADDRINUSE`）诊断提示。

## [0.1.0] - 2026-11-27

- 初始版本：本机 MCP 网关、三元工具、白名单控制、stdio / Streamable HTTP 上游支持与基础管理台。
