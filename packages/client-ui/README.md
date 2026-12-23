# KeeCo Client UI

浏览器插件公开契约与 React 绑定。依赖 React 19；宿主与插件必须共享 React 和 `@keeco/client-ui` 实例。这个包不包含宿主页面、业务存储或授权状态。

原生插件导出 `uiApiVersion = CLIENT_UI_API_VERSION`、`inject = ['slots']` 和 `apply(ctx: { slots: Slots })`。调用 `ctx.slots.register(options, async () => Component)` 注册视图。可运行的最小源码见 [project-panel.ts](examples/project-panel.ts)。构建时将 `react`、`react/jsx-runtime`（若使用 JSX）和 `@keeco/client-ui` 标记为 external，并在批准的客户端声明中列出使用的 external。

当前公开宿主位置：

| 名称               | 类型  | 输入                                                                                          |
| ------------------ | ----- | --------------------------------------------------------------------------------------------- |
| `home.panel`       | list  | 首页的 `scopeKey` 和可见状态 `active`；插件用 `presentation.title` 命名面板，收藏后出现在首页 |
| `project.panel`    | list  | `project.id`、`active`、可选浏览回调                                                          |
| `files.section`    | keyed | 文件面板的 `scopeKey`，内置插件使用 `route.filePanel` 声明的菜单键注册，启用后显示入口        |
| `resource.viewer`  | keyed | 会话资源 ID、固定版本、描述、只读读取能力与通用预览 fallback；宿主以文件类型作为 key          |
| `composer.actions` | list  | 当前输入位置的 `scopeKey`、草稿值、更新回调、禁用状态及可执行操作；插件不可提交或授权会话     |
| `plugin.settings`  | keyed | 设置位置的 `scopeKey` 和用途；只挂载已激活插件的设置视图                                      |
| `plugin.model`     | keyed | 模型能力、当前值与更新回调、可选目录和禁用原因；模型调用仍由既有网关授权                      |

首页面板在能力中的插件被收藏后出现在首页。插件提供稳定的 `id` 和展示标题，宿主按收藏顺序绘制卡片外框和标题，插件负责正文。取消收藏、停用或卸载会从首页移除面板；再次收藏并激活后恢复。标题可使用函数返回当前界面语言的文案，面板在 `active` 为 `false` 时应暂停轮询。

```ts
ctx.slots.register(
  { name: 'home.panel', id: 'example.tasks', presentation: { title: '团队任务' } },
  async () => (await import('./TeamTasks')).TeamTasks
);
```

语音与录制使用既有 `keeco.meeting` 安装身份统一装配，不改变会议、附件或语音服务的持久化标识。插件声明 `recording.controls`、`recording.transcript`、`recording.workspace` 三个 keyed 插槽，通过 `meeting` key 渲染会话控制条、转写和记录标签页。录音租约由常驻运行时持有，关闭面板不结束录音；停用插件仍等待录音保存与释放。

模型插槽使用 `speech-transcription` key。供应商、凭据、能力标签及授权由模型服务管理，插件仅检索 `realtime-transcription` 能力并选择默认模型。默认选择沿用账号的语音模型偏好，会话与标签页均跟随插件选择，旧会话单独保存的模型不再覆盖它；会议可以提供受控选择和目录；缺失模型保留为不可用项，不静默替换。模型配置只在用户打开插件设置时挂载。录音必须携带所选模型，不回退到旧个人服务或浏览器识别。模型在一次录音内保持稳定，下一次录音再读取新选择。输入草稿改变、发送、隐藏或插件卸载后，旧语音回调不能覆盖新草稿。

`priority` 数值较小的候选优先，`order` 决定显示顺序，同序按胜出候选的注册顺序。两个安装占据同一位置时，宿主必须选定 `installationId`，否则显示配置冲突。内置绑定使用 `bundledPluginKey` 选择，不生成或冒用安装实体 ID。同安装、同位置、同优先级拒绝重复注册。

`ctx.slots.inject(name, effect)` 等待声明，声明撤销时释放 effect，重新声明时再运行。返回值及注册都由调用方的 Cordis Fiber 释放。新注册在插件激活成功后一起发布；任一注册冲突会撤销该次注册集合。插件 apply 内自行产生的网络、DOM 或其他副作用仍必须通过自己的 effect 清理。

组件可调用 `useSlotSignal()`。宿主在视图卸载、资源/项目身份变化或插件卸载时取消该信号；异步读取应使用该信号并忽略取消后的结果。资源权限仍由宿主接口校验。

内置会话扩展通过 `session.extensions` 发现自身的会话绑定。发现失败不能向宿主输入区提交通用错误条；插件应在确认当前会话有自己的业务记录后才贡献对应界面。内部 `useSessionContribution(owner, contribution)` 同时核对宿主的 `scopeKey`、`sessionId` 和活动插槽信号，切换会话或撤销插件后旧回调失效。输入区控件、时间线卡片、工作区和覆盖层在投影到宿主后仍保留各自的错误边界；受管回调失败只撤下该扩展的贡献，包括其导航阻塞状态，保留宿主草稿和其他扩展。插件自行处理的业务错误仍在其所属视图中提供重试。可选会话扩展的加载失败或候选绑定冲突不会替换主会话界面。

上述机制隔离受管 React 视图和回调的故障，不是任意 JavaScript 的安全沙箱，也不授予数据访问、会话提交或发布权限。

运行 `npm run build -w @keeco/client-ui` 生成 JavaScript 和声明。分发同时包含浏览器源码与 dist；不要求私有 workspace 路径。`clientUIPackage.test.tsx` 将发布文件与公开 peer 复制到独立临时目录，验证类型、构建、真实 factory 协议、交互与释放。

这不是完整 DSH SDK。旧 `keeco-dsh-client/1` 装饰契约保持原有行为；DSH Session hooks、完整 props、Factory、chain/hoc 和完整应用外壳尚未开放。原生组件错误目前按渲染位置隔离和重试，不宣称具有 DSH 的全局候选退役行为。
