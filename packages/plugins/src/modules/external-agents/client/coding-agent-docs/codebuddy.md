# CodeBuddy 接入教程

CodeBuddy 的特点是通过 `models.json` 管理模型。它不像 Cursor 那样主要在图形设置页里填写，也不像 Codex 那样完全依赖终端配置。接入时最重要的是把平台模型写进正确的 `models.json`。

## 准备 Key 和模型 ID

在 [**个人中心 → API Keys**](/profile/api-keys)创建 API Key 并选择模型。建议命名为：

```text
CodeBuddy - 本机终端
```

将 `<authorized-model-id>` 替换为该密钥「接入信息」中的模型调用标识，格式为 `provider/model`。

```text
Base URL: {{PLATFORM_ORIGIN}}/api/llm/v1
Chat URL: {{PLATFORM_ORIGIN}}/api/llm/v1/chat/completions
API Key: <your-api-key>
Model ID: <authorized-model-id>
```

CodeBuddy 通常需要完整的 Chat Completions URL，因此这里要写到 `/chat/completions`。

## 安装 CodeBuddy CLI

macOS / Linux：

```bash
node -v
npm -v
npm install -g @tencent-ai/codebuddy-code
codebuddy --version
```

Windows：

```powershell
npm install -g @tencent-ai/codebuddy-code
codebuddy --version
```

## 设置环境变量

真实 Key 不要写进 `models.json`。先放到环境变量里：

```bash
export KEECO_MAAS_API_KEY="<your-api-key>"
```

PowerShell：

```powershell
$env:KEECO_MAAS_API_KEY="<your-api-key>"
```

## 配置 models.json

用户级配置适合所有项目共用：

```bash
mkdir -p ~/.codebuddy
$EDITOR ~/.codebuddy/models.json
```

示例：

```json
{
  "models": [
    {
      "id": "<authorized-model-id>",
      "name": "{{PRODUCT_NAME}} <authorized-model-id>",
      "vendor": "{{PRODUCT_NAME}}",
      "apiKey": "${KEECO_MAAS_API_KEY}",
      "url": "{{PLATFORM_ORIGIN}}/api/llm/v1/chat/completions",
      "maxInputTokens": 128000,
      "maxOutputTokens": 8192,
      "supportsToolCall": true,
      "supportsReasoning": false,
      "supportsImages": false
    }
  ],
  "availableModels": ["<authorized-model-id>"]
}
```

如果你需要项目级配置，可以放到：

```text
<repo>/.codebuddy/models.json
```

项目级文件只放模型 ID、URL 和能力声明，不放真实 Key。

## 启动并选择模型

```bash
cd <your-repo>
codebuddy
```

进入后执行：

```text
/model
```

确认列表里出现你刚添加的平台模型，然后选择它。

## 验证

先输入只读任务：

```text
总结当前项目结构，不要修改文件。
```

再执行一个小范围任务。完成后回到 Coding Agent 页面，确认 Key 的最后使用时间更新。

## 常见问题

### 模型没有出现在列表里

检查 `availableModels` 是否包含同一个模型 ID。`models` 里写了模型，但 `availableModels` 没包含它时，工具可能不会展示。

### 认证失败

确认启动 CodeBuddy 的终端里能读到环境变量：

```bash
echo $KEECO_MAAS_API_KEY
```

Windows：

```powershell
echo $env:KEECO_MAAS_API_KEY
```

### URL 配置错误

CodeBuddy 一般需要完整接口地址：

```text
{{PLATFORM_ORIGIN}}/api/llm/v1/chat/completions
```

如果只填到 `/api/llm/v1`，可能会请求失败。

## 使用建议

`models.json` 对 JSON 格式很敏感。修改后如果 CodeBuddy 启动失败，先用 JSON 校验器检查逗号、引号和括号。团队模板里保持模型 ID 稳定，不要把个人 Key 写进去。
