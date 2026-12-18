# Contributing to MCP Shelf

Issues and pull requests are welcome!

## Development Setup

- **Node.js >= 22** (zero-build pure ESM)
- Optional: local Chrome or Chromium for Playwright UI E2E tests

```sh
npm ci
npm run demo
```

## Project Layout

```text
src/
  main.mjs      # Process entry & public exports; delegates to cli.mjs
  cli.mjs       # AI-native CLI: one command table drives parsing, help, `help --json` and docs/cli.md
  admin_client.mjs # Admin REST client for the CLI (target resolution, remote sign-in, CSRF)
  server.mjs    # HTTP gateway, local/remote auth, admin API, /mcp (Streamable HTTP + list_changed stream)
  catalog.mjs   # Upstream pool, 60s cache, search, Ajv validation, logs & events
  config.mjs    # 0600 atomic config storage, validation, JSON/TOML importer
ui/
  index.html    # Web workbench shell
  style.css     # macOS 26 Liquid Glass styling (Starlight Warm Stone × Nordic Slate)
  app.js        # Zero-dependency SPA
  i18n.js       # Lightweight i18n loader & locale registry
  locales/      # Translation dictionaries (en.js, zh-CN.js, ...)
  icon.svg      # App icon
test/
  gateway.test.mjs  # Core protocol, allowlist, remote auth & security tests
  cli.test.mjs      # CLI end-to-end against local & remote gateways; docs/cli.md freshness
  ui.mjs            # Playwright E2E (desktop/mobile, i18n, playground, live MCP)
  grok.mjs          # Grok Build CLI registration & doctor test
  codex.mjs         # Codex CLI discovery & --roundtrip test
  claude.mjs        # Claude Code CLI registration test
```

## Branching, PRs & Release Channels

MCP Shelf uses a clean two-channel release model backed by GitHub Actions + GHCR (`ghcr.io/zhangtyzzz/mcp-shelf`):

| Branch / Tag | Purpose | Automated Docker Image Tags (`linux/amd64`, `linux/arm64`) |
|---|---|---|
| **`master`** | Default branch (promoted from `alpha` after verification) | `:master-<sha>` |
| **`alpha`** | Active integration branch — **target all feature/fix PRs here** | `:alpha`, `:alpha-<sha>` |
| **`vX.Y.Z`** | Stable release tag (e.g. `v0.6.0`) | `:0.6.0`, `:0.6`, `:0`, `:stable`, `:latest` |
| **`vX.Y.Z-alpha.N`** | Pre-release tag (e.g. `v0.7.0-alpha.1`) | `:0.7.0-alpha.1`, `:alpha` (never touches `:latest`) |
| **Pull Requests** | CI runs protocol tests, Playwright UI E2E, and Docker build check | Build-only (not pushed) |

### Typical Iteration Flow

1. Fork & branch from `alpha`, implement changes, and open a PR targeting `alpha`.
2. After CI passes and the PR merges into `alpha`, GHCR publishes `:alpha` automatically for dogfooding.
3. When ready to release, update the version and changelog, then merge `alpha` into `master`. Push a `vX.Y.Z` tag matching `package.json`. The tag's own protocol and browser tests must pass before it publishes `:stable` and `:latest`.

## Contributing an upstream integration example

Use [Exa](docs/integrations/exa.md) as a template. Add English and Simplified Chinese guides under `docs/integrations/` and link both indexes in alphabetical order. Keep provider walkthroughs out of the root READMEs.

- Document setup, tool review, profile scope and a reproducible call with an expected result. Describe what you verified in the PR.
- Explain authentication, data sent upstream and any relevant costs or limits. Use public inputs and omit credentials.
- Link to official documentation. Omit promotional copy, logos, referral links and vendor comparisons. Disclose any affiliation in the PR.

## Adding a New Language (i18n)

1. Copy [ui/locales/en.js](ui/locales/en.js) to `ui/locales/<code>.js` (e.g. `ja.js`, `ko.js`, `de.js`, `fr.js`) and translate the values.
2. Add `{ code: '<code>', label: '<Native Name>' }` to `LOCALES` in [ui/i18n.js](ui/i18n.js).
3. Restart the server — `src/server.mjs` automatically discovers and serves all files under `ui/locales/*.js`.

## Pre-PR Checklist

```sh
npm test
npm run test:ui
```

If you modified MCP protocol or bridge behavior and have Codex / Grok / Claude CLIs installed:

```sh
node test/codex.mjs --roundtrip
node test/grok.mjs
node test/claude.mjs
```

## Security Invariants

- Never weaken `Host`, `Origin`, `Sec-Fetch-Site`, CSRF, or remote-mode session checks.
- Never store plaintext upstream secrets in `config.json` or downloaded backups; always reference by env var name.
- Newly discovered tools must remain denied by default; changing upstream command, URL, or credential env names must reset approvals.
