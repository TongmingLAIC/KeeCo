<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/logo-dark.svg" />
    <img src="public/logo.svg" alt="KeeCo" width="300" />
  </picture>
</p>

<p align="center">Lin<strong>KeeCo</strong>-<br />灵玑原生的开源智能体基础框架</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="#核心探索">核心探索</a> · <a href="#架构">架构</a> · <a href="#标准契约与格式">标准契约</a> · <a href="#协议与插件兼容">协议支持</a> · <a href="#插件生态">插件生态</a> · <a href="#快速开始">快速开始</a> · <a href="#参与项目">参与项目</a> · <a href="#contributors">贡献者</a> · <a href="#开源与商业授权">开源协议</a> · <a href="#关于我们">关于我们</a>
</p>

## KeeCo 是什么

**KeeCo 是灵玑原生的开源智能体基础框架。** 它以会话为工作入口，通过插件按需组合模型、Skill、工具、记忆与外部系统，支持人与智能体在授权范围内跨会话接续和交接工作。

**Kee(p) Connect：保持连接，延续工作。** Lin**KeeCo**- 中的 **Co-** 表达连接、组合、协作、共创与共同演进。项目围绕个人上下文的连续性、面向任务的能力组合、多参与者协同，以及经过验证的经验复用展开研究与开发。

**[Cordis](https://github.com/cordiverse/cordis) 是 KeeCo 的组合内核。** 其设计以[**时空可组合性（Spatiotemporal Composability）**](https://arxiv.org/abs/2608.25512)为基础：在空间维度管理服务作用域与组件依赖，在时间维度管理组件启停、资源登记与释放。

- **Context 与 Service**：通过上下文提供服务接口，支持模型、工具、记忆等能力的独立实现与组合。
- **[DI · Dependency Injection（依赖注入）](https://deepseek-harness.github.io/deepseek-harness/reference/cordis-primer)**：通过显式服务依赖组织插件装配，并根据依赖就绪状态管理启停。
- **Fiber 与 Effect**：统一管理插件实例及工具注册、事件监听等资源的生命周期，在停用或重载时执行相应清理。

KeeCo 基于 Cordis 组织会话、模型网关与插件能力，由宿主负责身份管理、资源授权和执行管理。相关资料：[Cordis 入门](https://deepseek-harness.github.io/deepseek-harness/reference/cordis-primer) · [研究论文](https://arxiv.org/abs/2608.25512) · [KeeCo 插件接入](docs/runtime/CORDIS-PLUGIN-AUTHORING.md)。

KeeCo 支持桌面与 Web 访问。个人本机部署使用本地数据与用户配置的模型服务；独立 Web 部署提供账号体系与共享资源。主要业务能力通过插件提供，支持按任务选择、配置与扩展。

## 核心探索

KeeCo 围绕**个人智能体、能力组合、协作、群体智能**四个方向开展研究与工程探索。Lin**KeeCo**- 将上下文连接、工作连续性、能力组合、多参与者协作与经验复用组织为相互关联的研究方向，重点验证相关机制在具体任务中的有效性与适用条件。

<a id="personal-agents"></a>

### 个人智能体 · 连接与延续 ![连接：测试中](docs/assets/readme/connect-testing.zh-CN.svg) ![延续：实验中](docs/assets/readme/continue-experimental.zh-CN.svg)

Lin[**KeeCo**](#personal-agents)nnect 研究个人、智能体、资料与外部系统之间的上下文连接，为能力发现和资源访问提供基础。KeeCo 现有的本机身份、会话、资料管理与外部能力接入构成这一方向的实现基础。研究重点是保持资源来源、可见范围与使用权限的一致性，使智能体能够依据明确的上下文执行任务。

在此基础上，Lin[**KeeCo**](#personal-agents)ntinue 研究跨会话与跨任务的工作连续性。持续会话、任务记录和 LinkeeMem 记忆接入支持已有进展的保存与检索；进一步探索长期记忆与临时上下文的区分、相关经验的检索时机，以及用户对记忆的查看、更正与管理机制。

验证工作以跨会话的研究、资料整理等连续任务为载体，评估关键约束的保持、过时信息的识别，以及用户更正对后续行为的影响。评价同时关注记忆对任务结果的实际贡献，以及用户对记忆使用过程的理解与控制。

<a id="capability-composition"></a>

### 能力组合 · 面向任务组织能力 ![测试中](docs/assets/readme/testing.zh-CN.svg)

Lin[**KeeCo**](#capability-composition)mpose 研究面向任务的能力组合，将模型、Skill、工具、插件与记忆组织为可配置的执行条件。资料研读涉及检索、引用与综合分析，代码修改涉及工作区访问、执行与验证，外部业务操作则依赖相应的系统连接和授权。KeeCo 通过会话级能力选择、Cordis 插件与模型网关组织这些能力，并通过 MCP 等协议接入外部工具。

研究范围包括能力选择、输入输出衔接、执行结果复用，以及能力不可用时的组合调整。组合配置及其来源需要能够被记录和解释，以支持后续复现、迁移与改进；实际调用始终受当前授权约束。

评估将采用固定任务条件下的对照实验，比较不同模型与插件组合的完成质量、时间、成本和失败原因。通过可复现的配置与过程记录，分析各项能力对结果的贡献、组合引入的额外开销，以及工作方法在不同任务中的适用范围。

<a id="collaboration"></a>

### 协作 · 从共同理解到共同成果 ![实验中](docs/assets/readme/experimental.zh-CN.svg)

Lin[**KeeCo**](#collaboration)llaborate 研究人与智能体、智能体与智能体之间的目标协同和上下文共享。KeeCo 以会话、资料与智能体连接为基础，支持围绕任务组织信息与反馈。该方向关注参与者对目标、材料和已有进展的共同理解，并保持身份、可见范围与资源权限的一致性。

Lin[**KeeCo**](#collaboration)ordinate 进一步研究任务分工、依赖关系、执行跟踪、人工干预与工作交接。目标是在任务切换、信息缺失或执行异常时，保留后续参与者所需的目标、依据和进展，明确任务责任与继续执行的条件，并支持用户对执行方向进行调整。

Lin[**KeeCo**](#collaboration)-create 研究协作过程与工作成果之间的衔接，将讨论、工具执行和多方贡献组织为文档、代码或其他可编辑成果。文档等插件提供编辑与检查能力；相关探索进一步关注成果来源、修改依据与审阅反馈的保留，以支持持续修订和后续复用。

评估将结合多人及多智能体任务，考察交接过程的信息完整性、重复劳动与等待时间、用户反馈的落实情况，以及成果的可理解性和可继续使用程度。

<a id="collective-intelligence"></a>

### 群体智能 · 共同判断与经验演进 ![探索中](docs/assets/readme/exploring.zh-CN.svg)

Lin[**KeeCo**](#collective-intelligence)llective Intelligence 研究不同知识、角色与方法的参与者如何形成可追溯的共同判断。研究过程包括独立分析、证据比较、交叉评议与结果综合，重点考察观点差异的保留、结论的证据基础，以及分工与交流机制对判断质量的影响。

Lin[**KeeCo**](#collective-intelligence)-evolve 围绕经过验证的经验开展整理与迁移研究，探索将其转化为记忆、Skill 或可复用流程，并用于个人智能体与后续协作。经验记录需要明确来源、适用条件与验证过程，同时支持用户审阅、更正和停止采用，以控制不适用经验的持续传播。

评估将比较群体与单体在完成质量、时间和成本上的表现，检验参与者差异与评议机制能否产生可重复的收益。经验演进还需通过跨任务验证，考察迁移后的有效性、适用条件的变化，以及后续反馈对原有方法修订的支持程度。

**状态说明**：“测试中”表示已有实现，正在验证行为与兼容性；“实验中”表示围绕具体任务验证方法与效果；“探索中”表示处于研究与机制设计阶段。标签反映各方向的当前阶段，具体插件和平台的可用范围以相应文档与验证记录为准。

![核心探索方向与反馈路径](docs/assets/readme/core-explorations.zh-CN.svg)

上述方向在同一工作空间内相互关联。图中实线表示工作关系，虚线表示尚待验证的群体评议与经验反馈路径。

> 项目演示、视频与实验记录将随研究和开发进展补充。

## 架构

桌面端与浏览器端共享客户端界面和 Session 会话体系。后端统一管理身份、执行、资源访问与存储，模型网关和插件体系负责具体能力的接入与组织。

![KeeCo 架构与部署方式](docs/assets/readme/architecture.zh-CN.svg)

个人本机模式使用 SQLite、本地文件存储与操作系统钥匙串，浏览器可连接同一本机宿主。Web 部署独立配置 PostgreSQL、附件存储和账号服务。发送至外部模型与工具的请求由相应服务处理，实际可用能力取决于安装、配置和授权状态。

开发资料：[架构总览](docs/architecture-deployment.md) · [插件开发](packages/plugins/README.md) · [Cordis 指南](docs/runtime/CORDIS-PLUGIN-AUTHORING.md) · [MCP](packages/protocol-mcp/README.md) · [A2A](packages/protocol-a2a/README.md) · [ACP](packages/protocol-acp/README.md)

<a id="能力清单契约"></a>

## 标准契约与格式

KeeCo 用标准契约连接**资源声明、能力组合、发行安装与实际调用**。包根目录的 `keeco.yaml` 声明随包交付哪些资源、资源使用谁，以及宿主按什么条件绑定和调用它们。当前作者格式为 **`keeco.dev/v1alpha1`，属于 KeeCo 项目级 Alpha 标准**。

[标准契约详细说明与最小组合包](docs/standards/README.md) · [清单规范](docs/standards/keeco-manifest/v1alpha1/README.md) · [完整字段手册](docs/standards/keeco-manifest/v1alpha1/authoring.md) · [JSON Schema](packages/imports/src/local-preview/manifest/resource.schema.json)

### 契约层次与文件格式

| 层次     | 格式                                                        | 负责的内容                                     |
| -------- | ----------------------------------------------------------- | ---------------------------------------------- |
| 资源声明 | `keeco.yaml`，YAML 1.2 多文档                               | 资源身份、归属、引用、依赖及原生操作。         |
| 成员实现 | Agent / Workflow 图 JSON、`SKILL.md`、MCP 配置、Cordis 模块 | 执行图、技能正文、服务连接和代码实现。         |
| 发行安装 | 清单发行目录、Bundle 1.1、Agent Plugins                     | 随包文件、宿主装配、安装目标和修订绑定。       |
| 外部通信 | MCP、ACP、A2A                                               | 连接外部工具或智能体，协商能力并交换调用结果。 |

资源通过路径引用实现文件。图定义保留自己的结构版本：Agent 使用 `agent.tlaic.io/v1alpha1`，Workflow 使用 `workflow.tlaic.io/v1alpha1`；Skill 使用带 YAML frontmatter 的 Markdown，MCP 配置从 `mcpServers` 中选择具体服务。

### 包与资源

清单使用 YAML 1.2，每份文档声明一个资源，文档之间用 `---` 分隔。每份文档必填 `apiVersion`、区分大小写的 `kind` 和 `metadata.name`。整包恰好有一个无所有者的根资源，需要声明整包 SemVer 发行版本时，只能填写根资源的 `metadata.version`。

| 文档字段                                | 含义                                             |
| --------------------------------------- | ------------------------------------------------ |
| `apiVersion`、`kind`                    | 声明结构版本与资源类型。                         |
| `metadata.name`、`namespace`            | 稳定的包内身份；与展示名、宿主安装 ID 分别管理。 |
| `metadata.version`                      | 根资源声明的整包发行版本。                       |
| `metadata.title`、`description`、`i18n` | 展示名、简介与本地化文案。                       |
| `spec`                                  | 按资源类型声明实现路径、成员关系或操作接口。     |

资源在包内按 `Kind/namespace/name` 寻址，例如 `Agent/editorial/reviewer`。命名空间逐文档声明，默认值为 `default`，对应简写 `Kind/name`。安装 ID 由宿主分配。

| `kind`     | 资源提供的内容                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------ |
| `Plugin`   | 组织随包成员，可通过 `spec.patches` 装配 Cordis 模块，通过 `spec.operations` 声明原生操作。                  |
| `Agent`    | 用 `spec.path` 指向智能体图，通过 `spec.operations` 声明原生操作，或通过 `contains` 和 `uses` 组合能力。     |
| `Skill`    | 用 `spec.path` 指向技能的 `SKILL.md`。其中的 `name` 须匹配 `spec.sourceName`，省略时须匹配 `metadata.name`。 |
| `Mcp`      | 用 `spec.path` 指向 MCP 配置。用 `spec.sourceName` 选择 `mcpServers` 中的键，省略时使用 `metadata.name`。    |
| `Workflow` | 用 `spec.path` 指向工作流图，执行顺序由图定义。                                                              |

实现路径相对于包根目录，且必须位于发行包内。[五类资源的写法](docs/standards/keeco-manifest/v1alpha1/authoring.md#五类资源)

### 归属、引用与依赖

| 字段                | 契约                                                                                                                                               |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec.contains`     | Agent 或 Plugin 声明直接拥有的本包成员。每个非根资源有且只有一个直接所有者，所有归属组成一棵树。                                                   |
| `spec.uses`         | 每类资源都可以按类型、命名空间和名称引用本包或依赖包的成员。多个调用方可共用同一成员。短名称同时匹配本包成员和依赖别名时，必须用映射明确选择来源。 |
| `spec.dependencies` | 仅根资源声明，按别名确定提供方。可用内置或 HTTPS 清单地址，也可按包名和 SemVer 范围查找已安装的发行包。可用 `sha256:` 发行摘要固定具体修订。       |

包内引用默认使用调用方的命名空间，外部引用默认使用提供方根资源的命名空间。跨命名空间时在引用中显式填写 `namespace`。

下面的 `review-team` 随包交付并引用同一命名空间下的 `reviewer`。审阅者用本地引用名 `code-review` 选择依赖 `codex-provider` 提供的 `Agent/keeco/codex`。

```yaml
apiVersion: keeco.dev/v1alpha1
kind: Agent
metadata: { namespace: editorial, name: review-team, version: 1.0.0 }
spec:
  contains:
    agents: [reviewer]
  uses:
    agents: [reviewer]
  dependencies:
    codex-provider: keeco://plugins/codex/keeco.yaml
---
apiVersion: keeco.dev/v1alpha1
kind: Agent
metadata: { namespace: editorial, name: reviewer }
spec:
  uses:
    agents:
      code-review: { dependency: codex-provider, namespace: keeco, name: codex }
```

### 操作接口与授权契约

原生 Plugin 和 Agent 用 `spec.operations` 按操作 ID 声明接口，通过 `entry` 指向 Cordis 装配条目。宿主据此展示能力并核对实际实现。

| 字段                                    | 含义                                                   |
| --------------------------------------- | ------------------------------------------------------ |
| `spec.patches`                          | 模块装配；插入条目的 `id` 与操作的 `entry` 对应。      |
| `operations.<id>.kind`、`version`       | 操作类型与精确的 SemVer 接口版本。                     |
| `operations.<id>.input`、`output`       | 输入输出 Schema，支持内联结构和包内 JSON Schema 引用。 |
| `operations.<id>.effect`、`permissions` | 副作用声明与调用所需的资源、身份和服务权限。           |
| `spec.connections`、`identities`        | 服务连接与身份声明，凭据由宿主管理。                   |
| `spec.platforms`                        | 支持的操作系统或 Web；宿主还会核对实际原生能力。       |

清单中的 `requiredFields`、`anyOfVariants`、`dialect` 分别规范化为 JSON Schema 的 `required`、`anyOf`、`$schema`。可用 [JSON 数据工具](examples/cordis/data-tools/keeco.yaml) 查看完整输入输出声明，或用[飞书清单](packages/plugins/src/modules/feishu/keeco.yaml) 查看连接、身份与权限的组合。

### 校验、安装与运行

1. **导入预览**校验文档结构、所有权树和包内引用，并读取包内实现。重名、重复归属、找不到目标的引用和越界路径会报错。
2. **依赖绑定**核对声明的来源、包名、版本范围、发行摘要，以及目标成员的类型、命名空间和名称。成功的绑定记录提供方的安装 ID 和实际修订，供后续调用和审计。
3. **运行**由支持相应能力的宿主接管。原生操作通过 `spec.operations` 声明操作 ID、版本、实现入口和所需权限，宿主按当前主体、安装和目标资源核验调用。上面的组合示例描述可预览的资源关系。要执行审阅任务，还需要宿主支持的实现及实际授权。

安装依赖并构建 `packages/imports` 后，可以在仓库根目录离线检查五类资源的完整样例：

```sh
node scripts/protocols/check-keeco-manifest.mjs docs/integration/examples/feishu/keeco.yaml
node scripts/protocols/check-keeco-manifest.mjs --assemble docs/integration/examples/feishu
```

`apiVersion` 管理清单语义，根资源的 `metadata.version` 管理整包发行，操作的 `version` 管理接口版本，发行摘要固定实际内容。安装与依赖绑定保留选中的修订；实际调用仍须通过当前授权检查。[版本与验证流程](docs/standards/README.md#校验与可复现样例)

[完整组合示例](docs/standards/keeco-manifest/v1alpha1/authoring.md#通过清单地址组合能力) · [Codex 任务执行清单](packages/plugins/src/modules/external-agents/codex/keeco.yaml) · [Kimi Work 本机项目与会话只读清单](packages/plugins/src/modules/external-agents/kimi-work/keeco.yaml)

## 协议与插件兼容

KeeCo 通过协议适配器连接外部智能体与工具，通过插件格式导入可复用能力。下表列明当前实现的支持范围。协议能力在建立连接时协商，插件能力由安装内容与宿主支持范围共同确定。

| 协议或格式                                                                                                                | KeeCo 的接入与支持范围                                                                                                                                                | 参考                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| [**A2A**](packages/protocol-a2a/README.md) · **A**gent**2A**gent                                                          | A2A 1.0 双向适配：通过 Agent Card 发现外部智能体，以 HTTP JSON-RPC 与 SSE 收发任务和流式结果。                                                                        | [适配说明](packages/protocol-a2a/README.md)                                                                                    |
| [**ACP**](packages/protocol-acp/README.md) · **A**gent **C**lient **P**rotocol                                            | ACP v1 客户端与 Agent 角色，支持 stdio 连接、会话交互、权限请求与会话恢复；可用能力通过握手协商。                                                                     | [适配说明](packages/protocol-acp/README.md)                                                                                    |
| [**ATI**](https://keeco.ac.cn/docs/app/agent-creation/)                                                                   | 已纳入智能体接入规划。当前文档标注为“等待接通”，尚无可用接入流程。 ![探索中](docs/assets/readme/exploring.zh-CN.svg)                                                  | [接入现状](https://keeco.ac.cn/docs/app/agent-creation/)                                                                       |
| [**MCP**](packages/protocol-mcp/README.md) · **M**odel **C**ontext **P**rotocol                                           | 通过官方 SDK 接入工具服务，支持 stdio 与 HTTP 连接、工具发现及调用；连接、凭据和调用授权由宿主管理。                                                                  | [适配说明](packages/protocol-mcp/README.md)                                                                                    |
| [**Agent Plugins**](https://agent-plugins.org/)                                                                           | 解析 `plugin.json`、`skills/` 与 `mcp.json`，导入并装配已支持的 Skill 和 MCP 成员，保留来源与诊断信息。                                                               | [组件接入](docs/integration/component-admission.md) · [KeeCo 清单与格式转换](docs/standards/keeco-manifest/v1alpha1/README.md) |
| [**DeepSeek Harness Plugins**](https://github.com/deepseek-ai/deepseek-harness) · **D**eep**S**eek **H**arness（**DSH**） | 支持识别 DSH 历史 Bundle 格式并适配 Cordis 装配；客户端兼容范围限于当前适配器已实现的服务契约与插槽。 ![部分兼容](docs/assets/readme/partial-compatibility.zh-CN.svg) | [组件接入](docs/integration/component-admission.md) · [客户端适配范围](src/client/app/plugins/dshClientAdapter.ts)             |

接入的能力统一纳入安装管理、会话级选择、权限检查与调用记录。原生插件开发见 [Cordis 插件指南](docs/runtime/CORDIS-PLUGIN-AUTHORING.md)，不同来源插件的许可边界见[插件生态](#插件生态)。

## 插件生态

KeeCo 通过插件提供资料与记忆管理、文档创作、业务工具及外部系统连接等能力。宿主统一负责身份、安装、授权、执行和资源访问，插件实现相应领域功能。用户可按任务选择插件，开发者可通过既有扩展机制提供新的能力。

- **KeeCo 自研插件**：原创代码遵循项目的 AGPL-3.0-only 协议；包含的第三方代码保留原有许可。
- **独立第三方插件**：著作权归开发者或相应权利人，许可证由其自行选择并声明。安装、分发、商业使用与支持条件以插件自身条款为准。
- **使用与开发**：安装前应查看插件能力、依赖与授权要求。开发者可参考[插件工作区](packages/plugins/README.md)和 [Cordis 指南](docs/runtime/CORDIS-PLUGIN-AUTHORING.md)，声明许可证、依赖和所需权限。

软件许可与运行权限分别管理。插件接入不额外授予代码、模型或外部服务的使用权利。复制 KeeCo 代码或形成受 AGPL 约束的组合作品时，仍须履行相应义务，详见[插件授权边界](LICENSING.md#插件与扩展)。

## 快速开始

使用前请阅读[安全与免责声明](SAFETY.md#中文说明)。KeeCo 按现状提供，适用许可证中的担保排除与责任限制；使用者应独立评估模型输出、插件、工具及所授予的权限。疑似漏洞请按 [SECURITY.md](SECURITY.md) 私下报告。

开发环境要求 **Node.js 24** 和 **npm 11**。执行以下命令获取源码、安装依赖并启动开发环境：

```sh
git clone https://github.com/TongmingLAIC/KeeCo.git
cd KeeCo
npm ci
npm run setup
npm run dev
```

默认启动个人桌面宿主，应用地址为 **<http://127.0.0.1:9900>**。`npm run setup` 创建本机配置并保留已有设置。桌面平台依赖及 Windows/WSL 配置见[桌面开发文档](apps/desktop/README.md)，Linux 浏览器依赖见[开发环境说明](CONTRIBUTING.md#checks)。

| 启动方式               | 命令               |
| ---------------------- | ------------------ |
| 桌面窗口               | `npm run dev`      |
| 浏览器连接同一本机宿主 | `npm run dev web`  |
| 同时打开桌面和浏览器   | `npm run dev both` |

切换启动方式前，应停止当前开发进程。三种入口共享本机身份与数据；浏览器通过应用地址访问，无需直接访问 Vite 端口。

启动后，配置已获授权的模型服务，创建会话并添加任务所需的资料与能力。模型请求发送至实际配置的供应商服务。

独立 PostgreSQL 部署见 [Web 开发说明](CONTRIBUTING.md#debugging-the-account-backed-web-server)。

## 参与项目

项目欢迎代码、文档、翻译、设计、测试与研究建议等形式的贡献。围绕四类核心探索，可提交任务设计、能力组合方案、可复现实验与评估结果，包括未达到预期或不支持原有假设的结果。

- **问题与建议**：通过 [GitHub Issues](https://github.com/TongmingLAIC/KeeCo/issues) 提交需求、问题报告或改进建议。
- **代码与文档**：遵循 [CONTRIBUTING.md](CONTRIBUTING.md) 和 [AGENTS.md](AGENTS.md)，通过 Pull Request 提交修改。
- **实验记录**：提供任务定义、配置、方法与结果，以支持复现和后续研究。
- **安全报告**：按照 [SECURITY.md](SECURITY.md) 通过私下渠道报告。

提交代码前，应使用隔离测试资源运行 `npm run check`。GitHub 是项目的贡献与评审平台，[Gitee](https://gitee.com/tlaic-se/KeeCo) 提供只读镜像。相关资料见[文档索引](docs/README.md)。

<a id="contributors"></a>

## 贡献者

<!-- ALL-CONTRIBUTORS-BADGE:START - Do not remove or modify this section -->

[![All Contributors](https://img.shields.io/badge/all_contributors-25-orange.svg?style=flat-square)](#contributors)
<!-- ALL-CONTRIBUTORS-BADGE:END -->

KeeCo 遵循 [All Contributors 规范](https://allcontributors.org/en/project/specification/requirements/)，记录并认可不同类型和规模的贡献。感谢所有参与项目研究、开发与维护的贡献者。

新增贡献者、推荐他人或更正署名，可[提交贡献者登记](https://github.com/TongmingLAIC/KeeCo/issues/new?template=contributor.yml)。登记流程见[贡献登记说明](CONTRIBUTING.md#recognizing-contributions)，分类标准见[贡献类型与图标说明](https://allcontributors.org/en/project/specification/emoji-key/)。

<!-- ALL-CONTRIBUTORS-LIST:START - Do not remove or modify this section -->
<!-- prettier-ignore-start -->
<!-- markdownlint-disable -->
<table>
  <tbody>
    <tr>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/zhpeng24-tsinghua"><img src="https://avatars.githubusercontent.com/u/103248962?v=4&size=80" width="80px" height="80px" alt="zhpeng24-tsinghua"/><br /><sub><b>zhpeng24-tsinghua</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/ce4149eb1ec7014958ebc01c39ec17ab27cb1d74" title="Documentation">📖</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/ce4149eb1ec7014958ebc01c39ec17ab27cb1d74" title="Infrastructure (Hosting, Build-Tools, etc)">🚇</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/ce4149eb1ec7014958ebc01c39ec17ab27cb1d74" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/zjp-CN"><img src="https://avatars.githubusercontent.com/u/25300418?v=4&size=80" width="80px" height="80px" alt="zh-JP"/><br /><sub><b>zh-JP</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/efabbd3811719eaced6c3281ab9afa68bdc80dfa" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/efabbd3811719eaced6c3281ab9afa68bdc80dfa" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/zhpeng24"><img src="https://avatars.githubusercontent.com/u/37097636?v=4&size=80" width="80px" height="80px" alt="zhpeng24"/><br /><sub><b>zhpeng24</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/329cb2b6d4ae6e288b34bacf09f426c4b1d35b74" title="Documentation">📖</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/329cb2b6d4ae6e288b34bacf09f426c4b1d35b74" title="Tools">🔧</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/chinrw"><img src="https://avatars.githubusercontent.com/u/16910912?v=4&size=80" width="80px" height="80px" alt="chinrw"/><br /><sub><b>chinrw</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/3b6ec598a8a12011c421e30557dd1ed23bdf2932" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/3b6ec598a8a12011c421e30557dd1ed23bdf2932" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/jokemanfire"><img src="https://avatars.githubusercontent.com/u/26783504?v=4&size=80" width="80px" height="80px" alt="jokemanfire"/><br /><sub><b>jokemanfire</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/cd64c0d51de86fd92fc0db748bba52d254e7b6aa" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/cd64c0d51de86fd92fc0db748bba52d254e7b6aa" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/jxxralf"><img src="https://avatars.githubusercontent.com/u/106021140?v=4&size=80" width="80px" height="80px" alt="jxxralf"/><br /><sub><b>jxxralf</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/018975259f8723fde1bf161a947e5d4451ceabd1" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/wangmiao0668000666"><img src="https://avatars.githubusercontent.com/u/290215524?v=4&size=80" width="80px" height="80px" alt="wangmiao0668000666"/><br /><sub><b>wangmiao0668000666</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/13496783aa744c0d826f2da084002a5e8b2d889c" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/13496783aa744c0d826f2da084002a5e8b2d889c" title="Tests">⚠️</a></td>
    </tr>
    <tr>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/hburaylee"><img src="https://avatars.githubusercontent.com/u/64597510?v=4&size=80" width="80px" height="80px" alt="hburaylee"/><br /><sub><b>hburaylee</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/62a5980e20ec7abc7cf1f2559a0b4b8cad067aa3" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/110013873"><img src="https://avatars.githubusercontent.com/u/44796129?v=4&size=80" width="80px" height="80px" alt="110013873"/><br /><sub><b>110013873</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/66b4c842983b37b43da589d00982dbdd773f2b19" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/66b4c842983b37b43da589d00982dbdd773f2b19" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/LiuwqGit"><img src="https://avatars.githubusercontent.com/u/7065327?v=4&size=80" width="80px" height="80px" alt="LiuwqGit"/><br /><sub><b>LiuwqGit</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/2757b71476b8aaf7c2654f914adc36dad2f69b33" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/2757b71476b8aaf7c2654f914adc36dad2f69b33" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/zhangguiping-xydt"><img src="https://avatars.githubusercontent.com/u/275915537?v=4&size=80" width="80px" height="80px" alt="zhangguiping-xydt"/><br /><sub><b>zhangguiping-xydt</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/7365277b74c51177c7c9d074275017decb8301a0" title="Code">💻</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/WEB-05"><img src="https://avatars.githubusercontent.com/u/189466838?v=4&size=80" width="80px" height="80px" alt="WEB-05"/><br /><sub><b>WEB-05</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/2286b4833c164fbc0f378c7f64f9be93f93e3da0" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/2286b4833c164fbc0f378c7f64f9be93f93e3da0" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/Cosica"><img src="https://avatars.githubusercontent.com/u/63365345?v=4&size=80" width="80px" height="80px" alt="Cosica"/><br /><sub><b>Cosica</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/6f64e7127d1ed11fea59f17693be858f1fd1b45a" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/6f64e7127d1ed11fea59f17693be858f1fd1b45a" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/Alix-007"><img src="https://avatars.githubusercontent.com/u/267018309?v=4&size=80" width="80px" height="80px" alt="Alix-007"/><br /><sub><b>Alix-007</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/3dfb5bd1468c9b1a8ebfe0a749049793df5e4b34" title="Tests">⚠️</a></td>
    </tr>
    <tr>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/ly85206559"><img src="https://avatars.githubusercontent.com/u/12526624?v=4&size=80" width="80px" height="80px" alt="ly85206559"/><br /><sub><b>ly85206559</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/7e69017b1e98f04dd09b6a371bb747b56bc06abe" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/7e69017b1e98f04dd09b6a371bb747b56bc06abe" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/xialonglee"><img src="https://avatars.githubusercontent.com/u/22994703?v=4&size=80" width="80px" height="80px" alt="xialonglee"/><br /><sub><b>xialonglee</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/d9f21b2fde97f208fcbe6dc984808989db29c2b3" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/d9f21b2fde97f208fcbe6dc984808989db29c2b3" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/EvanLee88"><img src="https://avatars.githubusercontent.com/u/44671456?v=4&size=80" width="80px" height="80px" alt="EvanLee88"/><br /><sub><b>EvanLee88</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/8e08bb3cdf2147210fb87edc07b0fcbdee475705" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/8e08bb3cdf2147210fb87edc07b0fcbdee475705" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/SunnyShu0925"><img src="https://avatars.githubusercontent.com/u/265248434?v=4&size=80" width="80px" height="80px" alt="SunnyShu0925"/><br /><sub><b>SunnyShu0925</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/d9829eca540f744495c1c073da2f49b4e068e6a1" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/d9829eca540f744495c1c073da2f49b4e068e6a1" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/ZengWen-DT"><img src="https://avatars.githubusercontent.com/u/290981215?v=4&size=80" width="80px" height="80px" alt="ZengWen-DT"/><br /><sub><b>ZengWen-DT</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/43efc203b58bc95103235bd9e23dbca10a17aaa2" title="Code">💻</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/ralf003"><img src="https://avatars.githubusercontent.com/u/206904126?v=4&size=80" width="80px" height="80px" alt="ralf003"/><br /><sub><b>ralf003</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/1de2e011c76e2f2cfd859790636590f85ab59132" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/1de2e011c76e2f2cfd859790636590f85ab59132" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/mushuiyu886"><img src="https://avatars.githubusercontent.com/u/266724580?v=4&size=80" width="80px" height="80px" alt="mushuiyu886"/><br /><sub><b>mushuiyu886</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/de8a825d9b0385aafd5a50e31d6e4b9b0bc5f594" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/de8a825d9b0385aafd5a50e31d6e4b9b0bc5f594" title="Tests">⚠️</a></td>
    </tr>
    <tr>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/fauhbh"><img src="https://avatars.githubusercontent.com/u/127614928?v=4&size=80" width="80px" height="80px" alt="fauhbh"/><br /><sub><b>fauhbh</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/bdf3a756b8f61ee4005f25fc379b62d306c1839f" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/bdf3a756b8f61ee4005f25fc379b62d306c1839f" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/zwb1991318"><img src="https://avatars.githubusercontent.com/u/7835119?v=4&size=80" width="80px" height="80px" alt="zwb1991318"/><br /><sub><b>zwb1991318</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/9dc71788b76d58810606a6ad5100d8286b7ecff0" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/9dc71788b76d58810606a6ad5100d8286b7ecff0" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/sunlit-deng"><img src="https://avatars.githubusercontent.com/u/253064511?v=4&size=80" width="80px" height="80px" alt="sunlit-deng"/><br /><sub><b>sunlit-deng</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/4582707c54ebd0dd11bcbbe9d5a8672a76da0f0f" title="Code">💻</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/tangluxin"><img src="https://avatars.githubusercontent.com/u/19270720?v=4&size=80" width="80px" height="80px" alt="tangluxin"/><br /><sub><b>tangluxin</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/7682e7bb47fc17b7fc011d91d6c1793bcccc5716" title="Code">💻</a></td>
    </tr>
  </tbody>
</table>

<!-- markdownlint-restore -->
<!-- prettier-ignore-end -->

<!-- ALL-CONTRIBUTORS-LIST:END -->

## 开源与商业授权

**KeeCo 核心及自研插件的原创代码采用 AGPL-3.0-only，允许在遵守协议义务的前提下商业使用。** 文件或组件另有许可声明的，以其声明为准。如需闭源分发受 AGPL 约束的作品，或无法履行适用的源码提供义务，请洽谈独立商业授权。

**独立第三方插件由开发者自行声明许可，著作权归相应权利人。** KeeCo 的开源许可或商业协议不代替插件自身条款；集成时仍需遵守引用代码及组合作品的适用许可。

完整条款见 [LICENSE](LICENSE)，插件边界、商业授权和贡献者权利见[授权说明](LICENSING.md#中文说明)。

## 致谢

感谢为 KeeCo 提供实现基础、设计参考与开发支持的项目，以及相关作者、维护者与社区。

| 项目                                                                | 在 KeeCo 中的作用                                          | 来源与集成说明                                                                                                                            |
| ------------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| [OmniRoute](https://github.com/cheaper-inference/OmniRoute)         | 模型协议转换，其编解码实现经适配后用于 KeeCo 模型适配器。  | [源码集成说明](packages/model-adapters/upstream/README.md)                                                                                |
| [Cordis](https://github.com/cordiverse/cordis)                      | 插件组合、服务注入与生命周期管理。                         | [插件开发指南](docs/runtime/CORDIS-PLUGIN-AUTHORING.md)                                                                                   |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | 为 KeeCo 的插件化智能体运行时提供上游基础。                | [运行时来源与声明](docs/runtime/THIRD-PARTY-NOTICES.md)                                                                                   |
| [ZCode](https://github.com/zai-org/ZCode)                           | 工具结果展示的适配来源，以及工具摘要、权限复核的设计参考。 | [界面来源说明](src/client/app/session/tool-presentation/provenance.md) · [权限设计](docs/integration/builtin-permission-plugin-design.md) |
| [LinkeeMem](https://gitee.com/tlaic/link-to-memory)                 | 长期记忆的存储、召回与遗忘。                               | [内嵌记忆集成说明](vendor/linkeemem/README.md)                                                                                            |

KeeCo 的开发与文档工作也使用 [Codex](https://openai.com/codex/) 和 [Claude Code](https://code.claude.com/docs/en/overview) 提供辅助支持，在此致谢。相关改动的审阅、验证与接受由提交者和维护者负责。

第三方代码保留各自的许可证与著作权声明，详见[运行时第三方声明](docs/runtime/THIRD-PARTY-NOTICES.md)及各组件的许可证文件。

## 关于我们

**[通明湖中心](https://tlaic.ac.cn/)**（北京通明湖信息技术应用创新中心）是一家非营利性研究机构，围绕智能体框架共性基础设施开展研究，推动开源开放的操作系统生态。

**[灵玑 OS](https://linkee.tlaic.ac.cn/)** 是通明湖中心组织研发的开源智能体操作系统框架，探索面向人、机、物协作的基础设施与软件形态。KeeCo 参与灵玑生态建设，围绕个人智能体、能力组合、协作与群体智能开展应用研究和工程实践，促进生态内能力与应用的连接。

项目面向研究者、开发者、设计人员与使用者开放协作，欢迎参与研究验证、插件开发与实践交流。项目讨论与贡献通过 [GitHub](https://github.com/TongmingLAIC/KeeCo) 开展；机构与生态信息见[通明湖中心](https://tlaic.ac.cn/)及[灵玑 OS 生态入口](https://linkee.tlaic.ac.cn/)。
