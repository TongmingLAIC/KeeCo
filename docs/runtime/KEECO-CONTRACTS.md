# KeeCo Runtime 契约设计基线

本文保留 2026-09-28 的设计基线。各节的逻辑名描述职责。维护现有功能时，从 [Harness 宿主](../../packages/harness/src/host.ts)、[执行层](../../packages/execution-plane/src/harness/)和[部署与存储总览](../architecture-deployment.md)定位对应实现。

## 1. 契约所有权

自有公共声明只能依赖本地类型、必要通用库和本地 Cordis。将有用的 DSH 类型/实现迁成项目内部代码时，明确实际消费者和依赖边界，保留许可与来源；不复制整套模块来满足一个 type import，不用 any/空 stub 掩盖缺失语义。

接口形状可以与参考实现一致；“自有”指实现、类型和演进由本项目负责，不指必须换名字或设计出不同算法。已落地的业务协议与持久数据保持语义稳定，必要变更有版本与迁移。

## 2. Profile 与配置语义

优先承接现有 harness/profile.ts 的成熟行为，目标是去依赖、补产品边界，不是重新发明配置语言。

| 项                       | 采用的行为                                                                                                             |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| 资产定位                 | 路径相对于所属 package/Profile；不依赖 cwd；不允许逃逸                                                                 |
| 层序                     | 内置默认 → 发布配置 → 被授权的安装覆盖；每层保持文件列表原顺序                                                         |
| insert                   | 在层序中的位置创建条目，后续 patch 可以匹配该条目                                                                      |
| 匹配/更新                | 按版本化规则匹配 ID/选择器并合并允许字段；相同输入得到相同结果                                                         |
| 无匹配                   | 保持现有 warn-and-skip 解析行为和来源诊断；必需条目是否缺失由部署校验另判                                              |
| disabled/config/group    | 保留已采用的禁用、配置和分组语义；不能靠改名悄悄改变合并或禁用规则                                                     |
| inject/intercept/isolate | 保留已采用且有效的服务注入/拦截/隔离语义，落实到本地 Cordis；不把 isolate 当安全沙箱                                   |
| 元数据                   | 自有写入使用 keeco.runtime；旧 dsh.bundle.patch 单路径/有序列表可在格式适配边界读取并归一化，不加载 DSH 模块           |
| 未知字段/非法形状        | 明确拒绝或版本化诊断，不能静默忽略导致部署与预览不同                                                                   |
| 可执行配置               | 普通导入只处理纯数据；历史 !!js 解析不求值。获准部署通道若保留执行，须显式信任、固定内容与执行阶段，默认不授予普通用户 |
| 身份                     | 原始资产摘要、层序、编译语义版本、可规范化结果共同确定版本；函数/活动对象不当稳定 JSON                                 |
| 生效                     | desired、validated、effective 分开；保存成功不代表有效版本变化                                                         |

采用来源是固定参考实现，而不是其未来版本。实现者记录已采用语义的输入/输出例子，保持现有成功场景；若确需变更，升级语义版本并说明已有配置如何迁移。

预览与装载消费同一解析计划。配置结构保持兼容并不承诺 DSH 的 Agent/Tools/LLM 插件可直接运行。

### 2.1 自有元数据 v1

包读取器通过 `parsePluginPackageMetadata` 解析 `package.json` 中嵌套的 `keeco.runtime` 对象。字段及旧格式兼容规则见[元数据解析器](../../packages/contracts/src/plugin-definition.ts)。

```json
{
  "keeco": {
    "runtime": {
      "schemaVersion": 1,
      "bundle": { "patch": ["profiles/base.yaml", "profiles/role.yaml"] },
      "profile": { "bundles": ["@keeco/example-plugin"] }
    }
  }
}
```

bundle/profile 按包职责可选，但至少声明一个有效部分；patch 接受一个非空相对路径或非空有序列表，保持既有语义；bundles 保持现有受校验的 bundle 引用语义，由内容锁固定实际版本。本文未赋予任何包新的执行权限。

旧 `dsh.bundle.patch` / `dsh.profile.bundles` 只在导入解码归一化；两种格式同时出现时比较归一化后的重叠字段，同值接受且新写入只用 v1，冲突拒绝并给出字段路径。新格式必须声明支持的 schemaVersion，缺失/未知版本拒绝；在 runtime 对象内未知字段明确诊断并拒绝，package.json 的其他命名空间不受影响。Profile 语义版本与元数据 schemaVersion 分开，升级任一项都必须处理既有内容摘要。

### 宿主内服务与事件的可见性

`mountServiceScope(owner, label, exports)` 在所有者 Fiber 下挂载一个有终态的命名空间。每个命名空间拥有自己的服务表、Loader 所用的插件注册表与事件总线。省略导出清单时，只能解析本空间注册的服务。每条导出声明指定上游服务、本地名称和可调用操作。提供者失效后消费者随依赖撤回，旧句柄拒绝新调用；提供者恢复后重新注册。受信适配器负责参数、返回值和业务授权，禁止返回宿主 Context 或原始服务。事件的 `global` 选项只在当前总线内生效。普通插件、`extend` 和 `isolate(name)` 继续在同一空间内组合。

图节点以 Run 和节点键为单位挂入宿主所有权树。执行代次的独立根由 Harness 在排空并完成对应释放步骤后关闭。两类命名空间释放后均拒绝重新登记插件或服务。上述边界适用于进程内 Cordis 装配；不受信任的原生代码需要进程或宿主级隔离。

会话插件按绑定各自在独立命名空间内装配。组合内模块可通过私有服务和事件协作。外层 Prompt 逐会话采用本地组装的文本、变量及上下文收据，传向内层的组装参数只含本轮取消信号。模型侧工具由原绑定与受管登记端口提供。停用模块或释放组合时，所属注册随 Fiber 撤回。命令安装中，六个内置模块仅使用该安装的 sessionCommands；程序化安装含其他模块时整项使用独立命名空间。

## 3. 能力注册与调用

CapabilityDescriptor 至少有稳定能力键、operation、schema/语义版本、publication/generation、owner、scope、所需授权和副作用类别。handler 与 descriptor 由同一真实注册记录拥有，导出的目录只投影可序列化描述。

注册返回幂等的 dispose 句柄，只撤销该 owner 的那次注册；重复同层键明确拒绝。子 scope 可以按策略覆盖父贡献，但不改变父/兄弟视图。

TrustedInvocation 来自服务端绑定解析，至少关联 actor/tenant/installation/run/call/attempt/publication/generation/writerFence、deadline、AbortSignal；Run 绑定派发的 run/call/attempt/publication/generation/writerFence 必填；actor/tenant/资源绑定由可信入口给定。独立 Session 的日志操作使用自己的 owner/fence，不伪造 Run 字段；它本身不授权模型或工具副作用，调用仍须经相应的可信执行准入。操作类别采用可区分联合类型约束，不能用全部 optional 的大对象跳过校验。工具参数、模型输出和配置不能覆盖它。

执行流程：解析绑定 → 输入/schema/权限 guard → 取得 lease → 原子 intent → handler/provider → 输出校验及持久 receipt → 循环/业务消费者 → 释放 lease。中间件不得重新放行 guard 拒绝；observer 失败不能改变已确定的业务结果。

工具控制结果可表达 output、延后上下文、结束 turn、审批/等待。可采用成熟控制逻辑和既有名称，不得因解耦丢失行为。输出无效但副作用已发生时，记录契约失败和实际效果，不重新执行工具。

## 4. 模型流契约

保留现有模型治理与 StreamingBlocks/StreamAssembler 中正确的语义；字段形状可以延用，改为本地定义而非上游类型引用。

- 请求固定模型绑定、消息/附件、工具 schema、参数和可信调用；不支持的模态明确拒绝。
- 流事件有块身份/序号；text/reasoning/tool call 的增量与最终块分开；block-end 为最终值而非第二份增量。
- usage 与终局事件按稳定调用/事件身份幂等；缺 finish 的异常结束有明确失败结果。
- 成功/失败/取消保持原 outcome、部分输出、usage 和 finish reason；external-unknown 独立表示，不等同于失败可重试。
- 终局 receipt 落定后才允许循环推进；UI 暂态字节不成为副作用提交依据。
- 重放不触发真实 provider、不混合尝试、不重复计费。
- 取消向底层传播并等待实际 settle；丢失 writer 的迟到结果不得写入新持有者历史。

## 5. 持久端口与 Session

SessionIdentity 区分 run-bound 与 standalone：共同包含 tenant/runtimeSession/publication，parent 按 fork 关系可选；run-bound 必须绑定 run 和其映射 fence，standalone 使用独立持久 lease。EventRecord 包含 seq、类型、schemaVersion、内容和必要调用关联。ID 值保持稳定，不把字段更名当作创建新记录。

Session 持久化通过共享端口接入。个人本机宿主使用 [SQLite 适配器](../../packages/plugin-platform/src/sqlite-session-persistence.ts)，PostgreSQL 部署使用 [PG 适配器](../../packages/plugin-platform/src/session-persistence.ts)。

append 必须以 expectedFence、当前有效 lease 和预期序号防止旧写/乱序；冲突返回类型化拒绝。fork 创建新身份和自己的写权限，保留明确 parent/history 引用。

RunLedgerPort 延用既有可信行为：

| 操作                                         | 权威与结果                                                                                                                 |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| claimQueuedRun                               | 原子 pending→running、产生该次持有 fence、写 started 事实；publication/状态/已有持有者冲突拒绝                             |
| recordInput                                  | (runId,inputId) 幂等；role/规范化内容冲突拒绝；Run 内锁定分配单调 inputSeq，只表示账本已接纳                               |
| acceptInput（替代含糊的 confirmConsumption） | 同一 PG 事务校验 writer/lease/预期 eventSeq，追加带 inputId 的唯一 Session 输入事件并确认 Session 接收；不表示业务已经完成 |
| beginDispatch                                | new / completed(receipt) / in-flight / external-unknown / refused                                                          |
| recordReceipt                                | 原 call/attempt/fence；拒绝迟到写和终局覆盖；不因失败/取消而伪报成功                                                       |
| renewWriter                                  | DB 时钟和持有权校验；false/异常由运行时进入 lease-lost                                                                     |
| settleRun                                    | 原 fence 下按持久输出、错误、取消与未决调用投影终态，unknown 不成功结算                                                    |
| releaseWriter / cleanup                      | 与最终持久写协调；失败可记录与重试，不释放其他代次                                                                         |

数据库核验与接管在同一条件事务/行锁边界，不做“先查合法、之后无条件写”。持有者不能读取最新 fence 后将其当作自己的授权。

Run 接管未完成的原生资源写入时，Harness 先用持久的模型请求、工具调用和用户输入确认原操作，在正常工具入口重新检查权限。新执行者沿用同一 Run、call 和 attempt。资源所有者提供可核验的提交证据。

- PG 的项目文件和记忆写入显式声明同事务协议，资源变更和完整工具回执一同提交。事务回滚后，持有当前租约的执行者才可再次尝试原写入。
- 桌面绑定文件夹用 SQLite 保存原目录、目标和暂存文件的物理身份。接管时核对实际磁盘，已完成替换只恢复原结果，尚未替换须重新检查当前权限和目标版本。
- 有新的用户纠正、身份冲突或证据不足时，保留原调用与未决事实。没有对应资源协议的历史工具和外部副作用继续按未决状态对账。

### 5.1 输入持久接收协议

输入事件及其接收确认由所选业务数据库在同一事务中提交。事务由存储适配器持有，Harness 通过共享端口调用。[SQLite 确认用例](../../tests/harness-commit-ack-sqlite.test.ts)

1. recordInput 验证准入并保存 inputId/role/内容/inputSeq；重复同值返回原记录，内容不同拒绝。输入接纳和 Run 结算须以同一 Run 权威串行校验，终态后不能继续接纳输入造成孤儿记录。
2. holder 调用 acceptInput，事务内锁定 Run/Session 对应权威、验证原 expectedFence/有效租约和下一事件序号，确认同一 tenant/publication 映射；不能先查合法后无条件写。
3. 同事务追加含 inputId/inputSeq 的 Session 用户事件和接收确认，唯一约束使重放返回同一 eventSeq；相同 inputId 不重复追加。旧写者即便重试已接收输入也不能取得新的写权限。
4. 提交后更新 Session 句柄/缓存并通知唯一驱动；启动时从持久事件和驱动 checkpoint 恢复尚未处理的工作。内存通知丢失不丢输入，重复通知不产生第二事件。
5. 模型/工具业务处理可能涉及多次持久推进；其结果靠 call/attempt/receipt 与 checkpoint 恢复，不用 delivered 布尔值证明“处理完成”。有未接收输入、未处理输入或未决效果的 Run 不允许成功结算。

旧 delivered_at 只说明旧投递实现曾标记，不可直接升级为新“持久接收”证据。迁移必须找到历史 Session 事件关联；关联不足的记录显式标为待对账，不自动重投并声称无重复风险。历史无 inputSeq 的行按既有稳定顺序补序并记录规则，不声称复原无法证明的并发顺序。

跨 Session/账本的其他持久后端若未来引入，必须另有等价的去重与确认恢复协议并增加验证；本轮不提前设计分布式 exactly-once。外部系统的未决效果继续使用 external-unknown 和对账处理。

### 5.2 事件版本与旧数据

Session header 与事件版本使用本地定义和受控解码，不依赖上游类/品牌检查器。先盘点当前真实 header/event 形状再定义升级映射；保持稳定 ID、事件次序、parent/history 引用及已落定 outcome。不全局替换原文，不重算后覆盖旧归档摘要。未知版本明确阻止恢复，写出可定位原因；只支持当前确实存在的历史版本，不增加无存量需求的万能兼容层。

## 6. AgentController 与循环

自有实现可吸收成熟 Agent/Loop 算法，优先保持既有调用形状，去除上游模块依赖；不新增平行业务账本。

生命周期：claimed → preparing → ready → processing/waiting → settling → closing → closed；失败或 lease-lost 有明确退出/恢复分支。这是阶段语义，源码可复用既有状态名，但不能将阶段省略为一个布尔值。

create/resume 不执行未经授权的业务；输入完成 Session 持久接收后交给唯一驱动。模型输出、工具控制结果和 Session 事件按同一协议推进，循环自身不绕过 ToolService/ModelService。

当存在等待审批、可恢复输入、in-flight 或 unknown 效果时，进程内 idle 不能当 Run 成功。只有业务终态事实明确后才触发结算；投影失败重试，不重发外部效果。

从 writer 领取成功起覆盖 preparing/setup 的续租与失租处理，不能延后到输入投递完成。获取 writer、创建 Session、setup 注册、timer/listener、调用 lease 均记录资源归属，失败逆序收敛；没有引用的失败对象不可悄悄遗失。

对话 Run 使用本地 Agent 循环；图 Run 复用现有 GraphDriver/GraphRunDriver。按封存执行模式选取一个驱动，共享持久准入/派发/回执，不要求纯图执行伪造聊天 Session，也不允许图和对话循环同时推进同一 Run。

## 7. 宿主切换、角色和发布

prepare 得到不可对业务发布的 candidate；ready 后以数据库事务 CAS controlVersion/head、有效配置/发布关联及操作阶段；commit 后新准入绑定已提交 generation，旧已授予 lease 保留旧绑定直至 drain。候选失败只清理候选，不能先释放旧实例再 prepare。

数据库提交与进程内切换不是原子事务。准入须验证已提交版本及本机 readiness，提交后崩溃时 reconcile 恢复该版本；未 ready 时明确暂不可用，不能把旧版本冒充已提交新版本。提交前失败保旧；提交后清理失败记录重试，若需回退必须执行新的带 CAS 管理操作。旧在途可以继续固定旧版本，但不能领取新版本请求。

管理操作提供 operationId 和持久阶段；applied 需要真实 effective，未运行配置仅 pending。当前安装发布配置更新（含 volatile）使用新 generation/publication；旧 lease 保留旧配置快照。operation fence/controlVersion、effective、association、结果在同一 PG 事务成功后才切本机准入。不能证明可热装载的变化使用 restart-required；不修改 readonly publication 或私有字段伪造支持。

发布包含真实可执行内容、资源、配置、角色与契约版本；新 head 不篡改旧 pin。独立恢复不能借工作区代码或外部 DSH 包补依赖。

## 8. 合同落地记录

每个实现需记录：具体本地类型/符号 → 生产消费者 → 默认资源 adapter → 失败/取消/恢复 → 对应验证编号。只有新增接口或同名类，没有闭合消费者时保持未完成。

本文件中的契约约束可通过吸收已有代码完成，无须先重写所有实现。行为一致且依赖已自主的代码应保留。
