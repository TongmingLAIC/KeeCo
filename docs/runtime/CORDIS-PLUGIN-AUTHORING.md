# KeeCo 原生 Cordis 插件接入

应用可以通过插件贡献多种业务能力。宿主负责连接、鉴权、凭据、生命周期及资源授权；参见[应用与宿主标准能力](APPLICATION-HOST-CAPABILITIES.md)。

## 插件的统一定义

在插件市场，一个 KeeCo 插件是按包名和版本发布、由宿主安装的 Bundle。一个 Bundle 可以包含多个 Cordis 模块。作者交付三部分，内置插件和第三方插件遵循相同的定义。

| 部分     | 写在哪里                                  | 作者定义什么                                                                                           |
| -------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 发行身份 | `package.json`                            | `name`、`version` 标识发行包。`keeco.runtime.bundle.patch` 指向发行包内一个 patch 路径或一组有序路径。 |
| 能力声明 | `keeco.yaml` 的元数据与 `spec.operations` | 产品名称、简介、用途和操作列表。每个操作声明所需权限。纯计算操作写 `permissions: []`。                 |
| 实现入口 | `keeco.yaml` 的 `spec.patches` 和对应模块 | Cordis 按 `insert` 条目加载模块。操作通过 `entry` 关联所属条目，宿主在启用及调用时核对实际绑定。       |

构建器将 `keeco.yaml` 的声明生成 Bundle patch。直接发行原生 Cordis Bundle 的第三方插件也可使用下文的 patch 格式。

外部账号、应用身份、权限目录和资源选择按功能需要接入。作者声明「更新日程需要个人身份和写权限」，宿主记录「哪位用户授权了哪次安装操作哪些资源」。详情页由 KeeCo 排版，将当前插件的连接和授权事项逐行平铺，在功能说明之前展示各自的状态和操作。以飞书为例，个人账号和应用身份用于认证，日历来源用于选择同步范围，修改日程还要核验相应的操作授权。当前飞书的身份行和日历来源选择器由客户端接入。[飞书清单](../../packages/plugins/src/modules/feishu/keeco.yaml) · [详情页接入](../../src/client/app/pages/PluginLibraryRecord.tsx)

## 内置插件的发行包

业务插件通过同一个 npm 包 `@keeco/plugins` 导出。飞书的 `keeco.yaml` 声明连接、授权范围、操作和 Cordis 模块入口。`plugin.package.json` 提供发行身份、模块导出和宿主平台，并将 `keeco.runtime.bundle.patch` 指向构建产物 `keeco.v1alpha1.generated.patch.json`。发行清单中的 `name: '@keeco/plugins'` 和 `keeco.runtime.bundle.entry: './feishu'` 组成安装使用的标识 `@keeco/plugins/feishu`，也是 `spec.patches.insert` 中的模块名。构建器从 `keeco.yaml` 生成带 Bundle 1.1 契约的 patch，并将入口实现编成包内 ESM 模块。

在仓库根目录运行 `npm run bundles:build`。产出的 `dist/plugins/feishu/` 可以在插件市场选择「从本地导入」时作为目录打开，也可以用 `npm pack ./dist/plugins/feishu` 打包。预装清单和本地目录使用同一组文件字节。宿主根据发行物摘要和当前平台选择执行方式，单独导入遵循正常的代码批准和安装授权流程。

## 原生 Bundle patch 字段参考

以下为当前新导入 Bundle 使用的 `1.1`。文件根节点是 YAML 列表。一个 Bundle 的所有 patch 合计有一条独立的 `keeco` 声明，其余行按顺序装配 Cordis 条目。历史 `1.0` 声明仍可读取。拟议的 `keeco.auth`、`keeco.resources`、`keeco.settings` 属于后续格式设计，当前 `1.1` 会将它们识别为未知字段。[声明 Schema](../../packages/contracts/src/plugin-capability-declaration.ts) · [Bundle 解析器](../../packages/harness/src/bundle-patch.ts)

### KeeCo 声明

| `keeco` 一级字段      | 必填 | 含义                                                                                              |
| --------------------- | ---- | ------------------------------------------------------------------------------------------------- |
| `specVersion`         | 是   | 声明格式版本，当前写字符串 `'1.1'`。插件自身的发行版本写在包清单中。                              |
| `displayName`         | 是   | 插件显示名。                                                                                      |
| `summary`             | 是   | 插件简介。                                                                                        |
| `purpose`             | 是   | 用途，取 `integrations`、`content`、`tasks`、`agents`、`platform` 或 `other`。                    |
| `section`             | 否   | 插件目录分区，取 `linkee`（灵玑）、`builtin`（内置）、`apps`（应用插件）或 `other`（其他）。      |
| `tags`                | 否   | 应用自定义的有序标签数组，每项包含 `zh-CN` 和 `en` 两个文本。最多 32 项，每种文本最多 80 个字符。 |
| `capabilities`        | 是   | 本版本的能力接口数组。                                                                            |
| `translations`        | 否   | 以语言为键，每种语言同时提供 `displayName` 和 `summary`。                                         |
| `connections`         | 否   | 本包声明或引用的外部连接提供方。                                                                  |
| `permissions`         | 否   | KeeCo 公开权限目录，用于说明权限的名称、用途和适用端。                                            |
| `publicActions`       | 否   | 用户可执行的操作。省略时默认公开工具，空数组表示只发布实现接口。                                  |
| `capabilityGroups`    | 否   | 按用途组织、排列公开操作。                                                                        |
| `agents`、`workflows` | 否   | 分别列出随包智能体和工作流。每项写 `id`、`title`、`description`，`id` 对应插件客户端导出的成员。  |
| `skills`              | 否   | 技能名称数组，例如 `[linkeemem]`。名称对应包内的 `skills/<名称>/SKILL.md`。                       |
| `mcps`                | 否   | MCP 服务名称数组，例如 `[linkeemem]`。名称对应包内 `mcp.json` 的 `mcpServers` 项。                |

四个分组均可省略，随包成员在所属插件中使用和管理。[完整成员声明示例](../integration/open-plugin-registration-rfc.md#在-cordis-patch-中按类型声明成员)

例如，飞书清单在 `keeco` 行中写入下列字段。目录按分区展示插件，标签按当前界面语言显示，两种语言都可用于搜索。发布者身份和安装授权仍由宿主核验。已有发行包可省略这两个字段，目录沿用可识别的内置来源和应用生成器，其余归到“其他”。

```yaml
section: apps
tags:
  - zh-CN: 日程
    en: Calendars
  - zh-CN: 通讯录
    en: Directory
```

下列各表列出上述对象的固定子字段。`?` 表示可选，条件必填项在说明中列出。语言、scope、认证方法等映射中的键由作者按内容填写。

### 能力与权限

| 对象                           | 字段                                                                                                | 规则                                                                                                                                                                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `capabilities[]` 共用字段      | `kind`、`id`、`version`、`title`、`description`、`permissions`                                      | 类型取 `tool`、`connector`、`service`、`application`、`session`。操作 ID 在包内唯一，版本使用语义版本。                                                                                                                              |
| `kind: tool` 其余字段          | `entry?`、`input`、`output`、`effect`                                                               | 输入和输出是 JSON Schema 对象。只有一个有效入口时可省略 `entry`，多入口包须指定。                                                                                                                                                    |
| 其他四种能力的其余字段         | `entry`、`input?`、`output?`、`effect?`、`service?`、`connector?`、`operation?`、`availability?`    | `entry` 必填。`connector` 类型还要求 `connector`、`operation`、`input`、`effect`，以及恰好一项引用连接的权限。`service` 和 `application` 在省略 `availability: host` 时要求 `service` 和 `operation`。`availability` 仅支持 `host`。 |
| `capabilities[].permissions[]` | `resourceType`、`action`、`connection?`、`identities?`、`scopeAlternatives?`、`target?`、`request?` | 每项描述资源类型和动作。同一操作的多项权限都要满足。`connection` 引用本包的连接 ID。`identities` 可列 `user`、`app`。`scopeAlternatives` 中任选一组，组内 scope 须全部满足。指定身份、scope 或请求时须引用连接。                     |
| 权限中的 `target`              | `input`                                                                                             | JSON Pointer，指向此操作输入中类型为字符串的资源标识，例如 `/documentId`。                                                                                                                                                           |
| 权限中的 `request`             | `method`、`origin`、`path`、`body?`                                                                 | 方法支持 `GET`、`POST`、`PUT`、`PATCH`、`DELETE`。请求须绑定 `target` 和允许的 HTTPS 来源。`path` 包含一个 `{target.id}` 路径段。`body.input` 指向已声明的输入字段，适用于 POST、PUT、PATCH。                                        |
| 顶层 `keeco.permissions[]`     | `id`、`resourceType`、`title`、`description`、`group`、`effect`、`hosts?`                           | 权限目录项。例如白板用 `whiteboard.read` 命名读取权限，相应操作的 `action` 使用这个动作。`hosts` 可选 `desktop`、`web`、`mobile`。                                                                                                   |

`effect` 的取值是 `none`、`idempotent` 或 `external-unknown`。无副作用的外部请求只允许 GET。授权结果、实际连接 ID、授权人及有效期由宿主保存。[白板权限目录](../../packages/plugins/src/modules/whiteboard/keeco.yaml) · [授权记录契约](../../packages/contracts/src/plugin-capability-declaration.ts)

### 连接提供方

`connections[]` 有两种写法。引用现有提供方时只写 `id` 和 `providerRef`，引用格式为 `包名#提供方ID@主版本.次版本.修订号`。自行声明提供方时使用下表。

| 对象             | 字段                                                                                                           | 规则                                                                                                                                                                                                                                   |
| ---------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 提供方           | `id`、`title`、`appTypes`、`clientTypes`、`authMethods`、`scopes`、`endpoints`                                 | `appTypes` 支持 `personal`、`enterprise`、`product`。`clientTypes` 支持 `public`、`confidential`。`authMethods` 支持 `device-code`、`oauth-pkce`、`client-credentials`、`secret-input`、`cli`、`mcp`。具体方法的可用性取决于当前宿主。 |
| 提供方可选字段   | `applicationRequired?`、`secretInput?`、`authorizationScopes?`、`authorizationScopesByMethod?`、`accountInfo?` | 分别表示是否需要应用登记、凭据输入表单、默认认证 scope、按认证方法覆盖的 scope 和账号信息读取规则。认证 scope 须在本提供方的 `scopes` 中声明。                                                                                         |
| `scopes.<scope>` | `title`、`dataClasses`                                                                                         | 描述一个外部 scope。数据类别可取 `personal-read`、`personal-write`、`enterprise-read`、`enterprise-write`、`external-write`、`message-send`。                                                                                          |
| `endpoints`      | `origins`、`authorize?`、`token?`、`deviceCode?`、`revoke?`                                                    | `origins` 是允许的 HTTPS 来源列表。端点和账号信息 URL 的来源必须在列表中。                                                                                                                                                             |
| `secretInput`    | `fields`                                                                                                       | 每个字段包含 `name`、`label`、`secret`。清单描述输入项，实际值由凭据服务保管。                                                                                                                                                         |
| `accountInfo`    | `url`、`subject`、`label?`                                                                                     | `url` 指向账号信息端点，`subject` 和 `label` 用 JSON Pointer 提取账号标识和显示名。                                                                                                                                                    |

飞书给不同认证方法指定不同的默认 scope。连接声明应属于用户实际使用的服务，并说明账号与权限用途。[飞书连接声明](../../packages/plugins/src/modules/feishu/keeco.yaml)

智能体调用的是「查询日程」「读取仓库」等具体业务能力。宿主依据该能力的声明和当前授权，解析服务端点、绑定凭据并执行 HTTP 请求，保留出站限制与审计。通用 HTTP 传输仅供宿主内部使用，不注册为插件、可发现能力或供模型选择的 GET／POST 工具。界面按需要展示实际服务与操作；需要用户授权时，也说明具体账号、资源与用途。

### 公开操作与分组

| 对象                                     | 字段                                                       | 规则                                                                                                                                          |
| ---------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `publicActions[]`                        | `id`、`requirements?`、`implementations?`、`translations?` | `id` 引用主能力，其标题和说明作为默认文案。`requirements` 说明使用前提。`implementations` 可列出同一操作的其他能力 ID，副作用须与主能力一致。 |
| `publicActions[].translations.<语言>`    | `title`、`description`、`requirements?`                    | 本地化操作文案。                                                                                                                              |
| `capabilityGroups[]`                     | `id`、`title`、`summary`、`capabilities`、`translations?`  | `capabilities` 按顺序列出能力 ID。显式声明 `publicActions` 时，这里须引用公开操作的主 ID。                                                    |
| `capabilityGroups[].translations.<语言>` | `title`、`summary`                                         | 本地化分组文案。                                                                                                                              |

### Cordis 装配行

| 行              | 固定字段                                                                             | 用法                                                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 插入条目        | `insert`、`id?`                                                                      | `insert` 是条目数组。省略外层 `id` 时加到根节点，指定时加到对应组。                                                                                     |
| `insert[]` 条目 | `id`、`name`、`config?`、`group?`、`disabled?`、`inject?`、`intercept?`、`isolate?`  | `name` 是模块名。`group: true` 的 `config` 可包含子条目。`disabled` 控制启停，`inject` 声明服务依赖，`intercept` 配置服务拦截，`isolate` 配置服务隔离。 |
| 覆盖已有条目    | `id`、`name?`、`config?`、`group?`、`disabled?`、`inject?`、`intercept?`、`isolate?` | 按 `id` 找到条目。可选的 `name` 用于核对模块名，其余提供的属性覆盖对应值。                                                                              |

装配行会透传扩展属性，普通模块的 `config` 子字段由模块自行定义。上表列出 KeeCo 所用 Cordis 加载器约定的字段。普通市场发行包只接受静态配置。[装配实现](../../packages/cordis-plugin-include/src/portable/patch.ts) · [最小可用插件示例](../integration/open-plugin-registration-rfc.md#2-最小示例第三方文字工具)

## 交付格式

后台「已安装插件 → 导入 Cordis 插件包」读取 JSON，包含 `package` 注册信息和 `files`。每个文件使用相对 `path` 和标准 Base64 的 `contentBase64`。服务端校验目录边界、内容摘要和安装时的依赖锁；导入不执行代码。

```json
{
  "package": {
    "sourceNamespace": "keeco",
    "packageKey": "data-tools",
    "version": "1.0.0",
    "digest": "sha256:<归档身份的64位十六进制摘要>",
    "kind": "tool",
    "manifest": {
      "entries": [{ "id": "keeco-data-tools", "name": "@keeco/data-tools" }]
    },
    "dependencies": []
  },
  "files": [
    { "path": "package.json", "contentBase64": "<文件内容>" },
    { "path": "index.js", "contentBase64": "<文件内容>" }
  ]
}
```

`keeco` 命名空间将 packageKey 解析为 `@keeco/<packageKey>`；其他命名空间的 packageKey 使用完整模块名，例如 `@acme/data-tools`。package.json 的 name 和 entries 的 name 必须与该模块名一致。目录下的 data-tools 示例没有任何 DSH 应用模块依赖。

## 生命周期

管理员审查源码后显式确认信任。受信且内容齐全的包进入可安装目录。安装创建租户实例，之后配置、启用。未受信代码不进入 API 进程。一个租户的同一个包同时只保留一个未卸载安装（沿用平台约束）；不同插件可以注册相同工具名，执行按安装和代次隔离。

配置编辑完整 Profile patch，例如：

```yaml
- id: keeco-data-tools
  config:
    indent: 4
```

`[]` 恢复包默认配置。验证仅进行闭包和 Profile 编译，不挂载或执行插件；配置自身的运行时校验在候选挂载时完成。配置保存失败保留原代次；保存返回 pending 或 restart-required 时，界面明确展示未生效。变更需要 Idempotency-Key 和当前 controlVersion；冲突后必须刷新。先停用并确认释放，再卸载；历史配置和执行记录保留。

## 工具契约

在 `keeco.yaml` 中用 `spec.operations` 声明操作，并用每项操作的 `entry` 引用对应的 `spec.patches` 中的 `insert.id`。`spec.connections` 声明账号认证方式、作用域及允许的 HTTPS 端点。每项操作分别声明资源类型、动作和目标，可指定凭据身份、scope 组合以及受限请求。构建器将这些字段转换为 Bundle 1.1 的 `capabilities` 和 `connections`。[清单编写指南](../standards/keeco-manifest/v1alpha1/authoring.md#插件的运行模块与操作) · [原生 Bundle 字段](../integration/open-plugin-registration-rfc.md)

```js
export default {
  kernel: true,
  inject: ['tools'],
  apply(ctx) {
    ctx.tools.bind('documents.read', (_args, call) => call.requestResource(0));
  }
};
```

第一个权限项绑定了具体文档。宿主在分派前核对本次授权，发出请求时再次核验，并把结果交给处理函数。密钥留在连接服务。

`kernel: true` 的模块只通过 [`@keeco/kernel-api`](../../packages/kernel-api/src/index.ts) 的能力接口使用宿主，同一份代码可在提供这些能力的每个宿主上运行。`ctx` 只含 `inject` 列出的能力和 `effect`。宿主不提供其中任何一项时，启用前拒绝。处理函数收到的 `call` 带有当前主体和取消信号，处理函数结束后失效。独立安装的插件目前可以使用 `tools`。

没有 `kernel: true` 的模块按 Cordis 插件加载，适用以下规则。

插件通过 `ctx.tools.register` 注册真实工具，使用 `name`、`description`、`parameters`、`output`、`execute`。示例见 `examples/cordis/data-tools/index.js`。原生插件无需在 API 中新增专用 executor。

- 参数为 JSON Schema Draft 7 对象（含标准 format 校验）；各工具分别校验，禁止参数携带额外字段（建议 additionalProperties:false）。业务输入是 `{operation, arguments}`，不把身份字段混进参数。
- `sideEffect` 为 none、idempotent 或 external-unknown，省略按 external-unknown。声明必须与真实行为一致；幂等工具用 exec.authority.idempotencyKey 做外部幂等。未确认的外部结果进入 unknown，不能自动当成成功。
- `output.schema` 使用 Harness 支持的 JSON Schema 子集，`output.render` 生成内容。对象返回保持对象；标量/数组经业务执行端口以 `{value, content}` 返回。
- `exec.signal` 传播任务取消和代次排空。插件必须等待自己的异步工作停止后返回；同进程代码不能被强制终止。
- `exec.authority` 来自已封存业务调用，包括 tenantId、workspaceId、subjectId、runId、callId、installationId、publicationId、idempotencyKey；不是模型参数。独立 Harness 内部调用可能不带该字段，需要身份的插件应拒绝缺失值。

## 发现、绑定和权限

市场、会话、Agent/Workflow 编辑器从同一 Cordis 目录读取。工具能力由当前代次实际注册生成，以 `native-<installationId>` 标识；既有 text-tools 绑定保留兼容。租户、信任、控制版本、模块内容和 publication 在准入/派发重新核验；调用期间持有真实 lease。

目录可见不增加智能体权限。新插件需要选入智能体/工作流配置并发布；既有运行保留封存授权，更新后重新绑定并启动新运行。系统基础组件由组合维护，不作为租户工具安装。模型/渠道等外部业务服务仍需在相应管理入口配置凭据。

配置属于租户而非个人；会话中的配置入口明确标注管理员权限和共享影响。运行拓扑由部署方选择，并须满足执行权威与隔离契约。

## 安装服务、会话绑定、事件与版本契约

支持的安装贡献为工具、工具内受控模型消费、租户运行事件观察。工具注册到 `ctx.tools`；观察者在 manifest.contributions 中声明 `events`，通过 `ctx.on('keeco/run-observed', listener)` 注册。单纯监听事件的插件不需要注册假工具：管理目录显示安装，会话工具选择器不把它列为可调用操作。

运行观察通知包含 eventId、tenantId、runId、name、status、signal；没有用户提示词、模型凭据或写入业务状态的权限。它是尽力通知，不承诺持久重放或恰好一次。监听器必须响应 signal 并释放异步工作。通知在同租户已启用代次上持有 lease，故停用、升级及回收遵循相同生命周期。监听器失败不改变原业务运行结果。

安装代次默认注入治理模型路由 `keeco`。工具可用 `ctx.llm.stream({provider: exec.authority.modelProvider, model: exec.authority.modelIdentifier, messages})` 调用当前业务运行已经授权的模型。身份来自服务端异步调用作用域，模型标识必须完全匹配运行绑定；插件参数不能选择其他身份或其他模型。调用继承取消信号。启用时、脱离工具调用的后台事件中和运行结束后，不授予模型调用权限。模型凭据由现有治理客户端持有，不复制到插件配置或工具目录。

默认助手在发送前选择安装与操作子集。服务端解析控制版本、实际工具、租户和内容，然后把完整执行绑定保存到 assistant_inputs.execution_binding。排队、恢复、继续和问题回答继承保存的绑定；每次派发重新核验。选中的插件升级或停用后，旧绑定拒绝继续调用，不会自动扩大操作或跳转到新代码。选择器提示用户重新选择，新选择仅用于新受理输入。

统一 Session 的新入口 `/api/v1/session-inputs` 也接收同样的 `plugins: [{installationId, controlVersion, operations}]`，可选 `modelId`。受理前解析并校验，完整绑定保存在 `session_inputs.authority_ceiling.executionBinding`，属于服务端写入的可信字段，客户端不能直接提交。队列和服务重建后恢复都读取该输入原有绑定；同 submissionToken、同内容重放返回原回执，不重新授权，改变插件选择或模型则发生幂等冲突。停用后新输入不能使用旧选择；已成功受理输入的查询/重放不因停用而丢失历史回执。

steer 使用目标运行原有绑定，不能通过追加插件、增加操作或更换模型扩大权限。真正的 steer 交付由持有运行租约的 SessionScheduler 完成，HTTP 受理不伪造运行已采用的证据。该入口与旧助手、发布 Agent、Workflow 共用现有的解析和派发检查，不建立第二套插件注册表。

同一包升级或回滚保留 installationId，使用 `POST /api/v1/plugin-market/native/version`，必填 installationHandle、expectedControlVersion、action 和 Idempotency-Key。upgrade 传 targetPackageId；rollback 传 `GET /api/v1/plugin-market/native/versions` 返回的 rollbackVersionId。目标必须是同命名空间同包的可信可用版本。旧包、依赖锁和生效 Profile 保存在 plugin_installation_versions。候选先编译、挂载，通过后原子提交包指向、依赖锁、配置和代次关联，随后排空旧代次。提交前失败保留旧配置和旧包；提交后清理失败进入清理任务。停用安装升级后仍停用。含原生 addon 的包版本替换明确拒绝热切换，需要离线部署。

升级默认沿用现有生效 Profile，回滚恢复该历史版本的 Profile；可通过 values.configurationAsset 显式提供兼容配置。没有自动猜测或生成配置迁移脚本。历史包内容必须保留，回滚仍会重新检查依赖可用性与信任；历史记录不绕过撤销。

模型提供者、存储后端、入站渠道等系统级服务仍由宿主组合和各自业务管理面维护，不承诺任意第三方模块导入后自动获得凭据或接管基础设施。新增贡献类型必须同时定义注册接口、业务消费者、授权、状态和回收合同。当前上线范围是单 API owner；多进程竞争与不可信原生代码隔离仍延期。

运行事件监听示例（manifest 中声明 contributions: ["events"]）：

```js
export default {
  name: 'run-observer',
  apply(ctx) {
    ctx.on('keeco/run-observed', async (event) => {
      event.signal.throwIfAborted();
      // 在此记录租户内运行状态；任何外部请求都传递 event.signal。
    });
  }
};
```
