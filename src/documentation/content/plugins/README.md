# 插件生态开发指南

- 状态：现行
- 代码：`plugins/`（外部插件工程）、`plugins/spec/`（公开 schema）、`plugins/tools/`（独立校验与一致性工具）、`backend/cmd/tlaic-plugin`（生产准入 CLI）
- 运行机制见[插件运行模式](./runtime-modes.md)，宿主服务调用见 [Host 回调](./host-callbacks.md)，发布与安装见 [Plugin Release bundles](./release-bundles.md)。

一个插件 = **一份 manifest 声明它实现哪个合同、用哪种协议到达** + **一个实现该合同方法的进程**。Host 不关心实现语言、部署形态或产品名；它只做准入、编译、调用。

运行模式入口、核心机制、快捷选择与持久恢复协议见 [插件运行模式](./runtime-modes.md)。文档逐项标明已接通的入口，以及尚待评价或流程能力绑定的入口。

可选的安装时 Go 编译、进程管道执行及可信动态库加载见 [运行时构建](./runtime-build.md)。本地执行复用 HTTP 合同信封，由部署方授权，不改变原 HTTP/MCP 接入。

发行打包、签名、可移植闭包和 Host 离线制品存储见 [Release bundles](./release-bundles.md)。包校验与企业准入分别处理，离线包本身不授予安装或激活权限。

工具产品通过本插件的 description/schema、技能资源或显式 workflow 定义操作流程。通用协调提示词由宿主维护。

## 目录布局

```text
plugins/
  builtin/<contract>/<product>/    # 第一方 Go 产品：channel/feishu、tool/linkee-office 等
  <contract>/<product>/            # 外部产品：tool/bocha-search、memory/tl-memory-svc 等
    package/
      plugin.json                  # 唯一的 manifest
      http/<key>.json              # protocol=http 的 descriptor（路由、schema 摘要）
      mcp/<key>.json               # protocol=mcp 的 descriptor（tools、inputSchema、effect）
      schemas/*.schema.json        # 方法请求/响应 schema（对应 assets[]）
      README.md
    main.go / runtime/ / src/      # 实现，语言不限
    README.md
  spec/                            # 生成的公开 schema，见下文
  tools/                           # go module：validate-manifest、conformance
```

- `<contract>` 就是合同 `Category`（`harness.<contract>.v1`）。一个产品实现多个合同时，放在主合同目录下，manifest `plugins[]` 列出全部。
- 移动目录不改身份：`metadata.key`、`plugins[].key`、Go module 路径保持不变。
- 插件不导入 `backend/internal`。外部产品通过协议交互；组合根与合同桥接可引用 `plugins/builtin/` 内允许的模块，并使用显式本地 module 绑定。实现约束见仓库内的 `plugins/builtin/README.md`。

## Manifest（`package/plugin.json`）

没有 `apiVersion`、`kind`、顶层 `operations`、`metadata.version`、`implementation`；方法白名单位于 `plugins[].policy.operations`。权威 schema 是 `plugins/spec/plugin.schema.json`（从生产 decoder 的 wire 类型生成）。

```json
{
  "metadata": {
    "key": "collaboration.feishu", // 稳定身份，反向域名风格
    "name": "Feishu Channel",
    "description": "...",
    "developer": { "name": "TongminLAIC" },
    "origin": "first-party" // first-party | third-party，来源而非协议
  },
  "plugins": [
    {
      "key": "main", // 产品内唯一；Instanced 合同用它区分实例
      "contract": "harness.channel.v1", // 只能是 catalog 中的合同
      "protocol": "http", // http | mcp（builtin 只属于组合根）
      "endpoint": "./http/main.json", // 相对 descriptor 路径
      "identity": { "name": "飞书渠道", "vendor": "TongminLAIC" },
      "consents": ["network", "external_effect"],
      "copy": [{ "method": "send", "status": "sending", "text": { "zh-CN": "发送消息" } }],
      "policy": {
        "operations": ["activate", "deactivate", "decode", "send", "verify"],
        "defaultApproval": "never_ask",
        "rules": [{ "operation": "send", "approval": "never_ask", "enabled": true }]
      },
      "required": false
    }
  ],
  "interface": {
    "product": { "displayName": "飞书渠道", "category": "channel", "...": "..." },
    "model": { "pluginSummary": "..." }
  },
  "legal": { "licenseExpression": "Apache-2.0" },
  "assets": [
    {
      "key": "send_request",
      "kind": "file",
      "resource": "./schemas/send.request.schema.json",
      "mediaType": "application/json",
      "contentDigest": "sha256:…",
      "sizeBytes": 369
    }
  ],
  "requestedPermissions": {
    "effects": ["external.execute"],
    "network": [{ "host": "open.feishu.cn", "ports": [443], "protocol": "https" }]
  }
}
```

准入检查（`admission.Validate`）会逐项对照合同 Descriptor：

- 非 tool 合同的 `policy.operations` ⊆ `Descriptor.Methods`；tool 的 operation 集合是插件定义的工具名，编译器把它们映射为 tool 合同的 `list/invoke`。`copy.method` 始终使用合同方法名（例如 tool 的 `invoke`），不是工具名。
- `protocol` ∈ `Descriptor.Protocols`。
- descriptor 里每个方法的 `inputSchemaDigest/outputSchemaDigest` 必须与 `assets[]` 的 `contentDigest` 一致。
- `requestedPermissions.effects` 必须覆盖 descriptor 声明的 `effect`。
- 第三方不能声明 `builtin`、不能 Provide Host 服务、不能自定义状态名。
- 可选的 `identity`、`copy`、`consents`、`requires`、`hooks`、`failureCodes` 会经过规范化、市场快照、编译准入进入 Declaration；非法状态、方法、同意项或依赖会被拒绝。Identity 的版本来自安装修订，不由 manifest 单独指定。
- 文案缺失时只显示方法名。HTTP 错误 message 和 MCP 进度通知中的任意文字都不能补写过程文案或助手正文。

## 协议与信封

### HTTP（`protocol: "http"`）

descriptor（`http/<key>.json`）声明 `baseUrl` 与每个方法的 `path`、HTTP `method`、`effect`、schema 摘要。Host 对每次调用 `POST` 到该路径，信封为 `cordis.plugin.invoke/v1`：

```json
{ "contract": "cordis.plugin.invoke/v1", "requestId": "…", "tenantId": "…",
  "plugin": { "key": "main", "contract": "harness.channel.v1" },
  "operation": "send", "input": { …合同方法请求… } }
```

- `plugin.key` 是 manifest `plugins[].key`；`plugin.contract` 是合同 ID。结果/错误信封必须原样回显这两个字段。
- 头：`Content-Type: application/json`、`Accept: application/json`，有幂等键时带 `Idempotency-Key`。
- Host→插件的 Bearer 鉴权是必需项。API 进程以 `CORDIS_PLUGIN_HTTP_HOST_TOKENS=<exact-installation-handle>=<token>[,...]` 绑定每个安装，插件进程以 `CORDIS_PLUGIN_HTTP_HOST_TOKEN=<token>` 校验同一凭据；token 至少 32 个无空白字符。缺失精确映射时 Host 在打开会话前 fail-closed，不会匿名请求。
- 成功响应 `cordis.plugin.result/v1`：`{contract, requestId, plugin, operation, output: {result}}`，`requestId/plugin/operation` 必须回显一致，否则 Host 判为无效结果。
- 失败响应 `cordis.plugin.error/v1`：`{…, error: {code, message, retryable}}`。**Host 只采用 `code` 与 `retryable`**，`message` 不会进入过程行或 AgentMessage。`code` 必须是合同失败码或 manifest 自定义失败码。
- 请求体上限 4 MiB；HTTP 状态码不替代信封——非 2xx 且信封有效时按信封处理。
- schema：`plugins/spec/{http,invocation,result,error}.schema.json`。

### MCP（`protocol: "mcp"`）

descriptor（`mcp/<key>.json`）声明 `type: "streamable-http"`、`url`、`tools[]`（`name`、`description`、`inputSchema`、`outputSchema`、`effect`）。Host 以官方 Streamable HTTP 客户端连接，每次 `tools/call` 携带：

```json
"_meta": { "tlaic": { "hostToken": "…", "idempotencyKey": "…", "grants": [ … ] }, "progressToken": "tlaic-N" }
```

- `hostToken` 是短期能力凭据，用于回调 Host（见 [Host 回调](./host-callbacks.md)）。插件不得缓存超过其有效期。
- `grants` 中显式带 `contract` 的资源限制只传给对应合同；未带 `contract` 的旧限制继续传递。资源访问仍受已有授权约束，插件须使用受限身份。HTTP 调用使用相同的限制路由规则。
- MCP 连接本身还必须使用部署 Bearer：API 进程配置 `CORDIS_PLUGIN_MCP_HOST_TOKENS=<exact-installation-handle>=<token>[,...]`，插件进程配置相同的 `CORDIS_PLUGIN_MCP_HOST_TOKEN=<token>`。这与 `_meta.tlaic.hostToken` 的短期回调能力是两类凭据；缺任一精确部署凭据时 Host 不建立 MCP 会话。
- 进度通知由 Host 映射为合同状态；插件不要在结果里塞进度文字。
- schema：`plugins/spec/mcp.schema.json`。

### Sandbox（`protocol: "sandbox"`）

当前没有 Connector，生产 CLI 与 Host 准入都会拒绝它。实现沙箱能力使用 `contract: "harness.sandbox.v1"` 与 HTTP/MCP 协议。

## 方法契约

每个合同的方法、状态、失败码见 `plugins/spec/contracts.json`；每个方法的请求/响应 JSON Schema 见 `plugins/spec/method-schemas.json`（由 `harness/contract/idl` 生成）。实现方只需：

1. 逐方法实现请求 → 响应的转换，字段名与 schema 完全一致。
2. 失败时返回合同失败码；不要造新码，除非在 manifest 里声明。
3. 不返回任何面向用户的解释性文案。过程面的文案通过 manifest 预声明（`Spec.Copy` 对应的 `(method, status)` 条目），由 Host 带归属渲染。

### 渠道（`harness.channel.v1`）的额外约定

- `activate(installationId, accountId, configuration, callback{baseUrl, token, expiresAt})`：Host 下发凭据与回调能力，插件建立长连接/webhook；对同一 `installation/account` 幂等。
- `deactivate`：撤回并释放连接。
- `decode`/`verify`：把平台原始事件规范化并校验签名。
- `send`：出站投递。
- 入站消息由插件反向推送到 `POST /host/v1/channels/{installation}/inbound`，不是合同方法。

参考实现：仓库内 `plugins/builtin/channel/feishu/`（见其 README）。

### 工具（`harness.tool.v1`）

工具通常以 MCP 提供。每个 MCP tool 对应一个可被模型调用的工具定义，`effect`（read / write / delete / execute / external）驱动 Host 的授权（`ToolEffectAuthority`）。需要读写平台文档的工具通过 Host 的文档回调 API 存取，不在本地持久化。

参考实现：仓库内 `plugins/builtin/tool/linkee-office/`（见其 README）。

## 工具链

```bash
# 骨架（生产 CLI，按合同与协议生成 manifest/descriptor/schemas）
go -C backend run ./cmd/tlaic-plugin init \
  --contract harness.planner.v1 --protocol http \
  --key acme.planner --name "Acme Planner" --developer Acme \
  ../plugins/planner/acme/package

# 生产准入（与 Host 安装时完全相同的逻辑）
go -C backend run ./cmd/tlaic-plugin validate ../plugins/planner/acme/package
go -C backend run ./cmd/tlaic-plugin inspect  ../plugins/planner/acme/package

# 独立结构校验与一致性（不依赖 backend 构建）
go -C plugins/tools run ./cmd/validate-manifest ../planner/acme
CORDIS_PLUGIN_HTTP_HOST_TOKEN=<token> go -C plugins/tools run ./cmd/conformance http ../planner/acme http://127.0.0.1:8080
CORDIS_PLUGIN_MCP_HOST_TOKEN=<token> go -C plugins/tools run ./cmd/conformance mcp  ../tool/linkee-office http://127.0.0.1:8081/mcp
go -C plugins/tools test ./...

# 重新生成公开 schema（改了合同或 decoder 之后）
go -C backend run ./cmd/generate-cordis-plugin-spec --public ../plugins/spec
go -C backend generate ./internal/harness/contract/idl
```

`validate-manifest` 做 JSON Schema 结构校验及声明词汇检查；`tlaic-plugin validate` 还校验方法集合、资源摘要、权限与 descriptor 闭包。两者不能互相替代，**上线以后者为准**。

## 用 Python 写一个 planner 插件（示例流程）

1. `tlaic-plugin init --contract harness.planner.v1 --protocol http --key acme.planner …` 生成 `package/`。
2. 查 `plugins/spec/method-schemas.json` 里 `harness.planner.v1` 的方法（如 `decide`、`replan`）的请求/响应 schema。
3. 用任意 HTTP 框架实现 `POST /cordis/v1/planner/<method>`：解 `cordis.plugin.invoke/v1` 信封 → 执行 → 回 `cordis.plugin.result/v1` 或 `cordis.plugin.error/v1`。
4. 把 request/response schema 放进 `schemas/`，更新 `assets[]` 的 digest 与 descriptor 的 `inputSchemaDigest/outputSchemaDigest`。
5. `tlaic-plugin validate` 通过；`conformance http` 对着本地进程通过。
6. 组合根可把精确部署安装选择经过 Admission → `compiler/planner` → `transport/http` 编译进 Profile。发布、安装和激活各有独立的宿主状态，详见 [Host intake and recovery](./release-bundles.md#host-intake-and-recovery)。

## 迁移状态

| 插件                                              | 合同     | 协议       | 状态                                                                        |
| ------------------------------------------------- | -------- | ---------- | --------------------------------------------------------------------------- |
| `channel/feishu`                                  | channel  | http       | manifest 与实现已按现行模型完成                                             |
| `tool/linkee-office`                              | tool     | mcp        | manifest 已按现行模型完成；实现为 `runtime/mcpserver` + `runtime/httpstore` |
| `tool/bocha-search`                               | tool     | mcp        | manifest 通过生产准入；租户凭据传递的实运行链路尚未验收                     |
| `channel/{dingtalk,telegram,wechat,wecom}`        | channel  | http       | 目录已迁移；manifest 待改写                                                 |
| `memory/{summary-memory,tl-memory,tl-memory-svc}` | memory   | http / mcp | 目录已迁移；manifest 待改写                                                 |
| `orchestrator/*`、`agent/workspace-builder`       | 各自合同 | http       | 目录已迁移；manifest 与旧方法实现仍待迁移                                   |

出现在 `plugins/` 目录下不等于已可安装；以 `tlaic-plugin validate` 通过为准。

## 调用详情声明

工具可在包内对应操作的 `inputSchema` 根节点声明 `x-tlaic-display`。HTTP 与 MCP 工具使用同一结构；该扩展只定义展示，不改变工具参数或增加执行权限。输入详情在调用期间可见，结果样例在实际回执返回后补充。Host 将声明固定到已准入调用，前端不按插件名或操作名解析数据。

```json
{
  "type": "object",
  "x-tlaic-display": {
    "sections": [
      {
        "label": "查询内容",
        "source": "input",
        "fields": [{ "label": "关键词", "paths": ["/query"] }]
      },
      {
        "label": "结果样例",
        "source": "output",
        "paths": ["/results/*"],
        "fields": [
          { "label": "标题", "paths": ["/title"] },
          { "label": "来源", "paths": ["/url"], "format": "link" }
        ]
      }
    ]
  }
}
```

`source` 为 `input` 或 `output`；`paths` 是有优先顺序的 JSON Pointer 候选，`*` 遍历数组，空路径表示当前对象。section 的路径选择样例，field 的路径相对每条样例。只有声明显式进入某个字段时才解析其中的 JSON 字符串，因此可以读取 MCP text 中包装的结构化回执，不会把整个 JSON 直接展示。`format` 支持 `text`、`link` 和数组 `count`；普通字段只展示标量，链接仅允许无用户名密码的 HTTP(S)。不要选择凭据、日志或整份私人资料。

上限为 6 个分区、每区 5 条样例、每条 6 个字段、字段文字 512 字符（截断时附省略号）。label 使用用户可读的业务名称，不用程序字段名。缺失字段省略，未声明时不猜测参数和结果。详情在回执压缩前提取并保存，后续恢复与重放沿用原调用数据。现有历史调用未保存声明时不会按当前新版声明补算，避免误解旧字段含义。

包内搜索、文档和代码工作区工具均有声明示例。主协作工具调用支持输入及结果；旧子执行器在只有结果回执、没有可读取原始输入时只投影已声明结果，不推测输入。这一扩展是调用详情，尚不等同于插件内部多阶段进度协议。
