# Cursor 接入教程

Cursor 是图形化 IDE，它的接入方式和终端 CLI 不一样。你主要会在 Settings 里添加模型、填写平台 Key，并在 Chat、Composer 或 Agent 面板里切换到这个模型。

如果你的 Cursor 版本或套餐不允许第三方 API 接入，可以改用 Cline、Roo Code 或其他支持 OpenAI Compatible Provider 的工具。

## 先准备三个值

打开 [**个人中心 → API Keys**](/profile/api-keys)，创建 API Key 并选择模型。然后准备：

```text
Base URL: {{PLATFORM_ORIGIN}}/api/gateway/v1
API Key: <your-api-key>
Model ID: <authorized-model-id>
```

Model ID 必须从平台模型目录复制。Cursor 里展示的模型名称可以自己命名，但真正发送给平台的模型 ID 要准确。

## 安装并打开模型设置

安装 Cursor 后打开目标项目。进入：

```text
Cursor → Settings → Models
```

在 Models 设置里添加一个自定义模型。不同 Cursor 版本的入口名称可能略有不同，但核心字段一般是：

- Add Model
- OpenAI API Key
- Override OpenAI Base URL
- Verify

## 添加平台模型

按下面填写：

```text
Add Model: <authorized-model-id>
OpenAI API Key: <your-api-key>
Override OpenAI Base URL: {{PLATFORM_ORIGIN}}/api/gateway/v1
```

保存后点击 Verify。如果 Verify 失败，先检查 Base URL 是否只填到 `/api/gateway/v1`，不要追加 `/chat/completions`。

## 在 Chat、Composer、Agent 中选择模型

Cursor 可能在不同面板里分别保存模型选择。添加模型后，分别检查：

- Chat 面板当前模型
- Composer 当前模型
- Agent 模式当前模型
- 自动补全是否仍使用外部模型

如果你希望所有 Coding 请求都走平台，就把这些面板都切到刚添加的平台模型。

## 第一次验证

先让 Cursor 做只读任务：

```text
请解释当前文件的主要逻辑，不要修改任何文件。
```

然后做一个非常小的修改：

```text
只把这个函数里的一个变量名改得更清晰。修改前先告诉我会改哪些文件。
```

回到 Coding Agent 配置页，检查 Key 的最后使用时间。如果管理员需要排查，可以在请求追踪里按用户名、邮箱或 Key 名称搜索。

## 常见问题

### Verify 失败

确认 Base URL 只填平台根路径：

```text
{{PLATFORM_ORIGIN}}/api/gateway/v1
```

不要填：

```text
{{PLATFORM_ORIGIN}}/api/gateway/v1/chat/completions
```

### 仍然调用外部模型

检查当前 Chat / Composer / Agent 面板右上角的模型选择。只在 Settings 里添加模型还不够，当前会话也要切换过去。

### 补全请求太多

Cursor 的补全请求可能比较频繁。如果费用或额度敏感，建议用低延迟、低成本模型做默认补全，把更强模型留给 Agent 或复杂分析。

### 版本不支持第三方 API

这不是平台 Key 的问题。可以使用企业允许的 Cursor 助手、Cline、Roo Code 或其他 OpenAI-compatible 工具。

## 使用建议

给 Cursor 单独创建一个 Key，Key 名称包含设备名，例如 `Cursor - MacBook`。录屏、截图或远程协助时注意隐藏完整 API Key。
