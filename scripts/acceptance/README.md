# 隔离验收

所有入口必须使用独立 SQLite 数据目录或独立测试数据库中的临时 schema、
独立附件目录及 cookie。不得向日常共享库写入测试实体，或覆盖日常品牌、登录与模型配置。
脚本是否满足这些条件以代码为准；先检查参数、默认值和清理逻辑，再执行。

- 本地 Web 与桌面一致性：构建当前服务端、桌面端及 Web 客户端后运行 `node scripts/acceptance/local-browser-access.mjs`。使用临时宿主、SQLite、附件与独立浏览器配置，覆盖直接访问深链接、禁用 Service Worker 的全新预览、相同所有者、普通 WebSocket、共享文件编辑及重启持久化；不需要桌面授权浏览器。
- 桌面安装：`desktop-package.mjs`，通用参数见 `apps/desktop/README.md`。
- Windows 和 Linux 桌面实机验收使用 `node --import tsx scripts/acceptance/desktop-system-records.ts`。将 `KEECO_ACCEPTANCE_DATA_ROOT` 指向正在运行的隔离桌面宿主，保持 KeeCo 在后台。按提示核对日历预览、联系人预览和系统通知中的数字，关闭预览时不要保存。
- 手机实机核对权限时，只在已获准安装的独立验收包中运行指定用例。Android 的 `acceptance` 包使用 `-e class ac.cn.tlaic.keeco.DeviceFacilitiesInstrumentedTest#systemRecordPermissionsWithoutPrompting`，iOS 的 `NativeTests` 包使用 `-only-testing:AppTests/KeeNativeBridgeIntegrationTests/testSystemRecordPermissionsWithoutPrompting`。用例核对系统授权状态与应用显示是否一致、读取前后权限是否变化。授权弹窗、实际读写和通知送达还需单独验收。
- Conversation 真实恢复：`node --import tsx scripts/acceptance/conversation-events-real-model.mjs --connected-data-root <已授权宿主目录> --model <已配置模型ID> --delivery-failures 6`。构建服务端和客户端后执行；模型与工具走真实授权链路，在文档保存后注入模型 HTTP 失败，重启后再注入六次提交前投递故障，并在退避期间再次重启。核对同一输入 ID、持久事件、问答续行、审批、原文档恢复与实际下载内容，保存实际页面截图，结束时清理隔离存储。
- 设备跨网：`peer-connectivity-network.mjs --help`，仅操作显式授权的隔离测试设备。
- Windows 隔离探针：`windows-isolation-probe.mjs`，在 Windows 11（24H2 及以上、更新到 2026-08 之后，Node 24.21 以上）运行。它把固定版本的微软 MXC 安装到临时目录，对同一组检查各跑一次无隔离基线和进程容器内的运行：文件读写、回环与直连网络、派生子进程、终止后子孙进程是否消失、宿主持有的作业对象限额、超时，以及生成的技能 worker。报告写入 `.local/windows-isolation-probe/`，只记录该主机上的事实，不代表 KeeCo 已支持在 Windows 上运行生成的技能。`--dry-run` 可在任何系统上只跑基线。
- 织语真实模型验收：`node --import tsx scripts/acceptance/appweave-coding-real.ts [输出目录]`。模型来自 `ACCEPTANCE_CONNECTED_DATA_ROOT` 的企业连接（只读），或 `--model-config <文件>` 指向的仅属主可读配置（`baseUrl`、`apiKey`、`modelId`、`contextLength`、`maxOutputTokens`）。它在临时宿主里用随包分发的引擎走完检查任务、录制、逐页建模、技能开发与安装、运行生成的技能。默认用隔离的本地夹具网站和归档前验收使用过的提示词；`--site <url>` 打开可见浏览器，由人登录真实网站并操作一遍，再用自然语言请求完成同样流程（网站须公网可达，或用内网域名访问）。报告、语境模型与技能副本写入 `.local/appweave-coding/`。
- Harness 真实恢复验收使用 `harness-real-model.ts`。选用独立运行的本机推理服务时，
  将 `HARNESS_REAL_LOCAL_CONFIG` 指向仅所有者可读的 JSON 文件，其中包含回环端点
  `baseUrl`、临时 `apiKey`、`modelId`、`contextLength`、`maxOutputTokens` 和
  本轮验收的 `pricing`（`currency`、`inputPer1k`、`outputPer1k`）。脚本在独立测试
  schema 中设置真实网关授权，按 requestId 核对持久计量，并收回临时网关凭据。
- 手机模型与 Office：`mobile-model-setup-real.mjs`；使用 `--office` 时通过
  `KEECO_ACCEPTANCE_OFFICE_MATERIAL` 显式指定本地需求材料文件。
- 四个创作插件的本机模型联调：构建服务端后运行 `node scripts/acceptance/authoring-plugins-local.mjs <private-model-config.json> [plugin...]`，默认检查四个，也可指定单个插件（如 `agent-creator`）。配置文件仅所有者可读，填写已运行的回环推理服务的 `baseUrl`、`apiKey`、`modelId`、`contextLength`、`maxOutputTokens`。脚本在临时个人宿主中从会话选择器加入插件，检查命令、模型与工具回执，保存 Agent 和 Skill 私有草稿，并用两种已归档的优化策略生成候选指令；不执行发布或采用。结束后清理会话、附件和凭据。无需另设宿主数据目录。
- 需要读取特定测试宿主的已连接模型、桌面状态或设备控制套接字时，相关脚本从 `KEECO_ACCEPTANCE_DATA_ROOT` 读取独立测试宿主的绝对路径。请先在该宿主完成连接及模型授权。
- 已部署实例冒烟：`npm run smoke:deployed -- --base-url http://127.0.0.1:9900`。默认只读，校验存活/就绪、auth-mode、匿名拒绝、回环 bootstrap 门禁、核心读接口、静态目录遍历防护与请求体上限，失败时非零退出，便于接 CI 或部署后校验。加 `--deep --provider-id <id>` 额外验证真实模型发现（走配置代理链路），再加 `--run` 提交一次真实提示词并等待收敛，证明出站传输实际可用；`--run` 会在宿主历史留下一条普通 run。绝不覆盖操作者的密钥、模型配置或其他数据。
- 其他入口按本目录脚本名称定位，核验其隔离参数后使用。存在脚本不代表其场景已验收。

涉及模型行为时必须通过现有授权、网关和计量链路调用真实模型。缺少配置或真实调用失败时
记录阻塞，不静默切换模拟响应；确定性适配器仅证明与模型行为无关的逻辑。

真实环境地址、配置值、运行命令、验收结果、截图及报告只保存在 `.local/` 等 Git 忽略目录。
历史说明原件在本地迁移备份中保留，不再作为公开说明。验收结束清理临时数据和进程，
不得删除日常数据、密钥或历史迁移。
