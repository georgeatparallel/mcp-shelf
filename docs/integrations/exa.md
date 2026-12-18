# Exa · Search public documentation

[Upstream integration examples](README.md) · [简体中文](exa.zh-CN.md)

The [Exa MCP server](https://exa.ai/docs/get-started/exa-mcp) receives your search query and objective. Use public information only. Search without an API key is rate limited.

## Add the connection

In **Connections**, choose the Exa template and click **Fetch Tools**. Alternatively, run the following commands.

```sh
mcp-shelf server add --template exa
mcp-shelf tool list --server exa --state pending
```

## Review tools and create a profile

Review the search tool and approve only `web_search_exa`. Clients with access to all enabled connections can also use it.

```sh
mcp-shelf tool approve exa/web_search_exa
mcp-shelf profile add docs-search --server exa
mcp-shelf connect --profile docs-search
```

## Verify in an MCP client

Connect to the printed URL using OAuth 2.1 or the profile’s Bearer token. Check that `list_mcps` shows only `exa`. Pass this input to `call_tool` and look for a result from nodejs.org.

```json
{"tool_id":"exa/web_search_exa","arguments":{"objective":"Find the official Node.js test runner documentation.","query":"site:nodejs.org Node.js test runner"}}
```
