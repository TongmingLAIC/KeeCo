# 宿主装配、执行绑定与故障恢复

KeeCo 的运行涉及三种生命周期。插件注册和监听由宿主持有，进程关闭时释放。会话及目标由存储持久化，可以在页面关闭后继续存在。一次执行使用 Run 记录准入时选定的驱动和应用版本，由符合条件的执行者领取。[运行契约](../runtime/KEECO-CONTRACTS.md)

## 宿主与作用域

Web API 负责解析登录主体和请求范围。独立 Worker 通过 PostgreSQL 读取已保存的运行及其绑定。桌面宿主使用本机所有者和 SQLite，通过受信入口访问本机资源。各宿主分别持有其连接、权限检查和关闭过程。[API 宿主](../../apps/api/src/runtime.ts) · [本机入口](../../apps/api/src/local-host-auth.ts) · [Worker 模块](../../apps/cli/src/trusted-worker-modules.ts)

Cordis 用 Fiber 跟踪插件的注册和释放。一个会话命令安装拥有自己的处理器注册表，一个图节点可以拥有独立的服务表、注册表和事件总线。跨作用域使用服务时，宿主声明可调用的操作。提供方撤回后，先前取得的端口也拒绝后续调用。装配器跟踪候选执行版本及仍待释放的作用域，清理失败可以重试。[作用域端口](../../packages/cordis/src/scope.ts) · [命令安装](../../packages/plugins/src/composition/session-commands/index.ts) · [图节点作用域](../../packages/execution-plane/src/harness/session-plugins.ts) · [隔离与释放测试](../../tests/cordis-scope-boundaries.test.ts)

## 准入、恢复与授权

用户查询可由拥有该资源的领域服务直接完成。需要异步推进的工作在准入时保存运行绑定。执行者针对原驱动、应用修订和已准备能力领取工作，恢复时按原绑定重新装配。执行者无法取得必需的固定版本时，该路径拒绝派发。租约与写入围栏约束推进运行的资格，资源授权约束该次调用可以读取或修改的对象。[运行入口](../../apps/api/src/runs.ts) · [驱动分流](../../packages/agent-runtime/src/execution/driver-routing.ts) · [执行契约](../runtime/HARNESS-EXECUTION-CONTRACTS.md)

宿主恢复资源读取时，重新检查发起人、授权与资源版本。对本机文件夹的中断写入，宿主使用持久化证据核对实际写入结果。对应的测试覆盖资源授权撤销和中断后的恢复。[资源读取恢复测试](../../tests/resource-read-recovery-isolated.pg.test.ts) · [本机文件写入恢复](../../apps/api/src/local-folder-write-recovery.ts) · [本机文件恢复测试](../../tests/local-folder-write-recovery.test.ts)

## 协议与来源

桌面可以通过具名 ACP 配置委派给外部进程。委派所用的协议、版本和对端能力须按该次装配确定。对端需要访问项目文件时，经专属工作区入口检查项目范围和写入批准。执行记录区分对端报告的结果与 KeeCo 在自身资源端点确认的操作。[桌面 ACP 适配](../../packages/plugins/src/modules/external-agents/native-acp.ts) · [工作区入口](../../packages/plugins/src/modules/external-agents/workspace-mcp.ts) · [文件操作授权](../../packages/plugins/src/modules/external-agents/approved-files.ts)

Cordis 内核及配套包保留原有许可证、版权和来源记录。项目级许可证与发布范围由权利人决定。[Cordis 许可证](../../packages/cordis/LICENSE) · [第三方声明](../runtime/THIRD-PARTY-NOTICES.md) · [项目许可状态](../../README.md)
