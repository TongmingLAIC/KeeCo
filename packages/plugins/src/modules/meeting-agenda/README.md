# 日程插件

受信内置 Cordis 插件 `keeco-meeting-agenda`，当前仅装配飞书会议和腾讯会议。两种来源沿用标准日程卡片和共享会议会话，不替换全局项目导航或会话系统。

## 当前流程

- 飞书：独立飞书连接器授权 → 选择日历 → 同步最近一天及未来 30 天；首次开发配置通过连接器保存到统一凭据服务，日程只消费连接和日历引用。
- 腾讯会议：macOS Apple Silicon 优先通过官方 CLI 设备码授权，授权后直接同步会议；手动日历同步保留为备用入口。其余设备暂使用日历同步。
- 文本生成日程：文本域 → 默认模型临时解析 → 编辑草稿 → 保存卡片。复用受治理的模型调用和账号授权，不创建长期聊天，不自动创建外部会议。

文本草稿不含实体 ID。保存时由后端分配 UUID v7，重复请求使用同一标记得到同一卡片。时间或链接未知时留空；模型不能生成原文中没有的入会目标。用户补充字段后仍由后端验证。解析失败和保存失败保留输入。

Google、Outlook、钉钉、企业微信及系统日历已从产品入口、HTTP 授权路径和运行装配移除。旧来源标识仅为读取历史数据保留，不删除历史卡片、关联会话或加密凭据，不继续自动同步旧来源。

## 本机日程

新建和编辑本机日程支持标题、分钟或秒精度的起止时间、时区、地点、参与人姓名、纯文本描述和提醒提前量。参与人只作为本机备注保存，不发送邀请，也不预订会议室。描述最多 20,000 字符，参与人最多 100 个姓名，每个姓名最多 200 字符。清空地点、参与人或描述后，重新打开日程会显示清空后的值。

新建表单默认提前 15 分钟提醒，也可以选择开始时提醒或关闭提醒。旧日程未设置提前量时继续使用原有的 5 分钟规则。宿主仅为未结束的定时日程发送本机提醒，保留既有的延后提醒和送达回执；重启不会重复播报已确认送达且内容未变的提醒。全天日程继续不发送定时提醒。

本机字段沿用所有者、来源和版本检查。创建和修改重试必须保留原请求标记；使用旧标记提交不同内容会报告冲突。外部日历的修改仍走原有提供方路径，当前不支持在该路径修改参与人备注、描述和本机提前提醒设置。

## 授权边界

账号来源始终是受信宿主解析的 accountId；第三方身份和连接 ID 不替代 KeeCo 账号。同步、重新授权、撤销和会议交接继续校验归属。同步失败保留最近完整数据，缺失不等于取消。

腾讯 CLI 固定为官方 npm `@tencentcloud/tmeet@1.0.19`，首次授权时校验包和二进制摘要后安装，保留许可文件。配置和加密凭据按 KeeCo 账号及后端分配的连接 ID 隔离；macOS 钥匙串保护 CLI 主密钥。KeeCo Connections 只授予会议读取操作，腾讯 OAuth 本身仍包含更广权限。官方列表附带的录制与纪要字段被丢弃，周期实例按稳定外部标识转换为卡片。断开撤销 KeeCo 连接并删除本连接加密文件，不宣称撤销腾讯服务器端的完整授权。

腾讯官方 CLI／MCP 与飞书原生 OAuth 的授权接入及实机证据记录在内部授权设计材料中，不随本仓库发布。当前只验证 macOS Apple Silicon；不宣称 Windows、Intel Mac、Linux 或在线 Web 已通过。

## 验证

- 服务及 HTTP：`tests/meeting-agenda*.test.ts`、`tests/local-meeting-agenda.test.ts`。
- 前端：`MeetingAgendaText`、`MeetingAgendaFocus`、`MeetingCaldavCalendar`、`MeetingFeishuCalendar`、`MeetingSystemCalendar`、`MeetingAgendaPlugin`。
- 隔离浏览器：`scripts/acceptance/meeting-agenda-text.mjs`。解析结果使用明确协议替身，持久化为真实隔离 API；不等于真实模型或提供方授权通过。

### Repeating KeeCo events

The local form supports daily, weekly and monthly timed events. The last date is
inclusive in the event's time zone. Monthly repetition uses the original day
and falls on the last day of a shorter month. Repeating slots keep the local
start time and elapsed duration through offset changes. A start in a daylight
saving gap moves an hour later when that time exists. A repeating occurrence
can be up to 31 days long.

Each occurrence has its own ID, references and reminder receipt. A single
edit saves only the fields changed for that occurrence. Changes from a date
can split the schedule without rewriting past occurrences. A series edit
keeps exceptions whose original slots remain, and asks for confirmation before
dropping exceptions outside the new rule. Cancelled occurrences remain in
storage for existing references and do not generate reminders.
