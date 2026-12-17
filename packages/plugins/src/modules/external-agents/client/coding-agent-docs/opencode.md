# OpenCode 接入教程

OpenCode 是开源编程代理，更适合终端和配置文件场景。接入 {{PRODUCT_NAME}} 时，把平台配置成一个 OpenAI-compatible Provider，然后把默认模型指向平台授权模型。

## 准备平台参数

在 [**个人中心 → API Keys**](/profile/api-keys)创建 API Key 并选择模型。在「接入信息」中复制 `provider/model` 格式的模型调用标识，填入 Model ID。

```text
Base URL: {{PLATFORM_ORIGIN}}/api/llm/v1
API Key 环境变量: KEECO_MAAS_API_KEY
Model ID: <authorized-model-id>
```

OpenCode 配置文件里不要直接写真实 Key。把真实 Key 放进环境变量：

```bash
export KEECO_MAAS_API_KEY="<your-api-key>"
```

PowerShell：

```powershell
$env:KEECO_MAAS_API_KEY="<your-api-key>"
```

## 安装 OpenCode

macOS / Linux：

```bash
node -v
npm -v
npm install -g opencode-ai
opencode --version
```

Windows：

```powershell
npm install -g opencode-ai
opencode --version
```

## 写入用户级配置

用户级配置通常放在：

```text
macOS / Linux: ~/.config/opencode/opencode.json
Windows: %APPDATA%\opencode\opencode.json
```

示例结构：

```json
{
  "providers": {
    "tlaic": {
      "type": "openai-compatible",
      "baseURL": "{{PLATFORM_ORIGIN}}/api/llm/v1",
      "apiKeyEnv": "KEECO_MAAS_API_KEY",
      "models": {
        "default": "<authorized-model-id>"
      }
    }
  },
  "defaultProvider": "tlaic",
  "defaultModel": "<authorized-model-id>",
  "stream": true
}
```

不同 OpenCode 版本的字段名可能略有变化。如果你的版本使用 profile、provider 或 modelMap 之类字段，保持语义一致即可：Provider 是 OpenAI-compatible，Base URL 指向平台，API Key 从环境变量读取，默认模型填平台模型 ID。

## 项目级配置

如果某个仓库需要固定模型，可以在仓库里放项目级配置：

```text
<repo>/opencode.json
```

项目级配置可以写 Provider 名称、模型 ID、上下文策略和工具权限，但不要写真实 Key。

## 验证

进入项目：

```bash
cd <your-repo>
opencode
```

先问一个只读问题：

```text
当前项目有哪些 package scripts？不要修改文件。
```

如果 OpenCode 能正常返回，并且 API Key 的最近使用时间更新，就说明已经走通平台。

## 常见问题

### 模型列表为空

确认当前账号在 MaaS 模型目录里有这个模型授权。OpenCode 只能使用平台返回给你的授权模型。

### 连接超时

检查本机网络、代理、平台域名解析。如果平台是内网部署，需要使用内网可达地址。

### 工具调用失败

确认你选择的模型支持工具调用。部分纯对话模型不适合让 OpenCode 执行复杂代码任务。

## 使用建议

OpenCode 适合多模型 profile。你可以把高性价比模型设为默认，把强推理模型单独建一个 profile，在复杂任务时手动切换。
