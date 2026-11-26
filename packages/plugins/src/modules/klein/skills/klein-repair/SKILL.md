---
name: klein-repair
description: 根据 MCPWorkflow 的证据校验和运行回读修复工作流。
---

needs_evidence 或 unsupported 时，按 details 用 klein.observe 补上对应节点缺少的源码、页面结构或回读响应形状，追加进 klein/<任务>/evidence/evidence.json 后重新编译。

run_workflow 报错或回读不符时先读清错误码。选择器、回调或控件的问题改 evidence/proposal.json 里的绑定；步骤、字段策略或回读条件的问题改 workflow.json 和 catalog.json。每次修改后用 klein.validate 确认，再用新的 version 调用 klein.compile。对同一个 packageKey 重新 klein.install 会升级原安装并沿用安装 ID；网站绑定按版本记录，安装新版本时再次传 resourceId 才能保留，然后重跑 run_workflow 验收。

needs_review 或写入状态未知时，先核对原网站已经保存的记录，再决定是否重跑。等待人工期间用户可能已经自己保存，不要重复提交。
