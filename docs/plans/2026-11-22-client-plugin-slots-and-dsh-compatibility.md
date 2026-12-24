# 前端插件接入与 DSH Slot 兼容设计

2026-11-22。状态：首批实现已落地，完整方案分阶段推进。KeeCo 基线为 `dev` 的 `76774d4d383e9a16d72981b89d0ec8c72051e5f5` 及本轮可见的工作区源码；已有插件归属迁移继续按所属任务推进。

**目标是让插件通过公开契约接入界面，宿主按安装、作用域和生命周期装配贡献。** 首批交付类型化 slot、声明与释放、候选替换、统一客户端入口，并迁移 Office 资源预览和 Memory 项目面板。页面、导航及设置按同一贡献模型逐步迁移。完整应用外壳替换安排在这些路径稳定之后。

**采用版本化的 DSH 兼容子集。** 通用 slot 语义对齐 DSH，具体位置的数据、操作和布局逐项适配。源码 API、浏览器构建产物、业务接口分别判定兼容；包能加载或组件能显示，不代表整个 DSH Client 契约可用。内置和外部插件遵守相同的接纳条件，沿用[开放插件注册规范](../integration/open-plugin-registration-rfc.md)。

## 现有能力和需要消除的耦合

| 路径                                                                                                                                                | 已有实现                                                                                                                          | 本设计的处理                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| [UISurfaceRegistry](../../src/client/shared/pluginUI/index.tsx) 与 [PluginSurface](../../src/client/components/advanced/PluginSurface.tsx)          | Cordis effect 负责释放，React 懒加载、错误重试、排序与条件匹配已经存在。所有 slot 共用 `SurfaceProps`，包含 Memory 等具体业务字段 | 保留注册和渲染入口，演进为按 slot 定义输入的同一个核心；旧接口通过适配继续工作 |
| [客户端运行时](../../src/client/app/plugins/runtime.tsx)                                                                                            | 手工列出插件工厂、版本，并注入宿主组件；外部模块已经有批准后的加载路径                                                            | 从发行声明生成内置装配索引；两类来源进入同一准入、注册和撤销路径               |
| [应用路由](../../src/client/app/routes.tsx)                                                                                                         | 宿主直接导入产品页面并决定产品 URL                                                                                                | 产品声明页面与导航贡献；宿主保留路由解析、历史地址及资源访问检查               |
| [目录贡献](../../src/client/app/plugins/catalog/bundledDetail.ts) 与 [产品展示](../../src/client/app/plugins/catalog/productDetailContributions.ts) | 宿主持有具体提供方数组，部分内容需要在安装前展示                                                                                  | 普通内容来自声明；必要的随发行物提供的交互使用统一目录贡献契约                 |
| [资源面板](../../src/client/app/session/ArtifactPane.tsx) 与 [工作区资源面板](../../src/client/app/workspace/ResourcesCenter.tsx)                   | 通用容器导入 Office、Memory 等产品接口                                                                                            | 宿主提供资源位置和导航能力；插件注册查看器与专用操作                           |
| [审批说明](../../src/client/app/genui/approvalPresentation.ts)                                                                                      | 宿主直接调用 Office、Automation 的说明生成函数                                                                                    | 产品提供结构化说明，宿主保留审批事实、权限判断与确认操作                       |
| [项目面板](../../packages/plugins/src/modules/projects/client/pages/ProjectPanels.tsx)                                                              | 虽然使用 slot，宿主仍指定 `memory.project`                                                                                        | 项目区域按贡献列表渲染，产品身份和选择规则归插件声明                           |
| [DSH 适配](../../src/client/app/plugins/dshClientAdapter.ts) 与 [目标构建](../../packages/plugins/src/compatibility/dsh/client-target.ts)           | 支持 factory envelope，以及一个 dock 名称映射；可用字段和服务受到限制                                                             | 保留旧目标的既有行为，新增带基线和功能清单的兼容版本                           |

直接导入共享 Session、身份类型和基础组件不自动构成产品耦合。边界检查针对宿主业务页面引用具体产品实现、插件引用宿主私有页面，以及按产品名称分派的业务分支。生成的发行装配入口允许导入所选插件入口。

## 装配结构和代码归属

```mermaid
flowchart TD
  A[插件声明与浏览器入口] --> B[发行索引或批准后的资源清单]
  B --> C[现有 ClientModuleLoader 与 Cordis Fiber]
  C --> D[原生入口或 DSH 契约适配]
  D --> E[统一客户端贡献注册]
  E --> F[按类型渲染 Slot]
  E --> G[页面 导航 命令 描述数据]
  H[宿主 Session 资源与导航接口] --> F
  H --> G
```

沿现有 `src/client/shared/pluginUI`、`src/client/app/plugins` 和 `PluginSurface` 演进。拟增加小型公开契约包 `@keeco/client-ui`，提供浏览器安全的类型和稳定导出；声明合并的 `SlotMap` 在该包中直接定义。注册核心及 React 绑定继续由 KeeCo 客户端持有。插件通过 Cordis 服务取得运行接口，公共类型包不持有另一套业务状态。

`ctx.slots` 是新入口，旧 `ctx.uiSurfaces` 适配到同一注册核心。DSH facade 也使用该核心。各自保留版本化参数校验，不能各维护一个会产生不同候选结果的注册表。

迁移期由宿主装配模块声明既有扩展区域，并向对应布局提供渲染句柄。`PluginSurface` 校验声明所有者的句柄；原有调用点通过明确的宿主适配接入。插件自有的子区域通过 `children` 和注册时派生的 `renderSlot` 渲染。这样可以逐个改造现有页面，同时限制插件渲染不属于自己的位置，无须先把整个应用改成 DSH 的 root 树。

首版以 DSH 的固定源码和契约测试作为行为参照，在现有实现上补齐所选能力。后续若抽取上游纯核心，必须保留许可证、固定来源和同一套验证；不同时保留两套候选选择算法。整套 DSH renderer、Session 与 Client 模型不作为本轮依赖。固定版本的 [DSH renderer 清单](https://github.com/deepseek-ai/deepseek-harness/blob/2e39e70496aa02986ca6a820c5d497e816b69d7e/packages/client/ui-renderer/package.json)使用 React 18 开发依赖及自己的 Cordis peer，[KeeCo 客户端](../../src/client/package.json)使用 React 19 和本地 Cordis，直接引入完整栈不能视为无成本替换。

## Slot 声明与输入契约

每个 slot 的定义包括名称、契约版本、类型、作用域、owner 输入、可提供的操作，以及布局要求。owner 输入表示本次渲染位置已经知道的事实；插件私有服务经注册的 `inject` 投影为数据与回调。组件不会取得完整 Cordis 上下文或存储连接。

拟定的类型形状如下，代码用于说明设计，尚不是已发布 API：

```ts
interface SlotMap {
  'project.panel': {
    kind: 'list';
    scope: 'root';
    owner: ProjectPanelOwner;
  };
  'resource.viewer': {
    kind: 'keyed';
    scope: 'session-maybe';
    owner: ResourceViewerOwner;
  };
}
```

`ProjectPanelOwner` 提供当前项目引用、显示状态和浏览操作。`ResourceViewerOwner` 提供已解析的资源引用、固定版本、媒体类型、只读状态和宿主能力。字段引用现有领域类型；资源、项目、安装等实体 ID 继续由后端或可信宿主提供。slot 名、贡献 ID 和列表 key 是协议标识，不生成或替代实体 ID。

宿主在 `resource.viewer` 上按经过校验的资源描述选择 `entryKey`。插件不能以自行提交的文件名或 MIME 值取得资源权限。资源版本引用、下载、继续编辑及打开位置仍经过已有资源和导航路径。

| 作用域          | 契约                                                        |
| --------------- | ----------------------------------------------------------- |
| `root`          | 当前已认证账号的应用作用域；全局视图状态不跨账号共享        |
| `session`       | 必须有已解析的 Session 绑定；缺少绑定时不执行组件或注入工厂 |
| `session-maybe` | 接收可空的 Session 绑定，用于会话创建前后的连续界面         |

项目和资源通过 owner 引用进入，视图缓存按对应 ID、版本和绑定代次区分。应用级注册与一次组件挂载不是同一生命周期：面板隐藏不会重复创建注册；每次挂载的订阅、编辑状态和资源租约由视图绑定释放。跨账号、Session 代次或资源版本变化后，旧回调不得作用于新对象。

共享 Session、输入草稿、资源状态继续使用其现有数据源。声明的 slot store 只保存界面状态。首版宿主能力采用小型接口，例如打开资源、读取当前会话投影、导航和提交已定义操作；不暴露一个包含所有业务 API 的对象。可复用[文件导航接口](../../src/client/shared/pluginUI/fileNavigation.tsx)、[Session 贡献](../../src/client/shared/pluginUI/session.ts)和[工作区贡献](../../src/client/shared/pluginUI/workspace.tsx)，迁移时统一注册及撤销行为。

## 注册 选择与生命周期

首批实现 `single`、`list`、`keyed`。字段名和候选规则对齐 DSH，`order` 负责展示顺序，`priority` 负责同一位置的覆盖。

| 类型     | 同一候选位置的标识 | 选择规则                                             |
| -------- | ------------------ | ---------------------------------------------------- |
| `single` | slot 本身          | 最小 `priority` 的有效候选显示                       |
| `list`   | slot 与 `id`       | 先为每个 ID 选择候选，再按 `order`、注册顺序显示     |
| `keyed`  | slot 与 `key`      | 按 owner 的 `entryKey` 选择位置，再取最小 `priority` |

默认 `priority` 和 `order` 为 `0`。同一候选位置、同一优先级重复注册报冲突；不能用加载时间覆盖冲突。旧版按 `order`、ID 排序的行为由旧适配维持，新版采用注册顺序作为同序次序。该差异通过版本区分，不静默改变已有列表。

注册来源与候选位置分别记录。来源包含宿主确认的账号、安装 ID、模块、发行摘要、代次和本地贡献 ID；候选位置由 slot、key 或 ID 确定。新版 DSH 适配不能无条件把安装 ID 拼进候选 ID，否则同一 DSH 条目的覆盖会变成追加。普通插件使用带包命名空间的贡献 ID；覆盖他人已声明位置必须符合宿主提供的扩展契约。同包多安装的业务目标由 owner 绑定和已批准声明约束，不以抢占优先级决定操作哪个安装。

运行时同时执行以下规则：

1. 宿主或拥有渲染位置的组件注册声明，类型声明本身不令 slot 生效。一个名称只有一个存活的声明所有者；向未声明位置直接注册或重复声明均报错。
2. `slots.inject(name, effect)` 等待声明存在，在每个声明代次运行一次；声明撤回时释放 effect，重新声明时重新运行。调用者卸载后不再等待，也不再恢复。
3. 通过 `children` 声明的子位置只向所属组件提供渲染能力。注销父注册时递归撤销子声明、贡献与订阅，旧 disposer 重复执行无副作用。
4. 优先级遮蔽不等于注销。被遮蔽注册仍拥有自己的子声明，新组件不会自动继承其子 slot 渲染权限。父组件替换若需要接管子声明，必须通过明确的装配变更释放旧所有者并重新声明；失败时用原声明重建，不能出现两个所有者。
5. 懒加载失败、渲染失败或停用后，当前有效候选重新计算。选中组件失败时记录该代次的失败，尝试下一候选或宿主回退，保留显式重试；重试不形成自动循环。声明撤销和迟到加载通过代次及 AbortSignal 隔离。
6. 插件升级先准备新资源和契约，撤销旧操作资格并完成必要释放后发布新绑定。准备失败保留仍获授权的旧版本；旧版本已撤销时显示宿主回退。不能为恢复画面重新启用已撤销授权。

批量注册失败应回滚本次新增贡献，其他插件仍可用。组件卸载与长期任务取消分别处理；关闭视图不自动取消后端任务。录音、编辑器等需要释放或保存的资源沿用已有租约和关闭协议。

## 页面 导航和目录贡献

页面、导航、命令、审批说明属于带类型的贡献数据，由同一客户端入口注册并由同一 Fiber 清理。它们不以任意 ReactNode 或任意函数塞进一个全局 slot props 对象。

新插件页面默认挂在宿主管理的安装命名空间下，例如 `/plugins/:installationId/:pageId`。现有产品 URL 由插件声明历史别名，宿主路由器验证冲突并保存导航上下文。插件不能占用登录、授权回调和宿主管理路径。停用后的旧链接保留明确的不可用页及管理入口，不能转到另一个同名插件。

导航贡献引用已声明页面或命令，宿主统一呈现标题、可用状态与键盘行为。审批插件提供动作说明和事实列表；确认按钮、授权范围、请求摘要和提交路径归宿主，业务描述不能隐藏宿主要求展示的信息。

市场在未安装、未启用时使用产品声明生成详情。只有确有定制交互或必须在激活前工作的随发行物提供的模块，才声明目录贡献，并记录理由。该贡献仅取得目录所需能力。外部包在代码批准和加载条件满足前不执行客户端代码。这个规则延续仓库现行目录约束，并不因为 slot 存在而自动扩大加载范围。

## 客户端发行与协议演进

复用 [PluginClientAssets](../../apps/api/src/plugin-client-assets.ts)、[ClientModuleLoader](../../src/client/app/plugins/clientModules.ts) 和现有安装控制。资产继续通过已认证的同源地址、内容摘要和 SRI 加载。slot 是装配与生命周期边界，不是同源 JavaScript 的安全沙箱；现有代码批准和服务端资源授权仍是必要条件。

客户端静态声明拟扩展到 `keeco.runtime.client.ui`，包括声明版本、必需与可选契约、贡献 ID、目标位置、业务入口引用及需要的宿主能力。作者维护一份公开声明，构建器生成可离线核对的资产索引；运行注册必须与已批准声明相符。具体页面和业务实现仍位于插件包。内置索引从同一发行配置和浏览器入口生成，不把产品名单移到另一个手写文件。

`keeco-client-v1`、`dsh-client-v1` 继续描述现有 factory envelope；UI API 版本单独协商。新增 descriptor 的 UI 契约信息与 `adapterVersion`、来源摘要、目标摘要和依赖锁关联，不把 envelope 格式当作业务兼容承诺。

现有 [PluginClientModule Schema](../../packages/contracts/src/plugin-definition.ts) 是 strict object，旧客户端无法接受任意新字段。拟在 `/api/v1/ui-plugins?protocol=2` 提供新投影；无参数请求继续返回旧结构及其可用模块。新版先请求协议 2，确认响应版本后解析；遇到旧服务端响应再按旧协议处理。协议 2 为不满足契约的模块返回独立的不可用原因，不能令整个插件列表解析失败。旧协议不会收到需要新版能力的模块，产品目录仍能说明升级要求。

React、JSX runtime 和允许的公开宿主 facade 由 loader 统一供应。不得加载第二份 React，也不向插件暴露仓库内部路径别名。依赖按声明和锁解析；同名模块的不同安装在各自 Fiber 和实例状态下运行。共享宿主 slot 通过带安装来源的 facade 注册，不把第二个安装的贡献留在宿主不会消费的私有注册表中。现有 agent/workflow member 视图继续按安装、代次及成员解析。

## DSH 兼容基线与差异

固定对照基线为 DSH `0.2.2-rc.5`，提交 [`2e39e70496aa02986ca6a820c5d497e816b69d7e`](https://github.com/deepseek-ai/deepseek-harness/commit/2e39e70496aa02986ca6a820c5d497e816b69d7e)。兼容记录锁定该提交与实际使用的契约文件摘要；升级基线需重跑对应契约用例。

| 契约层                       | DSH 基线                                                                       | KeeCo 当前差异                                  | 设计决定                                                          |
| ---------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------- | ----------------------------------------------------------------- |
| 组件装配                     | `SlotMap`、`register`、`children` 声明及所有者渲染权限                         | 任意非空 slot 字符串可注册，无声明所有者        | 首批实现所选 slot 的声明、类型和渲染权限                          |
| 候选与排序                   | 五种类型；single/list/keyed 同一位置按最小 priority 选择，同优先级冲突         | 只有追加列表，ID 全局唯一，无 priority          | 首批对齐 single/list/keyed；chain/hoc 标记为未支持                |
| `slots.inject`               | 等待声明，每次声明代次创建和清理 effect                                        | 直接调用 `ctx.effect`，没有声明等待             | 新兼容版本使用完整声明生命周期                                    |
| `conversation.composer.dock` | session 作用域，位于 composer 卡片下方                                         | 接到 `leadingChrome`，未提供 Session 标准 props | 旧目标保持有限行为；完整 bridge 需补齐位置、作用域和输入契约      |
| 标准 props                   | `useSession`、`useConversation`、`useInput`、`inputActions` 等由所属适配器提供 | 单纯给组件 `SurfaceProps`，没有等价数据与操作   | 按实际字段与操作逐项映射；缺失项不提供伪造 hook 或空实现          |
| store 与注入                 | 声明 store、observable 转 hook、slot-level inject、locale                      | 现有服务和 React Context 各自提供               | 原生先定义所需能力；未验证的 DSH store/inject/locale 形式明确拒绝 |
| Factory                      | `registerFactory`、`renderFactorySlot` 与每次调用的局部组件                    | 没有对应通用 API                                | 后续复用需求驱动实施；首批不承诺 Factory 兼容                     |
| Client 模块                  | DSH 客户端依赖、factory 和 external 模块协议                                   | 能转接已测试的 envelope，供应模块有限           | 保留格式适配，新增明确依赖及特性声明；不装作已供应整个 DSH 包     |
| 身份与权限                   | DSH 宿主自己的 Session、服务及模型接口                                         | KeeCo 有自己的安装、资源、授权与持久引用        | 通过真实宿主操作转换；不将 DSH ID 直接当作 KeeCo 资源身份         |

上述行为来自固定版本的 [slot 核心](https://github.com/deepseek-ai/deepseek-harness/blob/2e39e70496aa02986ca6a820c5d497e816b69d7e/packages/client/ui-slots/src/index.ts)、[注册与注入实现](https://github.com/deepseek-ai/deepseek-harness/blob/2e39e70496aa02986ca6a820c5d497e816b69d7e/packages/client/ui-renderer/src/client/registry.ts)、[Conversation 契约](https://github.com/deepseek-ai/deepseek-harness/blob/2e39e70496aa02986ca6a820c5d497e816b69d7e/packages/client/ui-conversation/src/client/contract/slots.ts)和 [Factory 说明](https://github.com/deepseek-ai/deepseek-harness/blob/2e39e70496aa02986ca6a820c5d497e816b69d7e/packages/client/ui-slots/README.md)。

现有 [DSH 测试](../../src/client/app/plugins/dshClientAdapter.test.tsx)、[目标转换测试](../../tests/dsh-client-target.test.ts)和[浏览器验收脚本](../../scripts/acceptance/plugin-client-browser.mjs)以不读取 props 的装饰组件为主，不能据此认定 Session 交互兼容。旧适配器还将 `@deepseek-ai/dsh-client-ui-conversation` 依赖归为已供应；新版本必须把这一声明收窄到实际支持的功能集合。

## DSH 兼容版本和接纳规则

将已有 `keeco-dsh-client/1` 冻结为旧目标适配，不扩大其兼容标签。拟新增 `keeco-dsh-client/2`，携带基线、所需特性、具体 slot 映射版本与行为验证记录。兼容分为以下层次：

| 层次             | 可以承诺什么                                     | 交付条件                                                            |
| ---------------- | ------------------------------------------------ | ------------------------------------------------------------------- |
| 格式适配         | 已批准的指定 factory 产物能由 loader 加载        | entry、chunks、external、React、样式及资产约定通过检查              |
| 核心语义兼容子集 | 所声明的 slot API 在两端有相同选择和生命周期行为 | 对同一组注册序列执行 DSH 基线与 KeeCo 契约用例                      |
| 具体 slot 兼容   | 某个具名位置的数据、操作、作用域和布局可用       | owner 与标准 props 全覆盖，操作连接真实宿主接口，浏览器行为验收通过 |
| 完整 Client 兼容 | 整个 DSH Client API 与业务服务可用               | 本设计不作此承诺                                                    |

首批对外公布核心子集及明确声明不使用 Session props 的装饰型扩展。它们只能标为受限扩展，不能标成完整的 `conversation.composer.dock` 契约。完整 dock bridge 必须在 Session 标准数据、输入动作和布局均可映射后单独发布。无法完成映射的操作需要插件移植或提供独立 KeeCo 入口。

映射清单逐项记录源 slot、目标 slot、kind、scope、owner 和标准 props、动作转换、布局位置、错误回退、适配器版本及验证状态。静态清单可以描述未完成的候选，运行时仅发布已满足条件的映射。原生独有位置使用 KeeCo 契约名，不借用一个尚未提供其完整语义的 DSH 名称。

新目标的接纳依据是静态需求声明、构建产物检查、运行注册检查与行为测试共同成立。AST 扫描不能证明任意动态 JavaScript 没有使用某个 props 或 hook；需求无法确定时报告待移植，不能用“扫描没发现”自动认定兼容。对没有新声明的旧包，继续使用旧目标或要求作者提供目标入口。

适配错误至少包含源文件或贡献位置、契约名、要求版本、可用版本和迁移建议。区分 `slot-contract-unsupported`、`slot-props-unmapped`、`client-service-unmapped`、`client-contract-version-unsupported`、`client-runtime-abi-unsupported`、`slot-registration-conflict`。必需项失败使本次客户端激活失败；可选项仅在声明为可选且没有必需依赖时停用，并保留原因。

DSH 的 `root`、`main`、`sidebar` 等名称不直接映射到 KeeCo 外壳。其默认所有者、子声明、标准服务和导航含义不同，名称相同不足以授权替换。未来需要外壳兼容时，作为独立配置和契约版本处理。

出站 KeeCo → DSH 同样按实际依赖判定。只使用共同子集的组件可以生成双目标；依赖 KeeCo 资源与授权服务的组件提供单独 DSH 实现。保留原始发行物与各目标摘要，发布方能够复现转换。不得把整个 KeeCo 原生客户端重新标记为 DSH 格式。

## 第一批业务迁移

| 迁移对象        | 新边界                                                                                                     | 保留的行为与完成条件                                                                                                                  |
| --------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Office 资源预览 | 增加 `resource.viewer` keyed slot；Office 注册支持的资源类型及打开操作。通用资源外壳使用宿主导航和资源能力 | 固定版本预览、下载、引用、编辑状态及关闭确认保持可用；从 `ArtifactPane` 移除 Office hook 和专用组件导入，未知类型及插件失效走通用回退 |
| Memory 项目面板 | 将 `project.panel` 声明为类型化 list，Memory 自注册项目面板；宿主不再固定选择 `memory.project`             | 项目切换不串数据，恢复既有链接和选择，停用时撤销订阅；另一测试插件可接入同一位置，无需改宿主页面                                      |
| 内置客户端装配  | 构建器从发行声明生成两者的客户端入口索引；运行时消费描述而非产品分支                                       | 同一发行物预装或独立安装使用同一注册行为；源码入口不成为绕过客户端契约的特例                                                          |

既有 `resource.preview` 承载 Memory 和 Automation 的面板语义，继续保留；不能直接把它改成按 MIME 分派的 slot。新资源查看器使用独立名称，避免以相似名称覆盖不同契约。

每次迁移都保持共享设计 tokens、页面骨架、键盘路径和真实错误提示。Office 编辑草稿及历史资源引用不保存在易失的 slot registry 中；组件替换通过现有编辑状态和保存协议处理未保存内容。

## 实施顺序与退出条件

| 阶段               | 实施内容                                                                                            | 完成条件                                                                 |
| ------------------ | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| P0 契约与兼容记录  | 固定 DSH 基线，建立 slot 清单、现有消费者与旧 ID 映射，定义协议 2 Schema 和公开类型                 | 每项字段有所有者；未知能力可报告；新旧协议的读取和降级用例明确           |
| P1 注册与渲染      | 在现有核心补类型、声明所有者、single/list/keyed、priority、等待与递归释放、错误回退；接入旧接口适配 | 契约和渲染测试通过，同一位置没有两套注册事实                             |
| P2 装配与业务闭环  | 实施协议协商、生成装配入口、Office 和 Memory 迁移；接入宿主能力 facade                              | 两条真实路径正常；同包多安装和启停有效；新增同类插件无需修改宿主业务文件 |
| P3 DSH 新兼容目标  | 在 P1/P2 上实现 adapter 2、特性校验和跨实现用例；按可验证范围发布位置 bridge                        | 每项兼容承诺有对应证据；未支持项明确失败；旧目标可继续使用               |
| P4 扩展其他入口    | 迁移路由、导航、设置、审批说明和工具结果展示，逐项减少具体产品导入                                  | 已迁移路径的边界检查阻止新增产品依赖，历史 URL 和引用仍能解析            |
| 后续外壳与高级组合 | 根据实际插件需要实现 chain、hoc、Factory、root 布局替换                                             | 独立定义替换范围、子声明所有权及回退，不提前宣布 DSH 全量兼容            |

实现时分别维护 slot 契约版本、模块资产格式、适配器版本；一个维度升级不隐式改变另外两个。保留旧声明及发行摘要，恢复旧版本走现有安装版本和控制状态，不能靠删除新资源或清理用户数据库回退。

## 验证矩阵

| 层次       | 必须验证的行为                                                                                              | 入口                                                                                                                                         |
| ---------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 类型与准入 | 错误 owner、缺 key/id、未知版本、未声明位置、重复所有者、同优先级冲突；可选与必需能力分开处理               | 公开契约类型用例、[客户端 Schema](../../packages/contracts/src/plugin-definition.ts)及构建目标测试                                           |
| Slot 核心  | 候选覆盖与恢复、同序排序、声明等待、递归清理、重复 disposer、父被遮蔽但未注销、同一父再次声明               | 扩展 [pluginUI 测试](../../src/client/shared/pluginUI/pluginUI.test.tsx)，增加与固定 DSH 核心的对照用例                                      |
| React 绑定 | 异步加载迟到、错误回退与重试、多个渲染位置、Session 绑定变化、项目及资源版本切换                            | 组件测试和 [runtimeLifecycle](../../src/client/app/plugins/runtimeLifecycle.test.tsx)                                                        |
| 装配和资源 | 升级失败、停用和授权撤销、同包多安装、账号切换、相同模块名不同代次、单份 React、资源摘要变化、协议 1/2 互通 | [loader 测试](../../src/client/app/plugins/clientModules.test.tsx)、[资源服务](../../apps/api/src/plugin-client-assets.ts)及真实插件加载路径 |
| 业务路径   | Office 固定版本与未保存状态、Memory 项目切换、停用回退、键盘操作、历史深链、新贡献无需宿主改动              | 当前 dev 预览作日常人工确认；自动化契约运行显式使用隔离资源                                                                                  |
| DSH 双目标 | 同一组件和注册序列在固定 DSH 与 KeeCo 的候选、注入、释放结果一致；真实输入动作与未支持功能失败              | 扩展 [DSH 目标测试](../../tests/dsh-client-target.test.ts)和浏览器验收；装饰组件不替代交互验证                                               |
| 依赖边界   | 宿主业务页面无新增产品实现导入，插件不引用宿主私有页面，生成装配索引无手写产品分支                          | 扩展 [现有边界检查](../../scripts/check-boundaries.mjs)及 [客户端归属清单](../../scripts/client-ownership.json)                              |

自动化验收使用显式的临时存储、附件和 cookies，禁止对个人数据库运行测试或清理。单纯注册及渲染行为不需要模型调用；涉及真实业务接口时通过已有宿主授权路径验证。提交上游前执行仓库要求的检查，并分别报告通过、失败和未覆盖项。

首批成功的判断是两条迁移路径和共同契约测试成立，且插件作者可以在这些已声明位置完成接入。仅增加注册 API、移动实现文件或让示例文字显示出来，都不足以完成这一阶段。

## 首批实现记录与剩余边界

2026-11-22 首批实现：

- `@keeco/client-ui` 提供可独立分发的类型、版本常量和 `useSlotSignal`。既有 Office 读取类型迁入公开子入口，旧路径保留类型别名。
- `UISurfaceRegistry` 的旧接口与 `ctx.slots` 共用 `SlotCore`。核心覆盖 single/list/keyed、优先级、排序、声明等待、所有权句柄、递归撤销及批量发布。公开宿主出口先开放 `project.panel` 与会话中的 `resource.viewer`；自定义子树的 React 渲染 API 尚未开放。
- 同一位置有多个安装时，宿主必须传入 installationId（内置绑定使用 bundledPluginKey）或通过业务匹配排除不适用提供方；否则明确报冲突并保留通用资源 fallback。优先级只在已选安装内比较。自动选择/记忆查看器偏好的产品流程后续实施。
- 注册先准备、激活成功后成批发布，失败撤销本次注册。此保证只覆盖注册表；factory/apply 的任意网络请求或全局 DOM 副作用不具有可回滚性。升级目前先释放旧代次；保留旧视图、等待编辑保存、完整资源事务和有界激活仍属于后续工作。
- 提供方升级、撤销及依赖声明变化会沿旧依赖图释放消费者，按依赖顺序重新加载，避免消费者复用旧 exports。释放顺序为消费者先于提供方。
- Office 快照实现归 Office 插件，经 `resource.viewer` 选择；宿主 `ResourceViewer` 保留授权读取及 documentId/version/digest 校验。Memory 项目区域改为通用 `ProjectPanels` 列表。原有项目导航分类、ArtifactPane 的专用编辑入口、其他工作区入口尚未完成迁移，不能据此宣布宿主与所有插件已全面解耦。
- 视图身份变化会重新挂载，并取消旧视图信号；账号变化沿现有运行时替换。跨窗口、后台休眠和离线撤权仍需后续端到端验证。Office CSS 沿现有命名空间，portal 与共享样式的完整约束尚未落地。
- 独立插件用例只包含公开 SDK、React 和类型 peer，在临时目录完成类型检查、浏览器构建、宿主 factory 加载、按钮交互及卸载。它不证明完整 Office 编辑器、worker、字体与所有第三方控件已经能够独立分发。
- `uiApiVersion` 是原生导出契约版本，与 envelope 版本分开；未知版本激活失败。服务端 `protocol=2` 协商、生成内置装配索引、DSH 新目标及双端固定版本契约验证尚未完成。旧 DSH v1 仍明确拒绝 priority、children、store、inject、locale 等扩展字段，没有扩大其兼容承诺。

这里的原生错误边界按一次挂载隔离并允许重试，不按 DSH 的全局候选退役规则处理；DSH 新目标必须另行映射及验证。
