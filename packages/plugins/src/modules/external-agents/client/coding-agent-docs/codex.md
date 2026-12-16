# Codex 接入教程

Codex 更像一个“在仓库里工作的终端助手”。接入 {{PRODUCT_NAME}} 后，它只需要知道三件事：平台 Base URL、Coding Agent API Key、要使用的模型 ID。你不需要给 Codex 暴露上游厂商 Key。

本文默认你使用 Codex CLI。如果你使用 Codex Desktop，先看桌面客户端是否支持自定义 OpenAI-compatible Provider；支持的话，仍然按本文的 Base URL、API Key、Model 三个参数填写。

## 什么时候适合用 Codex

Codex 适合在本地仓库里做下面这些事：

- 解释项目结构、依赖关系和测试入口。
- 修改少量代码并运行测试。
- 按 issue 或需求拆分实现步骤。
- 长时间排查一个失败测试或构建错误。

第一次接入时不要直接给它大范围改写权限。先让它只读总结项目，再让它改一个小文件，确认请求已经走到 {{PRODUCT_NAME}}。

## 准备平台参数

先打开 [**个人中心 → API Keys**](/profile/api-keys)，新建 API Key，选择需要调用的模型。

在「接入信息」中复制密钥和模型 ID。有效密钥可随时再次复制。

你需要准备：

- Base URL：`{{PLATFORM_ORIGIN}}/api/gateway/v1`
- API Key：`<your-api-key>`
- 模型 ID：从本页顶部“当前可用于 Codex 的模型”中复制真实 ID

模型 ID 不仅要来自你账号已授权的模型目录，其调用协议还必须是 `openai.responses`。直接复制本页顶部列出的真实模型 ID；不要填写模型展示名称，也不要把 Anthropic Messages 或仅支持 Chat Completions 的模型用于 Codex。

## 安装 Codex CLI

macOS / Linux：

```bash
node -v
npm -v
npm install --global @openai/codex
codex --version
```

Windows 推荐使用 PowerShell、Windows Terminal 或 WSL2：

```powershell
node -v
git --version
npm install --global @openai/codex
codex --version
```

进入你的项目目录：

```bash
cd <your-repo>
codex
```

如果 Codex 首次询问是否允许访问当前目录，只允许它访问你正在处理的仓库。

## 快速验证环境变量方式

如果只是先验证能不能连通平台，可以先在当前终端设置环境变量：

```bash
export OPENAI_API_KEY="<your-api-key>"
export OPENAI_API_BASE="{{PLATFORM_ORIGIN}}/api/gateway/v1/"
```

Windows PowerShell：

```powershell
$env:OPENAI_API_KEY="<your-api-key>"
$env:OPENAI_API_BASE="{{PLATFORM_ORIGIN}}/api/gateway/v1/"
```

然后在仓库里启动 Codex，选择或指定平台授权模型。

## 长期使用的 config.toml 配置

长期使用时，推荐把 Provider 写进用户目录下的 Codex 配置文件。真实 Key 放在环境变量里，配置文件只引用变量名。

macOS / Linux：

```bash
mkdir -p ~/.codex
$EDITOR ~/.codex/config.toml
```

`~/.codex/config.toml` 示例：

```toml
model_provider = "tongming-maas"
model = "<authorized-model-id>"

[model_providers.tongming-maas]
name = "{{PRODUCT_NAME}}"
base_url = "{{PLATFORM_ORIGIN}}/api/gateway/v1"
env_key = "KEECO_MAAS_API_KEY"
wire_api = "responses"
```

再把 Key 放进终端环境：

```bash
export KEECO_MAAS_API_KEY="<your-api-key>"
```

`wire_api = "responses"` 时，Codex 会访问平台的 `/responses` 端点。平台会把请求归到 Coding Agent 用量中。

模型声明支持 `openai.responses` 时，Gateway 会保留 Responses 的 input/output item、工具调用、reasoning 和流事件并原生转发；仅在模型不支持 Responses 且明确配置了经过验证的 Chat 回退时才转换为 `/chat/completions`。Gateway 不会在一次失败请求后轮询其他上游协议。

平台会尽力识别 Codex 客户端；没有足够证据时客户端观测值为 `unknown`。该值只用于调试和统计，不影响 Key 权限、模型授权或额度。

## 验证

在项目根目录先输入一个只读任务：

```text
请总结这个项目的目录结构，并告诉我测试命令是什么。不要修改文件。
```

确认返回正常后，再执行一个很小的任务，例如：

```text
只修改 README 中的一句话，然后说明你改了什么。修改前先给我计划。
```

回到 Coding Agent 配置页，检查这个 Key 的“最后使用”时间是否更新。管理员也可以在网关请求追踪中按用户名、邮箱或 Key 名称检索这次请求。

## 常见问题

### 401 或 403

通常是 Key 复制错了、Key 已被删除，或者当前账号没有这个模型的授权。请核对密钥状态和「接入信息」中的模型 ID。

### 404 models

Base URL 只填到 `/api/gateway/v1`。不要把 `/models` 或 `/chat/completions` 手动拼到 Base URL 里。

### /responses 失败

确认平台版本支持 `/api/gateway/v1/responses`，并确认配置使用的是本页顶部列出的 Codex 可用模型。Anthropic Messages 或仅支持 Chat Completions 的模型不能直接用于 Codex。如果仍然失败，再检查你连接的是不是正确的平台域名。

### 429 或额度不足

如果返回 `quota_exceeded`，说明个人或租户月度额度已经被平台网关阻断。比如员工 Coding Agent 月度费用额度已用完，就会在请求真正转发给上游模型前失败。

如果返回 `rate_limit_exceeded`，说明管理员给对应 Provider 设置了 RPM/TPM 限制。运营侧把 RPM/TPM 设置为 0 时表示不启用这类速率限制。

### 模型不生效

使用本页顶部“当前可用于 Codex 的模型”中展示的真实模型 ID，并在保存配置后重启 Codex。很多客户端会缓存模型列表或 Provider 配置。

## 使用建议

每台开发机使用独立 Key。多人共用 Key 会让排查请求变得很困难。处理高风险仓库时，先让 Codex 输出计划、影响范围和测试点，再允许它写文件。
