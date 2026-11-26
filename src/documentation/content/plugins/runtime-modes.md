# 独立编排插件与运行模式

一个运行模式对应一个独立 Orchestrator 插件。内置表示随产品提供；实现仍经插件加载机制进入 Cordis。当前聚焦 `harness.orchestrator.v2`，`harness.loop.v1` 继续作为独立合同负责单个智能体的推理循环，两类插件可分别替换。

## 默认提供的执行机制

输入框的快捷列表只讲执行机制。首页“从具体任务开始”提供文献调研、论文写作、文档起草、数据分析、会议纪要和代码开发的可编辑要求模板；选择场景不切换执行机制，不自动发送任务。

| 插件工程         | 名称       | 执行逻辑                                               |
| ---------------- | ---------- | ------------------------------------------------------ |
| `adaptive-mode`  | ReAct      | 执行一个动作，读取实际结果后再决定下一步。             |
| `focused-mode`   | 顺序执行   | 同时只运行一项任务，结束后再启动下一项。               |
| `planned-mode`   | 计划执行   | 先拆解步骤，再逐项执行和检查；未达标时修订剩余计划。   |
| `parallel-mode`  | 依赖并行   | 先建立调用依赖图，同时执行已就绪的调用，完成后汇总。   |
| `review-mode`    | 并行评审   | 分别检查证据和反例，再综合两份独立意见与未解决的分歧。 |
| `rewoo-mode`     | ReWOO      | 预先列出工具调用及结果引用，依次执行后统一生成答案。   |
| `tot-mode`       | ToT        | 生成多个候选方案，评分和剪枝后只执行选定路径。         |
| `verified-mode`  | 评估与修订 | 执行后交由已绑定的评估服务验收，依据失败反馈修订。     |
| `reflexion-mode` | Reflexion  | 依据评估反馈总结本次失败原因，再调整下一次尝试。       |
| `workflow-mode`  | 状态机执行 | 启动已绑定的工作流，按实际状态等待或完成。             |

上述工程位于仓库的 `plugins/orchestrator/` 目录，完整本地部署清单为 `plugins/builtin/orchestrator/defaults.json`。ReWOO、ToT、评估与修订、Reflexion、状态机执行也由本地启动器加载并展示；依赖尚未绑定时保留在列表中，并明确标记不可用原因，不再通过省略包来隐藏状态。

各插件发给模型的指令全部使用中文，框架名称、协议字段和用户资料原文保持原样。界面名称说明实际实现，不将串行调度称为上下文交接，也不将两份独立意见称为已验证的事实。

每个目录都有独立的 `go.mod`、`package/plugin.json`、HTTP descriptor、实现与可执行入口。包身份分别为 `orchestrator.<key>`，实现键为 `main`。不存在聚合模式插件或运行时策略枚举。

## 声明与加载

每个包通过 `interface.runtimeModes` 声明唯一的一项展示元数据，其 `entryPlugin` 引用本包唯一的 v2 Orchestrator 声明。多个模式必须拆为多个包，生产准入拒绝聚合模式包。名称、核心思想、排序、默认建议、快捷别名和能力要求来自该声明。

沿用 `CORDIS_PLUGIN_PACKAGE_ROOTS` 与租户安装目录，读取生产解码器校验后的 HTTP/MCP 定义。组合根仅连接通用目录和合同编译器，不导入策略实现。配置通过精确插件 ID 与安装身份绑定；新的第三方插件无需增加 Host 模式分支。

开发环境的 `start-local.sh` 按 `plugins/builtin/orchestrator/defaults.json` 逐个启动全部十个独立插件，自动追加各自的 manifest 路径、地址与临时安装凭据。启动器同时注册仓库中的全部插件包，并托管可在本地独立运行的 Channel、Tool、Memory 与兼容 Orchestrator 服务。已明确配置且健康的外部实例保留其生命周期；失效的本地地址会由启动器恢复。API 进程本身仍不拥有插件进程生命周期。

手动部署单个插件，以 ReAct 为例：

```sh
go -C plugins/builtin/orchestrator/adaptive-mode build -o /tmp/adaptive-plugin ./cmd/plugin
go -C backend run ./cmd/tlaic-plugin validate ../plugins/builtin/orchestrator/adaptive-mode/package
```

运行进程时提供 `CORDIS_PLUGIN_LISTEN_ADDR` 与至少 32 字符的 `CORDIS_PLUGIN_HTTP_HOST_TOKEN`。Host 将该包的 `package` 加入 `CORDIS_PLUGIN_PACKAGE_ROOTS`，把 `orchestrator.adaptive.main=<进程地址>` 加入 `CORDIS_PLUGIN_HTTP_ENDPOINT_OVERRIDES`，把 `deployment:orchestrator.adaptive.main=<同一凭据>` 加入 `CORDIS_PLUGIN_HTTP_HOST_TOKENS`。凭据不进入代码或清单。

## 用户选择与运行

“+ → 执行机制”展示一个统一列表，通过 `GET /api/runtime/v1/runtime-modes` 获取已加载插件。界面只显示机制名称、执行逻辑、选中状态和必要的配置提示；不按内置、第三方、原有或兼容分组。

在“+ → 执行机制”中选择后，输入框内部显示机制标签。标签与发送请求使用同一套选择解析逻辑，菜单中的明确选择优先于消息中的模式快捷词。

发起运行时通过 `run.start` 提交不透明 `{runtimeMode:{id,revision}}`。revision 保留对已运行旧 API 的兼容，当前服务端按 id 解析并固定当前版本。服务端重新校验可用性，并固定实际插件身份、配置和版本。切换影响下一次发起的运行，历史运行和已接受命令重试继续使用原快照。发送时按身份解析当前可用插件并固定版本；插件已卸载或不可用时保留草稿并提示重选。

控制提案通过 `admit`、`advance`，动作和 checkpoint 经 Host 校验并持久化后执行。模型、工具和下级任务仍使用已授权绑定；恢复时不重放已成功的副作用。插件不获得模型凭据或 Host 私有装配信息。

## 流式输出

模型推理保持流式请求。Orchestrator 通过节点的可选 `streamOutput: true` 声明需要展示的阶段，Host 将该节点的模型正文和推理增量接入当前运行的消息通道。该声明属于 `harness.orchestrator.v2` 合同，由各个插件独立决定；Host 不根据模式名或节点名选择输出行为。SDK 的 `MessageNode` 用于这类节点，`ModelNode` 默认保持内部输出。

ReAct、顺序执行展示本轮原生模型输出；计划执行、依赖并行、ReWOO、并行评审展示最终汇总阶段；ToT 展示选定路径的执行过程。内部计划 JSON、分支评分、评审草稿和工具参数不进入正文。增量是进行中的消息，最终答案仍须通过回执与完成校验；取消、截断和输出持久化失败不能转成成功答案。恢复已完成回执时不会重放模型增量。

输出回调由 Host 的运行上下文携带，不写入插件 JSON、持久化状态或模型凭据快照。插件进程只声明节点与执行逻辑，模型增量通过 Host 的推理通道直接进入协作 WebSocket。

模型、工具与规划能力已接通的模式可直接使用。评估与修订、Reflexion 需真实评估定义与执行绑定，状态机执行需已发布流程与执行绑定；它们始终出现在目录中，未满足要求时保持不可用并展示配置提示。算法测试使用真实独立插件和受控回执，不能代替这些生产绑定。

数据库需要 `0368_runtime_mode_controls.sql` 与 `0369_runtime_mode_contract_vocabulary.sql`。历史 v1 profile 保留原合同语义，不重写已经封存的运行。

插件发布包的结构与宿主接收流程见 [Plugin Release bundles](./release-bundles.md)。
