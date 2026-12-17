# OmniRoute 源码原生集成与 ModelGateway 重建方案

> 状态：In progress。已实现首批同进程协议核心、版本化路由、逐尝试治理与管理端接线；完整方案尚未完成。首批范围见第 15 节；Agent 创建、发布和执行统一接入见第 16 节。

**Goal:** 将 OmniRoute 的协议、供应商执行、路由与多模态源码原生纳入 KeeCo，重建支持复杂模型路由的 ModelGateway，延续 KeeCo 的身份、权限、计量、审计与历史数据。

**Architecture:** ModelGateway 与 KeeCo 宿主同进程、统一构建和发布。OmniRoute 是引入并持续维护的源码基础；运行时不依赖 OmniRoute 服务、HTTP 代理或外部 OmniRoute SDK。路由、执行、治理和任务恢复均由 KeeCo 内部模块控制。

**Tech Stack:** Node.js 24、npm 11、TypeScript、Cordis；个人宿主 SQLite，Web 部署 PostgreSQL；移动可信运行时保留可移植子集。

---

## 1. 决策与分析范围

**建议以 OmniRoute 源码为基础重建 ModelGateway，而不是继续以旧网关为主体逐个增加供应商。** 引入的范围包括协议转换、供应商执行器、多模态处理、候选选择与故障切换；KeeCo 掌握这些模块的源码和控制流，可以继续实现复杂路由。

用户已经授权重新设计 ModelGateway、使用 OmniRoute 作为底层、删除不必要的历史限制。现有目录划分、内部接口、固定路由方式、协议白名单都不是不可更改的前提。需要延续的是用户可观察的身份、授权、计量、审计和持久化引用语义。

本次审阅基线：

- KeeCo：`e81ed43a91e264404ebb725dc50a749b9d2fd021`，本地 `dev`。
- OmniRoute：`release/v3.8.54`，固定提交 [`2f2c1957638c59c9f846dc2775488871df28a123`](https://github.com/cheaper-inference/OmniRoute/tree/2f2c1957638c59c9f846dc2775488871df28a123)，检索日期 2026-11-13。
- 审阅了协议入口、转换器、执行器、路由和凭证选择、图片、音频、embedding、视频任务，以及 KeeCo 的调用、授权、预算、回执、附件、移动端调用链。
- 这是静态源码审阅；未执行 OmniRoute 全量测试，未调用付费供应商，未验证所有供应商实际可用性。源码存在、目录登记、协议测试通过、真实供应商验收是四个不同状态。

### ADR-1：原生源码集成

**状态：Proposed；“原生内部集成”是用户已明确的需求。**

将选定源码复制并改造到 KeeCo 内部包，保留来源、许可证、原文件映射和变更记录。供应商执行和路由在内部函数调用链中运行，由 Cordis 装配，借用当前实例数据库、凭证和附件服务。普通基础库按实际需要锁版本；不新增 OmniRoute 产品级运行时依赖。

不采用独立 OmniRoute 进程、sidecar、远程代理，也不采用在旧网关外套一层 HTTP 转发的实现。此类方案不能满足用户对内部复杂路由与完整控制流的要求。

代价是 KeeCo 需要承担引入代码的维护和上游补丁整合。用固定提交、源码映射、局部差异和协议回归测试控制维护成本；不能宣称以后可直接无冲突升级整个 OmniRoute。

## 2. KeeCo 当前网关：值得保留的能力与需要替换的结构

现有主链路：

```text
Agent / Session / CLI / API / mobile trusted host
  → execution-plane 的 governed 调用
  → model-gateway dispatch / resolver / operations
  → model-adapters HTTP / SSE / native transport
  → 上游供应商

旁路能力：资源授权、凭证、预算预留、usage receipt/outbox、trace、附件
```

| 当前模块                                                                                  | 源码事实                                                                                                       | 重建处理                                                         |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| [dispatch / resolver](../../packages/model-gateway/src/dispatch.ts)                       | 解析绑定、校验调用封印、检查模型/参数摘要，实际发送前重新确认绑定                                              | 可重写为请求规划、候选路由和逐次执行；保留可信调用来源及撤权语义 |
| [资源策略与候选解析](../../packages/model-gateway/src/resolver-core.ts)                   | 区分本地个人与租户授权；目前选择首个可用路由，native 协议兼容条件较窄                                          | 复用身份与资源策略，替换选择算法和兼容性判断                     |
| [协议目录](../../packages/model-adapters/src/providers/catalog.ts)                        | 已有 Chat、Responses、Anthropic、Gemini、embedding、rerank、图片、音频及 DashScope 实时 ASR；没有视频生成 role | 扩展为 operation、协议、能力与执行器共同描述的目录               |
| [协议规划](../../packages/model-adapters/src/providers/plan.ts)                           | 多类 native / 多模态请求被限制为同协议路径                                                                     | 删除笼统限制；按能力、转换损失和明确策略决定可达路径             |
| [native operations](../../packages/model-gateway/src/operations.ts)                       | 有 beforeDispatch / beforeSend / onResponse / settle 与原生响应处理                                            | 迁移到统一请求生命周期，不能在新旧两层重复结算                   |
| [凭证解析](../../packages/model-gateway/src/credentials.ts)                               | 按授权绑定取 sealed credential，当前以 API key 字符串为主                                                      | 沿用可信凭证来源；为 OAuth、云签名等增加有类型的凭证能力         |
| [Gateway key 鉴权](../../packages/model-gateway/src/access/gateway-auth.ts)               | key、scope、模型/工作区限制；服务账号与用户会话语义不同                                                        | 保留 API 身份兼容，接入新路由入口                                |
| [管理操作与审计](../../packages/model-gateway/src/access/governed.ts)                     | key 创建、撤销、轮换与审计同事务                                                                               | 保留事务要求；治理实现允许重构                                   |
| [语言模型治理](../../packages/execution-plane/src/model-governance.ts)                    | RPM/TPM、支出、预算、trace、个人供应商不走平台收费                                                             | 提取为新引擎可调用的治理端口                                     |
| [native 治理](../../packages/execution-plane/src/model-operation-governance.ts)           | 有预留、上游请求 ID、回执恢复；托管媒体缺少可用价格时会拒绝                                                    | 用真实媒体单位补足，不能简单放行并记零费用                       |
| [计量与价格](../../packages/usage/src/service.ts)                                         | 精确金额、服务端价格、预算快照；核心输入仍以 token 为主                                                        | 保留精确结算与快照，扩展计价维度                                 |
| [回执](../../packages/usage/src/receipt.ts)、[outbox](../../packages/usage/src/outbox.ts) | 固定归属、请求去重、不确定回执补全、持久化重试                                                                 | 复用并升级为请求与实际 attempt 分层                              |
| [媒体存取](../../packages/execution-plane/src/model-media.ts)                             | 输入附件权限与摘要复核，输出写入附件体系                                                                       | 扩展异步流式写入和视频下载，沿用资源授权                         |
| [portable 入口](../../packages/model-gateway/src/portable.ts)                             | 移动端当前可使用无 Node 依赖的目录、授权与执行子集                                                             | 为新核心建立 portable 闭包；不能直接导入 OmniRoute Node 总入口   |

现有 `modelSemanticDigest` 包含具体模型/供应商/路径语义，见 [invocation](../../packages/agent-protocol/src/invocation.ts)。复杂路由需要新增“逻辑模型 + 路由策略版本”绑定，不能简单改变旧摘要算法，让历史运行指向其他供应商。

## 3. OmniRoute 源码复用矩阵

下表链接均固定到本次审阅提交。复用级别表示代码适合作为实现基础，不代表无需修改即可导入。

| 能力                                       | 具体源码                                                                                                                                                                                                                                                                                                   | 判断与接入内容                                                                                                                       |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Chat / Responses / Anthropic / Gemini 转换 | [translator](https://github.com/cheaper-inference/OmniRoute/tree/2f2c1957638c59c9f846dc2775488871df28a123/open-sse/translator)、`bootstrap.ts`、`request/`、`response/`                                                                                                                                    | **优先复用**请求/响应和 SSE 转换。存在 OpenAI 中转及部分直接转换；不是任意协议间都无损                                               |
| Responses 工具调用、输出索引与历史         | `translator/request/openai-responses/`、`translator/response/openai-responses/`                                                                                                                                                                                                                            | **优先复用**工具 ID、事件索引、终态处理；用 KeeCo 现有工具/推理回放测试校验语义                                                      |
| 供应商执行与错误兼容                       | [executors](https://github.com/cheaper-inference/OmniRoute/tree/2f2c1957638c59c9f846dc2775488871df28a123/open-sse/executors)、`services/provider.ts`                                                                                                                                                       | **大幅复用并改造** provider URL/header、认证、模型参数、错误规整；所有发送改走内部受治理 transport                                   |
| 路由、组合与账号回退                       | [chat handler](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/src/sse/handlers/chat.ts)、`open-sse/services/combo.ts`、`accountFallback.ts`                                                                                                                  | **作为路由实现基础**，拆开候选生成、评分、选择、健康状态与执行；候选必须来自 KeeCo 授权视图                                          |
| embedding                                  | [embeddings.ts](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/open-sse/handlers/embeddings.ts)                                                                                                                                                              | **复用** OpenAI 兼容、Gemini、Bedrock 等载荷/响应适配；Bedrock Titan 分项请求需逐项计量                                              |
| 多模态 embedding                           | 同上，`/v1/multimodal-embeddings` 路由                                                                                                                                                                                                                                                                     | **扩展现有契约后复用**。Gemini 多内容共同产生向量与逐输入产生向量不是相同批次语义；不能沿用一输入一向量的假设                        |
| rerank                                     | [rerank.ts](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/open-sse/handlers/rerank.ts)                                                                                                                                                                      | **复用协议适配**，保持文档索引、返回排序、usage 和错误语义                                                                           |
| 图片生成                                   | [imageGeneration](https://github.com/cheaper-inference/OmniRoute/tree/2f2c1957638c59c9f846dc2775488871df28a123/open-sse/handlers/imageGeneration)、`imageGeneration.ts`                                                                                                                                    | **优先复用 provider 叶子模块**：OpenAI、Gemini/Imagen、xAI、fal 等；不能复制整个 Next 路由后视为完成                                 |
| 图片编辑                                   | [images/edits/route.ts](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/src/app/api/v1/images/edits/route.ts)、`editInput.ts`                                                                                                                                 | multipart/JSON 图片读入、provider-specific edit 路径有价值；账号选择、限额、日志与 API key policy 要替换成 KeeCo 端口                |
| 图片 variations / upscale                  | 现有 KeeCo variations；OmniRoute `images/upscale`                                                                                                                                                                                                                                                          | 独立登记操作能力；本次未发现与现有 variations 完全等价的 OmniRoute 路由，迁移前需保留或重实现该能力                                  |
| TTS                                        | [audioSpeech.ts](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/open-sse/handlers/audioSpeech.ts)                                                                                                                                                            | **复用** OpenAI、Deepgram、ElevenLabs、Gemini/Vertex、Polly 等载荷和二进制输出；字符/时长计量独立于 token                            |
| ASR / 翻译                                 | [audioTranscription.ts](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/open-sse/handlers/audioTranscription.ts)、`audioTranslation.ts`                                                                                                                       | **复用** multipart、raw audio、异步上传/轮询适配。已有 DashScope WebSocket ASR 不能因有 transcription 就删除                         |
| 视频生成                                   | [videoGeneration.ts](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/open-sse/handlers/videoGeneration.ts)、[videoRegistry.ts](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/open-sse/config/videoRegistry.ts) | **复用 provider 适配**，包含 Veo、fal、MiniMax、DashScope、Runway、xAI 等分支。目录内还有显式 unsupported 项，不能按目录数量宣布支持 |
| 视频任务轮询与取结果                       | [videoGeneration/job.ts](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/open-sse/handlers/videoGeneration/job.ts)                                                                                                                                            | **复用协议、重做生命周期**；该路径把提交、轮询、结果处理放在一次函数调用中，不提供 KeeCo 所需的持久化任务所有权和重启恢复            |
| 网络与流处理                               | `utils/stream*`、[executors/dispatchPin.ts](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/open-sse/executors/dispatchPin.ts)                                                                                                                                | 复用流解析、取消、受控重定向与出站防护；网络地址检查不能代替资源权限检查                                                             |

### 3.1 “open-sse”不是可以直接装入的独立 SDK

[`open-sse/package.json`](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/open-sse/package.json) 声明 `private: true`。[`index.ts`](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/open-sse/index.ts) 首先导入 `proxyFetch.ts`，后者会修改全局 `fetch`；转换器、执行器和媒体 handler 仍有对 `src/lib`、数据库、设置、日志的直接引用。

因此需要做的是“引入源码、重构依赖并成为内部模块”，不是修改 package.json 增加一个依赖。不能保留 `@/lib/db` 别名指向临时兼容数据库；每个 host 依赖都应有明确所有者。

### 3.2 需要改造的深层控制流

1. **发送钩子不等于授权边界。** [`chatCore.ts`](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/open-sse/handlers/chatCore.ts) 的 `beforeUpstreamAttempt` 在所审路径上是未 await 的调用；[`providerHttpAttempts.ts`](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/open-sse/utils/providerHttpAttempts.ts) 是观察/日志设施，不能直接承担发送前的持久化预算预留。
2. **一次入口可能多次请求。** account fallback、内部 retry、流恢复、图片 fan-out、embedding 拆批可能产生多个付费请求。只包裹最外层 `handleChatCore` 会漏掉中间请求与凭证变化。
3. **图片部分成功不能丢账。** [`fanOut.ts`](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/open-sse/handlers/imageGeneration/fanOut.ts) 的部分失败路径对外返回失败，但先前成功的请求可能已付费。需要逐 attempt 留存计量与产物事实。
4. **视频任务不依附 HTTP 连接。** 所审 `job.ts` 路径的 `taskId` 和轮询状态需要外提到持久化任务；其中 `VideoMediaSink.store(Buffer, ...)` 也要升级为异步、可背压的附件写入。
5. **不要形成两个 Agent 调度者。** `chatCore` 还包含记忆/技能注入、压缩、缓存和工具处理。首期只引入所需模型执行链；这些功能以后可作为明确路由策略启用，额外模型调用同样走治理，不与 KeeCo 的 Agent/Session 隐式重复执行。

## 4. 原生集成后的结构

```mermaid
flowchart TD
  A[Session / Agent / CLI / HTTP / mobile host] --> B[KeeCo ModelGateway 统一入口]
  B --> C[可信身份与资源授权]
  C --> D[请求能力分析与路由规划]
  D --> E[候选过滤 / 策略评分 / 组合与回退]
  E --> F[逐 attempt 授权复核与预算预留]
  F --> G[内部协议转换与 provider 执行器]
  G --> H[受治理 transport]
  H --> I[模型供应商 API]
  H --> J[attempt 回执与计量]
  J --> K[usage / outbox / reconciliation]
  B --> L[持久化媒体任务]
  L --> E
  L --> M[授权附件与结果交付]
  C --> N[授权审计]
  E --> O[路由决策与执行 trace]
```

图中除供应商 API 外均是 KeeCo 内部模块。模块之间是有类型的内部调用，不增加 gateway-to-gateway 网络边界。

建议源码位置（新文件为设计，尚未创建）：

```text
packages/model-gateway/
  upstream/omniroute.json             # commit、原文件→目标文件映射、补丁说明
  upstream/LICENSE.omniroute          # 保留上游许可与版权
  src/runtime/                       # 统一请求入口、生命周期与宿主端口
  src/routing/                       # 能力过滤、策略、评分、解释、健康状态
  src/engine/                        # 从 OmniRoute 改造的执行编排与恢复
  src/jobs/                          # 异步媒体任务、租约与恢复
  src/access/                        # KeeCo 身份、key scope 与资源授权
  src/catalog/                       # KeeCo 模型实体、来源、路由策略版本
  src/portable.ts                    # 显式可移植导出闭包

packages/model-adapters/src/
  translator/                        # 引入并改造的纯协议/事件转换
  executors/                         # 可移植 provider 请求/响应构造
  providers/                         # 迁移期旧实现、协议目录与兼容出口

packages/usage/src/                   # 价格快照、单位计量、预留、回执
packages/execution-plane/src/         # 与 Agent、执行绑定、宿主上下文集成
apps/api/src/storage/                 # 借用当前实例 DB 的存储适配
```

`model-adapters` 与 `model-gateway` 都是 KeeCo 仓库中已有的内部工作区；此划分主要为移动端可移植性和无环依赖服务，不意味着引入外部模型网关依赖。若后续将两者合并进 ModelGateway，保持纯协议子入口即可；旧包名不构成架构要求。执行编排、路由和治理的所有权始终在 KeeCo。

OmniRoute 供应商字符串仅作为 `adapterKey` / `upstreamModel`。KeeCo 的 provider/model/route/attachment 等实体继续使用可信后端产生的 UUID v7；不能以 OmniRoute 名字或账号 ID 替换持久化实体 ID。

## 5. 为复杂模型路由设计内部控制面

### ADR-2：逻辑路由与实际执行绑定分开

**状态：Proposed。**

新调用绑定 `logicalModelId + routePolicyId + routePolicyRevision + parameterProfileRevision`。每次实际发送单独绑定 `providerId + connectionId + upstreamModel + adapterKey + protocol + priceSnapshotId`。逻辑路由不是一次性授权通行证：排队、重试、切换账号后仍重新检查当前权限。

按用户追加授权，已有和新建 Agent 都使用逻辑模型路由。保留旧绑定解码、原始摘要和发布快照；可信运行边界从旧记录导出同一 catalog 的逻辑模型引用，并重新检查当前授权。启用路由不会改写历史记录，也不会允许跨逻辑模型、所有者或租户切换。新绑定在 [agent-protocol](../../packages/agent-protocol/src/invocation.ts)、[agent-runtime](../../packages/agent-runtime/src/execution/binding.ts) 和 [model-authority](../../packages/execution-plane/src/model-authority.ts) 一起升级。

### 5.1 请求到执行的阶段

1. **身份确定：** 由可信宿主产生 actor、tenant/local owner、服务账号、执行主体和计费主体；不得从请求 body 接收可信主体。
2. **需求描述：** operation、输入模态、输出模态、streaming、tools、JSON schema、上下文长度、允许的转换损失与目标延迟。
3. **候选生成：** 只读取被授权的逻辑模型、provider connection 与可用能力；个人来源、租户来源、地区和数据处理策略在此过滤。
4. **能力过滤：** 用可执行的协议转换图确定路径。区分 `native`、已验证转换、明确损失、unsupported，不按 provider 名称推断能力。
5. **策略评分：** 成本、健康、延迟、模型偏好、租约容量、区域、会话粘性。初版提供确定性优先级和故障切换；其他策略在同一接口扩展。
6. **计划固定：** 生成带版本的 `RoutePlan` 和决策原因；包括候选、转换路径、最大尝试次数、预算上限与可重试条件。
7. **逐次准入：** 候选真正执行前重新授权、解析当前凭证、验证参数/地址、预留预算；一次性 permit 与实际发送内容绑定。
8. **执行与反馈：** 翻译、发送、流处理、终态与计量分离记录；健康状态更新不改写已经发生的账务事实。

路由扩展点建议为 `CandidateSource`、`CapabilityMatcher`、`RouteStrategy`、`RetryPolicy`、`HealthStore`、`AttemptAdmission`。策略模块可选择候选，不能绕过 `AttemptAdmission` 直接发请求。

### 5.2 首期与后续策略

| 策略                     | 如何纳入新核心                                         | 边界                                                    |
| ------------------------ | ------------------------------------------------------ | ------------------------------------------------------- |
| 优先级 / 权重 / 健康回退 | 复用并改造 OmniRoute combo、account fallback 思路      | 每个候选须有权限；冷却/健康按租户连接与模型隔离         |
| 按成本 / 延迟 / 能力选择 | KeeCo 路由策略读取可信价格、能力与测量结果             | 缺价格或性能数据有明确行为；不能把 unknown 解释成最便宜 |
| 会话粘性 / 上游状态保持  | 把 stateful continuation、缓存和供应商会话作为绑定约束 | 有供应商状态的调用不能无条件换模型/账号                 |
| 级联与小模型预判         | 显式建立子请求和预算上限                               | 分类器/预判模型也是付费调用，进入同一计量和审计链       |
| 并行竞速 / hedging       | 后续以 request 下多个并行 attempt 表达                 | 落败请求也可能收费；只在策略明确允许时启用              |
| 流式失败恢复             | 复用协议恢复部件，按输出提交阶段决定行为               | 已交付内容不能静默拼接另一个模型回答；避免工具重复执行  |

首期不需要一次实现所有优化策略，但应验证上述策略可以通过内部接口表达，不能把未来路由能力封死在固定 provider 的单次 `fetch` 接口上。

### 5.3 缓存与内容变换

缓存键必须覆盖授权作用域、模型/策略版本、凭证作用域、参数与输入；命中仍需授权。缓存命中记录为无新上游消费，平台服务费如未来存在必须另有明确产品规则。

提示词压缩、自动补工具消息、推理内容处理、图片转写等不能作为未声明副作用。转换计划标记实际启用的变换，能力不满足时返回可解释错误。需要额外模型的变换生成子请求；本地 token 估算与供应商实际 usage 分开存储。

## 6. 权限、计量与审计如何接到引擎内部

### 6.1 宿主端口与发送边界

核心端口的职责约定如下，类型实现放入 `src/runtime/ports.ts`：

| 端口               | 输入与输出                                 | 必须满足的行为                                                          |
| ------------------ | ------------------------------------------ | ----------------------------------------------------------------------- |
| `IdentityPort`     | 可信调用上下文                             | 区分调用人、运行主体、服务账号、资源主体与计费主体                      |
| `CatalogPort`      | 逻辑模型、策略版本 → 授权候选              | 复用应用来源与资源授权，不能读取 OmniRoute 全局账号池                   |
| `AttemptAdmission` | request、具体 candidate、操作阶段 → permit | async；发送前复核权限/撤销/限额并持久化预留；失败则没有上游发送         |
| `CredentialPort`   | 有效 permit → 特定连接凭证                 | 最小作用域；支持版本化刷新，避免长期明文快照和跨租户取 key              |
| `TransportPort`    | permit + 已绑定的实际 HTTP 请求            | 校验目标、方法、模型、请求语义与 signal；处理出站策略、代理、超时和取消 |
| `ReceiptPort`      | attempt 事实、usage、终态                  | 持久化幂等写入；未知结果进入 reconciliation                             |
| `AuditPort`        | 授权、配置/密钥操作与必要执行证据          | 保留现有 durable audit 语义；敏感字段脱敏                               |
| `MediaPort`        | 授权输入与输出流                           | 复核附件引用，流式落盘，返回 KeeCo 资源 ID                              |
| `JobStore`         | 任务、上游 task ID、租约、状态             | 支持重启恢复、原子迁移与并发 worker 防重                                |

`AttemptAdmission` 与发送请求必须绑定，避免“审核候选 A，executor 内部换成 B”。对请求体流不强制整体缓冲；绑定可验证的规范化请求描述、附件摘要、模型与参数，并限制 transport 的可变字段。redirect 与凭证刷新不能跳到未授权 connection。

已有 [authorization-audit](../../packages/identity/src/authorization-audit.ts)、Gateway key 管理事务、catalog source authority 可继续使用。新的 engine 不应自行维护第二套租户、权限或审计日志作为事实来源。

### ADR-3：一次逻辑请求与多个实际 attempt 分层计量

**状态：Proposed。**

新增逻辑 `requestId`、每次实际尝试 `attemptId`、媒体任务 `jobId`，均由可信端通过 `@keeco/ids` 产生。外部供应商请求 ID 只作关联字段，不作为实体主键。

每个 attempt 固定 provider、connection、model、协议、价格快照与消费归属。回退后不得把第一次已发生消费改记到最后成功的供应商。请求汇总记录本身不重复收费。

推荐兼容现有 usage 去重的迁移方式：新增 `logicalRequestId` / `attemptId` 字段；新 attempt 的 ledger `requestId` 使用 attempt ID，旧回执的 `requestId` 保持原值。所有报表改为分别统计逻辑请求数与实际调用数，不能把多次尝试误当多个用户请求。预留与回执同步升级，禁止只改写一个字段导致归属校验冲突。

不要把所有 HTTP 访问都定义成推理费用：推理、上传、提交生成、轮询、下载、凭证刷新分别标注用途；是否收费取决于具体供应商的计费规则。每次发送都有可关联记录，只有可计价消费进入对应计价项。

### 6.2 多模态单位与价格

现有 [TokenUsage](../../packages/usage/src/types.ts) 和 [pricing](../../packages/usage/src/pricing.ts) 不能完整表达视频秒数、TTS 字符数或按张计费。应增加标准化 measurement，而不是把所有媒体费用折算成伪造 token。

| 操作                | 可用 measurement                      | 必要价格条件                                             |
| ------------------- | ------------------------------------- | -------------------------------------------------------- |
| 文本/多模态语言模型 | input/output/cache/reasoning token 等 | 区分供应商 token bucket，避免 reasoning/cache 被重复累加 |
| 图片                | 图像 token、图片数量、尺寸、质量档    | 根据供应商真实计价方式选择，不能固定按张或一律按 token   |
| TTS                 | 输入字符、输入 token、输出音频时长    | 明确单位、最小计费粒度与舍入规则                         |
| ASR                 | 输入音频时长，或供应商 usage          | 时长由可信媒体信息/供应商事实确定                        |
| 视频                | 输出时长、分辨率、音轨、任务数等      | 每个模型版本固定可用价格维度，预留与最终结算分开         |
| embedding / rerank  | input token、请求数、文档数等         | 保留批次和拆分请求关系，按供应商价目规则计价             |

measurement 记录 `unit`、精确数量、`source`（供应商报告/可信推导/估算）、证据引用与完整性状态。金额继续使用精确 decimal / bigint；价格来自服务端快照，不信任客户端或上游返回的自报价格。

估算只能用于准入和预留，不充当最终消费。缺失 usage 是 unknown，进入待对账，不能以公开响应中的默认 `0` 结清。个人 provider-direct 继续保留消费事实但不扣平台余额；供应商成本分析与平台收费分别展示。

同时修改 [usage port](../../packages/usage/src/port.ts)、[usage store](../../packages/usage/src/usage-store.ts) 和对应预算存储。落账、预留结算、回执去重在同一存储事务内完成；outbox 负责可重投的后续处理，不能把内存日志视为可靠账本。

### 6.3 失败与取消

- 明确未发送：释放预留，记录拒绝/取消，无上游消费。
- 已发送但响应丢失：结果未知，保留 reconciliation 信息；不自动认定失败免费，也不无条件重发。
- 部分流/图片成功后失败：已知消费照实记录，交付状态单独标记。
- 客户端断开：取消策略和供应商是否停止分别记录；不能因 HTTP 断开删除已产生账务。
- 入账临时失败：已写 durable admission/attempt 可恢复；新受管调用在无法持久化准入时失败关闭。
- worker 重启或重复回调：以 attempt 和事件版本幂等收敛；不承诺外部网络执行的 exactly-once。

### 6.4 审计与 trace 的分工

审计保留谁修改了模型、路由策略、凭证、授权、价格，以及谁获准或被拒绝使用资源。trace 记录候选排除原因、策略版本、选中的执行器、每次尝试、耗时与终态。usage 保存计量与结算事实。三者通过 request/attempt/job ID 关联，但不能互相替代。

默认不把明文 key、完整提示词、原始附件、敏感上游 header 写入日志；需要诊断载荷时沿用明确的授权、脱敏和保留期规则。路由解释对普通调用方隐藏未授权候选及其他租户信息。

## 7. 视频与其他长任务

### ADR-4：持久化任务属于内部 ModelGateway

**状态：Proposed。**

将 OmniRoute 的 submit / poll / parse / fetch-result 协议函数拆出，接入 KeeCo 内部 worker。worker 由当前 Cordis 宿主启动、停止和恢复，不部署独立 OmniRoute 服务。

建议主状态：`created → admitted → submitting → submitted → running → succeeded / failed`。取消分支区分 `cancel_requested` 与供应商确认的 `cancelled`；`outcome_unknown` 是待恢复/对账状态，不代表已确认失败。产物交付状态、usage 完整性独立记录，避免“生成成功但下载失败”被当成“生成未收费”。

1. 提交前持久化任务、所有者、策略版本、具体 provider connection、预留、幂等键和 attempt。
2. 拿到上游 task ID 后立即保存，再进入轮询；重启后从已保存 task ID 继续。
3. 对“上游接受了提交但本地尚未保存 task ID”的窗口，优先用供应商幂等/查询能力恢复；不支持时进入 outcome_unknown，不能盲目创建第二个付费视频。
4. poll/download 固定原 connection 和 task ID；fallback 只适用于允许重新提交的明确失败，不能换供应商查询旧任务。
5. 使用有到期时间和 fencing token 的租约，SQLite 与 PG 都测试并发恢复；旧 worker 不得覆盖新 worker 的结果。
6. 任务查询、取消、结果访问逐次检查资源权限。服务内部恢复可使用已限定任务的服务能力继续收集消费事实；撤权后不给原调用者重新暴露结果。
7. 若供应商支持取消，调用后保存确认；否则明确是停止等待/请求取消，不能伪称已停止生成。
8. 结果流式写入附件体系并记录摘要；带认证的 URL 不直接暴露。失败时可以单独重试交付，不重新生成。

API 增加受治理的 create/get/cancel/result 内部契约。现有同步 native HTTP 入口可以选择等待有限时间并返回 job 引用；具体 public endpoint 在路由协议契约中定义，不能声称 OmniRoute 的 `/videos/generations` 已等价于完整 OpenAI 视频任务 API。

AssemblyAI/Gladia 等音频异步路径可共用此任务机制；音频和视频保留各自状态映射与计价规则。

## 8. 可删除的限制与迁移时需要延续的事实

| 现有约束或结构                                   | 处理                                                       |
| ------------------------------------------------ | ---------------------------------------------------------- |
| 必须保留旧 dispatch / resolver / native 三套编排 | 删除；以新统一 runtime、routing 和 operation handlers 替换 |
| 必须把 OmniRoute 限定为几个工具函数              | 删除；供应商执行和路由核心一起引入并改造                   |
| 同一请求只能固定一个 provider / route            | 新策略可多候选、级联、并行；每次执行有独立准入与回执       |
| native 请求只能同协议                            | 改为显式能力图与转换策略；原样透传仍是一种可选模式         |
| embedding 只能文本且固定一输入一向量             | 扩展输入与批次语义；保持旧 API 的明确兼容行为              |
| 所有消费只能用 token 表示                        | 扩展 measurement 与价格快照                                |
| 必须保留旧内部接口和所有测试断言                 | 按新架构调整；保留用户行为、协议及账务不变量的测试         |
| ID、所有权、引用、历史运行与账务归属             | 延续事实，可通过版本和追加迁移改变表示                     |
| 个人本地 / 企业租户的身份隔离                    | 延续，不因接入新的核心把本地用户伪装成云账号               |
| 明确授权、撤销生效、密钥不泄露                   | 延续，覆盖内部 fallback、排队、fan-out 和长任务            |
| 多模态真实价格与未知消费处理                     | 补全能力；不能以删除预算检查来掩盖计价缺失                 |
| 单实例业务数据库、共享管理服务                   | 沿用宿主数据库与服务，不引入 OmniRoute 第二套状态权威      |

### 移动端与生命周期

桌面、Web、CLI 的 Node 宿主使用完整原生核心。移动可信运行时复用纯协议、候选规划、授权与可移植执行模块，由移动 transport 和凭证端口支撑本地直连；需要 Node 专有能力的 provider 明确报告该宿主不支持。

迁移期间旧 portable 实现可以暂留，但删除前需完成现有移动功能的等价路径。不能以“全部转发云网关”作为默认解决方案。`AsyncLocalStorage`、Node Buffer、SQLite 驱动、全局 fetch patch 都不能意外进入 portable bundle。

Cordis 生命周期统一负责 executor 连接池、取消信号、任务 worker、租约、outbox flush。停止宿主时不再接受新请求，保存可恢复任务并释放持有资源；不能让 OmniRoute 顶层 import 自行启动后台任务。

## 9. 实施顺序与验收门槛

按下列顺序形成可评审的小批次；日常开发继续使用 `dev`。任务中新文件是建议路径，实施时可根据依赖闭包调整，不以旧目录约束设计。每项先建立能暴露行为问题的测试，再实现、运行聚焦测试、检查差异；不写仅重复实现的断言。

### P0：源码引入边界与垂直验证

**新增：** `packages/model-gateway/upstream/omniroute.json`、`upstream/LICENSE.omniroute`、`src/runtime/ports.ts`、`src/engine/index.ts`；`packages/model-adapters/src/translator/`。

**修改：** 两个内部包的 `package.json`、`tsconfig.json`、导出入口与现有依赖边界检查。不是增加 OmniRoute npm 包。

1. 固定上游 SHA，登记每个导入文件、原路径、license、宿主依赖、改造点；不整包复制 dashboard/Next API/数据库。
2. 导入一条跨协议 SSE + tool call 路径，以及一条带 fallback 的执行路径，替换 `@/` 依赖为宿主端口。
3. 新增 `tests/model-gateway-native-core.test.ts`：启动关闭不修改全局 fetch、不启动独立服务；跨协议工具事件正确；被拒绝候选没有网络发送；每次 fallback 有独立 attempt。
4. 验证 Node 与 portable 编译闭包，记录实际改造量、依赖数量、首字节耗时和峰值内存基线。

**门槛 G1：** 在 KeeCo 宿主内直接调用引入代码，协议/权限/attempt 测试通过。若仍需大量复制 OmniRoute 全局应用状态才能运行，继续调整源码拆分；不能用外接服务绕过用户要求。此门槛通过后再批量引入 provider。

### P1：目录、能力与复杂路由骨架

**新增：** `packages/model-gateway/src/routing/{capabilities,plan,strategy,health}.ts`，`tests/model-route-policy.test.ts`。

**修改：** `catalog/types.ts`、`catalog/port.ts`、`catalog/service.ts`、`catalog/source-pg.ts`、`catalog/source-sqlite.ts`、`catalog/pg.ts`、`catalog/sqlite.ts`，以及 `packages/model-adapters/src/providers/catalog.ts`。

1. 建立 operation × ingress protocol × provider capability × conversion path 目录；标记 native / translated / lossy / unsupported 和验收状态。
2. 给模型增加有版本的 route policy 和 adapterKey 映射，不重建已有 model/provider UUID。
3. 实现优先级、权重、能力过滤、健康回退和 explain；为成本/延迟策略保留输入契约。
4. 测试候选越权、同名歧义、缺价格、能力不满足、跨租户健康污染、粘性约束、策略版本固定。

**门槛 G2：** 同一逻辑模型能按策略选择多个已授权候选；没有符合条件的候选时返回明确原因，不隐式回退全局账号。

### P2：请求、attempt 与治理

**新增：** `src/runtime/{gateway,admission,transport,lifecycle}.ts`、`src/runtime/attempt-store.ts`；`tests/model-attempt-governance.test.ts`、`tests/model-attempt-recovery.test.ts`。

**修改：** `packages/execution-plane/src/model-governance.ts`、`model-operation-governance.ts`、`provider-budget.ts`；`packages/usage/src/{types,port,service,receipt,outbox,reconciliation}.ts` 及 PG/SQLite 存储。

1. 引入 request/attempt 关系与不可复用 permit；把具体请求、connection、模型、价格快照绑定到准入。
2. 改造所有 executor 重试、stream recovery、image fan-out、embedding 子调用；禁止保留绕过受治理 transport 的隐式 fetch 路径。
3. 建立新回执映射和报表请求数语义；去掉已迁移路径外层的重复 meter。
4. 测试排队后撤权、第二次尝试前撤 key、预算耗尽后不发送、响应丢失、取消后 late usage、重复入账和 outbox 重投。
5. SQLite / PG 采用同一组存储契约测试，验证预留结算和 receipt 原子性。

**门槛 G3：** 所有实际付费子调用均可追溯且可对账；新旧 wrapper 不会同时扣费；账本故障不会产生未准入的新受管请求。

### P3：语言协议、embedding 与 rerank

**新增/引入：** `packages/model-adapters/src/translator/`、`executors/`；`packages/model-gateway/src/engine/{language,embeddings,rerank}.ts`。

**修改：** 现有 factory/plan/parse/native transport 兼容出口；`packages/agent-protocol/src/invocation.ts`、`packages/agent-runtime/src/execution/binding.ts`、`packages/execution-plane/src/model-authority.ts`。

1. 打通 OpenAI Chat、Responses、Anthropic Messages、Gemini 请求/响应及 SSE；按字段建立兼容矩阵，不以简单文本成功判定全部兼容。
2. 检验工具调用 ID、索引、并行工具、reasoning replay、JSON schema、cache usage、stream 终态、取消和 backpressure。
3. 接入 embedding/rerank，增加多模态输入和批次输出语义，验证 index/dimension/encoding/cardinality。
4. 添加 v2 绑定及 v1 回放兼容；测试旧记录的身份和摘要保持不变，恢复执行可使用当前授权路由。

**现有回归入口：** `tests/model-adapters.test.ts`、`model-multimodal.test.ts`、`model-stream-tool-identity.test.ts`、`model-reasoning-replay.test.ts`、`model-cache-usage.test.ts`、`native-stream-billing-final.test.ts`、`provider-stream-deadlines.test.ts`。

**上游测试参考：** `translator-openai-responses-output-index-stability.test.ts`、`bedrock-embeddings-handler.test.ts`、`jina-usage.test.ts`、`stream-terminal-observer.test.ts`。迁入时保留来源，调整宿主端口；本次未运行这些测试。

### P4：图片、音频与多单位计量

**新增/引入：** `packages/model-gateway/src/engine/{images,audio}.ts`，内部 provider 叶子模块；`packages/usage/src/measurements.ts`；`tests/model-media-measurements.test.ts`。

**修改：** `packages/usage/src/pricing.ts`、价格视图/报表与预算存储；`packages/execution-plane/src/model-media.ts`；`apps/api/src/gateway-native.ts`。

1. 先实现单位、价格快照与预留，再开放对应托管媒体操作；复用已有平台价格来源与审批/审计。
2. 接入 generation/edit、TTS、transcription/translation；验证 multipart、二进制流、mime、大小、附件授权与超时。
3. 对部分 fan-out 成功、TTS 断流、供应商漏 usage 写出真实回执；产物交付错误与消费状态分开。
4. 保持已有 variations、DashScope realtime ASR 的可用路径，直到迁入等价内部实现后删除旧实现。

**现有回归入口：** `tests/files-model-dispatch-boundary.test.ts`、`model-output-storage.test.ts`、`model-native-gateway.test.ts`、`model-metering.test.ts`、`provider-budget-regressions.test.ts`。

### P5：持久化视频与异步音频任务

**新增：** `packages/model-gateway/src/jobs/{types,service,worker,port}.ts`、`src/engine/video.ts`；`apps/api/src/storage/model-job-store-{sqlite,pg}.ts`；`tests/model-media-job-recovery.test.ts`。

1. 引入 provider submit/poll/result 协议函数，把持久化状态、权限和 worker 交给 KeeCo。
2. 为任务、attempt、上游 task ID、租约、产物和消费状态追加迁移；挂接当前实例数据库。
3. 测试 submit 前/后崩溃、上游已接受但本地未知、poll 429、重复回调、租约接管、下载失败和取消不受支持。
4. 测试另一个主体无法 get/cancel/download，撤权后内部仍可结算已发生消费。

**门槛 G4：** 进程重启不丢任务；不会以恢复名义重复提交收费生成；结果有可授权附件引用，账务可恢复。

### P6：宿主与调用方迁移

**修改：** `apps/api/src/{app,gateway,self-gateway,gateway-native}.ts`；`packages/model-gateway/src/{index,portable,dispatch,resolver,operations}.ts`；`apps/mobile/host/trusted-model-entries.ts` 及相关可信调用入口。

1. Cordis 装配同一内部核心，HTTP route 只负责可信上下文、协议边界与响应；Agent、CLI 直接用内部 API。
2. 原入口在迁移期提供兼容 facade，新入口不受旧接口上限约束。
3. 验证桌面个人 SQLite、Web PG、CLI、移动本地 provider、企业模型连接及 native gateway key。
4. 把新 route policy 和媒体任务接入现有共享管理服务；不创建 OmniRoute 管理后台。需要 UI 时单独遵循共享页面设计规范。

**现有回归入口：** `tests/dispatch-model-client.test.ts`、`gateway-access.test.ts`、`gateway-service-accounts-pg.test.ts`、`personal-local-model-binding.test.ts`、`local-model-governance.test.ts`、`mobile-device-execution-media.test.ts`、`model-native-api-isolated.pg.test.ts`。

**门槛 G5：** 所有已存在宿主能力有迁移结果或明确未支持说明；移动本地功能不能通过强制云转发“通过”验收。

### P7：切换、恢复与旧代码退役

1. 对 catalog 策略、绑定版本、request/attempt、measurement 和 jobs 追加迁移。PG 与 SQLite 同步实现，旧迁移不改写，旧记录和 ID 不删除。
2. 以 operation/策略版本选择新执行后端，明确迁移截止条件；每个请求只由一个执行后端负责。离线回放协议样本，不做默认双发收费的生产 shadow。
3. 失败回退切换“新请求使用的引擎版本”；已经提交的媒体任务由对应版本的 worker 收尾，不能因回滚而丢弃或重新生成。保留追加表和旧解码器以支持恢复。
4. 所有能力与历史恢复验收完成后，移除旧 dispatch 编排、重复 provider 实现、旧 native 限制和重复计量包装。检查导出、动态加载、路由、测试与文档引用。
5. 固定来源清单和升级流程：定期比较上游 patch，先回归后引入；允许把通用宿主解耦补丁整理供未来上游贡献，但本任务不提交外部消息或 PR。

**门槛 G6：** 正常运行只有一套核心引擎与状态权威；兼容代码仅处理明确版本的历史记录，不永久维护两套网关。

## 10. 验证方法与非功能验收

实施环境依照 [CONTRIBUTING](../../CONTRIBUTING.md)：Node 24 / npm 11，`npm ci`；临时 SQLite、附件根和 cookies；PG 使用明确的隔离测试数据库。不要把个人、共享开发或生产数据当作测试资源。

聚焦验证示例（在对应新测试已创建后）：

```sh
npm run build:test
npm exec -- vitest run tests/model-gateway-native-core.test.ts tests/model-route-policy.test.ts tests/model-attempt-governance.test.ts
npm exec -- vitest run tests/model-attempt-recovery.test.ts tests/model-media-measurements.test.ts tests/model-media-job-recovery.test.ts
npm exec -- vitest run tests/model-native-api-isolated.pg.test.ts tests/gateway-service-accounts-pg.test.ts
npm run check:documentation
npm run check:public-source
npm run check
```

最后一项是实施提交前完整检查；PG、Docker、浏览器与扫描器条件依 CONTRIBUTING 配置，跳过的测试单独报告。确定性适配器用于协议、授权、存储故障与恢复测试，不代表真实模型行为已验收。

真实供应商验收使用已经配置并获授权的连接，记录能力矩阵而不提交密钥/私人提示词/部署记录。至少覆盖四种语言协议的相关转换、工具流、一个文本 embedding、一个多模态 embedding、图片生成/编辑、TTS/ASR 和一个异步视频供应商；未配置的供应商标为未验收，不制造通过结果。

| 非功能目标 | 验证方式                                                                                 |
| ---------- | ---------------------------------------------------------------------------------------- |
| 原生集成   | 无 OmniRoute 子进程/服务地址/运行时产品依赖；内部函数可注入路由与治理；无全局 fetch 修改 |
| 权限正确   | 无权限的 candidate 零上游请求；队列、fallback、重试、fan-out、任务访问都测试撤权         |
| 账务正确   | 重复回执不重扣，已消费失败不归零，unknown 可对账；金额精确；个人直付不平台扣款           |
| 流与资源   | 首字节延迟、吞吐、背压、取消、内存峰值与现有基线对比；大媒体不随文件大小整体驻留内存     |
| 并发恢复   | 多 worker 租约接管、receipt/outbox 重放、提交未知窗口、DB 临时失败                       |
| 宿主一致性 | 个人 SQLite 与 Web PG 共用业务规则，移动 bundle 不混入 Node 专有闭包                     |
| 可维护性   | 每个引入文件有出处；上游补丁有回归入口；没有绕过 transport 的遗漏发送路径                |

当前尚无性能基准数据，不预先声称更快或给出未经测量的延迟阈值。G1 建立同机同负载基线，记录现有 SLO；上线门槛据此确定，并将供应商耗时与网关自身开销分开。

## 11. 开源来源与仍需验证的事项

OmniRoute 根 [LICENSE](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/LICENSE) 是 MIT，引入源码时保留对应版权和许可。根许可不能替代依赖及资源自己的声明；[THIRD_PARTY_NOTICES](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/THIRD_PARTY_NOTICES.md) 单独列出了原生 transport、引入代码及部分品牌图标的待核对事项。只引入所需运行时代码及其实际依赖；不复制无关 dashboard/品牌素材。

KeeCo 的最终仓库许可仍以 [README](../../README.md#licensing) 为准，本方案不替用户决定发布许可证。内部源码集成与上游署名完全兼容；不意味着运行时必须保持 OmniRoute 品牌或产品结构。

尚需通过实施验证的关键事项：

- 复杂 executor 的实际依赖闭包，以及可移植化后需保留多少 Node 专有实现。
- 各协议中工具、reasoning、上下文缓存、文件引用的转换损失；不能只依据“支持四种协议”推导所有组合兼容。
- 每个已配置供应商的媒体 usage、精确价格和预留上限；无法取得真实消费时的对账来源。
- 视频供应商的提交幂等、查询、取消、结果有效期与 webhook 能力。
- 引入源码后真实流量下的延迟、内存、并发和故障恢复表现。

这些是采用 OmniRoute 源码后需要完成的工程工作。当前结论是它适合作为 KeeCo 网关重建的源码基础，而不是已经满足 KeeCo 全部治理与生产要求的成品。

## 12. 自定义供应商的支持边界

支持自定义供应商，不要求供应商或模型预先存在于 OmniRoute 的内置列表。需要区分三类接入：

| 类型                                      | 接入方式                                                           | 是否需要新适配代码                     |
| ----------------------------------------- | ------------------------------------------------------------------ | -------------------------------------- |
| OpenAI / Anthropic 等已支持协议的兼容服务 | 配置 base URL、模型名、协议、凭证和能力；可指向自建服务            | 协议行为兼容时不需要                   |
| 已有协议加路径、header、参数差异          | 显式、受校验的配置映射；认证值使用 secret reference                | 通用配置能力覆盖时不需要，否则补适配器 |
| 全新协议、特殊签名、私有视频任务或工作流  | 在 KeeCo 内部实现 provider executor / operation adapter 并登记能力 | 需要；不受上游是否接纳该 provider 限制 |

源码证据：[OmniRoute provider.ts](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/open-sse/services/provider.ts) 有 `openai-compatible-*`、`anthropic-compatible-*`，OpenAI 兼容类型区分 Chat、Responses、embedding、ASR、TTS、图片生成；动态音频/rerank provider-node 与 [视频自定义模型解析](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/src/app/api/v1/_shared/videoModelResolution.ts) 是另外的接入路径。不能把支持自定义 Chat 等同于支持供应商所有媒体接口。

KeeCo 当前 [ProviderInput](../../packages/model-gateway/src/catalog/service.ts) 已有 `providerKey/baseUrl/apiKey`，模型另有 upstream model 和 protocol。重建时保留这些配置，并增加内部 adapterKey、认证类型、能力描述与可选路径映射。无鉴权的本地供应商使用显式认证类型，不填造假的 API key；OAuth、云签名使用有作用域的凭证端口。

管理端新增供应商与路由变更沿用现有管理权限和审计。普通推理请求不能自行指定任意 base URL 或替换别人的凭证。自建内网供应商由可信所有者配置允许的目标，不通过全局关闭 SSRF 防护实现；重定向、DNS 与远程媒体引用分别校验。缺 base URL 时明确失败，不能退回公共厂商地址并发送原凭证。

P1 增加自定义 provider 的协议契约测试，P4/P5 分别验证媒体和私有任务协议。完全私有适配器是受审阅、随 KeeCo 构建的源码；普通管理表单不执行任意 JavaScript、shell 或动态下载的代码。

## 13. 现有管理端的复用范围

管理端继续使用 KeeCo 的页面、路由、权限、共享组件和 API。网关换成内部新核心，不要求引入 OmniRoute dashboard。复用是保留现有管理体系并扩展字段，不承诺所有页面零改动。

| 页面/契约      | 已有能力与源码                                                                                                                                                                                                                                       | 需要增加的内容                                                             |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 供应商管理     | [ProvidersPage](../../packages/plugins/src/modules/tenant-console/client/pages/tenant/ProvidersPage.tsx)：配置、凭证状态、协议检查与模型入口                                                                                                         | adapter/认证类型、按 operation 的能力、特殊参数、配置变更后证据失效        |
| 模型管理       | [ModelsPage](../../packages/plugins/src/modules/tenant-console/client/pages/tenant/ModelsPage.tsx)、[ModelDetailPage](../../packages/plugins/src/modules/tenant-console/client/pages/tenant/ModelDetailPage.tsx)：目录、供应商与协议关系             | 逻辑模型、候选集、策略版本、路由约束和媒体价格                             |
| 用量分析       | [UsagePage](../../packages/plugins/src/modules/tenant-console/client/pages/tenant/UsagePage.tsx)、[costReport](../../packages/plugins/src/modules/tenant-console/client/pages/tenant/cost/costReport.ts)：费用、token、请求趋势和导出                | 图片/音视频等单位；logical request 与 attempt 分别统计；待对账及任务状态   |
| 平台统计       | [PlatformUsagePage](../../packages/plugins/src/modules/platform-console/client/pages/center/PlatformUsagePage.tsx)、[usage-statistics](../../apps/api/src/usage-statistics.ts)                                                                       | 保持平台/企业/个人权限边界，扩展 measurement 聚合                          |
| 配额管理       | [QuotasPage](../../packages/plugins/src/modules/tenant-console/client/pages/tenant/QuotasPage.tsx)                                                                                                                                                   | 沿用金额预算；token 限额仍用于 token，新增需要的媒体/任务并发维度          |
| 请求追踪       | [GatewayRequestTracesPage](../../packages/plugins/src/modules/tenant-console/client/pages/tenant/GatewayRequestTracesPage.tsx) 已展示 routeDecision、routingAttempts、阶段链                                                                         | 丰富实际 connection、价格快照、回退原因、子请求和 job 关联                 |
| 审计与安全策略 | [IdentityAuditPage](../../packages/plugins/src/modules/platform-console/client/pages/shared/IdentityAuditPage.tsx)、[GatewaySecurityPolicyPage](../../packages/plugins/src/modules/tenant-console/client/pages/tenant/GatewaySecurityPolicyPage.tsx) | 新路由/适配器/任务事件；策略执行接入每次实际发送                           |
| 模型路由设置   | [ModelRoutingSettings](../../packages/plugins/src/modules/model-routing/client/ModelRoutingSettings.tsx)、[宿主装配](../../apps/api/src/model-routing.ts) 已有 off/observe/auto、候选、成本策略与历史决策                                            | 将现有偏好映射到新 RoutePolicy；扩展供应商级路由，不另造互相冲突的设置入口 |

**统计接口不能只改前端标签。** 当前用量页通过 `/api/v1/billing/cost-governance` 读取账本投影；其 [后端](../../apps/api/src/cost-governance.ts) 显式返回 `apiKeyAttribution: 'unavailable'`，因为账本没有可信 API key 身份。新 attempt 需要在准入时保存 key/service-account 的可信关联后，才能启用按 key 的真实统计；不能把供应商 key 或客户端字段作为替代。

当前 [cost store](../../apps/api/src/storage/cost-governance-store.ts) 按 usage 行计数，并通过 request ID 关联 trace。引入每 attempt 回执时，必须同时修改 PG/SQLite 投影和 trace 关联：逻辑请求按 logicalRequestId 去重，实际尝试另计，费用聚合所有真实消费。token 图继续只展示 token，媒体提供各自单位，不相加成无意义的“总用量”。

P2/P4 增加统计兼容和去重测试，P6 接入现有页面；对旧 API 增量增加字段，历史数据缺少的维度标记未知，不编造归属。

## 14. 安全复核补充（2026-11-13）

本节区分公开历史漏洞、当前锁文件中的已知依赖问题，以及原生迁移要验证的风险。范围是本次固定提交和相关 KeeCo 接入代码的静态检查，不是完整渗透测试，也不是“没有严重漏洞”的证明。

### 14.1 公开的严重历史漏洞

官方 [GHSA-hf57-cqmx-p4gr](https://github.com/cheaper-inference/OmniRoute/security/advisories/GHSA-hf57-cqmx-p4gr) 把 ACP 自定义 Agent 版本探测引起的远程代码执行标为 **Critical**：受影响版本 `< 3.8.49`，修复版本 `3.8.49`。在关闭管理登录等条件下存在匿名利用路径。

本次基线为 `3.8.54`，不在公告的受影响版本范围；其 `src/lib/acp/registry.ts` 已限制非可信自定义版本探测参数。这里确认的是公告状态和对应防护代码存在，并未进行完整利用回归。KeeCo 原生网关方案不引入 OmniRoute ACP 自定义 Agent 管理端、进程启动与版本探测功能，因此该功能也不进入计划中的源码闭包。

### 14.2 当前生产依赖扫描

对上游固定提交的完整产品锁文件运行：

```sh
npm audit --package-lock-only --omit=dev --ignore-scripts --json
```

扫描返回非零退出码；统计是 **0 critical、0 high、2 moderate 依赖项**，其中两个包关联多条公告，不是只有两条漏洞公告。没有安装或执行上游应用，也没有自动修改依赖。

| 锁定依赖            | 版本      | 已知问题示例                                                | 修复版本                                                                 |
| ------------------- | --------- | ----------------------------------------------------------- | ------------------------------------------------------------------------ |
| `hono`              | `4.13.13` | 特定 mount/路由组合的中间件绕过，另有 CSRF/表单校验相关公告 | `4.13.16`；[官方公告](https://github.com/advisories/GHSA-4m76-xfj5-7975) |
| `@hono/node-server` | `2.1.5`   | 特定 WebSocket 升级断连造成进程崩溃，另有路径解析差异公告   | `2.1.6`；[官方公告](https://github.com/advisories/GHSA-qv5m-9pm6-hqp3)   |

生产依赖链中可见 `@modelcontextprotocol/sdk` 引入这些包。扫描证明锁定版本落入已知范围，不证明 OmniRoute 的具体挂载路径可触发每条漏洞。原生迁移不复制整个上游 package-lock；只引入实际源码闭包所需依赖。需要这些依赖时使用已修复版本并验证；不需要则不引入。KeeCo 自己的完整依赖审计不在这次扫描范围内，不能混称为 KeeCo 已通过。

### 14.3 已确认的部署鉴权行为

上游 [Inference Auth Posture](https://github.com/cheaper-inference/OmniRoute/blob/2f2c1957638c59c9f846dc2775488871df28a123/docs/security/INFERENCE_AUTH_POSTURE.md) 明确：管理端或模型列表要求登录，不代表推理接口受保护；`REQUIRE_API_KEY=false` 时推理可接受匿名调用。固定提交的 `src/server/authz/policies/clientApi.ts` 也有此分支。

这是配置相关的公开行为，不能误报为所有部署都存在认证绕过，但公网暴露且无外部鉴权时会有盗用供应商额度的实际风险。KeeCo 使用自身可信身份和授权入口，不继承这个匿名开关；配置供应商无 API key 与调用者无权限是两回事。

### 14.4 原生迁移的重点审计项

以下是需要测试的攻击面，尚未在本次复核中确认为可利用的新严重漏洞：

- 自定义 provider 与远程媒体：目标 URL、DNS 变化、每跳重定向、云元数据地址、跨域认证 header；保留必要出站防护，区分可信内网配置与不可信媒体 URL。
- 跨主体泄露：凭证、缓存、会话粘性、健康状态、图片/video 任务及产物按授权作用域隔离。
- 治理绕过：fallback、retry、fan-out、额外工具/压缩调用不能绕过逐次准入；管理端选择 provider 不等于所有调用者获准使用。
- 资源耗尽：媒体下载/解码、multipart、流时长、并发任务和轮询有明确上限；避免照搬整段 Buffer 读取视频的实现。
- 证据与密钥：上游错误、请求 trace、日志与结果 URL 脱敏；unknown usage 可恢复且不能清零结算。

实施前先完成 G1/G3 的隔离、撤权和治理测试，再做限定源码闭包的依赖扫描、媒体出站和任务恢复测试。当前没有确认待引入核心存在仍可利用的 Critical/High 漏洞；此结论仅限本次检查范围，不能作为无漏洞承诺。

## 15. 首批实施记录

当前实现使用源码集成，没有引入 OmniRoute npm 产品依赖、外接进程、服务端应用入口或 Dashboard。来源固定在 `2f2c1957638c59c9f846dc2775488871df28a123`；移植文件、原始摘要、MIT 许可证与局部修改说明位于 `packages/model-adapters/upstream/`，相关源码带 `@omniroute` 标记。

### 已接通的运行路径

- `model-adapters/providers/translation.ts`：复用 OmniRoute 的 Claude/Gemini 入站转换代码，建立 Chat、Responses、Messages、GenerateContent 的请求及 JSON/SSE 响应转换边界。文本、图片和函数调用按能力转换；存储会话引用、签名推理、供应商内置工具、不能保真的文件引用要求原生通道。转换到 Messages 需要明确的输出上限。
- `model-gateway/protocol-routing.ts`、`operations.ts`：同一授权模型下的优先级、同优先级加权、合规标签筛选、短期健康冷却与最多 8 次尝试。仅显式 429/503 拒绝可触发受控切换，网络结果不明、权限或额度拒绝、已输出内容不重试。
- 每次尝试独立重查模型、路由、凭据、当前授权及路由图，再预留额度和发送。授权、主体归属、凭据变化或图版本漂移会阻断发送。
- Web API、执行 worker 和个人 SQLite 宿主接入同一图读取端口。旧图原先仅供显示，未带 `routing.version: 1` 的图保持旧原生选择行为；管理员重新保存后启用新策略。
- 现有模型详情页增加路由策略和最大尝试次数。配置检查端点校验协议与已配置通道，明确注明尚未验证供应商实调用。策略与变更前后快照在同一事务写入现有身份审计日志。
- 每个实际调用保留独立 `requestId`、计费回执、供应商及路由归属；新增 `logicalRequestId`、`attemptIndex`，现有成本管理页按逻辑请求统计请求数，并累加所有实际调用的费用。历史请求没有这些字段时沿用原有身份。
- 单位计量复用现有 `inferencePricing` 管理表单：图片数量、语音输入 Unicode 字符数、供应商返回的音频秒数和重排搜索单位。价格与预留量来自受信目录，未知实际用量不作免费结算。个人供应商仍由供应商直接计费。PG 追加 `0404_model_gateway_attempts.sql`；SQLite 的回执 JSON 保留新增字段，无需改写旧记录。
- 新原生传输路径使用宿主网络端口，校验全部 DNS 结果并将连接固定到已验证地址，阻止元数据地址、重定向和无限响应读取。Web 默认为公网 HTTPS，个人本地主机允许本地模型地址。测试或部署可显式注入受信出站端口，不接受推理请求覆盖。

### 尚未完成的阶段

- 视频生成的持久任务、所有权、轮询/取消、结果回收、租约及重启恢复（P5）。当前没有注册虚假的视频可用入口。
- 本批当时尚未完成 Agent 逻辑模型绑定迁移；后续按用户授权统一既有与新建 Agent，见第 16 节。
- OmniRoute 的更多供应商专用执行器、异构 embedding 转换、完整参数与推理能力矩阵，以及全部客户端的真实供应商验收。
- 跨实例共享健康状态及更高阶的成本/延迟动态策略；当前冷却状态仅是宿主内调度提示，授权与预算状态仍由现有持久存储负责。

### 升级与恢复边界

保留旧目录、供应商、模型、授权、账单和历史请求 ID。回退应用时保留新增可空列及回执，不能删除已发生的尝试或清除未知费用的预留。关闭某个模型的新策略可保存仅原生通路、单次尝试的版本 1 图；不需要删除模型或重建供应商。

安全结论限于已复用的源码与本批接线，不等于整个 OmniRoute 或 KeeCo 已完成安全审计。ACP、上游鉴权默认值和应用级全局状态没有进入新的执行闭包。

### 本批验证记录

使用 Node.js 24、npm 11，在只叠加本批文件的隔离验证副本执行 `npm ci`，并使用一次性 PostgreSQL、独立 SQLite、附件和 cookies。原工作区其他并行修改不作为本批验证基线。

- `npm run lint`、`npm run typecheck`、`npm run build`、`npm run format:check` 通过。构建包含服务端、移动端可信包、Web 前端和文档；移动端可信包没有 Node、PG 或动态加载器越界。
- 网关、真实 API/worker 装配、PG/SQLite 计量及路由审计、额度与恢复相关聚焦回归共 96 项通过；管理端与协议图聚焦测试 25 项通过。包括加权与合规标签选择、零权重排除、DNS 固定及取消、429 切换、撤权、流式中断、未知媒体费用、幂等计费和逻辑请求去重。
- `npm run test:client` 全量前端验证通过：805 个文件、6460 项测试。最终追加改动另行通过聚焦测试、工具类型检查及 ESLint。
- 核对 11 个移植文件的上游 SHA-256 和 `@omniroute` 标记通过。隔离副本的 KeeCo 生产依赖锁文件执行 `npm audit --package-lock-only --omit=dev --ignore-scripts --json`，报告 0 条已知漏洞；这不是无漏洞证明。
- 已执行 `npm run check`，全量后端轮次遇到失败后中止并分项复现，不能宣称全量检查通过。API 覆盖清单与未修改 HEAD 对照：原有 92 项错误，当前 91 项，无新增错误；本批更新相关 handler 的自动发现位置，没有把静态登记改成业务验收通过。Docker 工作区测试的 bind mount 在当前 VM 中不可见，ACP 工作区读写夹具也未通过。这些问题未通过削弱隔离或跳过断言掩盖。
- 尚未执行真实供应商验收、浏览器人工视觉验收、视频任务与历史 Agent 绑定升级验收。确定性供应商仅证明协议、授权、存储和治理行为。

## 16. Agent 创建、发布与执行链路统一（2026-11-13～14）

按用户追加授权，移除旧 Agent 必须固守物理供应商的限制。历史模型发布快照、执行绑定和原始摘要保持不变；可信执行边界将目录模型转换为逻辑模型引用。新发布配置显式携带版本 1 的路由引用，既有运行恢复时也可使用同一目录模型的当前授权路由。个人供应商和已连接设备仍遵守各自的所有权和身份边界。

### 已实施的接线

- 发布配置、Loop/Graph Agent 绑定、可信插件调用、创建与优化任务、调试以及上下文压缩共同使用逻辑模型摘要和固定入口协议。参数配置摘要、Agent 发布摘要与执行闭包完整性校验继续生效。
- 结构化 ModelClient 的适配器负责请求编码和响应解码，通过进程内 dispatch 端口进入 `createNativeModelCall`。Agent、辅助调用与原生 API 共用路由规划、协议转换、授权复核、传输和实际尝试回执。
- 删除 Agent 入口独立的自动重试和计量包装。RPM/TPM、供应商支出、月度预算、真实用量与追踪在每次网关尝试中执行；目标预算也逐次预留。未知用量继续保留预留，不把无凭据的失败记为免费。
- 逻辑请求沿用已有 attempt/recovery 与辅助调用审计标识；网关回退的实际尝试归入同一逻辑请求，截断续写保留独立计数，历史计量关联不改写。
- API、Worker、个人宿主从现有 PostgreSQL/SQLite 目录读取同一份协议图。管理端沿用当前目录、路由图、用量和追踪页面。
- 移除配置文件直接构造供应商客户端的 Agent 备用通道；缺少目录授权时明确拒绝。低层协议适配器仍可供独立协议测试使用。
- 发送前继续校验附件授权、上下文摘要、内容策略、凭证与当前路由事实。供应商文件引用不跨供应商转发；供应商计数和精确计数证明限制在对应路由，不能拿 A 的计数为 B 预留预算。
- 成功回执等待结构化解码、内容检查及输出保存完成。流式终态、输出保存失败、确认截断与发送前上下文拒绝保留正确用量或拒绝追踪，避免重复计费和遗漏审计。

### 验证范围

在隔离副本使用 Node.js 24、npm 11、一次性 PostgreSQL 和测试独立 SQLite 验证；`npm ci` 成功，锁文件未新增依赖。验证覆盖旧发布、新发布、旧执行绑定恢复、自定义供应商、跨协议工具调用、429/503 回退、流式终态、撤权、目标预算和输出保存失败。测试使用确定性协议夹具；真实供应商行为仍需在实际配置下验收。

- `npm run lint`、`npm run typecheck`、`npm run build`、`npm run format:check` 通过；服务端、移动端可信包、Web 前端与文档均完成构建。移动端可信包依赖闭包检查通过。最后的续写计量改动另行通过服务端构建、工具类型检查和聚焦 ESLint。
- 78 个相关测试文件的主回归：77 个文件、597 项测试通过；1 项 PG 尝试账本测试因未显式设置其数据库配置环境变量跳过。修复续写计量关联后，额外运行 11 个文件、65 项针对性回归，全部通过，包含该 PG 测试的显式补跑。
- 本轮 `npm run check` 进入全量后端测试后，再次遇到 Docker 工作区和 API 覆盖清单失败而中止。已修正本次新增的 3 处 handler 行号偏移；覆盖清单与上一批相比仍为 91 项既有错误，没有新增错误。不能宣称全量检查通过。
- 本轮没有执行真实供应商验收；确定性夹具证明协议、身份、存储、预算与审计行为。视频任务、跨实例健康状态与成本/延迟动态策略仍属于第 15 节列出的后续范围。

## 17. 视频任务与多模态 Embedding（2026-11-14）

已原生接入同进程 ModelGateway。固定 OmniRoute 提交的结构化 embedding 语义、视频任务字段读取及轮询退避在适配器中复用，来源和 SHA-256 追加在 upstream 清单。没有启动 OmniRoute 服务或引入其应用数据库。

- 多模态 Embedding 支持规范化文本、图片、音频、视频及 PDF 输入与融合分组，接入 Jina、Gemini 和 llama.cpp 协议。实际媒体支持取决于所选上游模型；llama.cpp 对 PDF 明确拒绝。输入总量、单项大小、批次、MIME 与向量数量/维度/有限值均校验；远程媒体经独立无凭据公网传输读取。
- 视频接入兼容 JSON 任务协议 `omniroute.video-job` 与 `runway.video`，支持自定义供应商地址。兼容协议提供创建、轮询及内容获取；Runway 还支持取消。不能把删除已完成内容视为取消运行中的收费任务，也不声明所有上游视频供应商均已适配。
- PostgreSQL 追加 `0405_model_video_jobs.sql`；个人宿主借用现有 SQLite。创建使用所有者范围幂等键和输入摘要；每个任务固定路由、实际请求身份、准入价格、上游任务 ID、计量状态和产物引用。租约、版本比较和 fencing 支持多实例竞争及重启恢复。
- 提交结果未知的任务进入 `outcome_unknown`，不重新提交。接受后的任务恢复轮询原上游 ID；72 小时仍未结束时保留未知结果与预算预留。远端取消未确认、取消能力缺失、计量未知和产物下载失败分别呈现，不能伪造取消成功或零费用。
- 视频按供应商回执中的实际秒数或成功请求数计量，不把用户请求时长当作实际用量。终态回执恢复沿用固定事件和预算预留 ID，复用现有权限、provider 限额、月度预算、用量与调用追踪。API key 的撤销和模型/端点范围在延迟发送前再次检查。
- API 与个人宿主拥有持久任务泵；Worker 中的 Agent 向同一个任务存储提交，由宿主泵推进。现有 `model.media` 工具支持 create/get/cancel，`model.embed` 支持结构化多模态输入，均经过相同网关。
- 结果通过现有 ArtifactService 流式保存及授权下载。任务保留产物引用；内部幂等键含不公开的随机标识，并检查返回产物的租户、创建者、名称及媒体类型，防止跨所有者幂等冲突替换结果。提交受理后清除持久任务中的提示词与内嵌媒体。
- 现有模型详情增加“我的视频任务”，提供状态、刷新、取消、下载及未知计量提示；目录、协议图、视频秒价格和用量仍使用现有管理页面。个人任务列表不扩大为租户内任意用户可见。

网关提供 `POST /multimodal-embeddings`、`POST /videos`、`GET /videos`、`GET /videos/:id`、`POST /videos/:id/cancel`、`GET /videos/:id/content`，分别挂载到现有 API key 和个人网关入口。创建视频须携带 `Idempotency-Key`。本批同时修复个人网关创建 API key 时未保存调用者所选 scopes 的问题，非法范围拒绝入库。

### 会话验收带回的修复

真实会话验收发现桌面系统代理的虚拟 DNS 与直连地址防护不兼容。个人宿主现在通过已有 `resolveSystemProxy` 能力为公网 HTTPS 模型请求选择代理，域名解析交由该受信代理；不读取进程代理环境变量，不接受请求携带代理配置。Web 及直连请求保持 DNS 固定和元数据/保留地址拦截，远程媒体仍使用独立公网读取端口。代理或 TLS 失败不会偷偷回退直连。

真实供应商也验证了旧目录缺少输出容量时的参数拒绝路径。明确、结构化的生成前输出上限拒绝允许在同一路由上缩小上限一次；每次发送独立执行授权、准入、计量和追踪，并归入同一个逻辑请求，单个逻辑调用总发送次数仍不超过 8。不重放已开始的流，也不从任意错误文本推断重试条件。

管理端会话查询、设备执行回执和历史观察投影同时支持新的逻辑请求关联，旧 request ID 继续可读。追加 `0406_gateway_trace_attempt_links.sql` 为归档追踪保留关联，避免冷存储归档后丢失会话请求。归档处理只保留关联字符串，不把大请求正文重新堆积到内存中。

### 本批验证与未覆盖范围

- 使用 Node.js 24、npm 11，隔离依赖安装、一次性 PostgreSQL、独立 SQLite/附件/cookies。核心六个聚焦文件的 43 项测试通过，包含真实 API 装配、重启轮询、并发租约、取消、未知提交、撤权、范围受限 key、计量幂等、产物所有权、媒体地址防护与桌面代理传输。
- 扩展回归补齐了测试供应商显式传输、所有权一致性和新旧回执关联：自动化执行 12 项、文档执行 1 项、管理端/归档/历史观察及网关相关 43 项通过（其中 19 项网关测试与核心回归重叠，共 80 项不同测试）。
- 隔离环境完成一个实际配置的文本模型会话，从页面提交到真实回复、用量回执和请求追踪均已核对；会话失败记录保留，修复后在同一会话继续成功。运行环境、模型配置及具体证据留在私有验收记录中。
- 当前没有配置用于此次验收的视频或多模态 Embedding 供应商，所以这些能力仅完成协议/存储/治理测试，未宣称真实模型端到端可用。已有与新建发布 Agent 的多模态业务效果也需要相应真实配置继续验收。
- 本批管理组件的桌面、窄屏、键盘、取消、空状态和失败状态检查通过；这是组件夹具验收，不是视频供应商业务验收。
- 已执行 `npm run check`；lint、服务端/移动端构建与类型检查通过后，全量后端测试出现失败，未取得全量通过。隔离副本的聚焦测试和后续工具类型检查通过。仓库中另外进行的插件迁移修改导致日常宿主历史迁移校验失败，本批验收使用独立数据，不修改日常数据库或绕过迁移校验。

此记录不构成整个网关无漏洞、所有供应商兼容或全量发布可用的承诺。
