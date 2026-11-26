---
name: klein-compile
description: 用 MCPWorkflow 将已授权的网站项目和用户任务编译为可在会话标签运行、人工接管与交还的插件。
---

需要会话已选择网站项目作为工作目录。先发现可用的 project.files.* 工具；没有文件工具时说明需要先选择工作目录，再改用内联参数。完整的编写方法、协议速查和示例见 klein-author 技能。

1. 用 klein.inspect 的 discover=true 提取源码接口，用 query 按 method、pathContains 定位与任务相关的接口，未解析的请求点也按参数原文参与匹配。tools 是编译器提取出的接口，带有运行时契约下的 runtime.entry，runtime.blocking 为空才能直接使用。interfaces 是编译器没能变成工具的请求点：draft 是可直接使用的草稿条目，没有 draft 的按 call、request.urlParts 和 evidence 中的文件与行号读源码补齐。站点依赖命名路由时传 compiler.routeMap。
2. 在项目内创建 klein/<任务>/，写入 workflow.json、catalog.json 和 evidence/evidence.json。目录条目取自 runtime.entry 或 draft.entry，不要原样复制提取出的工具；对照源码确认草稿，并给条目起任务导向的名字。
3. 用 klein.validate 校验，按 errors（stage 为 catalog、graph、bindings 或 evidence）和 missing 逐项修正，直到 status 为 valid 或 awaiting_proposal。
4. 在用户授权的已登录标签用 klein.observe 取证（会话里只有一个网站标签时可以不传 resourceId），把返回的页面条目和 network 条目追加进 evidence/evidence.json，source 条目取自 klein.inspect 的 sourceEvidence.items。
5. 调用 klein.compile 并传 workflowDirectory。省略 proposal 时由 KeeCo 已配置的模型提出绑定；把返回的 proposal 保存为 evidence/proposal.json，之后重放不再调用模型。返回 needs_evidence 或 unsupported 时按 details 修正后重编。
6. 用户确认安装后，对同一 compiledPluginId 调用 klein.install。用户要求绑定当前网站时传 bindCurrentWebsite=true 或 resourceId。随后在会话中选中业务插件，调用 run_workflow 执行与验收；运行失败按 klein-repair 处理。上游定义和示例见 [MCPWorkflow](https://github.com/TongmingLAIC/MCPWorkflow)。
