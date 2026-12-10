# Klein 2

Klein 把已授权网站的源码和业务任务编译为可安装的 KeeCo 插件。插件在用户选定的网站标签里执行任务图。缺少业务字段时，用户可在原表单补齐或保存，交还后继续。编译、页面适配和执行使用同一份 [Klein 上游](https://github.com/TongmingLAIC/Klein)。

## 在会话中制作和使用

在已选择网站项目的桌面会话中选中 Klein，说明业务目标。比如「创建一条记录，缺少标题时让我在网页填写，保存后核对记录」。Klein 使用上游 `web-app-workflow` 技能，并提供 KeeCo 的工具映射和可直接校验的草稿文档。 [工作流技能](../../packages/plugins/src/modules/klein/skills/web-app-workflow/SKILL.md)

1. `klein.inspect` 提取源码接口，用 `query` 按方法和路径定位，没能解析的请求点也按它保留的路径原文参与匹配。每个工具带 `runtime.entry`（运行时契约下的条目）和 `runtime.blocking`（运行时执行不了的部分）。编译器没能变成工具的请求点列在 `interfaces` 里：请求行是普通的模板或字符串时带 `draft` 草稿条目，并由运行时自己的校验器判定是否可用；其余带调用原文和位置。`dependencies` 说明请求之间的数据流。站点依赖命名路由或 SDK 请求描述时，用 `compiler` 传入路由表等选项。
2. 把业务步骤和选定的接口交给 `klein.draft`。Klein 生成 `workflow`、`catalog`、`evidence` 和待补证据清单。清单标出请求封装与源码缺口，并附上分析器定位到的行号。按这些位置定点补读。
3. `klein.validate` 不调用模型，返回目录条目、任务图、绑定、证据各阶段的错误和每个节点缺少的证据。修正到 `status` 为 `valid` 或 `awaiting_proposal`。
4. 在已登录的目标标签用 `klein.observe` 读取页面结构，可同时采集指定同源 GET 接口的响应形状。没有表单字段的动作（如删除）用 `containers` 记录承载触发按钮的对话框；读回声明了分页扫描时，传入能定位到一条现有记录的参数。把返回的页面和响应形状条目追加进 `evidence/evidence.json`。
5. `klein.compile` 接受内联文档或工作目录。已有绑定提案时按上游证据规则重放校验，否则通过 KeeCo 当前会话的模型网关生成绑定。成功返回 `compiledPluginId`、`artifactDigest`、节点列表、插件目录和 `proposal`。保存 `proposal` 可直接重放。构建报告将现场验收标记为待执行。
6. 安装前用 `klein.rehearse` 带回执和一组输入在网站标签上演练：读取真实执行，首个写入步骤的页面被打开并填好，写入请求不会发出。失败时返回出错的步骤与错误，修正后重新编译、再演练。
7. 请求安装后，`klein.install` 使用同一回执。若需绑定当前网站，传 `bindCurrentWebsite=true`，多个标签时指定 `resourceId`。在新会话选中已安装的业务插件，调用 `run_workflow`，传 `action=start` 和结构化输入。
8. 出现 `waiting_user` 后，在原标签接管、填写并按需保存，再交还。执行期间也可主动接管，任务图会在下一次安全提交前让出控制权。交还后插件用 `action=resume` 核对保存结果并处理剩余节点。任务中断且写入状态待核实时，先核对网站记录。

## 项目输入与分发

工作目录包含 `workflow.json`、`catalog.json`、`evidence/evidence.json` 和可选的 `evidence/proposal.json`，用项目相对路径 `workflowDirectory` 指向它。也可以在会话工具参数中直接传入对应文档。上游仓库的工作流目录使用同一布局。 [锁定提交](https://github.com/TongmingLAIC/Klein/tree/27b081d367f0d4629f3996dc436953ad644c7141/examples)

首次制作会克隆上游仓库，需要 Git、Node.js 24 和 npm 11。源码提取还需要 Python 3.11 或更高版本。Klein 按提交缓存工具链，校验工作区和编译、运行文件的摘要。分发时复制完整的插件目录，接收端用自己的账号安装、绑定网站并登录。[工具链锁](../../packages/plugins/src/modules/klein/compiler/upstream.lock.json)

## 验证

在 KeeCo 的开发目录运行以下用例。将环境变量指向锁定提交的干净上游检出。测试使用临时 SQLite、Cookie、本地网站和 Chromium，覆盖提取、校验、取证、编译、安装、人工保存、交还和读回。两个文件都不需要模型，适配环节使用保存的提案。

```sh
KLEIN_WORKFLOW_ROOT=/path/to/Klein npm exec -- vitest run tests/klein-workflow.test.ts tests/klein-installation.test.ts
```

CI 设置可读取上游仓库的 `KLEIN_UPSTREAM_TOKEN` 后，由 `scripts/ci/klein-toolchain.mjs` 准备同一份检出并运行这两个文件。未设置时它们保持跳过。

用其他上游提交编译的插件和候选回执不再通过校验，需要按任务重新编译。安装身份、历史回执及用户数据按原宿主的持久化规则保留。[产物格式](../../docs/integration/klein-artifacts.md)
