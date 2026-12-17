# Cline 接入教程

Cline 是 VS Code 里的智能编程代理。它能读取文件、编辑文件、执行命令，还能做浏览器任务。接入平台时，推荐选择 OpenAI Compatible Provider。

## 准备平台 Key

在 [**个人中心 → API Keys**](/profile/api-keys)创建 API Key 并选择模型。

从「接入信息」复制密钥和 `provider/model` 格式的模型调用标识。

```text
Base URL: {{PLATFORM_ORIGIN}}/api/llm/v1
API Key: <your-api-key>
Model ID: <authorized-model-id>
```

Cline 的权限很强，建议 Key 名称包含机器和工作区，例如：

```text
Cline - MacBook - 前端仓库
```

## 安装 Cline

打开 VS Code，进入扩展市场：

```text
Extensions → 搜索 Cline → Install
```

安装后打开左侧 Cline 面板，点击设置。

## 配置 API Provider

在 Cline 设置里填写：

```text
API Provider: OpenAI Compatible
Base URL: {{PLATFORM_ORIGIN}}/api/llm/v1
API Key: <your-api-key>
Model ID: <authorized-model-id>
Supports streaming: true
```

如果 Cline 提供多个模式或 profile，可以新建一个名为 `{{PRODUCT_NAME}}` 的 profile，避免和个人外部模型混在一起。

## 调整权限

首次接入建议：

```text
Auto-approve file edits: off
Auto-approve terminal commands: off
Browser actions: 按项目需要开启
```

等你确认模型响应、仓库规则和命令执行都稳定后，再按仓库风险调整自动批准。

## 验证

先让 Cline 做只读任务：

```text
阅读当前文件并解释它的职责。不要修改文件，也不要执行命令。
```

然后做一个小范围任务：

```text
只修改一个明显的文案问题。修改前列出文件和计划，等待我确认。
```

如果 Cline 正常返回，并且平台 Key 的最后使用时间更新，就说明接入成功。

## 常见问题

### 扩展验证失败

Base URL 不带 `/chat/completions`。Cline 会自己拼接接口路径。

正确：

```text
{{PLATFORM_ORIGIN}}/api/llm/v1
```

错误：

```text
{{PLATFORM_ORIGIN}}/api/llm/v1/chat/completions
```

### 请求一直重试

可能是上下文太长、模型不支持工具调用，或当前任务触发了插件端限制。先切换更大上下文模型，或关闭部分工具能力验证。

### 工具执行被拒绝

这是 Cline 本地权限设置，不是 MaaS Key 的问题。去扩展设置里检查命令执行、文件编辑和浏览器权限。

## 使用建议

高风险仓库里不要开启全自动执行。让 Cline 先输出计划，再逐步确认文件修改和命令执行。每个工作区使用独立 Key，方便之后撤销。
