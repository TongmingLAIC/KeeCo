# Claude Code 接入教程

Claude Code 不是普通 OpenAI-compatible 客户端。当前接入方式使用 {{PRODUCT_NAME}} 提供的 Anthropic Messages 兼容入口，因此它的 Base URL 和 Codex、Cursor、Cline 这类工具不同。

你要记住两点：

- Claude Code 使用 `{{PLATFORM_ORIGIN}}/api/gateway/anthropic`
- 在个人中心创建 API Key 并选择需要调用的模型

## 适合的使用场景

Claude Code 适合直接在终端里完成开发任务，例如理解代码、修改文件、运行测试、整理变更说明。它也会发起一些后台请求，比如会话标题生成、Token 预估等，所以模型授权要配置完整。

## 创建平台 Key

打开 [**个人中心 → API Keys**](/profile/api-keys)，创建一个 Key，例如命名为：

```text
Claude Code - MacBook Pro
```

保存完整 Key 后，把它写入本机环境变量。不要把真实 Key 写入项目的 `.claude/settings.json`，也不要提交到仓库。

## 安装 Claude Code

macOS / Linux：

```bash
npm install -g @anthropic-ai/claude-code
claude --version
```

Windows 建议在 WSL2 中使用：

```bash
npm install -g @anthropic-ai/claude-code
cd <your-repo>
claude
```

## 配置环境变量

Claude Code 会读取 Anthropic 相关环境变量。把平台 Key 同时写入 `ANTHROPIC_API_KEY` 和 `ANTHROPIC_AUTH_TOKEN`，可以兼容不同版本的认证路径。

macOS / Linux：

```bash
export KEECO_MAAS_API_KEY="<your-api-key>"
export ANTHROPIC_API_KEY="$KEECO_MAAS_API_KEY"
export ANTHROPIC_AUTH_TOKEN="$KEECO_MAAS_API_KEY"
export ANTHROPIC_BASE_URL="{{PLATFORM_ORIGIN}}/api/gateway/anthropic"
export ANTHROPIC_MODEL="<authorized-model-id>"
export ANTHROPIC_DEFAULT_HAIKU_MODEL="<authorized-model-id>"
export ANTHROPIC_DEFAULT_SONNET_MODEL="<authorized-model-id>"
export ANTHROPIC_DEFAULT_OPUS_MODEL="<authorized-model-id>"
```

Windows PowerShell：

```powershell
$env:KEECO_MAAS_API_KEY="<your-api-key>"
$env:ANTHROPIC_API_KEY=$env:KEECO_MAAS_API_KEY
$env:ANTHROPIC_AUTH_TOKEN=$env:KEECO_MAAS_API_KEY
$env:ANTHROPIC_BASE_URL="{{PLATFORM_ORIGIN}}/api/gateway/anthropic"
$env:ANTHROPIC_MODEL="<authorized-model-id>"
$env:ANTHROPIC_DEFAULT_HAIKU_MODEL="<authorized-model-id>"
$env:ANTHROPIC_DEFAULT_SONNET_MODEL="<authorized-model-id>"
$env:ANTHROPIC_DEFAULT_OPUS_MODEL="<authorized-model-id>"
```

## 推荐的本机持久化方式

不要把完整 Key 写进项目仓库或 `.claude/settings.json`。macOS / Linux 建议把密钥单独放在仅当前用户可读的文件中：

```bash
mkdir -p ~/.config/tongming
printf '%s\n' 'export KEECO_MAAS_API_KEY="<your-api-key>"' > ~/.config/tongming/claude-code.env
printf '%s\n' 'export ANTHROPIC_API_KEY="$KEECO_MAAS_API_KEY"' >> ~/.config/tongming/claude-code.env
printf '%s\n' 'export ANTHROPIC_AUTH_TOKEN="$KEECO_MAAS_API_KEY"' >> ~/.config/tongming/claude-code.env
chmod 600 ~/.config/tongming/claude-code.env
printf '%s\n' 'source ~/.config/tongming/claude-code.env' >> ~/.zshrc
source ~/.zshrc
```

非敏感配置可以保存在 `~/.claude/settings.json`：

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "{{PLATFORM_ORIGIN}}/api/gateway/anthropic",
    "ANTHROPIC_MODEL": "<authorized-model-id>",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "<authorized-model-id>",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "<authorized-model-id>",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "<authorized-model-id>"
  }
}
```

如果电脑曾接入其他网关，先备份 `~/.claude/settings.json`、`~/.claude.json` 和 shell 配置，再删除旧的 Base URL、旧 Key、模型别名和 `apiKeyHelper`。不要同时保留多套同名 `ANTHROPIC_*` 配置，否则很难判断请求实际发往哪个网关。

为什么要设置 `ANTHROPIC_DEFAULT_*`？因为 Claude Code 可能在主对话之外发起轻量请求。如果这些默认模型仍然指向本机旧配置，就会出现主任务可用、后台标题请求 403 的情况。

注意：`~/.claude/settings.json` 中 `env` 配置的 Base URL 和模型会在 Claude Code 启动时再次加载，并优先于当前终端临时设置的同名环境变量。平时应删除旧网关配置或把它们更新为同一套平台值。需要临时切换测试网关时，可显式覆盖：

```bash
claude --settings '{"env":{"ANTHROPIC_BASE_URL":"{{PLATFORM_ORIGIN}}/api/gateway/anthropic","ANTHROPIC_MODEL":"<authorized-model-id>","ANTHROPIC_DEFAULT_HAIKU_MODEL":"<authorized-model-id>","ANTHROPIC_DEFAULT_SONNET_MODEL":"<authorized-model-id>","ANTHROPIC_DEFAULT_OPUS_MODEL":"<authorized-model-id>"}}' --model "<authorized-model-id>"
```

## 启动并指定模型

```bash
cd <your-repo>
claude --model "<authorized-model-id>"
```

第一次使用建议输入：

```text
请只读分析这个项目，列出主要目录、启动命令和测试命令。不要修改文件。
```

如果返回正常，再让它做小范围修改。

## 按员工实际场景逐步验收

### 只读分析

先让 Claude Code 读取目录、配置和测试入口，不修改文件：

```text
请只读分析当前项目，说明主要目录、启动命令、测试命令和潜在风险。不要修改文件。
```

### 修改并运行测试

只读分析成功后，再选择一个可回滚的小任务：

```text
请修改一个小范围问题，先说明计划，再编辑文件并运行相关测试。不要提交或推送代码。
```

看到 Claude Code 完成 Read、Edit/Write、Bash，并在工具结果返回后继续回答，才说明多轮编程链路完整可用。

### CI 或无人值守任务

CI 应使用独立 Key，并通过密钥管理系统注入环境变量。不要复用个人电脑 Key，也不要把 Key 写进工作流 YAML。建议先用 `claude -p` 跑只读任务，再按仓库权限策略开放写文件和命令执行。

## Claude Code 会访问哪些路径

平台兼容入口会接收这些请求：

```text
{{PLATFORM_ORIGIN}}/api/gateway/anthropic/v1/messages
{{PLATFORM_ORIGIN}}/api/gateway/anthropic/v1/messages/count_tokens
```

`count_tokens` 只用于预估，不产生真实费用。真正的 Token 和费用以 `/v1/messages` 的上游响应为准。

## 常见问题

### Provider 不可选

有些 Claude Code 版本没有显式的 OpenAI-compatible Provider 设置。不要把 `/api/gateway/v1` 填给 Claude Code，应该用 `ANTHROPIC_BASE_URL` 指向 Anthropic Messages 兼容入口。

### 后台标题请求 403

把 `ANTHROPIC_MODEL` 和 `ANTHROPIC_DEFAULT_HAIKU_MODEL`、`ANTHROPIC_DEFAULT_SONNET_MODEL`、`ANTHROPIC_DEFAULT_OPUS_MODEL` 都设置为平台已授权模型。

### 认证失败

检查环境变量是否在当前终端生效。很多时候是你改了 `.zshrc` 但没有重新打开终端，也没有执行 `source ~/.zshrc`。

### 模型名报错

使用平台模型目录里的模型 ID，不使用上游 display name，也不要使用 Claude 官方模型名。

### `API Error: 401 missing/invalid gateway credential`

通常是 Key 没有进入 Claude Code 进程、模型未授权、Key 已撤销，或旧 Base URL 把测试 Key 发到了另一套环境。检查当前 shell 和 `~/.claude/settings.json`，并从 [**个人中心 → API Keys**](/profile/api-keys)核对模型授权，重新复制密钥。

### `API Error: 403 model not authorized`

当前 Key 没有该模型权限，或后台标题请求仍在使用旧的默认模型。到模型目录复制完整模型调用名称，并同步更新 `ANTHROPIC_MODEL` 与三个 `ANTHROPIC_DEFAULT_*`。

### `messages.1.tool_calls: Extra inputs are not permitted`

平台 Gateway 采用模型级协议路由。模型声明支持 `anthropic.messages` 时，请求保持 Anthropic content block、工具调用和流事件并原生转发；只有模型不支持该协议且配置了经过验证的 `openai.chat` 回退时，才执行协议转换。模型目录未声明兼容协议时会返回 `protocol_not_supported`，不会在失败后自动尝试其他可能产生重复计费的协议。

Gateway 会尽力根据受托管运行时、显式观测 Header 和 User-Agent 识别客户端；无法可靠识别时记录为 `unknown`。客户端名称仅用于调试和统计，不参与鉴权、授权或额度判断。

这是历史工具调用协议不兼容，不是员工提示词问题。先记录错误末尾的 Request-ID，再联系平台管理员检查网关版本。不要通过关闭所有工具来掩盖问题，否则 Claude Code 将失去编程能力。

### `tool_choice ... expected tags: auto, any, tool, none`

这是强制工具选择字段与上游协议不一致。记录 Request-ID 交给平台管理员；平台网关应保留 Anthropic `tool_choice` 结构，员工无需修改工具定义。

### 主对话正常，但标题、压缩或 Token 预估失败

Claude Code 会在主任务之外调用默认模型和 `count_tokens`。确认三个默认模型均已授权；`count_tokens` 只做预估，不计费，但必须能够通过同一个 Coding Key 访问。

### 如何把问题交给管理员

保留 Key 名称、发生时间、模型调用名称、Claude Code 版本和错误中的 Request-ID，切勿发送完整 Key。管理员可在 **网关请求追踪** 中按 Request-ID、邮箱或 Key 名称定位请求，并区分平台校验失败与上游模型故障。

## 使用建议

Claude Code 具备执行命令和写文件能力。重要仓库里先让它输出计划、风险和测试点，再决定是否授权执行命令。团队共用机器上，每位成员都应该使用自己的 Key。
