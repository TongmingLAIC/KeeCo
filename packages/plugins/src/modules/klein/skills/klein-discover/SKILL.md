---
name: klein-discover
description: 收集 MCPWorkflow 任务图所需的源码证据、页面结构与回读契约。
---

用 klein.inspect 从已授权的项目提取接口，用 query 缩小范围：tools 是编译器提取出的接口，带运行时契约下的 runtime.entry；interfaces 是编译器没能变成工具的请求点，draft 是从它保留的请求行生成的草稿条目；dependencies 说明请求之间的数据流。结合源文件确认草稿和输入。用 klein.observe 在当前会话指定的原标签读取表单、字段和入口。对照实际网络观察记录身份接口与业务回读的响应形状，剔除敏感值。按节点把证据保存到 klein/<任务>/evidence/evidence.json。为用户说明可执行任务、仍缺少的接口与证据，以及需要人工决定的参数。
