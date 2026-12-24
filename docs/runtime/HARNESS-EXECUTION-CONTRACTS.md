# Harness 通用执行与服务契约

本文保留 2026-09-29 的执行契约设计。下列类型是职责示意。维护任务推进与恢复时，从[执行层](../../packages/execution-plane/src/harness/)和[分步执行设计](../plans/2026-11-15-harness-step-execution.md)定位调用路径。产品身份与事务见 [Session 契约](UNIFIED-SESSION-CONTRACTS.md)。

## 1. 内核边界

| 层                          | 负责                                                 | 不负责                                |
| --------------------------- | ---------------------------------------------------- | ------------------------------------- |
| Cordis/Host                 | 装配、贡献、scope、generation、ready/drain/release   | 产品Session根、租户授权判定、业务成功 |
| Harness Agent/工具/模型服务 | 准备步骤、执行策略适配、能力管线、输入边界、流式证据 | 另建PG账本、HTTP认证、永久保存凭据    |
| agent-runtime               | Run/Call/Attempt/预算/lease/fence/receipt/outbox     | 组件渲染、插件市场目录                |
| execution-plane             | 把前三者与环境/模型/插件业务端口组合                 | 另一个状态权威或fallback执行器        |
| session领域                 | 产品身份、输入控制、ACL、交互/资源关系、产品投影     | 第二个模型循环、直接执行工具          |

所有模型/工具副作用通过可信执行端口。管理安装、查看目录、读取快照不假造运行；安装准备 hook 也不能借管理权限启动未授权的业务模型调用。

### 从执行轨迹排查异常

在 KeeCo Monitor 的任务详情中打开「完整时间线」。[步骤归类](../../packages/monitor/src/harness.ts)保留原始阶段，每步只归到一个模块。筛选器仅统计已加载且可见的步骤。旧记录缺少[观测字段](../../packages/contracts/src/harness-observation.ts)时仍可按阶段查看。处理建议只用于排查，重试和验收必须回到对应的执行端口。

| 模块和入口                                                                        | 排查与恢复                                                             |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| [执行循环](../../packages/harness/src/runtime/tool-failure-limit.ts)              | 比较最近的参数、结果和新增用户输入。连续重复时检查是否缺少新证据。     |
| [上下文管理](../../packages/execution-plane/src/harness/run-compaction.ts)        | 核对检查点、可用容量和压缩结果。相同条件下的压缩失败不会反复触发模型。 |
| [工具执行](../../packages/execution-plane/src/harness/native-tool-bridge.ts)      | 按调用 ID 核对回执。外部结果未知时先查目标系统，避免重复写入。         |
| [权限审查](../../packages/harness/src/runtime/tool-decision.ts)                   | 将审查时的输入序号和当前限制对齐。授权变更后重新检查资源和操作。       |
| [记忆管理](../../packages/plugins/src/modules/memory/write-snapshot.ts)           | 核对作用域和当前版本。冲突后重新读取并合并，尊重删除状态。             |
| [任务编排](../../packages/execution-plane/src/harness/workflow-run-reconciler.ts) | 检查依赖、取消状态及运行归属。提交应答丢失时沿用原幂等键核对。         |
| [目标验收](../../packages/execution-plane/src/session-goal-completion.ts)         | 核对每个对象的版本、页码和证据。区分复核结论与决策是否已应用。         |
| [运行时](../../packages/agent-runtime/src/service.ts)                             | 按根任务检查预算和预留，按运行检查租约和回执。隔离失败记录后继续扫描。 |

## 2. 输入、步骤与固定请求

同一 Session 的主槽在持久层排他。驱动从已接纳输入领取工作，步骤边界区分 next-turn、next-step 和 no-wake context。内部来源不是默认的用户授权；跨进程必须携带实际 actor、authority ceiling、audience 和因果引用。

```ts
// 概念性类型：复用现有 branded id、request/header 和 driver checkpoint。
type PreparedStepFacts = {
  runId: RunId;
  driverVersion: number;
  position:
    | { kind: 'agent'; turn: number; step: number }
    | { kind: 'graph'; irDigest: string; nodeKey: string };
  inputRefs: readonly InputRef[];
  contextRef: VersionedContextRef;
  capabilityRefs: readonly ImmutableCapabilityRef[];
  environmentRef: AuthorizedEnvironmentRef;
  policyRevision: number;
  stopEpoch: number;
  model?: ResolvedModelRef; // 纯图节点不假造模型配置
  digest: string;
};
```

prepare 的 I/O（授权资料读取、连接准备等）不持有 PG 受理事务。昂贵检索、外部读取若有成本或效果，作为真实调用记账。prepare 完成后在短事务核验 driverVersion、权限、lease/fence/epoch 与额度，提交请求证据/调用 intent；失败释放准备资源，不标输入已经采用。长期准备必须可取消并续租，不能只在 provider 执行期保护持有权。

Step 的持久事实与进程内句柄分开：事实引用可恢复，闭包/连接不序列化。恢复同内容闭包后重新获得句柄；工具/模型内容变化需要新请求或新绑定，不能用“当前最新”填补失踪旧对象。

已被本次 request 采用的输入记录确切引用；partial/blocked/aborted 与 processed 分开。输入在步骤准备期间到达则留到后续边界，不重写当前请求。草稿、queue 项、已采用用户消息不能混成同一状态。

## 3. 精确执行能力

```ts
type PreparedCapability = {
  facts: {
    capabilityKey: string;
    publicationDigest: string;
    definitionDigest: string;
    schemaDigest: string;
    outputDigest: string;
    ownerRef: string;
    generationRef: string;
    effect: EffectContract;
    resources: readonly ResourceClaim[];
  };
  // 受宿主管理的本地句柄；调用仍经过唯一治理管线。
  invoke: GovernedInvoker;
  release: () => Promise<void>;
};
```

固定 definition/执行体、输入与输出契约、最终处理函数，不能只固定 name/schema。等待审批后同名重注册不得劫持已接纳调用。pin 不等于绕过注册器的 canonical pipeline：当前 guard、取消源、所有权和动态权限仍生效。

Run 授权上限内可在下一 Step 展开 deferred 能力、载入技能、选择已允许模型；超出上限需要新绑定，使用受控子/后续 Run。动态展开保留相同 Session 和当前 Run。新选择的插件不改变已在队列中的输入绑定；用户修改未领取队列项需新版本/新准入，不能改写原接纳凭据。

扩展必须声明：schema/语义版本、所需权限、资源访问、effects、并发安全、取消/超时、恢复/对账、结果与来源。缺失精细元数据按保守值处理；不能通过模型标注“只读”绕过资源规则。

## 4. 统一调用管线

1. **Resolve**：从可信 Run/Step 绑定取得精确能力，业务参数不提供 tenant/actor/fence。
2. **Validate**：输入/schema/资源范围校验、参数规范化并固定；之后的实际参数与审批内容一致。
3. **Authorize**：可扩展策略后经过不可放宽的 guard；需审批则保存交互与参数摘要。
4. **Admit**：审批后再次核验权限、stopEpoch、lease、资源和预算，原子创建/更新 Call/Attempt/dispatch intent。
5. **Invoke**：持有有效 lease 执行；保留派发前和派发后的取消区别，嵌套调用仍走此管线。
6. **Record**：保存 provider 实际 outcome、usage/部分结果/错误、外部效果证据。不能仅写最终模型文本。
7. **Project**：验证输出并产生模型结果/UI表示；schema或渲染失败另记契约错误，不抹掉已发生效果、不重做工具。
8. **Release**：释放资源并记录失败/重试；结果已提交后释放失败不把业务改成 failed。

实际记录与输出策略可以在已有代码的相应阶段合并，但不得将 raw effect 证据和后处理结果合成一个可被 hook 改写的字段。敏感 raw payload 使用权限及保留策略保护，不能默认全部下发。

普通业务错误可作为结构化结果让 Agent 修正；invalid-input、policy-denied、provider-unavailable、timeout、cancelled、external-unknown、contract-error、internal-invariant 分开。retryable 必须由授权策略与效果证据共同决定，不能只由 provider error 字符串决定。

## 5. 模型服务完整性

所有受信宿主/安装代次通过同一治理服务消费模型，模型目录、凭据和授权留在已有 model-gateway。generation 内可以有本地适配器实例，但它不自动持有所有租户路由和密钥。

| 情况                            | 契约                                                                                |
| ------------------------------- | ----------------------------------------------------------------------------------- |
| 主模型请求                      | 固定 route/model/reasoning/modality/context/tool schema 和计量归属                  |
| 插件工具内模型调用              | 从服务端可信调用作用域获得原主体/模型授权和预算；关联父Call与自己的模型Call/Attempt |
| 安装启动/observer/无Run背景代码 | 默认无业务模型权限；需要时通过显式受控任务提交，不继承偶然的 AsyncLocalStorage      |
| 更换provider/model              | 只在已授权路由范围和安全步骤边界发生；兼容能力重检；记录路由变化和原因              |
| 凭据轮换/撤销                   | secret reference由治理层解析；secret字节不进pin/日志/浏览器；撤销约束新派发         |
| 用量缺失                        | unknown/provisional，与已知usage分开；不能当0计费；按预算保守预留后对账             |

重试政策取 provider 建议与 Run 次数/总deadline/费用/取消的交集。一个失败物理请求对应一个 Attempt 证据；避免SDK、Harness和外层Driver各独立重试导致乘法膨胀。重试等待有界，较长退避写持久 nextWake，不占用模型并发槽。熔断/限流与用户队列等待分别展示。

流式协议须显式终局。适配器若原协议以合法EOF表终局，需在协议边界验证并规范化成 finish；不能让任意EOF默认成功。tool-call delta 仅预览，完整且验证过的模型结果持久提交后才准入工具；usage/finish重复幂等，同一尝试不能重复收费。

## 6. 贡献类型和安装生命周期

注册的贡献必须有实际消费者、schema版本、可见范围、配置/凭据来源、ready条件及dispose语义。工具、模型、context、observer、channel、storage/environment分别接对应端口，不统一伪装成工具。普通租户安装承诺范围以总设计 §4.1 为准；系统级扩展不能由租户任意接管。

服务贡献通道同时覆盖 default、installation、candidate、冷启动恢复。候选的必要端口可验证存在/配置兼容，但不得在安装时产生未获准的业务副作用。若服务端口缺失，候选不能假称ready；失败释放本候选，不影响旧effective版本。

代码升级与配置更新分开：版本目标、依赖锁、配置版本、内容摘要先封存；验证候选后 CAS 提交安装head与关联；失败按提交前/后区分回滚候选或继续清理。同一installationId的历史版本有可读记录。回滚重新校验信任、依赖和配置兼容，不恢复已撤销权限。

**旧Run策略统一：** 目标允许保持被保留且仍准入的旧publication/config内容；新Run选择新head。每次调用复验当前授权/停用状态。若旧实现当前按安装controlVersion变化全部拒绝，则这是迁移期明确行为；只有历史内容可装载和admission状态已完成后才启用旧pin继续，不能仅删除版本校验。包被撤销、基础依赖不再可用或存在不可兼容数据变更时明确阻断，不静默换新代码。

观察贡献默认尽力、同租户、有限元数据；非可靠通知不能承担任务调度/业务交付。确需可靠消费的首方消费者使用既有outbox+offset+幂等，不悄悄升级任意observer为执行权威。观察者外发遥测仍受声明的网络/数据政策约束。

## 7. 等待、唤醒与异步工作

逻辑 wait 复用运行/交互/图等待的存储所有者，字段至少包括：owner run/node/call、kind、target、revision、依赖、stopEpoch、deadline、恢复方式、状态与结果引用。不要另建不关联Call/Run的全局Promise仓库。

```text
原子保存 wait intention/checkpoint
  → 若对应结果已存在：CAS接纳结果并推进
  → 否则释放计算槽，保留可恢复等待
结果持久提交 + outbox
  → CAS pending→ready（校验目标/权限/epoch/revision）
  → 当前holder接纳或扫描唤醒
  → consumed；重复通知无第二次推进
```

支持 human-question、approval、child-result、operation-result、resource-ready、scheduled-wake。不同类型校验不同，不允许一个泛化回调直接批准任意动作。用户问题可none/dependencies/run阻塞；审批只有明确有效响应才能放行，超时拒绝/过期或等待续期。

代码cell/终端属于其owner，声明是否可恢复和取消；TTL到期不证明外部效果未发生。退出后去掉本地句柄，未决效果仍在账本。子结果到达时父版本已变化则记录为待接纳/过期，不丢失结果也不直接改主历史。Goal/automation只生产条件输入，检查epoch、目标版本、预算、主槽和触发幂等。

## 8. 资源、并发与执行环境

资源claim区分读/写/排他owner，带资源identity、版本、租户和作用域。模型/环境槽、父子预算和租户公平限额独立计量。缺并行安全元数据视为串行；不同资源可并发，相同资源unknown效果阻断冲突调用。

代码、文件、网络执行端口绑定明确环境与主体；工作目录和资源映射来自服务器。隔离适配器至少声明可支持的平台、读写范围、网络、进程终止、输出上限和清理方式；缺必要隔离则拒绝，不能退回API进程eval。远程执行仍需可信服务身份、凭据和工作区授权，不因内网地址被信任。

关闭流程：close admission → 通知取消/等待已接纳工作 → 结果持久化 → drain → release dependencies逆序。超时记未收敛与清理工作，资源仍由对应owner/fence约束；旧owner不能释放新owner资源。产品Session关闭窗口不等于销毁运行，归档规则由Session控制明确处理。

## 9. 恢复、预算与确定性

checkpoint至少包含driver策略/版本、步骤位置、输入采用范围、上下文/能力/环境引用、已确认调用/产物、pending waits、预算预留、停止与权限版本。它引用账本，不复制出另一份权威；聚合快照必须有与来源匹配的水位。

接管先取得新fence，读取原pin和证据，重建generation/作用域，再对账不明尝试；不能先执行后补ownership。纯操作可新Attempt，幂等写复用外部键，其他先对账。模型文本重新生成也是新Attempt，旧预览不能继续追加到新尝试尾部。

预算树采用持久预留和幂等结算：租户/Session/Run/子Run/Call限制是约束组合，不是每层重复扣费。嵌套模型成本计入父级汇总一次；未决usage保留预留并对账。深度、并发、请求数、总费用、时间和输出量均有限额，不能通过新Run/新generation重置用户目标的累计上限。

确定性用于配置编译、IR、准入、reducer和证据重放；不承诺模型输出可重复生成。重放不调用provider，也不把缺失receipt补成成功。

## 10. 事件、存储与维护

事实事件/审计、模型上下文投影、产品Item投影、临时preview分离，全部保留因果引用。session_items可重建，模型日志保留输入采用/请求/结果事实；不能用UI改动触发真实执行。

Durable outbox有有限批次、重试和offset，无法投影的schema进入隔离/诊断并允许受控重建。UI慢消费者合并preview；durable窗口不足返回resync。进度/文本合并不能延迟停止/权限撤回/问题终态。不同租户的流缓冲和查询都有上限。

知识/记忆写入作为有权限的业务操作，保留来源、版本和纠正/删除入口；context贡献只负责读，不隐式把每条对话写永久记忆。摘要/向量/缓存继承来源ACL与失效规则。GC保留活跃pin、恢复日志、未决效果、已交付版本所需对象；过期清理先有可核对的引用策略，不能依赖文件mtime直接删。

指标区分排队、prepare、授权等待、执行、持久化、投影与显示延迟。trace关联模型/技能/插件/工具实际使用；注册、发现、读取、调用、应用不是同一事实。凭据与未经授权的输入原文不进入公共日志。调试端口只读或明确受控，不提供绕过tenant/fence的重放执行按钮。

## 11. 文件落点与交付门槛

复用 `packages/harness/src/{host,scopes,lifecycle,capabilities}.ts`、`runtime/{agent,agent-loop,tools,models,context,session}.ts`；持久实现留在agent-runtime/plugin-platform等既有层，harness不直接依赖PG。接线集中在execution-plane/harness与apps组合根，浏览器只依赖contracts。

新增功能优先复用已有端口。审批后的权限复查和跨进程恢复分别有[审批用例](../../tests/native-run-approval-policy.test.ts)和[恢复用例](../../tests/unified-session-recovery-processes.pg.test.ts)。
