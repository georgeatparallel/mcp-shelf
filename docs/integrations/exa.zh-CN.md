# Exa · 搜索公开文档

[上游接入示例](README.zh-CN.md) · [English](exa.md)

[Exa MCP 服务](https://exa.ai/docs/get-started/exa-mcp) 会收到搜索词和搜索目标。请仅搜索公开信息。免密钥搜索有频率限制。

## 添加连接

在**连接管理**中选择 Exa 模板，点击**读取工具**。也可以直接运行以下命令。

```sh
mcp-shelf server add --template exa
mcp-shelf tool list --server exa --state pending
```

## 审核工具并创建权限视角

检查搜索工具的定义，仅授权 `web_search_exa`。有权访问全部已启用连接的客户端也可以调用此工具。

```sh
mcp-shelf tool approve exa/web_search_exa
mcp-shelf profile add docs-search --server exa
mcp-shelf connect --profile docs-search
```

## 在 MCP 客户端验证

使用输出的 URL 接入，通过 OAuth 2.1 登录或配置该视角的 Bearer 令牌。确认 `list_mcps` 只列出 `exa`。用以下参数调用 `call_tool`，检查结果中是否有来自 nodejs.org 的文档。

```json
{"tool_id":"exa/web_search_exa","arguments":{"objective":"Find the official Node.js test runner documentation.","query":"site:nodejs.org Node.js test runner"}}
```
