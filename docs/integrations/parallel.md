# Parallel · Search and fetch public documentation

[Upstream integration examples](README.md) · [简体中文](parallel.zh-CN.md)

With Shelf running, add the anonymous [Parallel MCP server](https://docs.parallel.ai/integrations/mcp/quickstart) as a Streamable HTTP upstream. The URL exposes only search and fetch. Shelf forwards search queries, objectives, and fetch URLs to Parallel, so use public material. Anonymous calls are rate limited.

## Add the connection

In **Connections**, choose **Add Connection**, set the ID to `parallel`, select Streamable HTTP, paste the URL below and select no authentication. Click **Fetch Tools**. Alternatively, run the following commands.

```sh
mcp-shelf server add parallel --url 'https://mcp.parallel.ai/mcp?tools=web_search,web_fetch' --auth none
mcp-shelf tool list --server parallel --state pending
```

If no pending tools appear after adding the connection, run `mcp-shelf server refresh parallel` to check for a connection error before approving tools.

## Review tools and create a profile

Review the two pending tools, then approve them by ID and create a profile scoped to the `parallel` connection. On a shared Shelf, clients with access to all enabled connections can also use these approved tools.

```sh
mcp-shelf tool approve parallel/web_search
mcp-shelf tool approve parallel/web_fetch
mcp-shelf profile add public-docs --server parallel
mcp-shelf connect --profile public-docs
```

## Verify in an MCP client

Connect an MCP client to the URL printed by `connect` and sign in with OAuth 2.1 or use the profile's Bearer token. In that client, `list_mcps` should show only `parallel`. Try these `call_tool` inputs to find and read public Node.js documentation.

```json
{"tool_id":"parallel/web_search","arguments":{"objective":"Find the official Node.js test runner documentation.","search_queries":["site:nodejs.org Node.js test runner"]}}
```

```json
{"tool_id":"parallel/web_fetch","arguments":{"urls":["https://nodejs.org/api/test.html"],"objective":"Find the command to run the Node.js test runner."}}
```
