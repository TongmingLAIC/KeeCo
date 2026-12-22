---
name: console-test-data
description: 为 KeeCo 本机个人主机构造 console/models 等管理台的本地测试数据（模型、供应商、协议路由图），含有效/无效路由用例的设计规则与会话、验证方法。当用户要求"添加测试数据 / 造点测试模型 / 协议路由测试用例 / 无效路由示例 / 本地演示数据"时使用。
---

# 控制台本地测试数据（console-test-data）

为本机个人主机（personal-local desktop host）构造管理台测试数据。核心原则：**先走 API 再考虑直写库；数据语义必须能通过「检查配置」等业务校验；无效用例要能触发真实的失败交互**。

## 本机环境事实

- API `http://127.0.0.1:9900`，vite dev `:9901`。默认 profile 是仓库同级的 `.<仓库名>-keeco-host/`（规则见 `scripts/checkout-profile.ts`，本机为 `../.KeeCo-keeco-host/`）：配置 `<dataRoot>/config.yaml`，SQLite `<dataRoot>/data/keeco.sqlite3`（WAL 模式，可与运行中的服务并发写）
- 控制台 API 需要两级会话（cookie 15 分钟过期，脚本每次重建）：

```js
const bootstrap = await fetch(`${BASE}/api/v1/auth/local-host`, {
  method: 'POST',
  headers: { origin: BASE, 'x-keeco-local-bootstrap': '1', 'content-type': 'application/json' },
  body: '{}'
}); // → keeco_desktop cookie（owner 会话）
const mgmt = await fetch(`${BASE}/api/v1/auth/management-session`, {
  method: 'POST',
  headers: { cookie: ownerCookie, origin: BASE, 'content-type': 'application/json' },
  body: JSON.stringify({ tenantId: PERSONAL_TENANT_ID }) // 从 identity_tenants / host_owners 读
}); // → keeco_desktop_management cookie
// 之后的请求带两个 cookie + 头 'x-keeco-credential-audience': 'management'
```

## 模型目录数据规则

- **平台所有权**：console 走 `/api/v1/models`（无 `scope=own`）→ 服务端过滤 `owner_user_id IS NULL`。setup 向导建的供应商/模型是**用户私有**（owner 有值），控制台不可见。测试模型与测试供应商必须平台所有。
- **测试供应商**：控制台的供应商下拉/名称解析来自 `/api/v1/model-providers`（同样 platform 过滤），需要专门的平台测试供应商（本机为 `test-gateway-seed`，`credentialRef` 留空 = 无凭据，仅展示）。
- **命名约定**：`modelId` 一律 `test-` 前缀（清理与识别的唯一依据）；无效用例把用途写进名称，如 `无效路由示例 · 上游无通道`。
- 表结构：`model_catalog_entries` 是实体表（entity ∈ provider/model/route/grant/protocol_check），`record` JSON 为准，列仅用于索引；ID 用 UUIDv7。模型创建走 `POST /api/v1/models`（自动建 catalog_default 路由），路由协议随创建默认 `openai.chat`。

## 协议路由图规则（`model_protocol_graphs`）

写入：`POST /api/v1/models/protocol-route-graph/upsert?id=<模型id>`（注意是 **POST** 不是 PUT），graph 结构 `{modelId, protocols, edges, routing}`。schema 硬约束（zod，`packages/model-gateway/src/protocol-routing.ts`）：

1. **edges 必须是 protocols 的完整 n² 矩阵**：每对 (ingress, upstream) 恰一条，无重复；`protocols` 必须是已知协议 ID（`PROTOCOL_ROUTE_PROTOCOLS`）。
2. **策略合法性**：
   - `native`：仅限同协议，或 `openai.chat ↔ ark.chat`（两者共享线协议）
   - `pass`：仅限五个生成式协议互转（openai.chat / ark.chat / anthropic.messages / gemini.generate_content / openai.responses），或专用翻译对 `multimodal.embeddings → {jina,gemini,llamacpp}.embeddings`、`video.generations → {omniroute.video-job, runway.video}`
   - `reject`：任意组合合法

3. **语义有效性（关键）**：「检查配置」（`POST .../protocol-route-graph/verify`）按「是否存在 `status=enabled` 且 `protocol === edge.upstreamProtocol` 的路由」判定每条开放边：
   - **有效用例**：开放边（native/pass）的上游协议**只指向该模型启用通道的协议**（= 模型的 nativeProtocols[0]），其余组合显式 reject → 检查全「通过」
   - **无效用例**（触发失败 UI）：三类各有用途——
     | 用例           | 构造                                                                          | 触发的界面                                             |
     | -------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------ |
     | 上游无通道     | 开放边指向模型通道之外的协议                                                  | 红色「配置检查未通过」+ 行内「缺少符合条件的启用通道」 |
     | 通道已停用     | 模型唯一路由 `status=disabled`（`POST /api/v1/model-routes/update?routeId=`） | 「尚无启用的物理通道」警告 + 检查失败                  |
     | 部分组合不可用 | 指向真实通道与无通道上游的边混合                                              | 通过/失败混合行                                        |

## 验证方法

用 Playwright（仓库自带）+ 上述 cookie 实测 UI，不要只看 API 返回：

```js
await context.addCookies([
  { name: 'keeco_desktop', value: owner, domain: '127.0.0.1', path: '/' },
  { name: 'keeco_desktop_management', value: mgmt, domain: '127.0.0.1', path: '/' }
]);
// 列表行点击用 'tbody tr:not(.ant-table-measure-row)'（antd 测量行会抢 first）
// 抽屉 → '.ant-tabs-tab' 第 2 个 = 协议路由 → 点「检查配置」→ 断言 .ant-alert 与行内验证列
```

截图可用视觉模型复核布局，但**判定以 DOM 文本为准**（告警文案、每行验证结果、统计行「N 条开放路由 · 其余 M 组协议组合拒绝」）。

## 常见坑

- 会话 15 分钟过期：每次跑脚本重新建（脚本幂等，重复执行安全）
- 控制台管理范围切换到别的租户时：模型**列表**仍显示 owner 主租户数据，但**详情**按 URL tid 严格匹配会「未找到该模型」——已知不一致见 issue #116；测试数据一律放 owner 主租户（personal）
- 直写 `model_protocol_graphs` 可行，但走 upsert API 能吃到 zod 校验和审计日志，优先 API
