# 桌面外部智能体连接

每个提供方的子目录包含独立的 `kind: Agent` 根清单 `keeco.yaml`、Cordis 入口和发行包定义。`npm run bundles:build` 生成可分别安装的桌面 Bundle。智能体目录从发行清单读取显示名称、简介、图标、协议、提及别名和安装指南；本机程序的安装与连接状态由桌面宿主检测。

## 探测策略（跨平台普适逻辑）

探测实现集中在 `executable-discovery.ts`：全部发现来自系统机制，不硬编码任何用户特定路径；`DiscoveryPlatform`/`DiscoveryIo` 均可注入，测试用临时目录构造场景。检测与委托支持解耦——任何平台都如实报告 `installed` 与发现路径；委托门槛（win32 codex/claude-code、ACP 仅 darwin、Seatbelt 类仅 darwin）保持不变，仅影响 `supported`/状态词。

| 发现来源                       | win32                                                                                     | unix                                                                            |
| ------------------------------ | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 程序目录                       | `dirname(process.execPath)`                                                               | 同左                                                                            |
| PATH                           | `process.env.PATH` 按 `;` 分割（空项丢弃、引号剥离、`~` 展开、相对项按 cwd 规范化、去重） | 同左，按 `:` 分割                                                               |
| 系统标准目录                   | 无（PATH 已覆盖）                                                                         | `/usr/local/bin`、`/opt/homebrew/bin`、`/usr/bin`、`/bin`、`/usr/sbin`、`/sbin` |
| 家目录约定                     | `%APPDATA%\npm`（npm 全局默认）                                                           | `~/.local/bin`、`~/.npm-global/bin`                                             |
| npm 前缀（探测）               | `npm config get prefix --json` 的返回值本身                                               | 返回值下的 `bin/`                                                               |
| pnpm / yarn 约定（存在性探测） | `%LOCALAPPDATA%\pnpm`、`%LOCALAPPDATA%\Yarn\bin`                                          | `~/.local/share/pnpm`、`~/.yarn/bin`                                            |
| 可执行名展开                   | PATHEXT 序列（默认 `.com/.exe/.cmd/.bat`）+ 裸名兜底                                      | 裸名                                                                            |
| 定位兜底                       | `where <name>` 输出并入候选集                                                             | `which -a <name>` 输出并入候选集                                                |

Shim 解析（只读文件头部，不执行）：win32 读 `.cmd`/`.bat` 前 2KB，解析 `node "...\xxx.js"` / `"%~dp0\...\xxx.js"` 目标行，记录 `resolvedTarget`；unix 解析首行 shebang（`#!/path/interp /path/script.js` 才有 script 目标）。找不到目标也按 found 处理——shim 本身即安装证据。

探测量控制：候选路径有上限（512）、单探测软预算（约 3s）、npm/定位器调用各 5s 超时、失败静默跳过；扫描结果进程内 60s 单飞缓存（仿 local-performance，`cacheTtlMs: 0` 可关）。

安全契约：扫描只读——stat/读文件头，从不执行发现的候选二进制（无 `--version` 探测）。扫描会启动的进程只有两类固定命令：`npm config get prefix`（npm 是宿主自身 Node 工具链的组成部分，参数为编译期常量）与系统定位器 `where`/`which`；均不接收用户或候选输入。

Codex、Claude Code、OpenCode、ZCode、WorkBuddy、DeepSeek Harness、OpenClaw、Hermes Agent 和 Cursor 使用原有的 `external.<provider>.run`、`status`、`reconcile` 能力。Kimi Work 的插件只提供项目与会话索引和会话历史。桌面宿主负责插件启停、账号授权和运行时资源。

各连接复用 Cordis 工具生命周期、Run／Call 执行绑定和共享会话。宿主检查提供方的启用状态、账号连接和会话审批。外部协议映射按提供方隔离，宿主启动时只恢复一次账本，装配其他插件不会误将已有插件的任务标记为中断。

## 从桌面界面使用

1. 打开“设置 → 本地智能体”，查看扫描结果。没有安装时执行选项禁用，可打开官方安装指南，完成安装后点击“重新扫描”。自定义程序位置沿用下文的受信本地配置。
2. 在对应智能体详情完成连接与模型配置，再打开「启用智能体」开关。Codex 支持 ChatGPT 登录和 Responses 兼容服务，Claude Code 支持订阅登录和 Messages 兼容服务，OpenCode、ZCode、WorkBuddy 使用 Chat Completions 兼容服务。API Key 加密保存。
3. 在普通会话输入 `@codex`、`@claude`、`@opencode`、`@zcode` 或 `@workbuddy` 并选择执行者，再输入明确的文本任务。未安装／未授权项不可选择，可以查看安装和启用条件。当前一次选择一个执行者。
4. 在智能体详情打开“查看项目与会话”，按项目浏览原应用记录。支持续聊的会话可选择“在 KeeCo 中继续”。完成原目录授权并发送消息后，这条会话会进入 KeeCo 会话列表。

提及选择单独提交到后端，按所选提供方限制工具；不是仅在文本中加上名字。复用现有会话编排模型和授权工具执行，外部收到的任务须与本次输入一致。完成状态需要实际外部调用终态，普通助手回答不能替代。当前不自动传递附件、其他插件或全部会话记忆；运行中补充改为下一轮发送。安装后重新扫描无需重启 KeeCo；本地 YAML 配置修改仍按宿主既有加载流程生效。

## OpenCode

通信复用 `@keeco/protocol-acp`，通过官方 `opencode acp` 进行 ACP v1 握手、会话创建／恢复、任务更新及取消；Cordis 管理装配、权限与释放。ACP 与 Cordis 属于不同层次，ACP 也不是 A2A。未增加专有 JSON-RPC 客户端或终端模拟。

桌面启动只读查找宿主注入的安装目录和用户 `.opencode/bin`；发现不启动任务、不自动授权。`opencode: null` 停用发现和装配。提供三项能力：

- `external.opencode.status`：安装、平台支持、模型配置与当前账号专用 profile 路径；不检查登录。
- `external.opencode.run`：通过既有 Run／Call 委托明确任务材料，返回标注来源的文本。
- `external.opencode.reconcile`：报告未知调用；ACP v1 没有本适配可用的终态查询，不能用 `session/load` 冒充任务核对。

自动发现默认没有模型和外网授权。在“设置 → 本地智能体 → OpenCode”填写服务地址、API Key 和完整上游模型名称。KeeCo 自动生成专用 provider 与模型配置，并只允许访问该服务的精确 origin；无需修改配置文件或手填网络白名单。密钥以账号／提供方为认证附加数据加密保存，只注入所属进程环境。改变服务地址必须重新提供密钥，不能把旧密钥静默发送到另一个地址。界面的“已配置”不代表真实额度或模型访问已验证。

任务 profile 与工作目录仍按账号、会话隔离，不读取个人常用 OpenCode 凭据。特殊程序路径可由受信宿主的 personal.externalAgents.opencode 配置覆盖；日常登录、服务和模型设置通过 KeeCo 页面完成。尚未实现 OpenCode 各提供方的 OAuth 浏览器登录。

运行时通过现有 OS 隔离宿主启动 `acp --pure`。关闭默认扩展、项目配置、外部技能、MCP、LSP、格式化器及自动更新；只开放 Read／Glob／Grep，`writable: true` 再开放 Edit。ACP 提权请求默认拒绝，不提供客户端终端或任意文件读写能力。OS 层禁止 fork、限制文件根目录及网络出口。只读模式是工具权限约束，专用 profile 和运行时状态仍需要写入，不能称为整个进程只读。

OpenCode 自身会启动内部 HTTP 服务，因此宿主仅放行一个动态选择的 loopback 端口，注入每次启动新生成的密码，并在派发前验证匿名请求被拒绝、认证请求成功。其他本地服务与端口继续禁止。`egressHosts` 仅接受最多 16 个精确 HTTP(S) origin；空数组禁止外网，不能据此承诺外部模型可用。当前依赖 macOS Seatbelt；Linux／Windows 缺少已支持的隔离适配时拒绝执行，不降级成普通进程。

只恢复本账号／本会话／相同执行绑定记录的外部会话。超时、撤权或卸载请求取消并收尾所属进程；收到真实 `cancelled` 终态后记录 interrupted，断线或无法确认收尾则记录 unknown、不重发。权限、版本和可执行文件摘要参与绑定。模型记忆与 KeeCo 长期记忆没有自动双向同步，仅发送明确任务上下文；文件产物暂留独立任务目录。

真实互操作已验证官方 OpenCode 1.19.3 的 ACP v1 握手、会话创建、跨进程恢复和内部服务认证；另已通过真实程序向本机协议模拟服务执行完整会话委托，真实远端模型仍未验收。其他版本需重新验证，协议能力会在连接时检查。详细验收边界见 OpenCode 实施记录（本地记录，不随源码分发）。

## Claude Code

桌面启动时按「探测策略」（见上）在 PATH、家目录约定与包管理器前缀中只读查找 `claude`（win32 含 PATHEXT 展开与 shim 解析）；发现不启动任务、不自动授权。默认目录为数据根目录下 `external-agents/claude-code/profile` 与 `external-agents/claude-code/workspaces`。每个账号／会话使用独立任务目录。

- `external.claude-code.status`：检查安装和配置，展示限制；不检查登录、不启动进程。
- `external.claude-code.run`：接收明确的任务文本，返回有来源标记的执行结果。
- `external.claude-code.reconcile`：检查本会话未知记录。当前 print 接口没有可靠的终态查询，丢失终态继续保持 unknown，不用恢复执行冒充查询。

在 KeeCo 页面选择“Claude 订阅账号登录”或“API Key／兼容模型服务”。官方登录链接及需要手动复制的授权码均可从 KeeCo 的引导完成；无订阅的用户可填写 Messages 服务地址、API Key 和完整模型名称。任务授权单独管理，不继承既有 Claude 私有配置或凭据。真实模型验收因暂无用户可用连接而未完成。

可选宿主配置：

```yaml
personal:
  externalAgents:
    claudeCode:
      executable: /absolute/path/to/claude
      home: /absolute/path/to/dedicated/profile
      workspaceRoot: /absolute/path/to/task-workspaces
      writable: false
      timeoutMs: 180000
      # model: an-officially-available-model-id
```

`claudeCode: null` 停用发现和装配。任务发送前核验 CLI 版本和实际配置目录；首版接受 `2.1.302` 及之后的 `2.1.x`，其他主／次版本须重新验证后开放。本机实测版本为 `2.1.302`，没有宣称所有后续版本均已验收。

执行固定使用 `--restricted`、`--safe-mode`、`dontAsk`、空设置来源及空 MCP 配置，禁用自定义 hooks、技能、自动记忆和浏览器接入。工具仅包括 `Read/Glob/Grep`；`writable: true` 再增加 `Write/Edit`。命令执行、网络工具、子智能体和任意插件不开放。核验 init 回传的工作目录、权限模式、工具列表和附加目录，结果须与本调用绑定的外部 session 相同。

这是 Claude Code 自身的文件工具边界，不是整个进程的 OS 沙箱；运行时的内建功能与宿主强制管理策略仍有自身信任边界。模型网络请求及费用由 Claude Code 处理，尚未接入 KeeCo 统一模型网关。文件产物留在任务目录，未自动写入 KeeCo 文档或长期记忆。

超时、撤权、取消或插件卸载会收尾本插件启动的进程组；没有收到可信终态或无法确认收尾时保留 unknown，禁止盲目重发。两种插件的未知状态、会话映射独立。Windows 仍因现有执行域不能确认进程树释放而拒绝执行；Linux 尚未实机验收。云端 Web 不装配此连接。

## Codex 使用入口

桌面受信宿主、本地运行账本及密钥通道均存在时，启动阶段按「探测策略」（见上）在 PATH、家目录约定、包管理器前缀与已知应用位置中只读查找 Codex。自定义位置通过宿主配置指定（存在+可读即计入 found，不执行）。Codex 启用并完成账号连接后，会话可以使用以下工具。

- `external.codex.status`：检查安装、配置目录及支持范围。
- `external.codex.run`：委托任务。只能传任务文本，不能传账号、外部会话 ID、程序、参数、环境变量或工作目录。
- `external.codex.reconcile`：查询本会话绑定的未知任务，不重新发送。

账号须启用相应能力；日常本地账号无须加入企业。启用后可在现有会话中要求“用 Codex 处理这份任务”。共享会话显示普通工具调用及返回结果，没有另建会话页面或外部应用导航。首页和会话输入框共用外部执行者选择机制；未将外部逐 token 文本直接投影到消息时间线。

默认使用数据根目录下的 `external-agents/codex/profile` 和 `external-agents/codex/workspaces`，默认只读。每个 KeeCo 账号／会话拥有单独任务目录；安装位置和独立配置目录可由状态工具返回。

在“设置 → 本地智能体 → Codex”选择 ChatGPT 账号登录，由官方页面完成验证；登录使用当前 KeeCo 账号专用配置和操作系统密钥库。也可以填写 Responses 服务地址、API Key 和完整模型名称。KeeCo 不读取／复制现有 Codex 登录文件。登录模型目录只作可选提示，实际模型访问由任务执行验证。

外部任务仍需要 KeeCo 自身的会话编排模型。首页及会话输入框在缺少默认模型时可直接打开“配置模型”，选择已有模型或连接服务；配置成功刷新账号与模型状态，并保留草稿。

## Codex 宿主配置

可选覆盖写在已有本地配置 `personal` 内。程序路径与目录只能由受信宿主配置，不开放前端任意进程启动接口。

```yaml
personal:
  dataRoot: /absolute/path/to/keeco-data
  admissionRuns: true
  externalAgents:
    codex:
      executable: /absolute/path/to/codex
      home: /absolute/path/to/dedicated/profile
      workspaceRoot: /absolute/path/to/task-workspaces
      writable: false
      timeoutMs: 180000
      # model: an-officially-available-model-id
```

将 `codex` 设为 `null` 可停用自动发现和装配。`writable: true` 仅请求当前会话目录的 Codex 写入沙箱，网络工具访问仍关闭，提权审批始终拒绝。环境只传必要系统变量和专用 `CODEX_HOME`，不继承宿主模型密钥。外部模型调用的网络与费用由 Codex 自身处理。

## 运行、授权与数据边界

- 复用原生 Run／Call、执行绑定和共享会话。开始前、运行中和返回前检查提供方的启用状态、账号连接和任务权限。撤权或停止会请求 `turn/interrupt`。根据实际终态记账，无法确认时记为 unknown。
- SQLite 仅保存协议映射、请求摘要和返回文本。KeeCo 实体 ID 由 `newEntityId()` 生成；对方 thread/turn ID 是协议引用。
- 同一会话串行，已完成调用按摘要返回已有结果。未知调用不重发，并阻止在该会话盲目派发下一任务。进程重启将未结算记录标记为 unknown。状态核对只查询已记录的 thread/turn；发送成功但没取得 turn ID 的情况保持未知。
- 插件版本、启动配置和程序摘要参与绑定。配置／程序变化不会偷偷续用旧绑定或重发旧任务；正在执行的调用保留原配置。旧任务对账若版本／配置不匹配，会保持未确认。
- 只向外部发送本次明确提供的任务材料，不自动导出记忆、数据库或全部会话。返回文本带外部来源，继续作为普通工具结果，不自动写长期记忆。文件产物留在任务目录，尚未自动入库到 KeeCo 文档／附件 owner。
- Cordis 装配不是安全沙箱。Codex 的只读或工作区写入策略不等于限制全部读取路径，也不证明其所有内部工具都经过 KeeCo。配置的外部运行时及其扩展仍有自己的信任边界；本插件不宣称实现任意外部运行时的完整防火墙。
- 复用原生执行域的进程组收尾机制，仅管理本插件启动的进程。自行脱离进程组的外部后代不能据此宣称全部已回收。当前 Windows 的既有执行域不能确认进程树释放，因此执行明确拒绝；macOS 已做真实协议握手，Linux 尚未实机验收。

在线 Web 不装配这些工具，不开放云端到桌面的转发。普通会话组件保持共用。

## 验证

隔离测试入口为 `tests/codex-connection.test.ts` 与 `tests/claude-connection.test.ts`，独立 SQLite、配置与任务目录会在结束后删除。真实协议核查使用临时空配置目录；Claude Code 核查包含版本、未登录状态、init 策略和零费用认证失败结果，没有使用个人凭据或调用付费模型。完整模型任务、多平台安装及端到端 UI 验收须分别记录，不能由模拟协议测试推定。

## ZCode 与 WorkBuddy

两者已提供实际 `status`、`run`、`reconcile` 能力，复用 Cordis、账号授权、Run／Call 账本及共享会话。当前只开放 macOS `/Applications` 中已验证的 ZCode 3.15.3 和 WorkBuddy 5.8.3；其他版本保持“已安装、尚未验证”并禁止执行。安装扫描不启动任务、不读取私有凭据、不接管已有进程。受信宿主可用 `zcode: null` 或 `workbuddy: null` 停用。

WorkBuddy 使用其 A2A 1.0 `SendMessage`／`GetTask`／`ListTasks`／`CancelTask`，通过官方混合 stdio 模式运行；只有匹配 task/context 的终态是任务回执，普通 stream-json 消息不作为完成证明。ZCode 使用 App Server 的 ZCode Protocol v1，由 Cordis 适配，不称为 A2A。协议失败不会静默换用另一条执行链路。

在 KeeCo 表单保存服务地址、密钥及模型即可使用。密钥保存在加密凭据库，实际模型认证由受信宿主出口代理注入；外部 profile 仅写非秘密占位值，不落地真实 API Key。出口只放行所配置 origin、固定 Chat Completions 路径与模型。每次启动具有独立代理认证。WorkBuddy 内部 HTTP 服务使用随机密码，匿名会话 API 必须拒绝访问后才派发任务。

宿主对自己启动的进程实施 macOS Seatbelt 文件、网络和子进程约束。只开放读取类工具，拒绝提权及额外工具授权；临时 profile 与状态目录仍可写。每次启动独立外部会话，持久任务目录按账号／KeeCo 会话隔离；只发送本轮明确任务，不自动同步外部记忆。未知回执不重发，取消 ACK 不视为停止确认。进程结束和 profile 清理须得到确认；无法确认时保留恢复线索。当前没有跨进程恢复外部任务的实现。

本机两个真实已安装程序均已完成“配置 → 授权／审批 → 会话委托 → 外部终态 → 共享会话返回”测试，模型服务为本机确定性模拟服务。真实远端连接、写文件任务和其他操作系统尚未验收，详细结果见 任务执行验收（本地记录，不随源码分发）。前一阶段记录见 配置验收（本地记录，不随源码分发）。
