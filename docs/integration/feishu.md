# 飞书 MCP 工具发现与调用

在飞书插件详情打开「飞书 MCP」→「管理 MCP 权限」，选择通过 OAuth 连接的个人账号。确认开启「按飞书授权自动使用」（`mcp-auto`）后，智能体可自动使用此账号现在和今后授权范围内的常用工具及目录工具，包括未来新增的工具以及外发、删除、权限变更等高风险写入。开启时不会申请新的飞书权限。手动停用的工具保持停用，关闭自动使用后仅保留单独启用的工具。

「开放工具目录」也展示待授权的工具。智能体发现时只返回当前连接已启用、实际 OAuth 授权满足所需权限组合且宿主策略允许的工具。切换账号或更改授权后请重新发现。

## 以创建任务分组为例

若「创建任务分组」显示「待授权」，先补充所需的飞书权限。以下前两步只查询工具，第三步会在飞书写入数据。

1. 向 `connector.feishu-mcp.discover` 传入 `{"query":"任务分组"}`。不传关键词可列出工具。若 `nextOffset` 有值，将它作为下一次查询的 `offset`。
2. 向同一入口传入 `{"name":"task.sections.create"}`，读取返回的 `capability`、`risk`、`input` 和 `inputSchema`。
3. 确认目标和内容后，按返回的 `capability` 调用。本例为 `connector.feishu-mcp.catalog-write`，入参如下。

```json
{
  "name": "task.sections.create",
  "arguments": { "data": { "name": "本周", "resource_type": "my_tasks" } }
}
```

目录工具传 `name` 和 `arguments`，专用工具按 `input` 提示只传 `arguments`。执行时重新核对连接、权限和参数。只读、写入和高风险写入使用不同的调用入口。外发、删除、审批和权限变更需核对影响范围并遵守宿主审批策略。写入结果不明时先查飞书记录，避免重复提交。

## 运行与更新

Web 由 KeeCo 服务端加载插件，桌面端由桌面宿主加载。两端共用连接授权、凭据保管和出站审计，无需安装飞书 CLI 或另开服务端口。

- [飞书远程工具](https://open.feishu.cn/document/mcp_open_tools/mcp-supported-tools.md)按[开发者协议](https://open.feishu.cn/document/mcp_open_tools/developers-call-remote-mcp-server.md)调用。插件为每个已授权候选工具显式设置 `X-Lark-MCP-Allowed-Tools`，通过 `tools/list` 核实可用性和参数。省略该请求头无法枚举工具。远程检查未通过的工具会从当前结果页隐藏。
- 插件进程内的 MCP 服务根据[飞书官方公开目录](https://github.com/larksuite/cli/blob/main/internal/registry/catalog/manifest.json)生成工具。目录仅覆盖部分飞书 OpenAPI，入选接口须支持用户身份且能校验权限和参数。飞书最终核验具体资源的访问权限。

开启自动使用后，打开权限页、执行 `discover` 或调用目录工具时，插件按需通过匿名 HTTPS GET 检查公开目录。正常情况下每小时最多检查一次，不向 GitHub 发送账号信息或飞书凭据。清单变化时，插件校验目录格式版本、服务版本及分片大小和 SHA-256，全部通过后才替换目录。进程内存中只共享公开定义，各账号的授权和可调用工具列表始终独立。

网络或校验失败时，插件继续使用上次有效的目录，没有有效缓存时使用随包内置版。失败满 5 分钟后，下次使用时重试。权限页显示当前目录来源和最近一次成功同步时间（如有）。

## 维护内置快照

在线目录更新无需重新发布插件。要更新随包提供的离线回退版本，请在仓库根目录设置 `catalog=packages/plugins/src/modules/feishu/catalog`，选择一种来源生成快照。

- 离线使用含 `manifest.json` 和 `services/` 的官方目录，运行 `node "$catalog/generate.mjs" --directory "$FEISHU_CATALOG_DIR"`。
- 在线使用审核过的完整提交哈希，运行 `node "$catalog/generate.mjs" --online --commit "$FEISHU_CLI_COMMIT"`。

复核新增的请求路径、参数、权限组合和风险类型，随后同步权限并打包。

```sh
node --import tsx "$catalog/sync.mjs"
node scripts/build-plugin-bundles.mjs
```

界面以 KeeCo 全端设计的 [连接与授权](https://www.figma.com/design/DouUgGD6gXWRzUzSZDtviP/?node-id=1072-5556)、[账号登录](https://www.figma.com/design/DouUgGD6gXWRzUzSZDtviP/?node-id=938-3102)、[企业绑定](https://www.figma.com/design/DouUgGD6gXWRzUzSZDtviP/?node-id=286-8253)和[日程来源](https://www.figma.com/design/DouUgGD6gXWRzUzSZDtviP/?node-id=306-242894)为准。
