# KeeCo 系统插件

系统插件的代码、工具和装配统一归属本工作区。Cordis 位于平级的 `packages/cordis`，负责插件生命周期；模型调用继续经过统一 ToolRuntime 和 `ctx.approval`。

## 插件之间的依赖

| 提供方目录              | 使用方式                                                                      |
| ----------------------- | ----------------------------------------------------------------------------- |
| `client/capabilities`   | 从 `@keeco/capabilities/<能力名>` 导入所需符号                                |
| `capabilities`          | 服务端从 `src/composition/bindings/<能力名>.js` 按相对路径导入                |
| `portable/capabilities` | 同一份公开接口供两端使用，必须通过浏览器边界检查                              |
| `contributions`         | 服务端同一扩展点可有多个提供方，默认导出 `{ order, value }`，按顺序和路径装配 |

文件名为 `<能力名>.ts`。不兼容的第二版另用 `.v2` 后缀发布，消费者按名称精确选择。开发和构建时自动生成绑定，也可运行 `node scripts/plugin-capabilities.mjs` 刷新。客户端的可选服务和页面扩展见[客户端接入说明](../../src/client/README.md#保留在应用层的装配)。

宿主通过 `@keeco/plugins/composition/bindings/<能力名>` 使用服务端契约。单一实现放在 `capabilities`，可选或多实现的扩展放在 `contributions`。新工具在所属插件的 `tool.catalog.ts` 声明归属和展示信息，按需提供 `agent.tools`、`session.policy`、`tool.results` 等实现。新增宿主装配项使用 `host.profile`。应用资源所有者在发布包旁的 `tool-permissions.json` 中选择清单权限和历史别名，运行 `npm run bundles:build` 刷新索引。

运行 `node scripts/check-boundaries.mjs --json` 查看 `frameworkDependencies` 中的直接引用，以及 `pluginDependencies` 中的使用位置、依赖方式和提供方。代码依赖不授予资源权限。需要另一安装实例参与执行时，在包的 `dependencies` 中声明，平台负责版本锁定、作用域和激活检查。

## 独立发布控制台

平台管理（`platform-console`）和租户控制台（`tenant-console`）独立发版。每个插件在 `src/modules/<插件名>/release.json` 中声明版本和宿主接口。所有用户都能查看市场条目。Web 服务读取受信发布目录后，管理员才能安装或升级。本地端可从市场前往已连接的 Web 站点。

### 1. 在发布机上签名

在仓库根目录执行命令。首次发布才需要 `keygen`，以后沿用同一密钥对。私钥留在发布机的仓库外。下面以租户控制台为例，发布平台管理时将 `tenant-console` 换成 `platform-console`。

```sh
npm run console:plugins -- keygen --private-key "$HOME/console-private.pem" --public-key "$HOME/console-public.pem"
npm run console:plugins -- pack tenant-console --private-key "$HOME/console-private.pem" --output tenant-console.keeco-console
```

交付 `.keeco-console` 文件和命令输出的 SHA-256 摘要。部署方通过可信渠道核对发布公钥。

### 2. 在部署机上发布并校验

以下命令假设包在仓库根目录，公钥已保存为 `$HOME/console-public.pem`。发布目录默认为 `packages/plugins/releases/consoles`。如需改用外部目录，请给 `publish` 和 `verify` 传入同一个 `--directory` 路径。

```sh
npm run console:plugins -- publish tenant-console.keeco-console --public-key "$HOME/console-public.pem"
npm run console:plugins -- verify --public-key "$HOME/console-public.pem"
```

确认插件名、版本和摘要与发布方一致。首次配置时，把命令输出的 `consolePlugins` 合并到 [Web 服务配置](../../config/example.yaml)。容器内要只读挂载目录和公钥，并使用容器内的绝对路径。配置变更后重启 Web 服务。向同一目录发布新版本后，刷新插件市场即可查看。

### 3. 在 Web 插件市场选择安装范围

| 插件       | 谁能操作                                                                                    | 影响范围      |
| ---------- | ------------------------------------------------------------------------------------------- | ------------- |
| 平台管理   | `consolePlugins.operators` 中列出的账号，同时拥有 `system_admin` 角色。名单为空时无人可安装 | 整个 Web 部署 |
| 租户控制台 | 个人或团队空间所有者，或拥有 `plugin.manage` 的企业管理员                                   | 选中的空间    |

进入插件详情，核对目标空间和版本后选择安装。打开控制台仍需当前账号拥有对应权限。升级或卸载会撤销该范围的旧管理凭据，保留业务数据。

### 发布异常与升级

- **版本已存在**。运行 `verify` 核对摘要。相同则无需再次发布。内容有变化时，递增该插件 `release.json` 的 `version`，用新的输出文件名重新签名，再发布。
- **验签失败**。核对已信任的公钥和交付摘要，从发布方重新获取原包。保留仍被安装引用的旧版本，每个空间都需要单独确认升级。
- **市场看不到可安装版本**。核对 Web 服务账号是否能读取公钥和完整发布目录，确认配置指向两个插件目录的共同上级。可见版本但缺少安装操作时，核对上表中的账号、角色和权限。

## 许可与第三方插件

插件授权范围见[项目授权说明](../../LICENSING.md#插件与扩展)：KeeCo 自研插件的原创代码遵循项目的 AGPL-3.0-only 协议，文件或组件另有声明的除外。独立第三方插件的著作权归其开发者或相应权利人，许可由其自行选择和声明；引用的上游代码保留原有许可，受 AGPL 约束的组合或衍生作品仍须履行相应义务。

KeeCo-developed plugins follow the project's AGPL-3.0-only terms for original code unless separately declared. Independent third-party developers retain their rights and declare their own licenses, while preserving applicable upstream and combined-work obligations. See [plugin licensing boundaries](../../LICENSING.md#plugins-and-extensions).

## 入口与目录

应用按业务职责组织；连接、鉴权、凭据、生命周期和资源授权是宿主标准能力。边界与兼容规则见[应用与宿主标准能力](../../docs/runtime/APPLICATION-HOST-CAPABILITIES.md)。

- `@keeco/plugins/<module>`：模块的公开入口。
- `@keeco/plugins/catalog`：不提前加载业务服务和可选驱动的能力目录。
- `@keeco/plugins/composition`：API、Worker 的组合、工具装配和发布恢复。

飞书等业务插件共用 npm 包 `@keeco/plugins`。例如飞书的授权、操作和 Cordis 模块入口均定义在 `src/modules/feishu/keeco.yaml`。运行 `npm run bundles:build` 后，构建器将清单和生成的 Cordis patch 一起写入仓库根目录的 `dist/plugins/feishu/`，供宿主预装或单独导入。

```text
src/modules/
  knowledge/          # 工具、Cordis 宿主，engine/ 内为知识库实现
  directory/          # 通讯录服务及工具
  projects/           # 项目管理与材料、Git 工具，client/ 仓库操作界面
  project-files/      # 受信工作目录中的文件与命令工具
  sessions/           # 会话运行工具、service/、intent-router/、client/ 消息展示
  session-management/ # 查询、创建、管理会话
  interactions/       # 问答与界面工具，genui/ 实现
  agents/             # 智能体工具，platform/ 服务，client/ 生命周期编辑模型
  skills/             # 技能工具，service/ 实现
  workflows/          # 工作流工具，复用 agents/platform 的数据与服务
  authoring/          # Creator、Optimizer、共创指导，client/ 创作与调试界面
  automation/         # 自动化业务入口和界面，调度服务由 packages/automation 提供
  memory/             # 记忆工具与 Cordis 宿主，engine/ 中立读写契约及引擎
  websearch/          # 网页工具，service/ 网络、策略与配额实现
  research/           # 研究及报告工具
  office/             # Office 工具、client/ 界面、service/、kernel/ 与计算线程
  browser/            # 浏览器插件、service/、playwright/、mcp/
  computer/           # 电脑插件、service/、cua/
  system/<os>/<plugin>/ # 操作系统集成，例如 ios/calendar、android/calendar、macos/files
  github/             # GitHub 应用：账号、仓库协议、操作和界面
  gitee/              # Gitee 应用：账号、仓库协议、操作和界面
  tencent-meeting/    # 腾讯会议应用：网页授权、日历同步和会议操作
  feishu/             # 飞书应用：连接、消息、日历等业务贡献
  wecom/              # 企业微信应用
  wechat/             # 微信应用
  dingtalk/           # 钉钉应用
  telegram/           # Telegram 应用
  credentials/        # 历史宿主入口兼容；实现位于 packages/credentials
  connections/        # 宿主连接界面和兼容入口；实现位于 packages/connections
src/composition/
  profiles/           # 宿主组合
  agent-tools.ts      # 基础工具组合与各模块 Cordis 子 Fiber
  business-tools.ts   # API、Worker 共用的业务工具组合
  business-capabilities.ts # 知识库、通讯录的服务与工具共同挂载
```

## 内部编译单元

模块内部的独立 workspace 保留已有私有包身份，例如 `@keeco/knowledge`、`@keeco/office`。它们的实际代码已迁入上述目录，旧目录不再保留实现或软链接。保留这些编译边界，是为了让记忆契约、会话服务、驱动和创作引擎不反向依赖包含全部插件的装配包，也让历史发布按原包身份恢复。新宿主通过 `@keeco/plugins/<module>` 使用业务服务。

新增内部 workspace 必须同步 npm workspace、TypeScript 引用、模块的 `exclude` 和发布归档检查。独立编译单元只负责依赖与代码打包，不建立第二套工具运行时或授权机制。历史发布使用归档中保留的原始代码和包身份，不用当前代码替代。

## 生命周期与授权

知识库、通讯录的工具与 API 复用同一服务实例；工具绑定业务插件的 Fiber。其他基础、研究、创作工具由 composition 按所属模块挂载子 Fiber。停用模块会撤回该模块的工具注册，拒绝旧引用，并中止、等待在途工具调用。API 和 Worker 使用同一组合工厂。

工具调用仍使用受信运行上下文、任务绑定和实际资源权限。允许使用系统操作不等于获得知识库、项目或文件的访问权。多个安装暴露同名操作时继续按用户权限、任务绑定和固定版本选择，不因目录迁移改变授权记录、能力 ID 或选择规则。

## 验证

- `tests/builtin-service-ownership.test.ts`：同一实例、卸载、旧引用、独立模块和晚绑定工具。
- `tests/published-code-recovery.test.ts`：多层子路径、嵌套编译单元和新旧归档恢复。
- `tests/boundaries.test.ts`：嵌套 workspace 与中立记忆引擎的边界。
- `scripts/acceptance/permission-activity-api.mjs --inventory` 查询独立测试库中的实际能力目录。权限许可、历史记录和会话审批默认值通过 `scripts/acceptance/permission-unification-ui.mjs` 验收。

测试数据库必须与日常库分离，临时 schema、附件和 cookie 用后清理。

## 外部服务连接

`connections` 与 `credentials` 是基础插件，不向模型暴露原文凭据读取操作，也不计入 146 项业务操作基线。服务插件注册适配器，API、Worker 与个人本地入口复用同一 Cordis 服务；操作许可仍由 `ctx.approval` 与实际任务绑定检查。连接器按新系统实现，统一使用 `connectionId` 和权威 `ownerAccountId`，不保留旧格式兼容。当前范围与接入方式见 [连接插件说明](src/modules/connections/README.md)。

## 浏览器实现的归属

业务界面及领域 Hooks 位于各模块的 `client`，通过显式 `@keeco/plugins/<module>/client` 入口提供。自动化浏览器实现位于 `src/modules/automation/client`。`@keeco/automation` 保留服务端及浏览器安全契约的独立编译身份。

应用平台的插件目录、安装管理、宿主装配位于 `src/client/app/plugins`。具体服务的授权与操作属于具体模块，不因为在应用商店显示就放进平台页面。`shared` 不再转出领域 Hooks 或插件实现；公共组件只消费属性、事件与中立契约。

完整职责、合理的宿主适配例子与自动检查见 [客户端目录职责](../../src/client/README.md)。

## 生产者插件与本地宿主贡献

Klein 与灵玑•织语是生产者插件：声明式的桌面 Bundle 随宿主预置，引擎实现位于各模块的
`engine/`，生成包的校验、安装与恢复位于各模块的 `host/`。它们通过
`composition/producer-contracts` 与内核的 `@keeco/plugin-platform/composition` 使用宿主提供的授权、
浏览器准入和引擎执行能力，不反向导入 API 或 `execution-plane`。

织语随应用分发固定版本的引擎栈（`vendor/appweave`，来源见其 PROVENANCE）。上游锁随插件
包封存，首次使用时校验归档、解包并以原子改名准入；没有归档的开发宿主回退为按同一提交
从公开源获取。

`composition/local-host-contracts.ts` 定义通用的本地贡献契约：需要在 MCP 激活前完成引导的
贡献通过 `composition/local-host.ts` 声明启动、恢复、停止方法和受信的 stdio 可执行程序，
当前没有随包交付的实现。API 宿主只装配这些贡献，并保留身份、安装、授权、隔离执行和浏览器
准入检查。普通插件声明不能自行提升为宿主贡献，也不能覆盖其他插件或操作者已注册的可执行
程序。引导仍须经过现有安装操作与 MCP 授权；代码迁移保留原命令标识、安装摘要、历史产物
协议以及个人数据目录，不重新授权或迁移用户数据。

## 业务实现与宿主接口

Klein、知识订阅、Data、Office 和 LinkeeMem 的宿主侧业务实现位于各模块的
`host/`。这里的 `host` 表示需要宿主提供能力，不表示它可以反向导入 API 或
`execution-plane`。执行引擎、生成包安装、网络读取等中立接口位于内核的 `packages/plugin-platform/src/composition/`；
插件通过显式端口调用它们。渠道协议适配位于 `connections/channels` 和 `feishu`。

宿主仍负责 HTTP 身份解析、当前执行绑定、资源授权、模型网关、审计和存储实例。
例如 Office 历史内容的解释、裁剪和回执核验归 Office；宿主提供当前文档访问和
密封运行记录的授权。Data 分派器只使用宿主传入的受限资源接口，结果发布前的
授权复查仍在原有执行路径。应用启动入口可以装配具体插件，但不能内嵌其流程。

Data 的业务分派器消费 `DataToolStorage`，只暴露集合、目录同步、语义索引和发布
仓储操作。`createDataToolStorage` 在可信装配处接收宿主已经包装的数据库连接，
继续保留读取与提交的授权检查。这个内置仓储适配器使用现有共享 SQLite，不能
作为第三方插件可调用的 SQL 接口；第三方持久化需通过按安装隔离的存储服务。

产品名称、说明、标签、英文翻译和详情页引用的文档只由各模块的 `keeco.yaml`
声明。已随包发布的插件读封存清单；由平台直接装载、没有 Bundle 的模块各有一份
`keeco.yaml`，其中的 `Plugin` 文档以入口的目录键命名，由根文档经
`spec.contains.plugins` 归属。由平台直接装载、没有自己模块的入口也集中在
`composition/profiles/keeco.yaml`：核心包的服务、执行核心的运行时服务（文档名
`harness.core.<服务>`，服务名写成小写连字符形式）和内置工具包。
`composition/catalog-metadata.ts` 只按 Cordis 入口建立索引，不保存文案；API 代码里
不再有任何目录文案。KeeCoMem 入口读灵玑众忆自己的 `keeco.yaml`。

详情页需要更长的说明时，在 `metadata.documentation` 里按路径引用包内文件，
例如 `documentation: [{path: docs/overview.md, title: 功能说明}]`。英文正文放在
`en/<path>`。引用的文件必须随包发布，宿主只读取清单声明的路径。

会话指令（计划、问答、执行、目标、压缩）的目录文案写在各自模块的 `keeco.yaml` 里。
命令定义中的一行说明只用于输入框的菜单。已安装的指令按编号、命令词、版本和动作识别，
文案和实现模块的名称变了也不会让它失效。

LinkeeMem 只维护 `keeco.yaml`。包里不再手写 `plugin.json`，装配时由清单生成；
已归档的旧版本在目录里显示当前版本的文案，安装和授权仍指向原来的版本。

LinkeeMem 的连接管理必须在激活前支持授权、恢复和端点诊断，因此注册 shipped
catalog contribution。宿主注入安装操作、撤销授权和凭据编辑器；连接展示、
默认凭据方式、目录别名和产品错误文案由 memory 插件提供。MCP 目录同样先由
宿主解析安装事实，再应用插件声明的列表投影。这些贡献不会授予执行权限。

后端纯单元测试位于 `src/modules/<owner>/tests`；跨宿主身份、授权与生命周期的
集成测试保留在根目录 `tests`。普通 Vitest 运行包含两者，系统 CI 的插件排除
模式继续排除插件单元测试。`scripts/plugin-ownership.json` 与
`scripts/client-ownership.json` 记录迁移归属，边界检查拒绝旧路径回流、插件反向
依赖执行宿主，以及通用目录和安装界面中的产品身份分支。
