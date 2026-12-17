# Qoder / Roo Code 接入教程

Qoder 原生 Agent 能力可能绑定官方服务。要接入 {{PRODUCT_NAME}}，推荐在 Qoder 里安装 Roo Code 插件，然后把 Roo Code 的 Provider 设置为 OpenAI Compatible。

这条路径的关键点是：Qoder 负责打开项目和运行扩展，Roo Code 负责连接平台模型。

## 适合的使用场景

Qoder + Roo Code 适合在 IDE 中做多步骤代码任务，例如分析项目、修改文件、运行命令和浏览结果。由于 Roo Code 可以执行终端命令，首次接入建议关闭自动批准。

## 创建平台 Key

在 [**个人中心 → API Keys**](/profile/api-keys)创建 API Key 并选择模型。建议命名为：

```text
Qoder Roo Code - 本机
```

在「接入信息」中复制 `provider/model` 格式的模型调用标识，填入 Model ID。

```text
Base URL: {{PLATFORM_ORIGIN}}/api/llm/v1
API Key: <your-api-key>
Model ID: <authorized-model-id>
```

## 安装 Qoder 和 Roo Code

先安装 Qoder 并打开目标项目，然后进入扩展市场安装 Roo Code。

常见入口：

```text
Extensions → 搜索 Roo Code → Install
```

安装后打开 Roo Code 面板，进入设置或 Provider 配置。

## 新建 Provider Profile

在 Roo Code 中新建一个 Profile，例如命名为：

```text
{{PRODUCT_NAME}}
```

填写：

```text
API Provider: OpenAI Compatible
Base URL: {{PLATFORM_ORIGIN}}/api/llm/v1
API Key: <your-api-key>
Model ID: <authorized-model-id>
```

保存后，在 Roo Code 输入框或模型选择区域切换到这个 Profile。

## 关闭自动批准

第一次使用建议关闭：

```text
Auto-approve commands: off
Auto-approve file edits: off
```

先让 Roo Code 给出计划，再手动批准文件修改和命令执行。等你确认模型、权限、仓库规则都稳定后，再按项目风险调整自动批准策略。

## 验证

先输入：

```text
总结当前项目结构，并列出可能的测试命令。不要修改文件。
```

然后让它做一个很小的修改：

```text
只修复一个明显的拼写错误。修改前先列出文件和原因。
```

回到 Coding Agent 页面，确认 Key 的最后使用时间更新。

## 常见问题

### 找不到 Provider 入口

确认你打开的是 Roo Code 插件设置，而不是 Qoder 原生 Agent 设置。第三方模型接入通常在 Roo Code 的 API Provider 配置里。

### 模型调用失败

Base URL 只填到：

```text
{{PLATFORM_ORIGIN}}/api/llm/v1
```

不要追加 `/chat/completions`。请核对 Model ID 与该密钥的模型调用标识是否一致。

### 命令执行被拦截

这是 Qoder 或 Roo Code 的本地权限策略，不是平台 Key 的问题。在插件设置里检查终端权限、文件编辑权限和自动批准规则。

## 使用建议

为 Qoder / Roo Code 单独创建 Key。Roo Code 任务通常会包含文件读取、工具调用和命令执行，独立 Key 更方便定位请求来源和撤销权限。
