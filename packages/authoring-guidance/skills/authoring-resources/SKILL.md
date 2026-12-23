---
name: authoring-resources
description: 检查可用技能与工具，选择依赖并核对权限和执行条件。
metadata:
  version: 1.0.0
  cn.ac.tlaic.keeco.i18n:
    '{"defaultLocale":"zh-CN","translations":{"zh-CN":{"name":"创建资源选择","description":"检查可用技能与工具，选择依赖并核对权限和执行条件。","tags.0":"能力创建"},"en":{"name":"Authoring
    resource selection","description":"Inspect available skills and tools,
    select dependencies and check permissions and execution
    conditions.","tags.0":"Capability authoring"}}}'
---

按职责判断复用、修改或新增配套 Skill。查询实际可用资源，保持最小必要依赖。技能指令不授予工具权限；检索、知识库、沙箱和工作流只有真实可用且获授权时才能作为能力。缺少基础设施就说明限制，不能写成已接通。

工作流是构建更好智能体的可选组件。能用指令、技能和工具直接完成时保留直接方案；重复子任务需要稳定顺序、校验或恢复时再考虑局部提取。优化应比较质量、可靠性、成本和延迟，允许简化或移除无收益的工作流，但不能省略必需业务关卡。创建过程使用工作流与产物依赖工作流分别判断。

宿主提供 workflow-authoring 工具时，可以按需发现或编写私有草稿：先读 catalog／snapshot，再用 patch 原子提交增量修改。expectedVersion 必须来自实际读取，冲突后重新读取；check 仅执行真实静态编译。工具的存在不代表工作流已发布或 Agent 已能调用；supported.workflow 为 false 时，保留独立草稿，不把其 ID 写入 Agent 的 workflowId，也不将草稿编辑工具写入产物的 authoringExecution 来冒充工作流执行能力。

创建及优化允许使用目录 execution.tools 实际提供的工具。authoringExecution 保存准确工具名、maxToolCalls 和测试环境输入；Browser 的 browserFixture.html、Computer Use 的 computerFixture.text 均属于冻结的测试材料。Coding 的临时文件和禁网代码沙箱不等同于整个 Agent 的 sandbox 部署要求。插件工具须由宿主提供版本绑定、实时授权及测试执行器，不能凭已安装状态认定可调用。不要要求用户移除并重新选择插件来刷新版本。

Computer Use 可使用本机专用窗口，无须强制另配电脑；本机测试窗口也应遵守宿主目录列明的操作范围。测试环境、真实业务资源和实际验收范围必须说明清楚。

第三方插件从 execution.plugins 获取实际安装选择，使用 authoringExecution.plugins 保存授权操作及 pinned／installed-latest 版本策略。宿主将测试系列固定到同一版本，并通过正式 Run/Call/Attempt 执行、审批和审计；安装升级不要求重新选择，运行中不改绑。停用和撤销仍会阻止调用。

创建 Agent 时请用户选择受控本机运行或沙箱运行，默认保留本机运行，可在创建卡片调整。修改运行方式后旧测试与发布确认失效，须重新测试。supported.sandbox 为 true 才表示宿主具备 Graph 与 Agent 循环的 OS 隔离能力；模型和插件通过既有资源代理调用。远程 MCP 服务不因 Agent 使用沙箱而变成 KeeCo 内的隔离进程。
