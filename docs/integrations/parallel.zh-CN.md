# Parallel · 搜索并读取公开文档

[上游接入示例](README.zh-CN.md) · [English](parallel.md)

启动 Shelf 后，把支持匿名访问的 [Parallel MCP 服务](https://docs.parallel.ai/integrations/mcp/quickstart) 添加为 Streamable HTTP 上游。该 URL 只提供搜索和网页读取工具。Shelf 会把搜索关键词、目标和待读取的网址转发给 Parallel，请仅使用公开内容。匿名调用有频率限制。

## 添加连接

在**连接管理**中点击**添加连接**，将 ID 设为 `parallel`，选择 Streamable HTTP，粘贴下方命令中的 URL，认证方式选无，然后点击**读取工具**。也可以直接运行以下命令。

```sh
mcp-shelf server add parallel --url 'https://mcp.parallel.ai/mcp?tools=web_search,web_fetch' --auth none
mcp-shelf tool list --server parallel --state pending
```

添加连接后如果没有看到待授权工具，先运行 `mcp-shelf server refresh parallel` 检查连接错误，再进行授权。

## 审核工具并创建权限视角

检查这两个待授权的工具，按 ID 分别授权，再创建一个只允许访问 `parallel` 连接的权限视角。在共享的 Shelf 上，可以访问全部已启用连接的客户端也能使用这两个已授权的工具。

```sh
mcp-shelf tool approve parallel/web_search
mcp-shelf tool approve parallel/web_fetch
mcp-shelf profile add public-docs --server parallel
mcp-shelf connect --profile public-docs
```

## 在 MCP 客户端验证

在 MCP 客户端中使用 `connect` 输出的 URL，通过 OAuth 2.1 登录或配置该权限视角的 Bearer 令牌。在客户端中调用 `list_mcps`，应只看到 `parallel`。用以下两组 `call_tool` 参数搜索并读取公开的 Node.js 文档。

```json
{"tool_id":"parallel/web_search","arguments":{"objective":"Find the official Node.js test runner documentation.","search_queries":["site:nodejs.org Node.js test runner"]}}
```

```json
{"tool_id":"parallel/web_fetch","arguments":{"urls":["https://nodejs.org/api/test.html"],"objective":"Find the command to run the Node.js test runner."}}
```
