# 文档目录

KeeCo 是灵玑原生的开源智能体基础框架。项目介绍见 [中文 README](../README.zh-CN.md) 与 [English README](../README.md)。产品使用与管理指南位于 [KeeCo 文档站](https://keeco.ac.cn/docs/)。
项目的[核心探索方向](../README.zh-CN.md#核心探索)包括个人智能体、能力组合、协作与群体智能；协议与商业使用边界见[授权指南](../LICENSING.md)。
贡献者的担保与责任限制保护及一般使用注意事项见[安全与免责声明](../SAFETY.md#中文说明)，漏洞报告渠道见[安全政策](../SECURITY.md)。

公开文档包含产品设计、接口契约、通用安装说明与脱敏配置模板。
[标准契约与格式总览](standards/README.md) 集中介绍契约层次、文件格式、资源身份、组合依赖、操作权限、发行版本与离线校验，包含可复制的最小组合包。
[KeeCo 资源清单标准 v1alpha1](standards/keeco-manifest/v1alpha1/README.md) 定义五类资源、包内与跨包引用、权限声明及一致性检查。
运行时的设计沿革见 [Runtime 契约设计基线](runtime/KEECO-CONTRACTS.md)。开发插件从[插件编写指南](runtime/CORDIS-PLUGIN-AUTHORING.md)进入。迁入代码的来源见[第三方声明](runtime/THIRD-PARTY-NOTICES.md)。
部署形态、数据库引擎与前端交互的总览见[架构总览](architecture-deployment.md)。
当前设计入口为 [设计索引](plans/README.md)，实现状态以代码和可复现测试为准。

真实开发或生产环境的服务器、网络拓扑、个人路径、配置值、部署步骤与验收记录
保存在 Git 忽略的 `.local/` 中。历史 `reviews/`、`archive/reviews/`、`releases/`、
`verification/` 和 `runtime/evidence/` 已退出 Git 跟踪，工作区本地原件保留。
这些记录不是干净克隆的构建输入，也不是公开可访问的完成证明。

配置示例使用占位符和示例域名；实例配置、密码、密钥、日志、截图及生成报告不得提交。
公开设计中的历史本地证据仅作来源标记，不能据此宣称能力已通过验收。
运行 `npm run check:documentation` 检查公开文档边界和本目录 Markdown 中的相对文件链接。链接目标可打开只说明文件存在，涉及行为的结论仍需核对实际调用和用例。
二进制与截图需额外人工内容审查。
