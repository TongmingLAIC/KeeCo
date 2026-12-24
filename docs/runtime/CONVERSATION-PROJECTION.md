# 执行过程投影

KeeCo 直接复用 [DSH Conversation 核心（固定版本 e8f7b93）](https://github.com/deepseek-ai/deepseek-harness/tree/e8f7b93/packages/client/ui-conversation)：`ConversationNodeAssembler`、`ConversationLocationIndex`、`ConversationGroupStore`、Chat `ProcessState` 及展示策略。原始源码和 MIT 许可保存在 `vendor/dsh-conversation-core`，可重建运行包在 `packages/dsh-conversation-core`，来源和适配边界见其 `PROVENANCE.md`。KeeCo 的执行、授权和持久化仍是唯一权威。

## 数据路径

```text
运行回执 / 业务过程检查点
  → Session append 事务内标准化 conversation 检查点并持久化
  → 既有授权、资源过滤和 hydration
  → 授权条目 + conversationEvents 持久事件窗口
  → 原始 eventId / seq / itemId 和真实轮次边界
  → DSH ConversationNodeAssembler（Event → Context → Node → View）
  → DSH Chat ProcessState / ConversationGroupStore
  → Chat：稳定节点位置、过程组、公开回复、审批与完成收束
```

`packages/contracts/src/session-process.ts` 是共享契约。`@keeco/interaction-view/conversation` 是浏览器可用的纯投影入口；不导入数据库或宿主服务。现有内建事实在宿主 `projectSessionProcess` 中解释，前端不再靠文本相等、工具名模式或 Office 回执猜测过程分组和最终答复。

- `itemId` 沿用可信宿主签发的身份；一次操作的开始、进展、结束更新同一个条目。
- `runId`、`inputSeq`、`groupId`、`parentItemId` 和 `continuationRunId` 由生产者给出。分组只使用明确关系，不制造执行身份。
- `role` 区分输入、过程、答复、结果和控制事实；`visibility` 只控制对话中的展示，执行记录继续保留，供后续独立审计入口使用。
- 运行结算的 `resultItemId` 指向实际交付的消息；流式预览与落盘消息共用身份。运行是否结束仍以结算事实为准。
- `status` 是记录状态，`observation` 是观察完整性，`outcome` 表达配置被覆盖、需重启等结果；配置保存不自动等于运行生效。

客户端不维持旧的文本去重或工具名推断兼容层。缺少新过程契约的条目显示“过程记录暂不可用”；已有持久事实、权限边界和恢复路径继续保留。

## 业务过程生产者

可信服务通过 `@keeco/session` 的 `appendProcessCheckpoint` / `appendProcessCheckpoints` 写入 `process.updated`。每次提交完整的 `SessionProcess`，包括可独立阅读的标题、状态、必要摘要与下一步，以及来自生产者持久状态的 `generation` 和 `revision`。末态不依赖客户端保留开始事件。生产者复用 `itemId`；同一事件重试复用 `eventId`。这些版本保护过程投影，业务执行的 CAS、租约及失效 worker 拒绝仍由原有执行守卫负责。

共享 `sessionProcessEventPayloadSchema` 定义完整事件内容；`processSource` 保留生产者身份、generation 和 revision，并检查重复的 Run / 输入 / 父条目引用与检查点一致。不得使用当前时间或 Session 到达序号替代生产者的持久修订。`now` 是首次接受的观察时间；重投保留首次落盘时间，业务发生时间应放在检查点的 `startedAt` / `endedAt`。

宿主完成授权、分配并保存实体身份后，可通过 `createProcessPublisher` 交付受限的 `publish` / `dispose` 端口。绑定固定 scope、Session、actor、audience、generation、允许的 kind、itemId 集合及 Run / 输入 / 父条目关联。数据不能覆盖绑定身份或引用其他条目。`dispose` 拒绝后续发布，可由 Cordis effect 的释放函数调用；已被接受的在途提交仍可完成，已提交历史继续保留。这个端口不自行做应用安装授权，也不会取消已经执行的业务。

SQLite、PostgreSQL 和 memory 适配器现在使用相同的标准事件完整性检查：

- 整批先校验；同批、跨批与并发重投幂等。相同事件身份携带不同事实时整批拒绝，首次事件与 Session 顺序不变。
- 在 Session 写锁内验证条目归属和生产者修订，同一修订的不同事实、生产者接管和 kind / Run 改写在落盘前拒绝。SQLite 同批重复不再产生重复 INSERT。
- 投影比较 generation / revision；迟到旧值保留为审计事实，不更新当前条目。同一 generation 内终态不退回其他状态；宿主确认的新 generation 可开始恢复过程。
- 旧的无版本事件继续按原语义读取和重投。一个条目采用新标准后，迟到的无版本检查点不能降级它。不能以旧事件身份写入重新解释后的新版事实。

这一段沿用已有事件表、条目索引和事务，不引入新日志或数据迁移。归属和修订检查读取该条目的持久事件，并缓存当前批次的检查结果；尚未做大规模长会话吞吐基准。重建继续使用相同的纯守卫，不需要原生产者在线。

检查点沿用 Session 存储、事件去重、受众和投影重建，不新增写接口或数据库。必须显式传入 scope、actor、audience 和时间。只写可向该受众公开的摘要，不写凭据、原始提示词或未经授权的工具输出。过程内容不能批准工具、扩大授权、分配资源或推进 Run。

插件装配已接入现有 `plugin.applied` 的真实绑定证据；技能加载接入 `skill.applied`。新的装配、卸载、升级业务可以提交相同检查点，并表达 `overridden`、`restart-required` 或失败原因。这份投影不声称改变安装器、实现任意插件热卸载，或新增权限等级制度；这些仍由现有安装生命周期和执行守卫决定。

插件在一轮运行中的起落由 `plugin.lifecycle` 记录，与 `plugin.applied` 写同一条目（`plugin:{runId}:{installationId}:{controlVersion}:bound`），一个插件在一轮里始终是一行。事实来源是本轮组合作用域里各 fiber 的状态：等待依赖、装配中、已装配、释放中、已释放，以及未启动或清理未确认的失败。它只读取 Cordis 的公开状态与 `Fiber.await()`，不改写框架，也不改变挂载、释放或重试。检查点带递增修订号：后一条覆盖前一条，较低或相等的修订在折叠时丢弃；修订号由写入方从事件日志读出上一条再加一，宿主重启后续跑的运行重新挂载时也能接上。检查点只含插件标识、版本、声明的依赖及其是否可用、注册的服务与能力数、失败首行，以及绑定时带下的图标和发布方；配置、凭据与可执行引用不进入。可见性与装配事实一致：自动发现的插件在 `tools.load` 请求挂载它之前不出现在会话里。Run 结束时若某插件的检查点仍未收口（如宿主在释放前重启），会话推进按运行绑定补写一条带 `host_restart` 原因的已释放，每个进程对每个运行只核对一次；只有装配事实、没有检查点的旧记录不补写。

## 展示贡献与卸载

`ConversationRegistry.register({ kind, present })` 独占一个 kind，返回幂等释放函数，可由 Cordis 作用域的 effect 托管。`present` 只改标题和摘要，不能改身份、角色、状态或分组。抛错或非法返回值会回退到持久检查点并显示展示失败提示。

共享 `SessionUIContribution.processDefinitions` 在当前可信会话绑定存在期间提供定义；绑定移除后恢复通用展示。重复 kind 所有者不择一猜测，组合器移除有歧义的定义。业务可用独立 kind 扩展过程，不需修改核心分组器。

`ConversationAssembler.replace` 接受当前已授权条目、临时预览和持久事件窗口。`/items?conversation=1` 通过条目索引读取对应事件，在受众、历史访问和投影水位过滤后返回 `conversationEvents`。窗口保留原始 eventId、seq、type、itemId 和发生时间；只传标准过程结构，不传原始工具参数、消息正文或历史标题摘要。内容继续走已有 hydration，策略版本变化要求重新加载。

模型消息、工具、审批和 Run 结算在既有 `appendEvents` 事务入口统一附加 `payload.conversation`，原执行、授权及回执路径不变。旧记录通过同一个宿主适配器读取，不重写历史。标准 `process.updated` 继续使用自身完整检查点及修订守卫。

原生模型成功回执提交后，桥接层等待公开回复投影完成，才把 finish 交给 DSH 执行后续工具；因此即时产生的问答或审批不会先于发起它们的公开回复落盘。投影失败保留已提交回执并阻止后续派发；恢复先重试同一事件投影，再重放模型结果，不重新请求模型。SQLite、Web/worker PostgreSQL 和移动宿主使用同一个投影函数，后台对账继续使用原事件 ID 修复遗漏。

DSH 直接消费这些持久序号；输入接受与 Run 结算映射为真实 Turn 开始和结束。节点位置锚定首次事件，更新不移动节点，翻页使用 prepend，后续事件使用 append，权限收回或窗口移除使用 replaceWindow。未变条目保留节点对象，Session 或 policyRevision 改变时重建 assembler。无事件的静态导入和组件示例直接投影条目，不制造 DSH 事件或本地序号。

Chat 分组使用 DSH `ProcessState`，稳定组身份和成员位置由 `ConversationGroupStore` 校验。宿主仍负责授权内容、子运行和业务关联。事件窗口按授权条目分页，目前返回这些条目的生命周期事件，尚未增加独立事件数量分页，也未进行长会话吞吐基准；不宣称整个链路 O(1)。

可见轮次中的不同 Run 分别传入 DSH turn 坐标和结算状态；恢复前的失败组保持关闭，后续 Run 的工具建立新组。流式预览沿用生产者的 Run 身份，落盘替换不改变成员身份。模型失败保留独立节点，不能归为已使用工具。Chat 只通过 Conversation assembler 选择和排序条目，已移除旧 `timelineEntries` 和按文本推断最终答复的入口。预览的锚点条目已到达但事件窗口尚未追上时，暂保留预览，待真实事件到达再定位；权限窗口清空仍移除全部内容。

## 事件与命令的跨层对照

每条链路分别检查生产者、持久事实、节点语义、展示位置和操作回路。事件记录已发生或正在等待的事实；用户命令仍回到原执行入口。展示或历史回放不能代替命令执行。

| 事实                       | 生产与持久入口                                                                                               | 过程语义与展示                                                      | 操作回路或核验点                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- | -------------------------------------------------------------------- |
| 输入接受、排队、投递、拒绝 | admission / Session 服务 → `input.*`                                                                         | 用户输入；会议自动输入保留后台来源                                  | 输入受理和执行接收分别核对，不能用消息已出现代替模型已接收           |
| 模型公开回复               | 模型消息投影 → `agent.message.*`                                                                             | assistant 的进展或最终答复；临时预览被同身份提交替换                | 回复关联原 Run / inputSeq，完成以 Run 结算为准                       |
| 工具与审批                 | 运行回执 → `call.updated`                                                                                    | tool 的运行、等待、成功或失败；审批留在对应调用位置                 | `decideRunApproval` 回到原授权入口，沿用 requestDigest / offerDigest |
| 用户问答                   | delegation → `question.asked/answered`                                                                       | question 等待与回答后的同一节点                                     | `answerSessionQuestion(s)` 回答持久问题，不制造第二个无关联输入      |
| 计划与目标                 | Session / 执行生产者 → `plan.updated`、`goal.*`                                                              | plan 的进展                                                         | 状态来自生产者，不从助手文字提取计划完成情况                         |
| Skill 与应用装配           | session-advance / 装配回执 → `skill.applied`、`plugin.applied`；组合作用域的 fiber 状态 → `plugin.lifecycle` | skill / plugin 的已提交事实，以及插件在本轮的等待、装配、释放与失败 | 展示回放不重新装配或重新授权；检查点只记录，不驱动挂载或释放         |
| 文件、交互结果、交付       | `artifact.*`、`surface.*`、`delivery.*`                                                                      | result，保留原资源引用与专用组件                                    | 动作走现有资源授权和业务入口，通用事件不能执行资源操作               |
| 外部助手                   | `external.message.updated`、`external.turn.updated`                                                          | assistant / run，保留观察完整性                                     | 部分记录不能展示为已完整验证的运行                                   |
| 轮次结束                   | Run 账本对账 → `run.settled`                                                                                 | 新模型链路的 run 控制节点；历史直接答复保留 assistant 语义          | 结果引用、状态与账本一致，重建不再次执行                             |
| 未注册业务事件             | 带 itemId 的事件 → notice；标准扩展 → `process.updated`                                                      | 通用节点或扩展 presenter                                            | 未提供明确语义的事件不自动获得专用交互或执行权限                     |

`sessionEventItemShape` 是持久事件检查点和 Session 条目重建共用的解释入口：类型、输入来源、Run 关联和时间一致；实际 sessionId 用于后台分组。此前两份类型映射会使 surface、delivery、goal 和 external message 等在事件窗口里退化为 notice，现已收敛。历史事件中已有的 conversation 检查点保持原样；没有检查点的旧事件使用共享解释器。

跨层协议用例验证“原生事件 → 存储 → 授权事件窗口 → Session 条目 → DSH 节点 → 重建”语义一致。它不等于每一种业务都已完成真实交互验收。DSH 的专用模型重试、系统提示词等节点仍需各自明确生产者与展示策略，不能仅凭通用 notice 已渲染就标记接入完成。

## 用户呈现和验证边界

Chat 采用 DSH standard 的轮次与过程组策略：移植 ChatGroupSeat 的活动图标、稳定标题、展开交互和限高滚动，以及 TurnProcessNodeView 的轮次完成控制。成功轮次收起过程并保留公开回复；运行中、失败和中断轮次保持展开。组与节点在流式更新中保持原位置，问答和待审批操作保持可交互。已应用的工具审查记录保留在执行轨迹中；工具发现不归入资料搜索，也不改写为“准备执行”。审批按钮仍调用既有 run/call/requestDigest/offerDigest 接口，展示层不生成或放宽授权。Chat 和 KeeCo Monitor 共用会话事件。助手回复的「更多操作 → 查看执行过程」按会话、运行和消息 ID 定位到对应事件。Trajectory 只在 Monitor 展示。

过程组在 DSH 的分段上使用共享计数。普通工具调用都进入过程组，单条调用完成后同样显示摘要。公开回复、计划、问题和待审批工具保留原来的位置。查阅和执行按成功调用数统计。修改按资源 ID 或词法归一后的路径去重，缺少路径时显示次数。活动类型无法确认的调用显示「调用 N 次工具」，包括带专用名称的业务操作。失败、停止和结果待核对各自计数。仍有调用运行时显示实时状态，调用完成后可在本轮回复前显示统计。

展开过程组可查看具体操作、目标、回执和权限记录。文件链接保留项目相对路径和行号，修改行显示文件所有者报告的增删行数。浏览器工具打开目标网页时，回执确认完成导航并返回页面观测后才计为查阅。旧记录沿用已知工具的历史回执格式，其余调用使用同一套通用计数。统计、动作和文件链接沿用共享活动归类。稳定组身份、整轮折叠、组内滚动和失败提示仍由已有会话组件负责。

插件在时间线上是一行标签：插件标记（图标与名称）、状态徽标（已装配与运行中为呼吸灯，等待与失败为静态点，已释放无点）和有记录才显示的事实（版本、能力数、按需载入、发布方）；依赖与提供的明细放在悬停详情里。工具行上，会话记录为已载入的插件（生命周期检查点带的产品，或装配事实的标题）显示为同样的来源标记并带记录的图标；内置能力组的名称不是插件，仍只出现在展开详情里。输入框上方的状态行在计划与协作活动之间增加「插件」胶囊，列出本轮已装配的插件及其状态，全部释放后消失。运行与等待确认由该插件自己的工具调用推出；没有生命周期检查点的旧记录只显示标记，不显示状态。

工具的活动种类由工具自己在定义处声明：`BuiltinToolContribution.activity`，与 `sideEffect` 相邻，一个工具一行，不写进 `keeco.yaml`。运行封存时它随工具事实进入执行绑定，投影调用时写到调用记录的 `toolActivity` 上（待确认的调用同样带上）；服务端的 `deriveSessionActivity` 先读这份声明，不按工具名推断。流式载荷从建立起就带 `toolActivity`，回读时带完整的 `activity`。只有声明出现之前的旧记录才查一张不再新增的对照表（`recordedActivities` 与 `projectFileActivity`）；新工具声明自己的活动，不往表里加。

回答问题后，后续 Run 可以延续同一可见轮次，但最终答复只能取当前 Run 的结果。之前 Run 的回复保留原有过程位置，不能在续跑或失败时被移到当前轮次末尾。

失败恢复使用同一提交令牌处理响应丢失；提交成功后若刷新失败，用户只能重试刷新，不重复提交恢复。恢复受理继续校验原所有者、会话、作用域、失败状态、执行屏障、当前授权和已知副作用，再复用原执行绑定；展示层不能解除这些限制。

测试覆盖纯节点组装、注册冲突和释放、预览落盘替换、事件幂等与 SQLite 重建、运行结果引用、Chat 折叠和就地交互、权限收回清空。测试适配器和组件示例只验证这些协议及呈现行为，不代表真实模型、外部插件或部署环境已完成验收。

构建服务端和客户端后，可运行 `node scripts/acceptance/conversation-projection.mjs`。脚本启动隔离的本地宿主，使用独立 SQLite、附件目录和浏览器 Cookie，验证授权 HTTP、SSE 更新、节点身份与展开状态、重复事件、刷新、宿主重启和投影重建，以及匿名访问拒绝。它通过可信服务写入受控过程事实，不调用模型；报告和桌面、窄屏截图写入忽略的 `.local/conversation-flow`，测试存储在结束时清理。

真实模型验收入口为 `node --import tsx scripts/acceptance/conversation-events-real-model.mjs --connected-data-root <已授权宿主目录> --model <已配置模型ID>`。脚本复用已配置提供方，创建隔离 SQLite、附件和 Cookie；通过实际 Chat 提交计划、回答阻塞问题并批准工具，在文档保存后注入明确记录的模型 HTTP 拒绝，重启同一隔离宿主，再从失败位置继续原成果。验收同时核对持久事件身份、真实导出回执、下载正文和匿名访问拒绝，并截图计划、问答、审批、恢复、完成和打开文档的界面。证据只写入忽略的本地目录。

输入接纳与投递拒绝必须分开：未知投递异常不证明执行端拒绝了输入，也可能发生于提交之后。Session 保留原输入 ID，先检查执行绑定；未提交的输入记录 `delivery_attempt_N:delivery_unavailable`，按持久更新时间指数退避（1 秒起、上限 60 秒）。SQLite、PostgreSQL 和内存实现使用同一规则，重启不清空计数和等待期限，后续输入不能越过队首。明确的配置错误和权限拒绝仍按原授权路径处理。宿主日志保留原异常和输入关联，公开事件只写安全的 `input.delivery_deferred` 状态。Chat 在尚未建立 Run 的输入队列显示重试状态；投递成功后原条目进入时间线并清除提示。

宿主启动不能被单个外部应用的旧准备租约阻塞。Klein / AppWeave 启动时恢复执行程序和既有连接，已有安装由共享 `recoverHost` 周期恢复；未过期租约返回等待，不强行接管、不重新授予权限。显式安装操作仍同步准备并报告错误。`repository-clone-process-recovery` 的三个 SIGKILL 边界同时覆盖真实宿主带着持久租约重新启动。

真实模型脚本增加 `--delivery-failures 6` 可验证这条故障路径：在模型失败后的重启阶段，于真实执行端口提交前注入六次异常，第五次退避期间再次重启。脚本核对六次延迟事件与成功投递属于同一输入 ID、没有拒绝或重复输入，并继续完成真实模型、工具审批、成果下载和正文核验。故障注入只存在于验收脚本，不替换模型提供方或生产执行实现。这个回归证明未知异常不会在第五次被错误终止；无法恢复旧版本未记录的底层异常，因此不能用后续通过推断某一次历史异常的具体触发原因。

成果投影同时读取历史 `agent_calls` 和原生 `agent_call_correlations` 的已提交成功回执。原生回执使用执行 pin 对照完整的 Run 绑定，统一处理 `office.use` 和 `office.create / office.export` 等直接工具，展开标准 `result.value`；资源 authority 再校验所有者、固定版本和摘要，经会话资源绑定权限生成 `artifact.available`。只读 inspect、工具错误结果和助手的“已导出”文本不能生成成果事件。重复对账以原始调用引用去重，不重新执行导出。

宿主重启后的 Data 模块重建通过原安装、应用版本及包摘要解析历史绑定，再检查当前准备状态；实际 Data 操作仍校验原授权绑定及提交权限，不因可加载模块而获得工具权限。

## 运行时与事件基础的目标边界

本节是整体实施约束，**不是全部能力已完成的声明**。上面的持久事件适配已经复用 DSH Conversation，模型、工具和审批经过既有 Session 提交入口进入统一过程窗口；标准检查点入口具有受限发布、事务内身份 / 修订校验和重放保护。尚未完成任意业务提交点的崩溃注入和多实例故障验收。普通对话、审批和重启续聊通过，不等于任意崩溃点都安全。

目标是：应用交付标准过程事实，框架负责持久化、授权投影、流式传输、通用展示和审计重放。一个业务操作不应分别维护 Chat 状态、审计状态、断线恢复和插件专属订阅。

### DSH 的三个可复用层次

以下判断基于固定版本 `e8f7b93a344964de3dca1ace9e72b6e4d6de87cb` 的源码，而非界面外观：

| 层次                       | DSH 已有职责                                                                            | KeeCo 的结合方式                                                                                                                                     |
| -------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session 事件与生命周期     | 批量验证、事件快照、按顺序发布、观察者故障隔离                                          | 借鉴接受与发布边界；持久确认仍以 KeeCo 数据库事务为准，保留已有执行账本、回执、outbox 和恢复守卫                                                     |
| 服务端 `SessionProjection` | `init/apply` 纯投影、状态与 wire schema、`stateVersion`、统一驱动、水位、快照和变更通知 | 继续对照此契约收拢现有 Session 投影；业务不自行订阅或维护另一套缓存。该服务直接依赖 DSH Session/Cordis，尚未移植，不能把浏览器核心的接入算作它已接入 |
| 客户端 Conversation        | EventDefinition → Context → Node → Group → View；稳定位置、目标视图与展示策略分离       | 已使用真实持久事件窗口、首次事件定位和 Turn 边界；保留 KeeCo 授权与业务内容适配                                                                      |

源码入口分别为上游 `packages/core/session/src/index.ts`、`packages/session/session-projection/src/index.ts`、`packages/client/ui-conversation`；客户端投影合并规则在 `packages/api/session-controller/src/client/sessions/projection-store.ts`。

DSH 的内存 `Session.append` 与持久化插件的 flush 是不同边界。KeeCo 不能把内存接受或通知发送成功当作数据库落盘成功。DSH 的连续 Session 序号也不能直接用于 KeeCo 已按受众过滤的流：客户端仍使用不透明、绑定策略版本的游标，不根据数字缺口判断丢事件。

### 一条事实链，两种只读解释

```text
应用 / 插件 / 模型 / 工具
  → 可信宿主的执行与授权入口
  → 业务事务 / Run 决策 / 执行回执 + 可恢复的交付记录
  → Session 持久事件（按源事件幂等追加）
  → 服务端纯投影 + 对应水位
  → 授权、资源过滤、客户端 schema 校验
  → 一致的初始窗口 + 后续增量 / 重同步
  → DSH Conversation
       ├─ Chat：轮次、公开回复、过程组、就地审批、失败与完成
       └─ 独立审计视图：详细事实、因果关系、版本与恢复经过
```

执行账本和业务回执仍决定操作是否发生。Session 事件是可追溯的会话事实记录；跨账本投影必须能由已提交源记录补齐，不能制造第二个执行状态机。Chat 和审计共享事实来源、身份和因果关系，**不要求共享同一个展示状态或全部 payload**。审计可以保留 Chat 折叠的事实，但仍受授权限制；前端隐藏内容不是授权过滤。

流式文字是独立的临时预览：沿用 item / attempt / epoch / chunkIndex 去重，最终提交原子替换对应预览。预览不推进持久游标，也不能决定 Run 完成。需要保留的公开解释或思考摘要必须显式提交为可公开事实，不自动保存或展示私有模型推理。

### 标准事件入口应承担什么

现有 `SessionEvent`、`SessionProcess` 和 `appendProcessCheckpoint` 是起点，不新增旁路消息总线或另一个会话日志。下一步在这些契约上分清三类信息：

- **宿主身份与权限**：tenant、session、可信 actor、生产者绑定、允许的事件族和受众由宿主确定。插件不能通过 payload 冒充执行主体、提升受众权限、批准调用或结束 Run。插件声明由对应的导入器或可信宿主校验，运行状态和授权由宿主保存。
- **稳定身份与因果关系**：沿用宿主签发的实体 ID；明确操作、轮次、Run、call、attempt、父节点和源事件引用。一个操作的 start / progress / end 指向同一实体；重试、恢复和新尝试显式关联。不能把“最后一个未结束节点”或到达时间当作关联依据。
- **版本与内容**：事件 schema 版本、生产者修订、执行 generation、投影 `stateVersion` 和 Session 顺序各有用途。生产者给出全值过程检查点；服务端分配提交顺序。新的 schema 必须有明确的历史读取规则，不能仅靠当前插件代码解释所有历史。

标准过程族应覆盖公开进展、消息提交、计划、工具调用与结果、审批等待与决议、失败恢复、轮次结束、产物引用。能映射到这些族的应用不需要编写 React 组件。自定义业务可注册确定性的投影与可选展示扩展；任意未知 JSON 不保证自动变成业务专用界面。核心通用检查点必须保留标题、状态、必要摘要、关联身份和下一步，使插件卸载后历史仍可读。

审批尤其要分清“等待审批的事实”和“批准命令”：前者定位到对应 call 的稳定位置，后者继续经过既有 requestDigest / offerDigest、资源授权与执行守卫。回放审批事件不能再次批准或再次执行工具。

### 必须成立的可靠性规则

1. **先持久，后通知。** 业务变更和交付记录同事务提交；已有 Run 回执可作为恢复源的路径继续使用回执对账。跨存储无法共用事务时，需要持久交付记录与对账，不能依赖提交后一次性的内存回调。观察者失败不能让已提交业务被误判为未提交。
2. **允许重复交付，不允许重复业务效果。** 标准入口明确去重范围，并校验相同幂等键对应的事实是否一致。同批重复、跨批重复、并发重复必须有相同语义。现有旧事件重投直接返回已存事实的行为不能未经迁移全局改成报错。外部副作用结果不明时进入既有 `unknown` / 对账路径，不宣称全局 exactly-once，不盲目重跑。
3. **提交顺序不代替业务版本。** 旧 worker 或迟到快照可能取得更大的 Session seq，却仍是旧事实。依靠所属业务版本与 generation 守卫裁决；展示终态不能被旧运行态覆盖。保留可审计的拒绝或迟到证据，不让展示层决定执行状态。
4. **重放等价且无副作用。** 完整日志重建与“有效检查点 + 后续事件”应得到相同状态；重放不调用模型、工具或审批接口。检查点必须包含投影版本与水位，状态和水位一致提交。升级不能只验证 schema 能解析，还要验证重放语义相同。
5. **初始快照与增量有共同边界。** 窗口、投影值和恢复游标必须来自可证明的一致读取位置。订阅建立期间的事件不能遗漏；旧响应、旧连接和旧 baseline 不能覆盖新状态。策略变化清理客户端已有内容并重新授权加载，不把旧游标换绑给新权限。
6. **订阅可以失效，事实不能因此丢失。** 通知只负责唤醒；缺失通知仍能从持久记录追上。SSE 维持有界队列和背压，慢消费者断开后可恢复；临时预览丢失由完整已提交内容修正。故障计量至少覆盖交付积压、最老未交付时间、投影落后量、重同步与恢复失败。
7. **扩展故障有边界。** 注册由 Cordis 生命周期管理；释放移除展示贡献，不删除历史或恢复凭据。坏的可选 renderer 回退到通用事实；权威投影失败必须报告失败水位并可重试，不能跳过错误后继续宣称已同步。卸载后的已提交任务仍按原执行身份和恢复规则处理，不能自动使用另一插件版本重跑。

### 实施顺序与完成标准

实施沿现有链路纵向推进，第一条完整场景是“用户输入 → 公开进展 → 工具 → 等待审批 → 执行回执 → 回复 → 轮次结束”，同时覆盖拒绝、失败与恢复。先让这条链路在持久化、重放和 Chat 中一致，再扩展标准生产者；不另起一个并行运行时。

| 顺序 | 具体工作                                                                                 | 可以宣告完成的依据                                                                                                     |
| ---- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 1    | 固定标准事件族、宿主生产者边界、幂等和版本规则；保留旧数据读取                           | 同一套契约用例在 SQLite 与 PostgreSQL 上通过，覆盖同批重复、冲突重投、迟到事件和跨租户拒绝                             |
| 2    | 核验每个执行提交点到 Session 的交付与补偿；统一投影版本、水位和检查点                    | 在业务提交后、事件发布前及投影中途强制终止进程，恢复后事实齐全，写操作不重复，完整重放与检查点续放一致                 |
| 3    | 依据 DSH 服务端 Projection 与客户端 EventDefinition 接合授权窗口、真实轮次边界和增量变化 | 断线期间继续运行、重连、翻页、迟到响应和权限变化后，节点身份、顺序、工具分组和审批位置一致；不能靠 UI 推断填补缺失事实 |
| 4    | 内建生产者通过同一入口；验证扩展注册、卸载、升级与通用回退                               | 一个只交付标准过程数据的测试扩展，不提供 UI 或自己的 SSE，就能呈现全过程；卸载后可重建历史，展示扩展崩溃不破坏执行     |
| 5    | 用同一事实源增加独立审计入口，再做部署级故障验收                                         | 审计与 Chat 可追溯到相同源事件；多 worker 租约到期、旧 worker 回执、服务切换和数据库恢复的实际测试通过                 |

目前已有 SQLite 事件事务、PostgreSQL Session 行锁、Run 的版本 / generation 守卫、回执对账、Session 投影重建、授权游标和 SSE 背压机制；这些是可复用的基础，不是上述所有完成标准已经满足的证据。当前 DSH 适配已承接授权范围内的持久事件和真实 Turn 边界，不再生成内存事件序号；完整 Step 语义与部署级恢复仍需按实际执行协议分别验证。

`tests/session-process-events.test.ts` 在三个存储适配器上使用同一套协议用例，覆盖批次回滚、并发重投、版本和归属冲突、旧版本过滤、绑定范围、释放、历史兼容，以及条目已写入而水位提交失败后的恢复。`scripts/acceptance/conversation-projection.mjs` 通过受限发布端口和真实隔离 SQLite / HTTP / SSE / 浏览器验证 Chat 节点、迟到事件、冲突拒绝、释放后的重建与宿主重启；不提供专属 UI，不调用模型。这些是协议和存储证据，不替代真实模型执行或多节点故障验收。

个人本地 SQLite 的目标是单宿主崩溃可恢复、执行结果可核对；主机不可用时不能声称服务仍可用。Web PostgreSQL 的多实例接管和数据库高可用是额外部署保证，需要独立故障验收。先定义并验证这两个层次，再承诺可用性指标。

### Chat view source boundary

`src/client/components/advanced/conversation/dsh` contains the pinned DSH DisclosureRow/TextShimmer,
QuestionComposer/QuestionFlow, QuestionReplyBubble/UserMessageBubble and planSummary
source ports, with MIT license and explicit host adaptations. Chat no longer imports
AskQuestion or the ZCode ToolSummaryRow; both entry components and their unused styles
were removed. `src/client/app/session/dsh` contains only host adapters. InteractionDock selects a host interaction but owns no answer draft,
submission or navigation state. DSH owns that question flow, while the host adapter
submits original Session item identities through the existing authorized answer route.

Pending questions take the composer seat. Answered questions occupy their persisted
answer event position, not the earlier question request position; the receipt shows
question and answer, without audit identity fields. Plans use DSH's collapsed summary
and can be expanded to the retained host checklist. Tool groups use DSH DisclosureRow
with the existing stable GroupStore seats; approvals remain at their durable call.

The retired question branch of InteractionResult and its receipt CSS were also
removed; ApprovalReceipt now has only the permission-decision contract. A human
input delivered into an existing background Run stays visible after replay: the
human input sequence distinguishes the public continuation from the original
background exchange. This is covered by SessionTimeline and the meeting browser
regression, including a full page reload.

The DSH core participates in the TypeScript build graph. Node/packaged workers
consume dist/index.js; the browser condition retains the source entry so browser
boundary checks can inspect the full dependency graph. Published runtimes no
longer depend on unshipped JavaScript source files.
