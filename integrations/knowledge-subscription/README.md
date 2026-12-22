# 知识订阅：宿主能力与 MCP 集成

复用团队的科技爬虫与 VideoAgent 内核。应用不配置模型 API Key，不自行选择模型提供方。`knowledge.brief` 抓取、分析并交付图文简报；同一对话中说“把这份简报做成视频”，`knowledge.video` 复用简报配图生成带配音、字幕的视频，并由宿主交付播放器。

在桌面端打开「能力 → 插件 → 知识订阅」，点击「启用知识订阅」。在同一页新建方案，选择新闻来源，填写关注点并保存，也可删除不再需要的方案。点击「在会话中使用」会打开已选中该方案的会话草稿，发送后开始采集。

点击「配置来源」管理自定义来源：粘贴公开 HTTPS 栏目、RSS 或 Atom 地址后预览同站文章，确认来源名称即可与内置来源一起使用，每个方案最多选择 12 个来源；已添加的来源可重命名或删除，改动会同步所有引用它的方案（删除来源会把该来源从方案中移除，方案失去全部来源时连同方案一起删除）。要修改来源网址，先删除再预览新网址重新添加。添加或修改自定义来源无需重启。

插件页「本机运行配置」区域可直接配置 FFmpeg/FFprobe 绝对路径和额外放行的图片 CDN 域名，保存即生效、无需重启，也可在会话中让助手调用 `knowledge.config.get` / `knowledge.config.save` 修改。

也可以点击「在会话中配置」，直接告诉 KeeCo “把量子位和机器之心保存为 AI 观察，关注模型发布”。会话用同一个方案目录查询来源和版本，保存后可在插件页继续编辑。定时运行由用户在方案的「设置定时任务」中指定时间。

桌面版随包交付固定提交的 MIT 采集器、Pyodide 解释器和 Python 依赖。量子位、机器之心和 InfoQ 中文站的 AI 新闻目录来自采集器自带的来源文件。启用和保存方案只处理本地数据。生成简报时，经宿主授权端口访问来源域名、调用会话模型并交付附件。

- [插件包](../../packages/plugins/src/modules/knowledge-subscription/plugin.package.json)及[上游锁](../../packages/plugins/src/modules/knowledge-subscription/upstream.lock.json)
- [采集器及许可证](../../packages/plugins/src/modules/knowledge-subscription/python/tech_news/LICENSE)
- [桌面执行入口](../../packages/plugins/src/modules/knowledge-subscription/engine/portable-worker.mjs)和[宿主适配器](../../packages/plugins/src/modules/knowledge-subscription/engine/host-adapter.mjs)
- Python 依赖按上游发布的 wheel 原样分发，各包包含许可证；文件校验值见[归档清单](../../scripts/public-archive-checksums.json)。

## 宿主提供什么

宿主通过已有 `ApplicationEngineBridge` 发放一次性 Unix socket 调用凭证。MCP 服务拿不到模型凭据、浏览器 cookies 或通用文件权限。真实参数、身份、安装引用和模型绑定来自原始 Run/Call，不能由工具参数替换。

每次模型、网络和附件操作重新检查原应用调用，并重新进入其数据库提交保护。模型复用本机受治理网关或已连接的模型服务，保留父任务预算、独立推理审计身份和撤权检查。上游 `max_tokens` 作为已验证提示接受，实际输出上限使用宿主配置；不拿它虚构输入 token 预算。

网络复用 `SafeWebTransport`、宿主代理及 DNS 配置。操作员配置精确域名范围；只支持公开 HTTPS，不把 cookies 或任意请求头交给爬虫。跳转仍由上游逐跳复核。桌面内置来源的图片 CDN 已列入允许范围，自定义来源的图片 CDN 需包含在其域名配置中；403 或图片缺失会保留警告。

附件经当前用户的文件应用策略与现有 Artifact 存储发布，使用宿主 UUID v7，通过鉴权附件地址访问。宿主只允许交付本次调用已发布的 Markdown 或 MP4，沿用共享 Session 事件与结果展示，保留正文、图片、播放器和下载链接。外层模型的收尾总结不会覆盖应用结果。

Python 运行的是经操作员批准、提交固定的可信代码。独立环境、私有工作目录及禁止 Python socket 是减小误调用的措施，**不宣称构成任意恶意代码的操作系统沙箱**。

## 可选的原生 Python 环境

Node.js 24、npm 11；在 KeeCo checkout 执行 `npm ci`、`npm run build:server`。创建独立 Python 3.12 环境，将上游 checkout 固定到 `upstream.lock.json` 中的提交；从该 checkout 安装依赖，不能用同名未知包替代。

```sh
python3.12 -m venv /absolute/path/knowledge-venv
/absolute/path/knowledge-venv/bin/python -m pip install /absolute/path/tech-news-crawler
```

调用 `engine/registration.mjs` 的 `knowledgeRegistration` 生成操作员配置。参数为绝对 `python`、`crawlerRoot`，可选 `sourcesPath`、`defaultSources`，以及显式 `networkHosts` 数组。输出可作为本机 `knowledgeSubscription` 覆盖配置，包含采集器路径、适配器摘要和允许的来源域名。应用默认最近 5 天；内置来源按来源轮询，固定最多 5 次正文抓取；含自定义来源时正文预算为 5 与所选来源数的较大值，最多 12 次。同域名文章地址允许仅末尾 `/` 不同的规范跳转，跨域跳转仍需单独授权。采集和合法配图探测完成后只调用 1 次模型生成带来源 ID 的摘要；模型格式无效时交付确定性摘录。整体执行上限 4 分钟；MCP 外层预留 5 分钟用于交付或失败收尾。单次模型请求上限 60 秒，失败不自动重新抓取。配置应写入忽略的本机配置目录，凭据仅保存在本机。

保留虚拟环境的 Python 入口路径，不将其符号链接展开为系统解释器。源码、适配器或自定义订阅文件有变化时需重新生成摘要。默认保留上游订阅；[TechCrunch AI 示例](examples/sources-techcrunch.json)展示原 `load_sources` 支持的可选订阅格式，并不修改上游默认源。

## 视频运行环境

向 `knowledgeRegistration` 传入可选 `video: { ffmpeg, ffprobe }` 和 `speech: { provider, model?, voice? }`。视频渲染由宿主的 `video.render` 能力完成（Node 直接调用 FFmpeg），不再依赖 Python 渲染器或 VideoAgent 源码 checkout；FFmpeg 需要 libx264、libmp3lame、libass、libfreetype（标题卡用 `drawtext` 绘制）。ffmpeg 与 ffprobe 的绝对路径只在插件页「本机运行配置」区域或会话中（`knowledge.config.save`）配置并持久化到本机数据库，保存即生效、无需重启；`config.yaml` 中的同名键不再被读取，清空保存即为关闭视频，不会回退到配置文件。

画幅在同一处设置：全局默认横版 16:9，可改为竖版 9:16；订阅方案里可以跟随全局，也可以单独指定。竖版字幕抬高到画面上方，避开抖音、视频号叠加在底部的控件。

配音支持两种后端：`gateway-tts` 从个人模型目录解析任意 `openai.audio.speech` 路由（DashScope 兼容模式 qwen3-tts、OpenRouter 等），凭据保留在宿主可信边界内，请求只携带模型、文本、音色和 `response_format`；`macos-speech` 保留 macOS 系统语音。口播使用当前任务绑定的宿主模型，字幕时间码按每句实际音频长度生成，并对无空格中文确定性换行以避免超出画面。语音模型与音色可在插件页「视频配音」区域或会话中直接配置；音色按「供应商+模型」记忆，未配置 FFmpeg 时配音工具不可用。

视频工具对模型暴露的参数为空对象。宿主从当前对话选择最近一份完整的知识订阅简报，授权读取简报与证据列出的配图；不接收模型提供的任意附件 ID、文件路径或画幅，画幅由宿主按本次会话绑定的订阅方案和全局设置决定后交给渲染器。临时目录随调用结束清理，取消会终止渲染进程组。视频上限 64 MB、语音上限 4 分钟、调用上限 10 分钟。

## 验证

协议与适配测试不冒充真实模型验收：

```sh
PYTHONDONTWRITEBYTECODE=1 \
PYTHONPATH=packages/plugins/src/modules/knowledge-subscription/python:/absolute/path/tech-news-crawler \
/absolute/path/knowledge-venv/bin/python -m unittest discover \
  -s integrations/knowledge-subscription/tests -v

npx vitest run tests/application-engine-host.test.ts \
  tests/application-host-capabilities.test.ts tests/application-engine-bridge.test.ts \
  tests/application-mcp.test.ts tests/application-mcp.local.test.ts \
  tests/local-connected-models.test.ts tests/model-governance-request-id.test.ts
```

真实验收脚本只读已配置桌面宿主的模型连接，在独立 SQLite、附件、cookie 与冻结代码副本中，走正式安装、MCP 发现、Session 提交、真实模型和真实公网抓取，再检查最终回复与附件可读性。桌面宿主凭据服务需在线。网页抓取默认通过隔离的 Electron 宿主查询系统代理。可用 `--proxy` 指定代理。两种方式均保留 SSRF 校验。

用户输入默认仅为“帮我看看最近的 AI 新闻，做一份图文简报。”，不提供工具名、调用顺序、JSON 参数或结果格式指令。可选 `--source` 只追加自然语言的来源偏好。模型必须自行使用已选择的应用；仅有工具调用成功不算通过，还须验证宿主交付结果持续显示、正文包含配图和简报链接、鉴权附件可下载。该单次验证不能替代持续可用性的验收。

```sh
node --import tsx scripts/acceptance/knowledge-subscription-real.mjs \
  --connected-data-root /absolute/path/configured-desktop-host \
  --python /absolute/path/knowledge-venv/bin/python \
  --crawler /absolute/path/tech-news-crawler \
  --sources-config integrations/knowledge-subscription/examples/sources-techcrunch.json \
  --evidence .local/knowledge-subscription/real
```

可选参数 `--ffmpeg /absolute/path/ffmpeg --ffprobe /absolute/path/ffprobe` 启用同一对话的视频验收：脚本只发送“把这份简报做成视频”，检查宿主结果事件、鉴权成片下载、H.264/AAC 与真实时长。

报告和样本仅写入 `.local`，验收结束后销毁隔离宿主。完整提交检查仍按 `CONTRIBUTING.md` 在隔离 checkout 和专用测试数据库中运行 `npm run check`。

## 保留边界

视频使用已有 `prepared_media` 适配方案，不能退回 Demo 自带凭据。当前实现支持来源配图新闻短片；云端文生视频、周期订阅、重启恢复以及 Web/PostgreSQL 多用户视频部署尚未验收。来源可访问性和事实准确率需要持续评估；保留来源引用不等于所有生成陈述已经逐条验证。
