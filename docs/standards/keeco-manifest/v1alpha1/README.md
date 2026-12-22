# KeeCo 资源清单标准 v1alpha1

[标准契约与格式总览](../../README.md) 介绍各层契约、最小组合包和校验流程；本页定义资源清单的规范要求。

**规范标识** `keeco.dev/v1alpha1` · **文件名** `keeco.yaml` · **状态** KeeCo 项目级作者格式，Alpha。本地目录导入和标准插件导入 API 共用解析与装配组件。安装器接受五类资源的组合发行包，也支持 Bundle 1.1 和 Agent Plugins 安装目标。[逐文档 JSON Schema](../../../../packages/imports/src/local-preview/manifest/resource.schema.json) · [现行安装器](../../../../packages/plugin-platform/src/standard-service.ts)

按类型和字段查写法，或复制一份包含七个资源的飞书插件清单，见[作者手册与完整组装示例](authoring.md)。

飞书正式发行包在 `spec.connections.feishu` 声明登录方式、认证端点和授权范围，在 `spec.operations` 声明各操作所需的身份和权限。构建器将其编译为宿主安装的 Bundle 1.1 契约。[飞书正式包清单](../../../../packages/plugins/src/modules/feishu/keeco.yaml)

插件可用 `spec.platforms` 分别声明 `ios`、`android`、`windows`、`macos`、`linux`、`web`，例如 `platforms: [ios, android]`。相同实现可以同时声明多个平台，无需拆成多个插件。构建器把声明写入发行契约；受信宿主按实际系统筛选，再检查原生能力和授权。`plugin.package.json` 的 `desktop`、`mobile`、`web` 只选择运行时入口，不能替代系统支持声明。省略 `spec.platforms` 的插件只在桌面和 Web 宿主可用，移动端须显式声明 `ios` 或 `android`；`scripts/check-plugin-platforms.mjs` 检查随包插件的运行时入口和各宿主的加载名单与该声明一致。

移动宿主只加载明确支持当前系统的 Bundle；未声明移动平台的插件不注册、不激活，也不列入可用目录。旧移动宿主未提供系统身份时，只允许同时声明 iOS 和 Android 的公共部分。旧桌面和 Web 包可保留原运行时声明；新增系统限制后按清单执行。系统支持不代表系统版本、设备硬件或权限已经满足，例如 Android 的照片保存仍需检查原生设施提供的操作。

内置原生 Bundle 构建时必须随包发布根目录的 `keeco.yaml`。插件用 `spec.permissions` 声明各宿主的权限面板条目，用操作内的 `permissions` 指定调用所需的资源权限。发布目录可供标准安装器直接重新导入。[办公插件清单](../../../../packages/plugins/src/modules/office/keeco.yaml)

创作插件用 `spec.contains.skills` 关联随包的 `Skill` 文档。具有普通 npm `package.json` 的 Agent Plugins 包可以同时发布 `plugin.json`，根清单的发行版本、包名和已声明的技能与 MCP 进入内容安装目标。应用预装的 Cordis 执行代码仍由对应宿主管理。[智能体创建插件清单](../../../../packages/plugins/src/modules/authoring/agent-creator/keeco.yaml)

## 为什么采用 KeeCo 清单

| 作者或使用者要解决的问题                                                | KeeCo 的约定                                                                                                     | 飞书与 LinkeeMem 如何体现                                                                                                                                              |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 一个产品同时交付智能体、技能、MCP、子插件和工作流，用户在哪里管理它们？ | 五类资源使用同一套类型与名称。插件通过 `contains` 声明归属，通过 `uses` 描述实际使用关系。两种关系都可静态读取。 | 飞书会议纪要拥有“提取行动项”技能。其他智能体可以使用该技能，管理和升级仍归原插件。                                                                                     |
| 两个来源的成员同名，助手到底调用哪一个？                                | 引用按类型解析，依赖另一个发行包时再加来源与版本范围。宿主将引用绑定到选中的安装与具体修订。                     | `skills.linkeemem` 和 `mcps.linkeemem` 可引用同一发行包里的使用说明和服务。飞书助手不必复制对方的技能或连接配置。                                                      |
| 启用插件前，用户怎样看懂日历访问会发生什么？                            | 市场可离线读取公开操作、所需身份、权限、目标和副作用。运行时按当前主体、安装和资源核验授权。                     | 用户可以分别看见读取和修改日程。助手引用日历 MCP 后，仍只能在实际授权的日历和操作范围内调用。                                                                          |
| 作者已经有标准技能包或运行正常的 Cordis 装配，要改写多少？              | KeeCo 引用包内原文件和已有发行物。运行模块使用既有装配语义。                                                     | LinkeeMem 用 `keeco.yaml` 声明插件，成员正文沿用 `SKILL.md` 和 `mcp.json`，安装用的 `plugin.json` 由清单生成。飞书的 `keeco-feishu` 条目仍能生成原生 Cordis `insert`。 |

Agent Plugins 的可移植单元是 Skill 和 MCP，适合独立分发。Cordis patch 直接表达模块插入、覆盖和先后次序。KeeCo 在两者之上定义产品成员、跨包使用与授权契约。作者只交付一个简单技能时可以继续使用原格式。复杂原生补丁或 JSON Schema 可保留在包内的标准文件中，避免为同一事实维护两份声明。[Agent Plugins 标准](https://agent-plugins.org/) · [DSH 原生装配示例](https://github.com/deepseek-ai/deepseek-harness/blob/2e39e70496aa02986ca6a820c5d497e816b69d7e/packages/bundle/sdk-app/cordis.patch.yml) · [LinkeeMem 资源清单](../../../../packages/plugins/src/modules/memory/keeco.yaml)

## 文件与版本

包根目录的 `keeco.yaml` 是 YAML 1.2 多文档文件。每份文档定义一个资源，用 `---` 分隔。本格式采用 Kubernetes 的对象结构与按类型解析名称的约定。资源、操作和依赖使用具名映射，每个键都是唯一字符串。Cordis 的 `insert` 和多行补丁按原生列表顺序应用。成员、使用引用、必填属性、scope 及公开操作引用可写名称列表。可选字段无内容时直接省略。解析后的内容必须是有限的 JSON 兼容值。映射的书写顺序没有业务含义。有序名称列表按列表顺序处理。[Kubernetes 对象约定](https://kubernetes.io/docs/concepts/overview/working-with-objects/) · [对象命名](https://kubernetes.io/docs/concepts/overview/working-with-objects/names/) · [完整飞书样本](../../../integration/examples/feishu/keeco.yaml)

## 资源文档

| 字段                                      | 约定                                                                                                                             |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `apiVersion`                              | 必填。本版本使用 `keeco.dev/v1alpha1`，表示资源所属的 API 组和结构版本。                                                         |
| `kind`                                    | 必填。区分大小写，取 `Plugin`、`Agent`、`Skill`、`Mcp`、`Workflow` 或 `Model`。                                                  |
| `metadata.name`                           | 必填。使用 DNS 子域名格式。同一发行包、API 组和命名空间内，相同类型的资源名唯一，版本不参与区分。                                |
| `metadata.version`                        | 根资源可填写整包的 SemVer 发行版本，如 `1.2.0`。其余文档共享这个版本。`Model` 必填。                                             |
| `metadata.namespace`                      | 可选。取 1–63 个小写英文字母、数字或短横线，首尾为字母或数字。每份文档独立声明，省略时取 `default`。                             |
| `metadata.title`、`metadata.description`  | 可选。默认展示名和简介。国际化文案使用相同的字段名。                                                                             |
| `metadata.developer`、`metadata.source`   | 可选。插件和技能的开发者与来源。国际化文案使用相同的字段名。                                                                     |
| `metadata.references`                     | 可选。来源与参考资料的有序列表，每项为 HTTP(S) 网址或含 `url`、可选 `label` 的对象。「关于」按声明顺序展示链接。                 |
| `metadata.icon`                           | 可选。资源自己的图标。支持包内图片路径、HTTP(S) 图片地址、内联 SVG 和 Base64 图片数据 URL。                                      |
| `metadata.documentation`                  | 可选。按路径引用包内 Markdown 或 JSON 文件的有序列表，在详情页呈现正文。每项含 `path` 和可选 `title`；英文正文读取 `en/<path>`。 |
| `metadata.purpose`、`metadata.section`    | 可选。分别指定资源用途和目录分区，取值见[作者指南](authoring.md#每个资源的-metadata)。                                           |
| `metadata.i18n`、`metadata.tags`          | 各资源可分别填写翻译。标签按语言键列出字符串，数量和顺序由该资源在该语言下单独决定。                                             |
| `metadata.annotations`、`metadata.labels` | 可选字符串映射。旧清单的 `keeco.dev/purpose` 和 `keeco.dev/section` 标签仍可使用，直接字段优先。                                 |
| `spec`                                    | 描述作者交付的内容及所依赖的资源。Plugin 无配置时可省略；文件型资源必须填写 `spec.path`。                                        |

作者提交声明时只填写上表的顶层字段。安装作用域由宿主依据本次安装确定，实体 UID 和观测状态由宿主管理。所有实现文件路径都相对于包根目录，解析后必须仍位于该发行物内。宿主先收集整份清单再解析引用，文档可以按阅读顺序排列。

| 类型     | 特有的 `spec` 字段                                                                                                                                      |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plugin   | `contains` 声明成员归属，`patches` 声明 Cordis 装配。账号身份、公开操作和权限契约按下文的具名映射发布。                                                 |
| Agent    | 可用 `path` 选择智能体图，用 `operations` 声明原生能力，或用 `contains`、`uses` 和 `dependencies` 组合其他资源。                                        |
| Workflow | `path` 指向工作流图定义文件。工作流的执行顺序由图定义给出。                                                                                             |
| Skill    | `path` 指向 `SKILL.md`。宿主负责发布的随包技能可用 `hostEntry` 指定所属 Cordis 入口。独立技能和普通随包技能由标准技能组件接管。`graph` 为后续版本预留。 |
| Mcp      | `path` 指向包内的 `mcp.json`，按 `metadata.name` 选取其 `mcpServers` 映射中的服务。                                                                     |
| Model    | `credentials` 和 `endpoints` 声明连接选项。`services` 按模态声明路由、上游协议、操作版本和模型发现方式。                                                |

例如，将以下文件与 `SKILL.md` 放在同一目录，就完整描述了一个独立发布的技能。随包发布时使用同一份资源定义，所属 Plugin 在 `contains.skills` 中引用它。

```yaml
apiVersion: keeco.dev/v1alpha1
kind: Skill
metadata:
  name: agenda-brief
spec:
  path: SKILL.md
```

## 模型服务

每份 `Model` 清单描述一个服务。`endpoints` 引用 `credentials` 中的具名选项，实际密钥由用户在宿主连接中提供。`credentials.kind` 缺省为 `api-key`，也可声明 `oauth2-access-token` 或 `access-key-pair`。`purpose` 缺省为 `inference`，管理用途填写 `administration`。当前推理连接接受 API Key，实际 HTTP 认证头由上游协议定义。

内置模型服务随宿主构建注册。构建器校验固定 HTTPS 端点、同源 `aliases`、网关实现的协议和操作版本。运行时用规范化的源地址及完整路径匹配端点和显式别名。自定义连接继续使用用户配置的协议。启用 `setup` 的语言路由进入供应商列表，`setup.order` 决定顺序，`suggestedModel` 提供首次配置时的候选。 [内置清单](../../../../packages/plugins/src/modules/model-services/)

「能力 → 模型服务」按服务展示登记的接入方式与能力，可直接添加连接和管理模型。「设置 → 模型」可管理这些连接、查看用量和选择默认模型。两处共用连接向导及模型资产。浏览器授权及密钥保存由宿主处理。 [模型服务目录](../../../../src/client/app/model-services/ModelServiceCatalogPage.tsx)

各 `services.<modality>.routes` 声明端点、上游协议和操作版本。`discovery.mode` 使用 `list` 查询目录，或使用 `manual` 录入上游模型 ID。列表端点须同源且声明适用的凭据选项。目录协议包括单页的 `openai.models`、`ark.language-models`、使用 `after_id` 的 `anthropic.models` 和使用 `pageToken` 的 `gemini.models`。`ark.language-models` 从方舟目录发现 LLM 和 VLM。智谱 Coding Plan 的推理和目录各有登记端点。 [智谱清单](../../../../packages/plugins/src/modules/model-services/zhipu/keeco.yaml)

在 `services.language.routes.<路由>` 下用 `parameterProfiles` 声明会话输入框控件。每个上游模型 ID 在同一路由内只能精确匹配一次。宿主渲染 `select`、`toggle` 和 `integer`，按 `bindings` 写入该协议允许的请求体字段。`values` 可将选项值映射为接口值。以下示例适用于 `openai.chat`。

```yaml
parameterProfiles:
  - models: [atlas-chat]
    profile:
      revision: '1'
      controls:
        - id: reasoning.effort
          label: 推理强度
          widget: select
          options:
            - { value: medium, label: 标准 }
            - { value: high, label: 高 }
          bindings: [{ target: body, path: reasoning_effort }]
```

在同一端点通过 `openai.models` 列出模型的 `openai.chat` 路由可开启 `discoverEffort: true`。宿主优先使用模型手动配置的参数，其次采用目录中该模型的 `effort.supported_levels` 和 `effort.default_level`，最后使用清单中的推理档位。

要单独配置某个模型，在桌面或 Web 的「设置 → 模型」中编辑个人模型，把上例的 `profile` 对象转成 JSON 填入「会话参数（JSON）」。该配置保存在 `protocolCapabilities[协议].parameterProfile`，仅覆盖当前协议。留空可恢复继承，填入 `{"revision":"1","controls":[]}` 可关闭该协议的控件。

`modelQueries` 和 `usageQueries` 分别声明服务的模型目录与用量接口。每项填写 `endpoint`、`credential`、`protocol` 和精确的 `version`。协议注册表定义固定端点、方法、认证、范围和分页。方舟基础模型目录用普通 API Key 查询可见版本，推理接入点查询声明了独立 IAM 凭据和签名。OpenRouter 的 `current-key` 返回当前 Key 的累计及按 UTC 周期报告的积分用量。OpenAI 与 Anthropic 的组织报告声明了管理密钥和各自的时间格式。 [方舟 Models API](https://console.volcengine.com/ark/region%3Acn-beijing/docs/models-api) · [方舟鉴权](https://console.volcengine.com/ark/region%3Acn-beijing/docs/base-url-and-authentication) · [OpenRouter Key API](https://openrouter.ai/docs/api/reference/limits) · [OpenAI Usage API](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/completions) · [Anthropic Usage API](https://platform.claude.com/docs/en/manage-claude/usage-cost-api)

`metadata.icon` 可填包内图片路径、内联 SVG 或 base64 图片，安装或构建时转为内联图片，不接受外部 URL。`metadata.i18n.<语言>.title`、`endpoints.<id>.i18n.<语言>.title` 和 `credentials.<id>.i18n.<语言>.label` 提供其他界面语言的服务名、接入方式名和凭据名。`presentation.mark` 引用宿主图标库，`presentation.featured` 让服务排在连接向导前列。

`endpoints.<id>.connection` 声明连接向导的内容，由宿主的表单渲染，包内不含界面代码。`credentialUrl` 和 `documentationUrl` 是获取密钥和查看模型的 HTTPS 页面，链接旁显示其主机名。`credentialHelp`、`modelIdHelp` 和 `modelIdPlaceholder` 是密钥和模型 ID 字段的说明与占位文字，`i18n.<语言>` 提供这三项的其他语言版本。密钥字段以接入方式唯一的凭据命名，有多个可用凭据时逐一列出。登录授权和专用模型目录这类控件只有宿主内置的服务才能提供。 [连接表单](../../../../src/client/app/onboarding/ModelConnectionForm.tsx)

路由的 `wire` 可调整语言协议的细节。`outputTokens` 指定输出上限字段，`chatReasoningModels`、`contentBlockToolHistoryModels`、`retryParameterRefusalModels` 列出需要相应处理的模型，`modelPrefix` 是服务端加在模型 ID 前的前缀。除 `retryParameterRefusalModels` 外只用于 `openai.chat` 路由。 [编译器](../../../../packages/model-adapters/src/model-services/compile.ts) · [兼容选项](../../../../packages/model-adapters/src/providers/compatibility.ts)

第三方 `Model` 包只能安装到组织。启用前须审核端点、凭据用途、适配器代码和连接向导会打开的网站，审批与包摘要绑定。地址、凭据、路由、查询或适配器代码变化后需要重新保存连接。只改服务名称、说明、图标或版本号不影响请求摘要。组织管理员在「模型服务」统一启用或停用内置服务和已安装的插件。停用后，服务地址上的连接都不能使用，也不能另存为自定义连接。 [管理页](../../../../packages/plugins/src/modules/tenant-console/client/pages/tenant/ModelServicesPage.tsx)

在已保存的连接中打开「管理查询」，或以个人连接的 `/api/self/v1/maas/providers`、平台连接的 `/api/v1/model-providers` 为前缀调用以下接口。平台连接要求管理权限。 [查询协议](../../../../packages/contracts/src/model-service-interfaces.ts)

- `GET /interfaces?id=<连接 ID>` 返回路由、凭据用途和可用状态。`configured` 使用已保存的推理凭据，`credential-required` 需要另行提交管理凭据。`connection-required` 需要有效的对应连接，`host-unavailable` 表示当前宿主无法执行。
- `GET /models?id=<连接 ID>&query=base-models` 查询方舟基础模型，`GET /usage?id=<连接 ID>&query=current-key` 查询 OpenRouter Key 用量。
- `POST /usage?id=<连接 ID>&query=organization-language` 查询 OpenAI 或 Anthropic 组织用量。提交 `{"adminKey":"<管理密钥>","from":"2026-01-01T00:00:00Z","to":"2026-01-02T00:00:00Z"}`。时间使用 UTC，含起点、不含终点，跨度最多 31 天。`data.buckets` 按日返回输入、输出、缓存读写 Token 和请求数。输入包含缓存用量，未提供的请求数为 `null`。
- `POST /models?id=<连接 ID>&query=inference-endpoints` 查询[方舟推理接入点](https://docs.volcengine.com/docs/ark/list-endpoints-api?lang=zh)。提交 `{"accessKeyId":"<AK>","secretAccessKey":"<SK>","projectName":"<可选项目名>"}`。宿主签名、分页并返回 `data.endpoints`。
- `requestUsage` 的 `automatic` 表示网关会对符合条件的 SophNet 平台请求按请求 ID 核对供应商用量。个人调用记录可从 `GET /api/self/v1/usage/history` 读取。

管理凭据只在本次 POST 的 JSON 请求体中提交。宿主仅向查询协议指定的官方地址发起请求，逐页校验授权，不保存管理凭据，也不将其交给适配器。自定义查询 ID 以 `/interfaces` 返回的值为准。

网关按当前模型授权解析连接和协议路由，发送请求并记录用量。模型能力接口返回对应的服务、版本和操作声明，供模型管理和调用方查询。方舟的 `ark.video` 仅可绑定清单登记的端点，任务由宿主恢复和交付。 [火山方舟清单](../../../../packages/plugins/src/modules/model-services/volcengine-ark/keeco.yaml)

在桌面端的「模型服务」选择北京区的火山方舟通用 API 或个人 Coding Plan，可粘贴各自的 API Key。宿主能找到官方 `arkcli` 时，也可用「在浏览器登录方舟」，授权后选择配置并导入。KeeCo 将选中配置的 Key 保存为当前账号的连接凭据。通用连接的媒体和向量目录可将模型添加到已有连接。 [ArkCLI 身份与配置](https://console.volcengine.com/ark/region%3Acn-beijing/docs/auth-and-configuration)

Seedance 通过 `video.generations` 提交 720p、4–15 秒的生成任务。`model.media` 用 `firstFrame` 和 `lastFrame` 文件角色传入已授权的附件，`returnLastFrame` 同时请求尾帧产物。网关按查询回执中的输出 Token 结算，视频和尾帧分别生成宿主产物。 [创建视频任务](https://console.volcengine.com/ark/region%3Acn-beijing/docs/create-video-generation-task-api) · [查询视频任务](https://console.volcengine.com/ark/region%3Acn-beijing/docs/get-video-generation-task-api)

Seed-Audio 通过 `model.media` 的 `ark.audio.generations` 同步调用。音频与图片可使用已授权的附件，视频引用使用方舟接受的 URL。音轨和按需返回的字幕、配音视频进入会话附件，网关按 `usage.duration_ms` 记录音频秒数。方舟多模态向量使用 `model.embed` 的单项结构化输入，将文本、图像和视频合并为一个稠密向量。 [音频生成 API](https://console.volcengine.com/ark/region%3Acn-beijing/docs/generate-audio-api) · [多模态向量 API](https://console.volcengine.com/ark/region%3Acn-beijing/docs/multimodal-vectorization-api)

### 随包提供适配器

[Atlas 示例](../../../../examples/model-provider/) 可从目录导入。使用时把 `.example` 地址替换为自己的 HTTPS 服务，将 [keeco.yaml](../../../../examples/model-provider/keeco.yaml) 和 [adapter.js](../../../../examples/model-provider/adapter.js) 一起打包。组织审核启用后，添加连接并登记上游模型 ID。示例在同一个端点上为对话和主题分类各注册一条路由。每个端点上的 `protocol` 必须唯一。

路由的 `protocol` 选择 KeeCo 接口，`adapter.protocol` 标识供应商协议。宿主将 `adapter.path` 追加到连接的 `baseUrl`，HTTP 创建请求默认以 POST 发送 JSON。路径必须以 `/` 开头，不得含查询参数、转义序列或 `..`。`authentication` 默认用 `bearer`，也可选 `x-api-key`、`api-key` 或 `x-goog-api-key`。宿主保管密钥并设置请求头。兼容 Anthropic Messages 且只收 Bearer 的服务可在原生路由设置 `wire.authentication: bearer`。适配器需要的固定版本和异步请求头由 `headers` 声明，取值受[清单模式](../../../../packages/imports/src/local-preview/manifest/resource.schema.json)约束。HTTP 请求路径允许一个 `{model}` 路径段和末尾的 `:动作名`，例如 `/models/{model}:countTokens`。宿主只代入绑定的模型 ID。

`adapter.module` 指向包内一个不超过 64 KiB 的 UTF-8 JavaScript 文件。支持适配器的 Node 宿主在隔离环境中按阶段调用同步函数，单次传入和返回的 JSON 各不超过 16 MiB，含 Base64 和上下文字段。脚本无法读取密钥、访问网络或文件。各阶段不共享变量。

- `request({model, operation, body, stream})` 返回发给供应商的对象。扩展操作的 `body` 是调用方的 `input`。供应商要求匿名终端编号时，设置 `clientId: anonymous`，`request` 会收到绑定连接和已验证账号的匿名 `clientId`。无账号凭证时仅按连接区分。
- 图片编辑、生成变体、语音转写和翻译的 FormData 由宿主转换为 `body` 对象。字符串保留原值，文件用 `{name, mediaType, data}` 表示，`data` 是 Base64 编码的内容，同名字段组成数组。向供应商传文件时，在 `adapter` 或单个 `operationSchemas` 条目设置 `requestEncoding: multipart`，让宿主将返回对象中的文件和标量还原为表单。数组生成同名字段。仅需 URL 编码的标量表单用 `requestEncoding: form`。
- `response({body, operation, status, attempt})` 处理成功的 JSON 响应，返回 `{body: 转换结果}`。有上游用量时可附带 `usage`，包含 `prompt_tokens`、`completion_tokens`。
- 语音合成 `openai.audio.speech` 的上游若直接返回音频，设置 `binary: audio`。宿主校验媒体类型并转发音频，通用二进制响应还须通过文件头检查。上游若返回 JSON，`response` 将其转换为 `{body: {mediaType: 'audio/mpeg', data: '...Base64...'}}`，宿主解码后返回二进制音频。
- 语言路由可同时设 `discovery: {mode: list, protocol: openai.models}` 和 `adapter.directoryPath: /catalog`。宿主使用相同端点和认证发送一次 GET，调用 `directory({body})` 将单页结果转为 `{data: [{id, context_length, max_output_tokens, capabilities: {image_input: true, tools: true}}]}`。每个模型仅需提供 `id`。
- 语言路由可设 `stream: sse`。每帧由 `event({data, event})` 读取字符串，返回 `{data: 对象}`、`{data: '[DONE]'}` 或 `{skip: true}`。仅返回 JSON 的上游可设 `stream: json`。
- 图像、语音或扩展路由可设 `poll: {path: /status, intervalMs: 1000, maxAttempts: 10}`。当 `response` 返回 `{pending: {id: body.id}}` 时，宿主等待指定间隔，用 `poll({pending, attempt})` 返回的对象请求状态，再调用 `response`，传入上次的 `pending`。默认以 POST 发送 JSON。设置 `method: GET` 后，`poll` 返回 `{id}`，宿主将它作为单个路径段追加到查询地址。另设 `query: task_id` 可改成查询参数 `?task_id={id}`。需要从成功结果获取临时文件链接时，声明 `poll.filePath`，让 `poll` 返回 `{file_id}` 以查询文件元数据。间隔为 500–30000 毫秒，最多轮询 1–60 次，仍受请求超时限制。

### 视频任务

[视频示例](../../../../examples/model-video-provider/) 在 `services.video` 中声明 `video.generations`、`model.video.generate: 1.0.0` 和手动登记。创建任务时，`request({model, operation: 'create', body})` 返回供应商的请求体。宿主将任务 ID 作为单个路径段追加到 `adapter.video.statusPath` 后用 GET 查状态。需要查询参数时设置 `statusQuery`，需要 POST 时设置 `statusMethod: POST` 和任务 ID 的 JSON 字段名 `statusField`。可选的 `cancelPath` 和 `contentPath` 分别用于 DELETE 取消和 GET 下载。`contentSuffix: content` 在 ID 后追加 `/content?index=0`。如果状态接口只返回文件 ID，可用 `filePath` 声明获取文件地址的路径，宿主以 `file_id` 查询。

`response({model, operation, taskId, status, body})` 处理 `create`、`status` 和带结果的 `cancel` 响应。返回 `{body: {id, status, progress, url, last_frame_url, usage}}`。必填的 `id` 仅允许字母、数字、下划线和连字符，`status` 接受 `queued`、`running`、`succeeded`、`completed`、`cancelled`、`failed`。用量可含 `video_seconds` 和 `completion_tokens`。成功后通过 `contentPath` 取回视频，或从原始响应中选择公网 HTTPS 视频和尾帧链接。宿主下载这些链接时不附带凭据。

在模型行打开「视频任务」，或向 `POST /api/self/v1/gateway/videos` 发送 `{"model":"<模型 ID>","prompt":"云层移动","seconds":4,"size":"1280x720"}`，同一次创建的重试复用 `Idempotency-Key` 请求头。在该路径后追加 `/{id}` 用 GET 查询，追加 `/{id}/cancel` 用 POST 取消，追加 `/{id}/content` 或 `/{id}/last-frame` 用 GET 取回产物。使用网关密钥时，请求地址为 `POST /api/llm/v1/videos`，`model` 填写 `{provider}/{model}`。会话工具 `model.media` 同样支持该协议。

### WebSocket

在「模型服务」里打开阿里云百炼（中国），选择「实时语音识别」对应的接入方式，填写 API Key，再手动登记模型 ID（如 `paraformer-realtime-v2`）。在语音输入设置中选择该模型。这个接入方式使用独立的实时端点，发送单声道 16 kHz PCM16 音频。 [百炼清单](../../../../packages/plugins/src/modules/model-services/alibaba-cn/keeco.yaml) · [协议转换](../../../../packages/plugins/src/modules/model-services/alibaba-cn/paraformer.js)

[双向流和语音示例](../../../../examples/model-realtime-provider/) 手动登记模型。通用双向流使用 `services.realtime`、`model.realtime` 和 `model.realtime.stream: 1.0.0`。实时语音使用 `services.audio`、`dashscope.asr.realtime` 和 `model.audio.transcribe.realtime: 1.0.0`，沿用 KeeCo 语音输入。宿主从 HTTPS 端点和固定路径生成 WSS 地址，并在握手时附带认证头。

用 `modelQuery: model` 在握手 URL 中传入已登记模型，`query` 仅接受清单中允许的固定参数。可在 `adapter.sockets` 中按名称声明其他固定路径和查询配置，打开时通过返回对象的 `socket` 选择。实时语音识别仅在服务商要求时使用 `queryCredential: apikey`，由宿主在发送握手时附加密钥。服务商可能会记录请求网址。实时语音识别可用 `inputSampleRate: 24000` 将 16 kHz PCM16 输入转换为 24 kHz。

`request` 与 `response` 接收 `{model, protocol, sessionId, body}`。`request` 可返回 `{type:'text',data:'BYE'}` 这样的纯文本控制帧。`request` 另有独立的 `eventId`，`response` 通过 `finishing` 判断宿主是否已请求结束。消息为 `{type:'json',data:对象}` 或 `{type:'binary',data:Base64字符串}`。宿主在建立和结束时分别向 `request` 传入 `{type:'open'}` 和 `{type:'finish'}`。函数可返回转换后的消息、`{type:'skip'}` 或结束信号 `{type:'close'}`。如需等待上游确认，在打开时的返回值上设置 `waitForReady: true`，再由 `response` 返回 `{type:'ready'}`。语音适配器将识别结果转换为带 `kind` 的 JSON 消息，示例包含部分文本、最终文本、音频用量与结束事件。

打开「实时连接」，或使用子协议 `keeco.model.realtime.v1` 连接 `/api/self/v1/gateway/realtime?model=<编码后的模型 ID>`。携带网关密钥的客户端使用 `/api/llm/v1/realtime?model=<编码后的 {provider}/{model}>` 和 Authorization 请求头。收到 `{"type":"ready"}` 后可收发 JSON 对象和二进制帧，每条消息最多 1 MiB。发送 `{"type":"finish"}` 请求结束并等待剩余结果。会话关闭时释放上游连接。

通用双向流按连接计量，语音识别按音频用量计量。适配器只能连接公网 WSS。启用内容防泄漏、应用防火墙、强制系统提示或禁止工具的环境中，通用双向流无法执行相应的内容检查，网关会拒绝连接。

### 调用扩展操作

在 `services.extension.routes` 中设置 `protocol: model.extension` 和 `adapter`。`operations` 可声明多个未被标准操作占用的 `model.*` 名称，各自指定精确的 SemVer 版本。`operationSchemas` 为每个操作提供 `description`、`input` 和 `output`。输入、输出均为对象。支持 `properties`、`required`、布尔型 `additionalProperties`、数组及其 `items`、字符串、数字、整数、布尔值和 null。可限制长度、项数和数值范围，字符串和数值可用 `enum`。不支持引用或正则表达式。 [校验规则](../../../../packages/contracts/src/model-operation-schema.ts)

同一端点可为各操作指定独立的固定路径，例如在 `operationSchemas` 的 `model.topic` 下设置 `path: /classify`。宿主按操作名选择路径，省略时使用 `adapter.path`。脚本和调用方均不能指定请求地址。

向 `POST /api/self/v1/gateway/operations` 发送 `{"model":"<已授权模型 ID>","describe":true}`，网关返回可调用的操作、版本和输入输出约束。按返回值调用，例如

```json
{
  "model": "<已授权模型 ID>",
  "operation": "model.topic",
  "version": "1.0.0",
  "input": { "text": "明天上午发布季度财报。" }
}
```

会话工具 `model.media` 使用同一个 `model`，指定 `protocol: model.extension`，把 `{"describe":true}` 或上例中除 `model` 外的字段放入 `parameters`。需要附件时，用工具的 `files` 指定已授权的文件。宿主将每份附件转换为 `{mediaType, data}`，其中 `data` 是 Base64 字符串，放入 `input` 中与 `field` 同名的字段。操作的输入约束须接受该对象，调用方须留空该字段。工具将操作的 JSON 结果放在 `result` 中。

## 成员归属、使用和外部依赖

`spec.contains` 和 `spec.uses` 都按类型分组，组名固定为 `plugins`、`agents`、`skills`、`mcps`、`workflows`。`contains` 的每组列出直接拥有的本包资源名。省略空组。

`uses` 的每组可写名称列表，例如 `skills: [agenda-brief, linkeemem]`。每个名称匹配本包中调用方命名空间内的同类型资源，或者根资源中同名的依赖别名。匹配依赖时，目标是提供方根资源所在命名空间内同类型、同名的成员。如果两个来源同时匹配，则必须用映射选定来源。列表中的重复项无效，列表顺序不表示调用顺序。

资源键写作 `Kind/namespace/name`，例如 `Agent/keeco/codex`。默认命名空间沿用 `Kind/name`，显式声明 `default` 与省略该字段指向同一资源。每份文档独立取值，父资源的命名空间不向子文档传递。命名空间限定资源名称，包来源、安装身份和操作权限由宿主分别核验。

映射形式用于显式选择。两种引用都可写 `{name, namespace}`，其中名称缺省时取映射键。`contains` 只指向本包资源，`uses` 可再填 `dependency` 指向选定的外部包。引用中显式填写的 `namespace` 优先。例如 `skills: {local: {name: brief}, shared: {dependency: memory, name: brief}}` 同时引用本包和外部包中的 `Skill/brief`。`local` 显式选择本包成员。`shared` 是调用方使用的别名。

Agent 和 Plugin 可以用 `contains` 声明直接成员，子 Agent 和子 Plugin 也可以继续拥有成员。整份清单的直接归属关系组成一棵树。独立资源可以单独发布。五类资源均可用 `uses` 引用包内资源或外部依赖。多个调用方可使用同一资源。宿主按当前安装、受托主体和实际资源核验调用权限。

根资源的 `spec.dependencies` 按别名声明直接依赖。依赖值可以是另一份 `keeco.yaml` 的地址，或带有 `manifest` 地址、包名、版本范围和可选发行摘要的映射。[路径格式和组合示例](authoring.md#通过清单地址组合能力)

按包名声明时，`package` 填提供方在 KeeCo 中的发行包标识，`version` 填精确发行版本或 SemVer 范围。成员在 `uses` 引用中填写 `dependency` 指向该别名。目标名默认取映射键。在同一类型分组中需要区分两个来源的同名资源时，可以用本地别名做键，并显式写 `name` 指向目标。例如下列 Agent 同时使用飞书自己的会前简报、日历服务以及来自 LinkeeMem 的共享记忆。

```yaml
apiVersion: keeco.dev/v1alpha1
kind: Plugin
metadata:
  name: feishu
spec:
  contains:
    agents:
      - calendar-assistant
    skills:
      - agenda-brief
    mcps:
      - feishu-calendar
  dependencies:
    linkeemem:
      package: linkeemem
      version: '~0.1.0'
---
apiVersion: keeco.dev/v1alpha1
kind: Agent
metadata:
  name: calendar-assistant
spec:
  path: agents/calendar-assistant.json
  uses:
    skills:
      - agenda-brief
      - linkeemem
    mcps:
      - feishu-calendar
      - linkeemem
```

以上节选中的本地 Skill 和 Mcp 在完整样本中各有一份平级文档。LinkeeMem 的现有发行物提供同名 Skill 与 MCP，宿主按分组选择。启用助手时，宿主绑定一个满足范围的提供方安装，记录安装 ID、精确版本、发行摘要和目标成员。多个安装均符合时由用户选择。包内重名冲突、未声明的别名与缺失的引用报告到具体字段。缺少兼容的外部安装时，依赖它的成员显示所缺的插件和版本。[提供方清单](../../../../packages/plugins/src/modules/memory/keeco.yaml) · [飞书完整资源定义](../../../integration/examples/feishu/keeco.yaml)

## 操作、顺序与 Cordis 兼容

可检索的身份、操作、权限和分组都用名称作键。需要规定顺序的映射给每一项写整数 `order`，同组内唯一，按升序处理。只有一项时可省略。字段定义决定哪些映射需要排序，普通集合直接按键匹配。

| 字段                               | 语义                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `identities`、`operations`         | 键分别是发布的身份 ID、操作 ID。操作的 `version` 必须是精确的 SemVer 版本，`entry` 指向 Cordis 装配条目。                                                                                                                                                                                                                                                                                             |
| `permissions`                      | 以权限 ID 作键，声明宿主权限面板中的资源类型、标题、说明、分组、副作用和可选的平台范围。多个条目通过 `order` 排序。                                                                                                                                                                                                                                                                                   |
| `publicActions`、`operationGroups` | 键分别是公开操作 ID、分组 ID。公开操作的键及各候选实现必须匹配本插件的操作，组内成员必须匹配公开操作。`publicActions`、组内 `operations` 和候选 `implementations` 可用名称列表并按书写顺序排列，使用映射时按 `order` 排序。公开操作和分组的本地化文案也放在各自的 `metadata.i18n`。                                                                                                                   |
| `operations.<操作>.permissions`    | 无额外资源权限时可以省略。每个已声明的权限要求都要满足。`identity` 必须匹配本插件声明的身份。`scopeAlternatives` 按名称列出可选组合，各组合内列出 scope 名。任选一个组合，满足其全部 scope。                                                                                                                                                                                                          |
| `permissions.<项>.target`          | 单一资源键用 `input` 指定输入指针。复合键用 `parts` 按名称声明各部分，每部分填写 `input` 和 `order`，按升序组成资源键。                                                                                                                                                                                                                                                                               |
| `operations.<操作>.input`          | 飞书样本用具名映射描述输入校验。`requiredFields` 列出必填属性名。`anyOfVariants` 的各键命名备选 Schema，至少满足一项。生成 JSON Schema 时分别还原为 `required` 与 `anyOf`，`dialect` 还原为 `$schema`。也可以用单独的 `input.$ref` 指向包内的标准 JSON Schema（可带 JSON Pointer 片段），由发行物校验器解析。选中的 Schema 须能独立解析其引用；嵌入其他字段且含引用的子 Schema 需有自己的绝对 `$id`。 |
| `patches.insert`                   | 原生 Cordis 条目列表。每项有 `id` 和 `name`。单次补丁直接写对象，多次补丁写有序列表。旧具名映射仍按各自的 `order` 装配。                                                                                                                                                                                                                                                                              |

飞书的 `spec.patches.insert` 加载 `@keeco/plugins/feishu`，飞书操作通过 `entry: keeco-feishu` 引用该条目。DSH SDK 的补丁展示了多次插入与覆盖同一基础配置的用法。[注册 RFC 第 7 节](../../../integration/open-plugin-registration-rfc.md#7-dsh-sdk-应用的装配格式) · [Cordis 装配实现](../../../../packages/cordis-plugin-include/src/portable/patch.ts)

已有 DSH 包可继续通过 `package.json` 的 `dsh.bundle.patch` 指定原生文件，保留原本的有序 patch、复杂配置和 Profile 组合方式。新增资源清单时可省略 `spec.patches`。每个目标发行物只选一个装配来源，内联与外部装配同时出现时报告冲突。发布独立 DSH 目标包时可直接使用原生补丁行。五类资源和跨包绑定属于 KeeCo，面向 DSH 的能力须有该宿主支持的实现和注册方式。

## 解析、装配和安装

| 入口                                            | 输入                                                                | 成功产物                                                                                                                                                                                                                                                       |
| ----------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parseManifest(source)`                         | 包根的 YAML 文本                                                    | 根资源、按资源键检索的资源表、直接所有者表。短引用在收齐文档后统一展开。                                                                                                                                                                                       |
| `assembleManifestPackage(files, options?)`      | 带相对路径的包内字节，可选 `directories` 和宿主提供的 `baseEntries` | 每个资源的归属、依赖边、已解析实现及保留全部语言的独立展示信息 `display`。原生 Plugin 和 Agent 得到操作契约，图形 Agent 和 Workflow 得到相应图定义，Skill 得到正文和 frontmatter，Mcp 得到选中的服务配置。整包得到有序 Cordis 补丁、应用后的条目以及清单摘要。 |
| `bindManifestDependencies(assembly, providers)` | 装配结果、宿主在当前权限范围内选定的安装，按依赖别名提供            | 每个消费者的本地及外部引用表。校验所需包名、SemVer 范围、安装 ID、修订摘要和每个被引用的成员。                                                                                                                                                                 |
| `importManifestPackage(files, directories?)`    | 原始发行包字节                                                      | 在可表达的宿主目标上生成 `{rootKind, supply}`，交给现有服务处理不可变修订、安装和授权。                                                                                                                                                                        |

装配按归属从根向下逐层处理，同一所有者的成员按资源键排序。每个 Plugin 内按 Cordis 补丁的列表顺序应用，旧具名补丁按 `order` 应用。操作只能绑定到本插件插入且最终存在的条目。装配失败会报告资源键、路径或缺失的补丁目标。此阶段只读包内数据，可以离线运行。[解析组件](../../../../packages/imports/src/local-preview/manifest/index.mjs) · [装配组件](../../../../packages/imports/src/local-preview/manifest-assembly.ts)

在“导入插件”中选择带 `keeco.yaml` 的目录即可预览、导入并安装。HTTP 客户端可通过 `POST /api/v1/standard-plugins/imports` 导入原文件，再通过 `POST /api/v1/standard-plugins/installations` 安装返回的 `packageId`。组合发行包保留整包文件、五类成员、子插件归属和使用关系。已有 Bundle 1.1 和 Agent Plugins 包继续使用对应的安装目标。[目标适配器](../../../../packages/imports/src/local-preview/manifest-target.ts)

安装时，宿主从可读取的安装里解析依赖，优先选同一作用域，其次选租户作用域。按 URL 引用的依赖须经对应来源的安装入口核验。任何依赖缺失、版本不匹配、成员缺失或选择不唯一时，安装返回对应引用，作者可以先安装依赖再重试。成功后，`GET /api/v1/standard-plugins/installations/:id` 返回当前修订和 `control.manifestBindings`。每个绑定保存整包修订、提供方安装及修订、各成员的 `uses`。升级增加新版本的绑定，旧版本的绑定仍可读取。

安装后的初始状态为停用。技能和 MCP 由宿主按其可执行契约及当前授权启用。组合包中的图、原生模块及带使用约束的成员需要对应的运行宿主接管；当前安装器保留这些定义和资产，运行状态由实际的组件接管结果决定。

仓库的 JSON 数据工具示例包含可直接选取的整个目录。它从 `spec.patches` 挂载包内模块，并通过 `json.format` 和 `json.keys` 发布工具。自动化测试还会通过真实 Cordis Loader 核对两项工具契约并执行 `json.keys`。[示例目录](../../../../examples/cordis/data-tools) · [装配与运行测试](../../../../tests/keeco-manifest-assembly.test.ts)

## 一致性与版本演进

文中的“必须”是接纳条件，“可以”是作者或宿主可选择的能力。文件内容、引用及权限的要求对内置和第三方发行物一致。作者可独立验证前两层。声明宿主兼容时还须验证发行物和运行时行为。

| 层次         | 必须接受或识别                                                           | 必须报告的情况                                                                                                       |
| ------------ | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| 文档结构     | 映射形式的五种资源、多个平级文档、可选的空分组                           | 未知 API 版本或类型、非字符串键、重复键、出现在不支持列表的字段中的序列、作者填写宿主状态、资源字段不符合 Schema     |
| 清单内引用   | 前向引用、不同命名空间或类型同名、多个调用方使用同一成员、单资源独立发布 | 同命名空间同类型重名、归属环或多个所有者、悬空的包内引用、未声明的依赖别名、无效版本范围、有序集合中的顺序缺失或重复 |
| 发行物与宿主 | 包内实现路径、操作与真实入口一致、跨包成员对应确切来源和版本             | 越界或缺失文件、找不到目标成员、依赖不满足、声明和实际注册不一致。安装或依赖绑定成功不产生调用授权                   |
| 调用与升级   | 按当前委托核验调用，按修订固定历史绑定，并保留可审计的来源               | 访问未选资源、已撤销的授权、升级后无相应授权的新增操作                                                               |

结构检查逐份文档使用本目录的 JSON Schema（Draft 2020-12）。包内引用和所有权树需在收齐文档后检查。以下命令在仓库根目录检查飞书样本的结构与清单内关系，不需要数据库或外部服务。飞书样本附两份图、两份 SKILL.md 及 MCP 配置，整个目录可做离线装配。Agent 整理传入的单次会议，Workflow 从日程中提取标题。MCP 使用保留的示例域名，连接真实飞书仍需部署服务并取得账号授权。

```sh
node scripts/protocols/check-keeco-manifest.mjs docs/integration/examples/feishu/keeco.yaml
node --test scripts/protocols/check-keeco-manifest.test.mjs
npx tsc -b packages/imports
node scripts/protocols/check-keeco-manifest.mjs --assemble docs/integration/examples/feishu
node scripts/protocols/check-keeco-manifest.mjs --assemble examples/cordis/data-tools
node scripts/protocols/check-keeco-manifest.mjs --assemble examples/model-provider
node scripts/protocols/check-keeco-manifest.mjs --assemble examples/model-video-provider
node scripts/protocols/check-keeco-manifest.mjs --assemble examples/model-realtime-provider
npx vitest run --project unit tests/keeco-manifest-assembly.test.ts
```

`apiVersion` 规定清单的语义，整包发行版本优先采用根资源的 `metadata.version`，旧包沿用已有发行元数据。不可变修订以整包文件和目录的摘要区分。依赖版本范围写入 `spec.dependencies`。新增可选能力应给出缺省行为、有效和无效示例。改变已有字段含义、命名作用域、依赖解析或授权效果时，应发布新的 API 版本及迁移规则。对尚未支持的规范版本或权限语义，宿主必须在启用前给出可定位的诊断。已安装修订和历史引用按原发行摘要解释。

### 生成可安装的目标包

在仓库根目录运行 `npm run build:server` 后，用 `npm run plugin:convert --` 转换一个完整发行目录。最后一个参数是待创建的目录。每次转换都会验证源包并写出目标宿主需要的文件。

| 来源和目标                 | 转换命令                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------ |
| KeeCo → DSH                | `npm run plugin:convert -- --to dsh --name @example/feishu-dsh dist/plugins/feishu ./feishu-dsh` |
| DSH → KeeCo Bundle         | `npm run plugin:convert -- --to keeco --name @example/keeco-tools ./dsh-tools ./keeco-tools`     |
| KeeCo → Agent Plugins      | `npm run plugin:convert -- --to agent-plugins "$linkeemem_source" ./linkeemem-release`           |
| Agent Plugins → KeeCo 清单 | `npm run plugin:convert -- --to keeco ./linkeemem-release ./linkeemem-source`                    |

转换 LinkeeMem 前，在同一个终端准备只含发行文件的目录，避免把 `memory` 中的宿主实现一同发布。

```sh
linkeemem_source=$(mktemp -d)
linkeemem_module=packages/plugins/src/modules/memory
cp "$linkeemem_module/keeco.yaml" "$linkeemem_module/mcp.json" "$linkeemem_module/icon.svg" \
  "$linkeemem_source/"
cp -R "$linkeemem_module/skills" "$linkeemem_source/"
```

**DSH 安装 KeeCo 插件。** 在生成的 DSH 目录运行 `npm pack --ignore-scripts`，将生成的 tarball 交给 `dsh plugin add <tgz 路径>`，也可按 DSH format 1 市场发布流程提供该 npm 包。目标包拥有独立的 npm 名称，默认沿用源版本，可以用 `--version` 覆盖。已验证的宿主版本为 DSH 0.2.2-rc.3。

**KeeCo 安装 DSH 市场插件。** 在「DSH 插件市场」输入市场索引地址，选择版本并安装。安装器读取选中版本的归档，从静态 `tools.register` 对象或导入的 `defineTool` 提取名称、输入输出及副作用，生成 Bundle 1.1 声明，保留 Cordis 装配。安装、代码审批、启用、调用授权和撤销沿用 KeeCo 原生流程。多个装配入口的工具需要能够确定所属条目。动态工具工厂、专有宿主服务或需要移植的客户端模块会返回具体文件和原因。

**作者提供 DSH 实现。** 单一入口的独立工具可以直接转换。KeeCo 的 `tools.bind` 可以依据无宿主权限依赖的工具声明生成 DSH 注册。需要专用实现时，在根 Plugin 下选择一个随包发布的目录。该目录含独立、可运行的 Cordis Bundle、自己的 `package.json`、JS 和 patch，按相同的工具契约构建。目录必须列入发行文件。构建器将来源摘要绑定到整个 KeeCo 发行包。飞书正式包的 DSH 目录实现了日历列表和日程读取，设备凭据和连接 ID 由 DSH 管理员配置。原生包中的 33 项飞书授权范围仍由 KeeCo 管理。[飞书 DSH 配置](../../../../packages/plugins/src/modules/feishu/dsh/README.md)

```yaml
spec:
  targets:
    dsh:
      path: dsh
```

**Agent Plugins 往返。** 反向转换把 Skill 和 MCP 写为平级资源，用 `spec.contains` 记录归属，使用 `metadata.i18n` 和 `metadata.tags` 表达成员各自的展示信息。显式声明的命名空间写入 `plugin.json` 的 `extensions["cn.ac.tlaic.keeco"].namespaces`，键为 `root`、`skill:<发行名称>` 或 `mcp:<发行名称>`。同类型成员的发行名称须符合目标格式的唯一性要求。原始出版字段和扩展保存在根 Plugin 的 `spec.agentPlugins` 中。外部名称超出资源 ID 语法时，`spec.sourceName` 保留原名。再次发行时重建 `plugin.json`，保留成员文件、MCP 配置和空目录。JSON 字段顺序与排版可以变化。已有的 `keeco.yaml`、成员缺失和清单冲突会给出诊断。
