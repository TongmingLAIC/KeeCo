# keeco.yaml 作者手册 · v1alpha1

一个发行包使用一份 `keeco.yaml`。会前简报、日程助手和日历 MCP 各自定义一次，根插件把它们收进同一个包，日程助手再声明自己需要哪些成员。下文先列每一块的字段和写法，最后给出可以整段复制的飞书清单。[标准正文](README.md) · [字段 Schema](../../../../packages/imports/src/local-preview/manifest/resource.schema.json)

## 资源文档

每份 YAML 文档都有版本、类型和名称。`spec` 描述它交付的内容，Plugin 没有配置时可以省略。多份资源平级书写，用 `---` 分隔。解析器会先收齐资源，允许引用写在文件后面的定义。

| 字段         | 支持的定义                                                                                                            |
| ------------ | --------------------------------------------------------------------------------------------------------------------- |
| `apiVersion` | 固定为 `keeco.dev/v1alpha1`。根资源可用 `metadata.version` 指定统一的整包发行版本。                                   |
| `kind`       | `Plugin`、`Agent`、`Skill`、`Mcp`、`Workflow`，大小写固定。                                                           |
| `metadata`   | 至少有 `name`。包内按类型、`namespace` 和名称标识资源，例如 `Skill/editorial/agenda-brief`。                          |
| `spec`       | 本资源的定义。无配置的 Plugin 可省略 `spec`。Agent 可声明图、原生操作或成员组合。Skill、Mcp 和 Workflow 必填 `path`。 |

```yaml
apiVersion: keeco.dev/v1alpha1
kind: Plugin
metadata:
  name: feishu
  version: 1.0.0
  title: 飞书日历
spec:
  dependencies:
    linkeemem:
      package: linkeemem
      version: '~0.1.0'
```

有参数的条目按名称展开。仅列成员、引用、必填属性、scope 或操作 ID 时可直接写名称列表。可选字段无内容时省略，由解析器应用缺省值。独立的 JSON 图、MCP 配置和原生 Cordis patch 使用各自的文件格式。

## 每个资源的 metadata

| 字段            | 要求                             | 含义                                                                                                                                                       |
| --------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`          | 必填，字符串                     | 可用小写英文字母、数字、短横线和点。每个点分段以字母或数字开头和结尾，最多 63 字符，总长最多 253 字符。                                                    |
| `version`       | 仅根资源可选，SemVer 字符串      | 同一份清单内所有成员共享的发行版本。新发行包在此声明，旧包可沿用已有的发行元数据。                                                                         |
| `namespace`     | 可选，默认 `default`             | 一个长度为 1–63 的 DNS 标签，只含小写英文字母、数字和短横线，首尾为字母或数字。例如十个内置智能体使用 `keeco`。                                            |
| `title`         | 可选，非空字符串，最多 256 字符  | 默认展示名称，例如“飞书”。省略时用 `name`。                                                                                                                |
| `description`   | 可选，非空字符串，最多 4096 字符 | 描述本资源的用途和主要功能，可以写两到四句话。                                                                                                             |
| `developer`     | 可选，非空字符串，最多 256 字符  | 开发者。插件和技能都可以填写。省略时目录用发行包的发布者。                                                                                                 |
| `source`        | 可选，非空字符串，最多 256 字符  | 来源，例如内置、灵玑社区或外部发行渠道。                                                                                                                   |
| `references`    | 可选，最多 64 个链接             | 在「关于」中按顺序列出源码仓库、上游项目或参考文档。每项可直接填 HTTP(S) 网址，或填写 `url` 和显示名 `label`。省略显示名时展示网址。                       |
| `icon`          | 可选，字符串                     | 资源图标，可填包内图片路径、HTTP(S) 图片地址、内联 SVG 或 Base64 图片数据 URL。                                                                            |
| `documentation` | 可选，最多 32 项                 | 按路径引用包内 Markdown 或 JSON 文件，在详情页按顺序呈现正文。每项填 `path` 和可选 `title`，`title` 的翻译写在该项的 `i18n` 里；英文正文放在 `en/<path>`。 |
| `purpose`       | 可选，枚举                       | 资源用途，支持 `integrations`、`content`、`tasks`、`agents`、`platform`、`other`。生成 Bundle 1.1 时，原生 Agent 缺省为 `agents`，其他类型缺省为 `other`。 |
| `section`       | 可选，枚举                       | 目录分区，支持 `linkee`、`builtin`、`apps`、`other`。需要指定目录位置时填写。                                                                              |
| `i18n`          | 可选，语言 → 文案映射            | 用 `title`、`description`、`developer`、`source` 翻译当前资源的展示文案。缺少译文的字段使用默认文案。                                                      |
| `tags`          | 可选，语言 → 字符串列表          | 列出本资源在各语言下的标签，按书写顺序展示。每种语言可独立填写数量和内容。                                                                                 |

```yaml
metadata:
  name: feishu
  title: 飞书
  description: 查看和整理日程。
  developer: KeeCo
  source: 官方应用
  references:
    - label: KeeCo 源码
      url: https://github.com/TongmingLAIC/KeeCo
    - https://open.feishu.cn/document/
  icon: icon.svg
  purpose: integrations
  section: apps
  i18n:
    en:
      title: Feishu
      description: View and organize calendar events.
  tags:
    en:
      - Calendar
      - Scheduling
    zh-CN:
      - 日历
      - 日程管理
```

包内路径从发行包根目录起算，例如 `icon: assets/calendar.svg`。也可写 `./assets/calendar.png`。发布时将文件随包交付，并在使用 npm `files` 列表时将其列入。支持 SVG、PNG、JPEG、WebP、GIF、AVIF 和 ICO。飞书发行包的实际写法见[飞书清单](../../../../packages/plugins/src/modules/feishu/keeco.yaml)。

外部图片可写 `icon: https://example.org/icons/calendar.svg`。装配时只校验地址，展示时由客户端按部署的图片来源策略加载。内联 SVG 可用 YAML 块标量，或直接提供 `data:image/svg+xml;base64,...`。内联图片编码后的数据 URL 最长 48 KiB。每个成员可单独指定图标，未指定或加载失败时使用界面的默认展示。

详情页需要比简介更长的说明时，用 `documentation` 引用包内文件，不把正文写进清单：

```yaml
metadata:
  documentation:
    - path: docs/overview.md
      title: 使用说明
      i18n:
        en:
          title: Guide
```

引用的文件必须随包发布，使用 npm `files` 时将其列入。装配时缺少任何一个声明的路径都会报错。宿主只读取清单声明的路径。英文正文放在 `en/<path>`，没有时只展示默认语言的文件。DataMind 的写法见 [DataMind 清单](../../../../packages/plugins/src/modules/data/keeco.yaml)。

五类资源各自声明元数据。标签只属于当前资源。例如飞书插件标记“日历”和“日程管理”，会前简报 Skill 标记“会前准备”。有一种语言就写一种，没有标签就省略整个 `tags`。目录按用户语言选用整份列表。旧清单按标签 ID 和 `order` 填写的映射仍可读取。Bundle 1.1 的原生声明可以承载成对的中英文标签，KeeCo 目录保留各语言的完整列表。公开操作和操作组也有自己的 `metadata`，这两处仅支持 `i18n`。

装配以 `Kind/namespace/name` 标识包内实体。默认命名空间沿用 `Kind/name`。每个 `parts` 条目分别保留自己的 `display`、`owner` 和 `uses`。默认名称和简介取自本实体的 `title`、`description`，名称缺省时使用 `name`。界面切换语言时逐字段选取精确语言、基础语言和默认文案，例如 `en-US` 可以使用 `en` 的名称并保留默认简介。标签按语言选择整份列表，显式空列表表示该语言下不展示标签。选定目录后的语言切换直接重绘已经装配的实体。

例如，界面读取“会前简报”时，先按稳定键取出资源，再选取用户语言。切换语言后可以继续使用同一个装配结果。

```ts
const { parts } = assembleManifestPackage(files);
const brief = parts.get('Skill/agenda-brief');
if (brief) {
  const { name, description } = localizedAsset(brief.display, 'en-US');
  const labels = localizedAssetTags(brief.display, 'en-US').map((tag) => tag.label);
  // name 为 Pre-meeting brief，labels 为 ['Meeting preparation']。
}
```

已有清单仍可在 `labels` 中使用 `keeco.dev/purpose` 和 `keeco.dev/section`。直接写在 `metadata` 下的值优先。自定义键保留在原映射中。

## 五类资源

### Plugin · 定义一个插件

要让用户在会话中用 `@` 选择插件，在根 Plugin 的 `spec` 下声明 `at: true`。省略或设为 `false` 时，插件不出现在 `@` 候选中。会话仍会检查安装、启用状态和调用权限。

`spec` 可包含 `contains`、`uses`、`patches`、`connections`、`identities`、`operations`、`permissions`、`publicActions`、`operationGroups`。根 Plugin 还可声明 `dependencies`。这些字段均可省略。子插件使用同一结构，例如会议纪要插件可以只交付一个技能：

```yaml
apiVersion: keeco.dev/v1alpha1
kind: Plugin
metadata:
  name: meeting-notes
spec:
  contains:
    skills:
      - extract-action-items
```

### Agent · 定义一个智能体

`spec.path` 指向本包的 Agent 定义 JSON，其 `apiVersion` 为 `agent.tlaic.io/v1alpha1`。对话型智能体可以省略 `graph`。对话型发布配置可用 `capabilityPolicy: session` 采用当前会话中已获授权的能力，能力在使用时经过宿主核验。原生 Agent 默认归入智能体分类。宿主原生智能体直接在 `spec.operations` 声明操作，使用与 Plugin 相同的 Cordis 装配和权限字段。组合智能体可省略图路径，用 `contains` 或 `uses` 描述它的组成。`uses` 可选，列出智能体要使用的资源。独立发布为根资源时，还可以声明 `dependencies`。

```yaml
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

这份清单声明助手需要哪些技能与服务。指令写在图文件的 `instructions`，输入输出接口写在 `interface`，执行节点与连线写在 `graph`。示例图接收会议标题、开始时间和准备事项，返回 `meeting`、`when`、`prepare` 三个字段。[完整 Agent 定义](../../../integration/examples/feishu/agents/calendar-assistant.json)

### 通过清单地址组合能力

一份 `keeco.yaml` 可以声明整个能力的归属和使用关系。下面的周报助手在 `editorial` 中包含编辑智能体和资料插件。资料插件拥有 `shared` 中的写作技能。编辑智能体使用写作技能，并从内置插件引用 Codex。包内的实现文件仍按各自的类型随包交付。

```yaml
apiVersion: keeco.dev/v1alpha1
kind: Agent
metadata: { namespace: editorial, name: weekly-report }
spec:
  contains: { agents: [editor], plugins: [materials] }
  uses: { agents: [editor], plugins: [materials] }
  dependencies:
    codex: keeco://plugins/codex/keeco.yaml
---
apiVersion: keeco.dev/v1alpha1
kind: Agent
metadata: { namespace: editorial, name: editor }
spec:
  uses:
    agents: [codex]
    skills: { writing: { namespace: shared } }
---
apiVersion: keeco.dev/v1alpha1
kind: Plugin
metadata: { namespace: editorial, name: materials }
spec:
  contains: { skills: { writing: { namespace: shared } } }
---
apiVersion: keeco.dev/v1alpha1
kind: Skill
metadata: { namespace: shared, name: writing }
spec: { path: skills/writing/SKILL.md }
```

包内短引用从声明引用的资源所在命名空间查找。上例中的 `editor` 与 `materials` 可直接写名称，跨命名空间的 `writing` 显式指定 `shared`。外部短引用从依赖包根资源的命名空间查找，因此 `agents: [codex]` 匹配 `Agent/keeco/codex`。多个同名目标可以用不同的映射键作别名，并分别填写 `name` 与 `namespace`。

`keeco://plugins/<发行入口>/keeco.yaml` 从当前宿主的内置发行物读取。HTTPS 地址指向发布目录中的 `keeco.yaml`。已安装的个人修订同时匹配声明中的发行摘要与远程 YAML 字节时，仅需读取这一个远程文件。首次远程安装读取同源的 `package.json`，其 `files` 逐项列出完整发行文件，包括清单与实现文件。可以在映射中填写版本约束及整个发行物的 `digest`（`sha256:` 加 64 位小写十六进制）。例如：

```yaml
dependencies:
  writing-tools:
    manifest: https://plugins.example.org/writing/keeco.yaml
    package: writing-tools
    version: ^1.2.0
```

导入预览显示依赖的来源。选择“安装依赖”时，宿主核对该来源、包名、版本范围、可选摘要和每个被引用成员的类型、命名空间和名称，再按当前账号安装或复用同一修订。API 为 `POST /api/v1/standard-plugins/manifest-dependencies/installations`，请求包含 `parentManifest`、`alias`、`source` 和 `idempotencyKey`。响应返回安装 ID、发行摘要和匹配的成员。父清单可静态装配任意层级的包内成员。具有跨安装绑定或子插件归属的父清单目前支持预览；图的执行、模块激活与操作授权由对应宿主负责。

### 预装和独立升级

发布新版本时保持包名和入口标识稳定，更新包版本并导入完整发行物。预装和后装使用同一套安装记录、依赖解析和代码审批。启用中的插件切换到已批准且满足依赖的版本时会重新激活。新代码未批准或缺少必要运行时能力时，安装保持停用。停用、卸载和手动选择的版本会跨重启保留。

宿主提供的原生服务只绑定到已验证的入口、代码和权限契约。仅更新展示信息、客户端模块或依赖声明时可以继续使用兼容的原生实现。桌面与 Web 可从获批包加载独立执行的模块。移动端需要设备上已有兼容的原生实现。

内置包用 `spec.platforms` 声明平台。Web 预装范围由 `metadata.annotations` 中的 `keeco.dev/web-installation` 选择，缺省为 `personal`，`shared` 用于共享服务，`account` 用于账号集成。桌面宿主展示移动目录时默认遵循移动平台声明，可用 `keeco.dev/desktop-mobile-catalog` 指定 `visible` 或 `hidden`。这些标记只影响宿主出厂配置，不授予运行权限。

### Skill · 定义一个技能

`spec.path` 必填，指向 UTF-8 的 `SKILL.md`。可选 `uses`，独立发布时可选 `dependencies`。`spec.graph` 是为技能图预留的名字，在 v1alpha1 中须省略，填写会触发校验错误。

```yaml
apiVersion: keeco.dev/v1alpha1
kind: Skill
metadata:
  name: agenda-brief
  title: 会前简报
spec:
  path: skills/agenda-brief/SKILL.md
```

`SKILL.md` 的 frontmatter 必填 `name` 和 `description`，其中 `name` 要匹配资源名，正文写给执行技能的智能体。解析器还识别 `license`、`compatibility`、`allowed-tools` 和字符串映射 `metadata`。填写 `allowed-tools` 只声明工具需求。[完整技能文件](../../../integration/examples/feishu/skills/agenda-brief/SKILL.md)

```markdown
---
name: agenda-brief
description: 根据已授权的会议资料准备会前简报。
---

列出会议时间、标题和要讨论的决定。责任人或截止时间未知时，写“待确认”。
```

宿主已通过 Cordis 发布的技能仍列入父资源的 `contains.skills`。这类 Skill 可在 `spec.hostEntry` 填写父资源拥有的 Cordis 条目 ID。安装器校验入口并索引该技能，由此入口管理技能的发布与停用，保留已有技能 ID 和修订。普通随包技能仅需 `spec.path`，安装器为其建立独立的技能组件。仅供会话读取的指南可随包放在 `guides/`。

### Mcp · 定义一个 MCP 服务

`spec.path` 必填，指向包内的 MCP 配置 JSON。用资源的 `metadata.name` 从 `mcpServers` 中选出一个服务。同一文件可以被多个不同名的 Mcp 资源引用。可选 `uses`，独立发布时可选 `dependencies`。

```yaml
apiVersion: keeco.dev/v1alpha1
kind: Mcp
metadata:
  name: feishu-calendar
spec:
  path: mcp.json
```

`mcp.json` 必填 `$schema`、`mcpServers`。每个服务必填 `type`，其余字段取决于传输方式：

| `type`                   | 还需填写                                                | 可选                                                |
| ------------------------ | ------------------------------------------------------- | --------------------------------------------------- |
| `streamable-http`、`sse` | `url`。远程服务使用 HTTPS，本机回环地址也支持 HTTP。    | `headers` 字符串映射                                |
| `stdio`                  | `command`。填程序名或以 `./` 开头的包内可执行文件路径。 | `args` 字符串数组、`env` 字符串映射、`cwd` 工作目录 |

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  "mcpServers": {
    "feishu-calendar": {
      "type": "streamable-http",
      "url": "https://calendar.example.invalid/mcp"
    }
  }
}
```

这个地址专供离线装配。运行时连接真实飞书还需要已部署的 MCP 服务和账号授权。

### 在会话里使用同包的 Skill 和 MCP

在插件的 `spec.contains.skills` 和 `spec.contains.mcps` 中分别列出成员，连同 `keeco.yaml`、技能目录和 MCP 配置一起导入。安装器将技能正文和随附文件整理到 `skills/<name>/`，将服务配置写入 `mcp.json`。插件、技能和服务的图标随发行包交付，展示时优先使用成员自己的图标，其次使用所属插件的图标。图片缺失或加载失败时，界面使用默认图标。

安装并启用后，会话可以选择具体技能修订。批准 MCP 连接及所需工具后，可将该安装中的操作与技能一起选入会话。会话读取所选修订的指令，并按安装和批准范围调用工具。停用插件会阻止新调用。[LinkeeMem 同包示例](../../../../packages/plugins/src/modules/memory/keeco.yaml)

### Workflow · 定义一个工作流

`spec.path` 必填，指向本包的 Workflow 图定义 JSON，其 `apiVersion` 为 `workflow.tlaic.io/v1alpha1`。可选 `uses`，独立发布时可选 `dependencies`。图的入口、节点和执行顺序写在 JSON 的 `graph` 中。下面的短引用声明工作流可以使用日程助手；要在运行时调用助手，还要在图里编排相应节点。

```yaml
apiVersion: keeco.dev/v1alpha1
kind: Workflow
metadata:
  name: morning-agenda
spec:
  path: workflows/morning-agenda.json
  uses:
    agents:
      - calendar-assistant
```

随包示例图接收 `events`，按输入顺序提取标题并返回 `meetings`。[完整 Workflow 定义](../../../integration/examples/feishu/workflows/morning-agenda.json)

## 成员和依赖

### spec.contains · 谁随这个插件发布

Plugin 和 Agent 均可写。支持 `plugins`、`agents`、`skills`、`mcps`、`workflows` 五个可选分组。名称列表引用与所有者同一命名空间中的成员。跨命名空间时改用映射，例如 `skills: {brief: {namespace: shared}}`。整包有且只有一个根，每个其他成员恰好有一个直接所有者。例中根插件拥有 `meeting-notes`，由它拥有的 `extract-action-items` 只写在子插件的 `contains` 下。

```yaml
contains:
  plugins:
    - meeting-notes
  agents:
    - calendar-assistant
  skills:
    - agenda-brief
  mcps:
    - feishu-calendar
  workflows:
    - morning-agenda
```

### spec.dependencies · 外部成员由哪个包提供

只在根资源写一次。每项以包内别名为键。按包名匹配时填写 `package` 和 `version`。按清单地址匹配时可直接填写地址，或用 `manifest` 指定地址并附上 `package`、`version` 或发行摘要 `digest`。版本支持精确 SemVer 或版本范围。此处的 `~0.1.0` 接受 `0.1.x` 系列中满足范围的稳定版。绑定时还会核对宿主选定的安装 ID、精确版本、修订摘要及导出的成员。

```yaml
dependencies:
  linkeemem:
    package: linkeemem
    version: '~0.1.0'
```

### spec.uses · 一个成员会使用谁

所有资源均可写。分组与 `contains` 一致。最常用的是名称列表，每个名称在同一分组中只能出现一次。在包内按调用方的命名空间、类型和名称解析。名称匹配根依赖别名时，目标是依赖包根资源所在命名空间内的同类型、同名资源。两处都匹配则报歧义。

```yaml
uses:
  skills:
    - agenda-brief
    - linkeemem
  mcps:
    - feishu-calendar
    - linkeemem
```

需要改名或指定来源时，同一分组改用映射。键是调用方使用的名字。`name` 指定目标名，省略时取键名。`namespace` 可显式指定目标命名空间。`dependency` 指定根依赖别名，省略时在本包查找。以下两项分别绑定 `Skill/agenda-brief` 与外部的 `Skill/linkeemem`：

```yaml
uses:
  skills:
    local-brief:
      name: agenda-brief
    shared-memory:
      name: linkeemem
      dependency: linkeemem
```

## 插件的运行模块与操作

### spec.requires · 运行时需要哪些能力

可执行插件通过 `spec.operations` 提供能力，通过 `spec.requires` 请求能力。例如，日程插件可以在飞书日历可用时读取它，未连接时继续处理本机日程。

```yaml
spec:
  requires:
    - kind: application
      id: calendar.read-events
      version: '^1.0.0'
      packageKey: '@keeco/plugins/feishu'
      optional: true
```

版本范围匹配操作版本。省略 `packageKey` 时，其他符合条件的插件也能提供此能力。宿主先在当前安装作用域内查找，再查租户级提供方。同一优先级有多个匹配时需明确来源。默认依赖是必需的，缺失时可以安装，启用前须先满足依赖。运行中失去必需能力时，相关调用暂停，直到再次找到可用的提供方。可选依赖缺失时返回空值。

用 `GET /api/v1/standard-plugins/runtime-capabilities` 查看当前主体可见的提供方与依赖状态。受管 Bundle 的工具可注入 `pluginCapabilities`，在获准的调用中执行 `await ctx.pluginCapabilities.resolve('application', 'calendar.read-events')`。返回值只标识当前安装和版本，实际调用仍需经过目标操作的授权。浏览器模块通过 `spec.client.requires` 声明模块名 `id`、版本范围 `version` 和可选的 `optional`。脚本导入仍受 `external` 限制。

### spec.patches · 用 insert 装配 Cordis 条目

单次插入直接写在 `spec.patches.insert` 下。按照 Cordis 的顺序列出条目，每项写稳定的 `id` 和模块 `name`。需要时可填写 `config`、`group`、`disabled`、`inject`、`intercept`、`isolate`。操作契约里的 `entry` 引用条目的 `id`。

```yaml
patches:
  insert:
    - id: keeco-feishu
      name: '@keeco/plugins/feishu'
```

连续应用多份补丁时，直接使用 Cordis 补丁列表。下面先加载模块，再按 ID 修改配置。单行补丁也可以指定目标组的 `id`，把 `insert` 中的条目插入该组。

```yaml
patches:
  - insert:
      - id: keeco-data-tools
        name: '@keeco/data-tools'
  - id: keeco-data-tools
    config:
      indent: 2
```

旧清单按补丁名、条目 ID 和 `order` 编写的映射继续按原顺序装配。

### spec.connections · 连接提供方和授权范围

原生 Plugin 以连接 ID 为键声明提供方。必填字段为 `title`、`appTypes`、`clientTypes`、`authMethods`、`scopes` 和 `endpoints`。每个 scope 写明标题和数据类别。提供方可以用 `authorizationScopes` 声明默认申请的范围，用 `authorizationScopesByMethod` 指定已声明认证方法的范围。认证端点的 HTTPS 来源须列入 `endpoints.origins`。还可声明 `applicationRequired`、`secretInput` 字段定义和 `accountInfo`。宿主在用户授权后保存账号、凭据和实际授予的范围。

操作权限通过 `connection` 选择本插件的连接，通过可选的 `identities` 限定用户身份（`user`）或应用身份（`app`）。每个 `scopeAlternatives` 组合中的 scope 都要在该提供方登记。例如，飞书修改日程要求用户身份，接受更新事件权限或完整日历权限。发布时这些声明由 Bundle 1.1 的同一套校验规则检查。[飞书正式包完整授权声明](../../../../packages/plugins/src/modules/feishu/keeco.yaml)

### spec.identities · 操作使用什么身份

每个键命名一个身份，操作权限通过这个键引用它。每项必填 `kind`、`service`、`title`。`kind` 支持 `user`（用户账号）和 `app`（应用身份）。具体使用哪个账号由宿主在授权时确定。

```yaml
identities:
  feishu-user:
    kind: user
    service: feishu
    title: 飞书账号
```

### spec.operations · 插件提供哪些操作

每个键是操作 ID。下表是资源清单接纳的字段，生成安装目标时还会按对应宿主契约检查。

| 字段                                | 要求       | 支持的定义                                                                                      |
| ----------------------------------- | ---------- | ----------------------------------------------------------------------------------------------- |
| `kind`                              | 必填       | `tool` 工具、`connector` 连接器、`service` 服务、`session` 会话、`application` 应用。           |
| `entry`                             | 必填       | 本插件插入并在装配后仍存在的 Cordis 条目 ID。                                                   |
| `version`                           | 必填       | 此操作契约的精确 SemVer，例如 `1.0.0`。                                                         |
| `title`、`description`              | 均必填     | 展示标题和行为说明，均为非空字符串。                                                            |
| `activity`                          | 可选       | 会话活动分类，例如 `resourceRead`、`fileFind`、`fileWrite`、`webRead`。省略时使用通用工具展示。 |
| `permissions`                       | 可选       | 按名称填写操作所需的资源权限，省略表示未声明额外资源权限。                                      |
| `input`、`output`                   | 清单可选   | 输入和输出 Schema。Bundle 1.1 的 `tool` 需要两者及 `effect`。                                   |
| `effect`                            | 清单可选   | `none` 无副作用、`idempotent` 幂等、`external-unknown` 外部效果未知。                           |
| `connector`、`service`、`operation` | 按实现填写 | 分别定位连接器、服务及其操作或方法。                                                            |
| `availability`                      | 可选       | 当前支持 `host`，表示该能力依赖宿主环境。                                                       |

`activity` 只影响会话中的图标、分组和统计，权限与实际执行结果仍由宿主的授权和回执决定。插件应按用户看到的操作语义填写分类，例如查找文件用 `fileFind`，读取网页用 `webRead`，读取日历或知识来源用 `resourceRead`。发布、交付等需要独立展示的操作可用 `tool`。完整取值见[资源清单 Schema](../../../../packages/imports/src/local-preview/manifest/resource.schema.json)。

原生工具可以通过 `output.presentationMeta` 的 `sessionOutcome` 字段提供成功调用的业务结论，字段包括 `label`、可选的 `summary`、`tone`（`warning` 或 `error`）和 `i18n`。会话通过共享工具行展示这些字段，展开后可查看对应回执；业务结论与工具调用的执行状态分别记录。

插件可以在 `spec.permissions` 按 ID 声明宿主权限面板中的条目。每项必须给出 `resourceType`、`title`、`description`、`group`、`effect`。`hosts` 可选，按需填写 `desktop`、`web`、`mobile`，省略表示适用于所有宿主。多项权限各写唯一的整数 `order` 决定展示顺序。权限 ID 可以对应宿主已有的授权项。操作执行所需的资源权限仍在该操作的 `permissions` 中逐项声明，实际授权由宿主核验。[办公插件完整示例](../../../../packages/plugins/src/modules/office/keeco.yaml)

```yaml
permissions:
  documents.read:
    order: 1
    resourceType: documents
    title: 读取文档
    description: 读取文档
    group: 文档
    effect: none
    hosts:
      - desktop
      - web
```

下面是飞书“查询已连接账号的日历”的连接器操作：

```yaml
operations:
  feishu-calendar.list-calendars:
    kind: connector
    entry: keeco-feishu
    version: 2.0.0
    title: 查询已连接账号的日历
    description: 列出已连接飞书账号可见的日历。
    connector: feishu-calendar
    operation: list-calendars
    availability: host
    effect: none
    input:
      type: object
      additionalProperties: false
    permissions:
      feishu-calendar:
        identity: feishu-user
        resourceType: feishu.calendar
        action: list-calendars
        scopeAlternatives:
          read:
            - 'calendar:calendar:read'
```

### operations 的 input 和 output · 数据契约

两者使用相同语法。可以内联定义，也可以只写 `$ref` 指向包内的标准 JSON Schema 文件。内联形式支持的字段如下。

| 用途         | 支持字段                                                                                                                                     |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 类型及说明   | `type` 可取 `object`、`array`、`string`、`number`、`integer`、`boolean`、`'null'`。`title`、`description` 是文案，`dialect` 生成 `$schema`。 |
| 对象         | `properties` 映射属性名与子 Schema。`requiredFields` 列出必填属性名。`additionalProperties` 可填布尔值或子 Schema。                          |
| 数组与备选   | `items` 定义元素类型。`anyOfVariants` 以名称组织一个或多个备选 Schema，至少符合其一。                                                        |
| 数值与字符串 | `minimum`、`maximum` 为数值；`minLength`、`maxLength` 为非负整数；`format`、`pattern` 为字符串。                                             |
| 文件引用     | `$ref` 单独出现，可带 JSON Pointer 片段，例如 `schemas/event.json#/$defs/brief`。被选中的 Schema 需要能够解析其引用。                        |

```yaml
input:
  type: object
  properties:
    calendarId:
      type: string
      minLength: 1
  requiredFields:
    - calendarId
  additionalProperties: false
output:
  type: array
  items:
    type: string
```

### operations 的 permissions · 身份、范围和目标

未声明额外资源权限的操作可以省略 `permissions`。有资源权限要求时，每项都要满足。每项必填 `resourceType` 和 `action`，可选 `identity`、`scopeAlternatives` 和 `target`。`identity` 引用本插件的身份。范围组合之间任选其一；选中的组合内，列出的所有 scope 都要满足。

```yaml
permissions:
  selected-event:
    identity: feishu-user
    resourceType: feishu.calendar-event
    action: update-event
    scopeAlternatives:
      update:
        - 'calendar:calendar.event:update'
      calendar:
        - 'calendar:calendar'
    target:
      parts:
        calendar:
          input: /calendarId
          order: 10
        event:
          input: /eventId
          order: 20
```

定位单一资源可写 `target: { input: /calendarId }`。上例的事件需要日历 ID 和事件 ID，使用 `parts` 按 `order` 提取两个输入字段，组成复合资源键。宿主仍需核验调用方对该资源的实际授权。

### spec.publicActions · 用户看见的操作

只公布操作名时，`publicActions` 可以直接列出本插件的操作 ID。需要展示使用条件或指定候选实现时，以主操作 ID 作键展开。每项可填 `requirements` 说明使用条件，`implementations` 引用其他已声明的实现操作，`order` 决定展示顺序，`metadata.i18n` 提供本地化 `title`、`description`、`requirements`。公开操作和候选实现使用名称列表时按列表顺序，使用映射且有多项时各自在本组写 `order`。

```yaml
publicActions:
  calendar.list-calendars:
    requirements: 连接飞书账号，并允许读取日历列表。
    implementations:
      - feishu-calendar.list-calendars
```

### spec.operationGroups · 把公开操作分组

每项必填 `title` 和 `operations`。这里的 `operations` 列出本插件已声明的公开操作 ID。可选 `description`、`order`、`metadata.i18n`（本地化 `title`、`description`）。多个组用 `order` 排序。组内操作按名称列表顺序，或在映射中显式填写 `order`。

```yaml
operationGroups:
  calendar:
    title: 日历访问权限
    description: 管理已连接账号的日历访问。
    operations:
      - calendar.list-calendars
```

### 已有包 · Agent Plugins 和 DSH 的接法

KeeCo 内置的 LinkeeMem 发行包用三份平级文档声明插件、记忆使用指南 Skill 和记忆服务 Mcp。包名、简介和整包发行版本都取自根资源的 `metadata`，包里不再手写 `plugin.json`：装配时由 `keeco.yaml` 生成 Agent Plugins 使用的 `plugin.json`，文案只有清单这一份。技能正文来自 `skills/linkeemem/SKILL.md`，服务配置来自 `mcp.json`。飞书在根资源声明版本范围，再用 `uses.skills` 和 `uses.mcps` 下的 `- linkeemem` 分别选中两个同名成员。[内置 LinkeeMem 资源清单](../../../../packages/plugins/src/modules/memory/keeco.yaml)

已有 Cordis 装配可以由 `package.json` 指定原生补丁。下面是 DSH 包的字段片段；原生 KeeCo Bundle 对应 `keeco.runtime.bundle.patch`。采用外部补丁的目标发行物应省略清单中的 `spec.patches`。DSH 发行物进入 KeeCo 安装流程还需构建并审阅 KeeCo 宿主目标。

```json
{ "dsh": { "bundle": { "patch": "cordis.patch.yml" } } }
```

## 完整组装 · 飞书日历工作台

根插件发布一个工作流、一个智能体、一个日历 MCP、一个会前技能及一个拥有自己技能的子插件，总计七份资源。工作流引用日程助手，日程助手引用本包和 LinkeeMem 的技能与 MCP。以下是可整段复制的 `keeco.yaml`，选取飞书的“查看日历列表”主操作和个人账号连接器实现。文件路径均相对于飞书样本目录。另附的完整飞书示例包含四个公开操作和 24 项底层操作。[实现文件目录](../../../integration/examples/feishu/) · [24 项操作版 keeco.yaml](../../../integration/examples/feishu/keeco.yaml)

```yaml
apiVersion: keeco.dev/v1alpha1
kind: Plugin
metadata:
  name: feishu
  version: 1.0.0
  title: 飞书
  description: 让智能体用你的飞书账号查看和管理日程。
  purpose: integrations
  section: apps
  i18n:
    en:
      title: Feishu
      description: Let an agent view and manage events using your Feishu account.
  tags:
    en:
      - Calendar
      - Scheduling
    zh-CN:
      - 日历
      - 日程管理
spec:
  contains:
    agents:
      - calendar-assistant
    skills:
      - agenda-brief
    mcps:
      - feishu-calendar
    plugins:
      - meeting-notes
    workflows:
      - morning-agenda
  dependencies:
    linkeemem:
      package: linkeemem
      version: ~0.1.0
  patches:
    insert:
      - id: keeco-feishu
        name: '@keeco/plugins/feishu'
  identities:
    feishu-user:
      service: feishu
      kind: user
      title: 飞书账号
  operations:
    calendar.list-calendars:
      kind: application
      entry: keeco-feishu
      version: 1.0.0
      title: 查看日历列表
      description: 列出已连接身份可见的个人日历、共享日历和资源日历，供你选择日程来源。
      effect: none
      permissions:
        agenda:
          resourceType: agenda
          action: agenda.events.read
        feishu.calendar:
          identity: feishu-user
          resourceType: feishu.calendar
          action: list-calendars
          scopeAlternatives:
            calendar-calendar-read:
              - calendar:calendar:read
            calendar-calendar-readonly:
              - calendar:calendar:readonly
            calendar-calendar:
              - calendar:calendar
      operation: list-calendars
      availability: host
      input:
        type: object
        additionalProperties: false
    feishu-calendar.list-calendars:
      kind: connector
      entry: keeco-feishu
      version: 2.0.0
      title: 查询已连接账号的日历
      description: 查询已连接账号的日历
      permissions:
        feishu.calendar:
          identity: feishu-user
          resourceType: feishu.calendar
          action: list-calendars
          scopeAlternatives:
            calendar-calendar-read:
              - calendar:calendar:read
      connector: feishu-calendar
      operation: list-calendars
      input:
        type: object
        additionalProperties: false
      effect: none
      availability: host
  publicActions:
    calendar.list-calendars:
      requirements: 连接飞书账号，并允许智能体读取此账号可见的日历列表。
      implementations:
        - feishu-calendar.list-calendars
  operationGroups:
    calendar:
      title: 日历访问权限
      description: 选择智能体可以访问的日历和允许执行的操作。
      operations:
        - calendar.list-calendars
---
apiVersion: keeco.dev/v1alpha1
kind: Agent
metadata:
  name: calendar-assistant
  title: 飞书日程助手
  description: 将传入的单次会议标题、开始时间和准备事项整理成会前简报。
  i18n:
    en:
      title: Feishu calendar assistant
      description: Prepare a brief from the supplied meeting title, start time and preparation notes.
  tags:
    en:
      - Calendar assistance
    zh-CN:
      - 日程助手
spec:
  path: agents/calendar-assistant.json
  uses:
    skills:
      - agenda-brief
      - linkeemem
    mcps:
      - feishu-calendar
      - linkeemem
---
apiVersion: keeco.dev/v1alpha1
kind: Skill
metadata:
  name: agenda-brief
  title: 会前简报
  description: 从日程中提取会议时间、参会人和待准备事项。
  i18n:
    en:
      title: Pre-meeting brief
      description: Summarize the meeting time, participants, and preparation items.
  tags:
    en:
      - Meeting preparation
    zh-CN:
      - 会前准备
spec:
  path: skills/agenda-brief/SKILL.md
---
apiVersion: keeco.dev/v1alpha1
kind: Mcp
metadata:
  name: feishu-calendar
  title: 飞书日历查询
  description: 向 MCP 客户端提供已授权日历的只读查询。
  i18n:
    en:
      title: Feishu calendar lookup
      description: Provide read-only access to authorized calendars for MCP clients.
  tags:
    en:
      - Read-only lookup
    zh-CN:
      - 只读查询
spec:
  path: mcp.json
---
apiVersion: keeco.dev/v1alpha1
kind: Plugin
metadata:
  name: meeting-notes
  title: 飞书会议纪要
  description: 随飞书交付的子插件，提供整理会后行动项的技能。
  i18n:
    en:
      title: Feishu meeting notes
      description: Provide a skill for organizing action items after a meeting.
  tags:
    en:
      - Meeting notes
    zh-CN:
      - 会议纪要
spec:
  contains:
    skills:
      - extract-action-items
---
apiVersion: keeco.dev/v1alpha1
kind: Skill
metadata:
  name: extract-action-items
  title: 提取行动项
  description: 从会议纪要中提取需要跟进的任务。
  i18n:
    en:
      title: Extract action items
      description: Identify follow-up tasks in meeting notes.
  tags:
    en:
      - Action items
    zh-CN:
      - 行动项
spec:
  path: skills/extract-action-items/SKILL.md
---
apiVersion: keeco.dev/v1alpha1
kind: Workflow
metadata:
  name: morning-agenda
  title: 提取会议标题
  description: 从传入的日程中按原顺序提取会议标题。
  i18n:
    en:
      title: List meeting titles
      description: Extract meeting titles from the supplied events in their original order.
  tags:
    en:
      - Meeting titles
    zh-CN:
      - 会议标题
spec:
  path: workflows/morning-agenda.json
  uses:
    agents:
      - calendar-assistant
```

上面这份清单的装配结果为 `Plugin/feishu`、7 个本地资源、1 个 Cordis 条目 `keeco-feishu` 和 2 项操作。两个 LinkeeMem 引用登记为外部依赖边，选定提供方的安装和修订后再绑定。以下命令校验仓库中 24 项操作的版本：

```sh
node scripts/protocols/check-keeco-manifest.mjs docs/integration/examples/feishu/keeco.yaml
npx tsc -b packages/imports
node scripts/protocols/check-keeco-manifest.mjs --assemble docs/integration/examples/feishu
```

两个版本均可离线装配与预览。先安装满足版本范围的 LinkeeMem，再安装飞书组合。七个成员共享飞书的包修订，两个外部引用绑定到所选 LinkeeMem 的安装及修订。启用和账号授权仍由各自的宿主管理。
