# 会话内容插槽

[调用与画面对照](https://www.figma.com/design/oJgZ0oxXBPGYHgCNITKQ7y/?node-id=12-1342) · [字段索引](https://www.figma.com/design/oJgZ0oxXBPGYHgCNITKQ7y/?node-id=13-1485)

在 Figma 中，将内容组件实例拖入 `Session/回复` 的 `blocks`，按阅读顺序排列。插件在已有权限范围内使用下列入口。`blocks` 只用于设计排版，不能直接提交给宿主。

| 内容                   | [参数构造](./slots.ts)                 | [示例](./examples.ts)与调用方式                                                                                                    |
| ---------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 文字、指标、折线和表格 | `surface(components)`                  | 将 `comparison` 作为 `session.surface.publish` 入参。依数组顺序展示，图表坐标用数字，表格缺失值用 `null`。                         |
| 分类图表               | `categoryChart({ title, type, rows })` | 从 `genui.catalog` 确认 `a2ui@0.9.0` 后，将 `votes` 传给 `genui.publish`。图形和明细共用 `/rows`。                                 |
| 可选明细               | `selection`                            | 将 `JSON.stringify(selection)` 放入消息的 `work-component` 代码围栏。按行 ID 选择，只有宿主提供对应操作时才能分析。                |
| 图片、视频、音频和文件 | `delivery(input)`                      | 用同次调用中 `artifacts.write` 返回的 ID 构造 `trailer(video.id, poster.id, voice.id, stillIds)`，将结果传给 `artifacts.deliver`。 |

从项目根目录打印示例参数，不会发起发布。

```sh
node --import tsx --input-type=module -e "import { comparison, votes, selection } from './docs/integration/examples/session-content/examples.ts'; console.log(JSON.stringify({ comparison, votes, selection }, null, 2))"
```

## 名片与信息卡

[24 种卡片](https://www.figma.com/design/oJgZ0oxXBPGYHgCNITKQ7y/?node-id=40-4211) · [桌面和手机](https://www.figma.com/design/oJgZ0oxXBPGYHgCNITKQ7y/?node-id=40-4622) · [平板与文档分屏](https://www.figma.com/design/oJgZ0oxXBPGYHgCNITKQ7y/?node-id=40-5735) · [窄屏](https://www.figma.com/design/oJgZ0oxXBPGYHgCNITKQ7y/?node-id=40-5036) · [影音与数据](https://www.figma.com/design/oJgZ0oxXBPGYHgCNITKQ7y/?node-id=43-7646) · [字段对照](https://www.figma.com/design/oJgZ0oxXBPGYHgCNITKQ7y/?node-id=45-3942)

用 `genui.catalog` 确认支持 `a2ui@0.9.0` 后，选取 [examples.ts](./examples.ts) 中的 `contact`、`recording` 或 `tasks` 之一作为 `genui.publish` 入参。可用[构造器](./information.ts)替换示例数据。

- `contactCard({ name, email, phone })` 默认优先显示邮箱，其次显示电话尾号。仅传当前会话全体成员可见的值，需脱敏的号码应先脱敏。详情随消息一起发布，收起不会隐藏原始数据。个人备注不会输出。
- `informationCard({ title, summary, fields })` 接收按阅读顺序排列的 `{ label, value }` 字符串数组。空字段会省略，没有详情时只渲染摘要。

Figma 中用 `Info/*` 的 `View=Card` 实例填入回复的 `blocks`，卡头可原位展开。现有 A2UI 基础组件用弹窗显示详情。插件示例只展示信息，审批、连接和修改仍通过宿主已有入口完成。

## 企业资源访问

[会话与手机](https://www.figma.com/design/oJgZ0oxXBPGYHgCNITKQ7y/KeeCo?node-id=68-3940) · [组件状态](https://www.figma.com/design/oJgZ0oxXBPGYHgCNITKQ7y/KeeCo?node-id=69-4229) · [交互原型](https://www.figma.com/proto/oJgZ0oxXBPGYHgCNITKQ7y/KeeCo?node-id=70-4757&starting-point-node-id=70%3A4757) · [管理端审批](https://www.figma.com/design/oJgZ0oxXBPGYHgCNITKQ7y/KeeCo?node-id=70-4856)

宿主根据当前会话的分类搜索结果展示操作卡。成员核对资源并填写用途后提交申请。管理员可在分类搜索时指定 `reviewRequests=true` 打开待审页面，在企业管理中确认审批。`genui.publish` 不能代替这些操作。

## 独立音频

用 `artifacts.write` 返回的音频 ID 构造 `delivery({ title: '海边实录', artifactId: audio.id })`。宿主验证附件来源和类型、确认会话权限并处理操作。波形、封面、章节、文字稿和版本关系不属于 `artifacts.deliver` 的入参。

[单卡原型](https://www.figma.com/proto/oJgZ0oxXBPGYHgCNITKQ7y/KeeCo?node-id=34-2156&starting-point-node-id=34%3A2156) · [会话样例](https://www.figma.com/design/oJgZ0oxXBPGYHgCNITKQ7y/?node-id=26-3315) · [播放状态](https://www.figma.com/design/oJgZ0oxXBPGYHgCNITKQ7y/?node-id=28-3116)

[宿主渲染示例](./audio.ts)中，`audioPresentation([track], track.artifactId)` 默认返回一张卡片。播放键只控制播放，卡面切换第四个参数 `detailsOpen`。仅在宿主已知关联时传入第三个参数 `videoVoiceover` 或 `versions`。

展开和收起共用同一播放器。详情入口使用独立按钮和 `aria-expanded`。切换版本前暂停原音轨，按各自的 `artifactId` 保留进度。

示例数据为虚构，Figma 仅演示界面状态。
