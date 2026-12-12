# KeeCo 共享组件

应用与管理台通过以下入口组合界面。控件实现、状态样式与适配规则都属于此目录；认证与请求基础使用 `@keeco/shared`，领域查询与业务操作由所属插件或宿主提供。

| 入口                         | 职责                                                                                                                                                      |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@keeco/components/basic`    | Ant Design 基础组件统一出口；Button、IconButton、CopyButton、SaveButton、SearchInput、TextArea、ConfirmActionButton；表单、状态、标签、头像和目录筛选     |
| `@keeco/components/advanced` | AgentInputComposer、AgentComposer、DesktopDock、ApplicationWindow、ApplicationTitlebar、WindowControls、WindowToolbar、表格、资源文档、设置及其他组合界面 |
| `@keeco/components/mobile`   | 移动端顶栏 MobileTopBar、底部操作区 MobileActionBar、底部面板 BottomSheet 与外壳插槽；窗口布局、安全区域与触摸适配样式                                    |

移动形态只有 `(max-width: 767px), (max-height: 500px) and (pointer: coarse)` 一个条件：窄屏，以及横屏手机这类触屏矮视口。脚本通过 `useMobileForm()` 读取（查询串为 `MOBILE_FORM_QUERY`），样式表使用同一条媒体查询。`basic` 的 `Dropdown`、`ListToolbar` 的筛选入口和 `Modal` 在该条件下自动改用底部面板或整页，页面不需要分支。

```tsx
import {
  ComponentsProvider,
  Input,
  SearchInput,
  SaveButton,
  ConfirmActionButton
} from '@keeco/components/basic';
import { AgentInputComposer, DesktopDock, ApplicationWindow } from '@keeco/components/advanced';
import '@keeco/components/mobile';
```

按钮按视图中的角色选择层级（见 `docs/plans/2026-10-30-design-tokens-and-page-skeletons.md` 第 2.10 节）。普通 `Button` 默认无边框文字样式，用于轻量操作；`type="primary"` 为实心主按钮，每个视图区域最多一个；`color="primary"` 为主题色文字；`variant="outlined"` 为次要命令；显式 `variant` 优先。共享弹窗的确认按钮默认实心（危险操作为实心危险色），取消为文字。`SaveButton` 默认主题色文字，作为表单唯一提交时传 `variant="solid"`。图标按钮必须提供可访问名称。删除、危险操作及退出登录使用 `ConfirmActionButton`，只有确认成功才执行回调，异步失败保留弹窗且允许重试。

`createComponentThemeStyle(palette, mode)` 提供窗口、Dock 和基础控件共用的 CSS 主题变量；通过共享的 `applyThemeToDocument` 应用并在卸载时恢复，业务页无需重写内部样式。

`ComponentsProvider` 集中基础默认值，仍支持现有 ConfigProvider 的全部主题 token。应用不得通过 `.ant-*`、搜索框或 Composer 内部选择器覆盖状态。需要的新外观在组件库内增加属性、插槽、token 或明确的场景样式，不在业务页复制组件实现。

Dock 的 `items` 提供标识、名称、图标、状态与激活回调；窗口提供标题栏、尺寸、可见性和内容插槽。路由、授权、保存数据、窗口生命周期由宿主管理，组件不导入应用页面。Agent 输入通过既有属性回调保持任务提交与附件等功能。

`advanced/styles/compatibility` 集中保留既有控件外观兼容样式，不再镜像 `app/admin` 目录。
只含布局规则的旧样式已归回使用方，并保持原有导入顺序；兼容规则仍受控件边界和设计 token 检查，
不允许借迁移增加违规额度。新增页面布局归页面或插件，新增控件外观归具体控件。
`advanced/resourceDocument/prismRuntime` 是共用代码高亮基础；Office 文档模型和编辑逻辑由 Office 插件拥有。
公共组件不能导入 `app`、`admin`、`features` 或插件浏览器实现，业务视图应由宿主传入。

`Card` 使用 `bodySpacing="standard" | "compact" | "none"` 选择正文密度；宿主不再传 `styles.body.padding`。`ChoiceInput presentation="card"` 为单选和多选提供统一卡片选项、选中、禁用及键盘焦点状态。

`FieldActions` 使用 `field` / `actions` 组合输入框与附属操作。空间不足时整组换行，按钮保留点击面积；验证码发送、镜像探测、链接生成与复制使用此组件，不再在页面内覆盖紧凑组宽度。

验证：`components-boundaries.test.mjs` 防止旧命名、反向依赖、应用直接引入 Ant Design 和页面覆盖组件内部选择器；组件交互测试与桌面窗口测试验证行为。验收入口见 `scripts/acceptance/ui-controls-browser.mjs`。

弹窗与抽屉统一使用 `basic` 的 `Modal`、`Drawer`；组合表单使用 `advanced` 的 `ModalForm`、`DrawerForm`。只传 `overlaySize="compact" | "standard" | "wide" | "full"`；导航抽屉可用 `navigation`。尺寸上限、移动端留白、动态视口高度与内部滚动由基础组件管理，页面不再传 `width` / `size`、编写断点计算或覆盖 `style` / `styles`。编辑画布使用 `bodyLayout="canvas"`，隐藏标题区域使用 `headerHidden`。`App.useApp().modal`、`Modal.useModal` 和静态确认方法遵循同样规则，保留原有确认与异步回调。

`overlay-boundaries.test.mjs` 阻止页面重新指定弹窗尺寸、通过 Pro 表单嵌套属性绕过限制，或直接引入原生 Ant 弹窗。共享尺寸样式位于 `basic/Overlays.css`，移动适配随控件加载。

运行 `node scripts/audit/ui-surfaces.cjs .local/control-audit/surfaces.json --markdown .local/control-audit/surfaces.md` 可从当前源码生成应用、菜单、路由和浮层清单。逐页验收需使用实际应用入口。

`UnitInputNumber` 使用现代数字输入后缀显示单位，不拼接第二个禁用输入框。业务数值、校验与提交保留在宿主；沙箱资源配置也直接消费这一基础控件。

`EditorTabStrip` 提供标签项、标签列表、操作与菜单；宿主传入选中、关闭、键盘和重开策略，不覆盖按钮外观。`EditorActionBar` / `EditorActionGroup` 在编辑器上方独立占位并横向滚动，避免操作栏盖住版本面板或正文里的按钮。表单与弹窗旧的 `destroyOnClose` 在共享层映射到 `destroyOnHidden`。

页面仅使用共享控件的公开根类（如 `keeco-input`、`keeco-select`、`keeco-tabs`、
`keeco-app`）安排宽度、网格及滚动关系；这些类不是外观覆盖入口。颜色、边框、
字号、控件内边距和交互状态由 basic 管理，外观守卫同时检查公开类。
画布对象命中区使用 `CanvasSelectionTarget`，远程输入缓冲使用 `KeyboardCapture`；
两者只封装原生输入，选择、授权和发送仍由调用方负责。
