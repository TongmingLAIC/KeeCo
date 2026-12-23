# 客户端目录职责

按代码承担的职责确定所有者，不按“被几个页面使用”或文件名确定。Web、桌面和移动宿主共用这一套客户端；目录迁移不改变业务身份、授权、稳定标识和持久化引用。

| 所有者                                         | 内容                                                                                     | 不应包含                                        |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `app`                                          | 用户路由、导航、窗口、宿主能力装配、共用 Session 界面及跨插件组合                        | 插件的编辑器、领域查询、业务操作与业务模型      |
| `app/plugins`                                  | 插件运行时装配；`catalog` 内的插件目录、安装配置、文档与会话组合                         | 飞书授权、日历同步等具体服务实现                |
| `admin`                                        | 管理后台路由、管理视图与权限入口                                                         | 复制的插件业务实现                              |
| `components`                                   | 通用控件、认证界面、设置面板、插件视图容器、差异视图及第三方 UI 适配                     | 领域 API 调用、技能导入、插件配置状态管理       |
| `shared`                                       | API 传输与协议类型、身份认证、模型网关、宿主桥接、主题、语言、平台查询基础与插件 UI 契约 | 可见 UI、插件业务调用、应用页面以及它们的转出口 |
| `packages/plugins/src/modules/<domain>/client` | 该业务的界面、模型、编辑规则、查询、操作与测试                                           | 对 `app`、`admin` 或旧 `features` 的反向依赖    |

`features` 已退役。插件管理是应用平台职责，统一在 `app/plugins`；具体插件的实现归所属业务目录。

## 为什么保留 shared

`components` 统一承载通用 UI，`shared` 保留无可见界面的公共基础设施。请求传输、认证状态、宿主桥接、主题与语言、跨模块协议和注入接口不属于组件，也不属于单个插件。`shared` 不再转出组件或插件业务 API。

认证状态和权限判断留在 `shared/auth`，认证页面与边界提示位于 `components/advanced/auth`；插件注册与生命周期契约留在 `shared/pluginUI`，`PluginSurface` 的加载、错误与重试界面位于 `components/advanced`。业务请求函数进入插件的 `client/api`，中立数据契约留在 `shared/api/types`。

## 业务所有者

以下目录均相对于 `packages/plugins/src/modules`：

| 目录                     | 职责                                                                |
| ------------------------ | ------------------------------------------------------------------- |
| `office/client`          | Office 新建、编辑、预览、快照渲染、批注、草稿、版本、模板及生成进度 |
| `sessions/client`        | 消息展示、附件卡片、执行查询、协作状态与运行控制                    |
| `agents/client`          | 智能体生命周期模型、目录与授权查询                                  |
| `authoring/client`       | 智能体及工作流创作、配置、调试与创作生命周期 Hooks                  |
| `workflows/client`       | 工作流安装、发布及执行接口与查询                                    |
| `skills/client`          | 技能查询、档案编辑、导入、社区发布与经验草稿                        |
| `knowledge/client`       | 知识库列表、文档、检索与领域查询                                    |
| `personal-todos/client`  | 待办列表、编辑、共享、关联和冲突合并                                |
| `directory/client`       | 通讯录查询与联系人编辑                                              |
| `work-management/client` | 事项列表及事项领域查询，与既有工作管理服务对应                      |
| `connections/client`     | 服务与设备连接、授权、配对、扫码、凭据引用与飞书授权配置            |
| `projects/client`        | 项目文件、编辑器、Git 操作、仓库比较、参考资料与执行恢复            |
| `meeting/client`         | 会议交互与记录查询                                                  |
| `meeting-agenda/client`  | 日程及日历操作、系统日历访问配置                                    |
| `user-terminal/client`   | 终端创建、会话连接、读写租约、关闭和终端视图                        |
| `data/client`            | 数据插件模型设置与已接入资料管理                                    |
| `external-agents/client` | 本地智能体发现、开发工具接入说明                                    |
| `automation/client`      | 自动化目录、编辑、预览、查询与确认创建                              |
| `conversion/client`      | 转化任务接口与领域查询                                              |
| `websearch/client`       | 搜索插件策略、概况与审计查询                                        |
| `speech/client`          | 语音识别设置、识别通道与注入通用控件的服务适配                      |

白板、记忆、模型路由等既有插件继续使用各自的 `client`。独立的服务端 workspace 可以保留原包身份和编译边界；它们不承载应用页面。

## 保留在应用层的装配

- 首页按 `home.dashboardSection` 声明组合内容，插件负责数据加载、交互和可用性。
- 插件页面由 `client/contributions/route.pages.ts` 导出 `{ value: [{ path, load }] }`，`load` 动态导入插件里的页面。路由可声明 `accountTitle`、`requireAnyPermission`、资源中心布局 `resources` 或市场编辑区 `catalogEditor`。宿主在加载受保护的页面前核验登录态和权限，服务端仍逐次授权。
- 在同一目录的 `route.application.ts` 声明窗口标识、入口、匹配规则和可选侧栏项 `rail`。资料中心的分区、标题和移动导航由 `route.resourceSection.ts` 声明。
- 页面声明 `layout: 'session'` 后可用 `useEmbeddedSession()` 嵌入会话。通过 `useSessionDirectory()` 读取或操作会话，通过 `useWorkspaceChrome()` 使用设备选择和文件预览。
- 运行中的插件通过 `session.extensions` 提供输入控件、时间线、会话顶部与底部面板、变更面板和工作区视图。视图通过 `WorkspaceFileReady` 交付文档或附件，宿主在原标签页展示结果。
- 随客户端发布的交互放在所属插件的 `client/contributions/<能力名>.ts`，默认导出 `{ value, order? }`。同一目录每种能力一个文件，按 `order`（默认 0）和目录名升序组合。宿主用 Vite 在构建时发现，无须在宿主或导出表追加插件名。用 `optionalContribution<Contract>` 读取独占服务，缺少提供方时返回 `undefined`，多个提供方会触发错误。
- `runtime.ts` 提供工厂，安装状态、版本和授权仍由运行时核验。共享 Web 投影由插件根目录的 `web-ui.ts` 默认导出，运行 `npm run bundles:build` 刷新生成索引。
- 运行时依赖写在工厂或安装包的 `keeco.runtime.client.requires`，如 `[{ id: 'example.reviews', version: '^1.0.0', optional: true }]`。内置工厂的标识是 `pluginKey`，安装包使用模块名。工厂用 `create(host, dependencies)` 读取已绑定的模块，在返回的插件上用 `exports` 提供公开接口。安装包把所需模块名同时列入 `external` 后通过 `require(id)` 读取。缺少可选模块时读取结果为 `undefined`。
- 通过审批的原生客户端按需激活。提供首页等常驻入口的包可声明 `keeco.runtime.client.immediately: true`，启用后随宿主加载，停用或撤销审批时释放。
- `session.presentation.ts` 提供历史记录与文件预览，`session.interaction.ts` 提供编辑器和输入框绑定，`session.calls.ts` 与 `session.timeline.ts` 提供工具和消息展示。启用前就能读取的声明不能自行执行插件操作。
- `app/session/ResourceViewer` 向 `resource.viewer` 提供绑定到会话、资源和版本的只读接口。插件验证返回的版本与摘要。
- 跨插件静态依赖由提供方在 `client/capabilities/<名称>.ts` 明确导出，使用方按名称导入，例如 `import { useSelfSkills } from '@keeco/capabilities/skills.inventory'`。`console.*` 仅面向管理控制台，`portable/capabilities` 同时接受浏览器与服务端检查。
- 工作区服务提供方在 `client/contributions/workspace.services.ts` 中扩展 `WorkspaceServices` 并导出命名工厂。使用方用独立契约读取 `optionalWorkspaceService<ProjectDirectory>('project.directory')`。缺少服务时隐藏或停用对应操作，授权失败仍交由调用方处理。
- `workspace.tabs` 声明标签页的展示与存储规则，`workspace.resource` 声明资源视图及生命周期。保存和恢复共用同一个字段白名单，草稿和临时凭据留在内存中。
- `session.navigation` 提供导航，`project.panel` 提供项目面板，`workspace.materialSources` 提供资料来源，`workspace.search` 提供搜索条目。
- 插件市场决定安装流程和页面组合；连接、日历等服务模块实现自己的授权与操作。

通用 `PluginVisual` 只展示传入的信息，属于组件；技能档案编辑会调用技能业务接口，属于技能模块。`WorkflowFields` 是通过属性工作的 Flowgram 控件适配，保留在组件层。

## 依赖与检查

工作区、桌面和会话通过能力声明装配插件。跨插件协作使用公开契约，禁止直接导入其他插件的实现。插件复用认证、请求、资源权限、审计和共用 Session 链路，不另建运行时。

TypeScript、ESLint、Vitest、Vite 及界面/API 清单自动发现所有内置模块的 `client`。服务端编译排除浏览器实现。架构检查禁止插件反向导入应用、公共组件依赖业务实现，以及 `shared` 导入或转出插件实现。

`scripts/client-ownership.json` 记录已迁移实现的归属，阻止在旧位置恢复实现或兼容转出口。新增业务按以上原则落位，不因共用而移入 `shared`。样式迁移只能改基线路径，不能提高违规额度。

`shared` 不得依赖 `components`，`components` 不得依赖应用页面或插件实现。语音输入由宿主注入语音服务，文件导出中的 Office 操作由 Office 插件承担。架构检查同时检查这些依赖和已退役路径。
