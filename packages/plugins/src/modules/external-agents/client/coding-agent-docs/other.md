# 其他 OpenAI-compatible 工具接入教程

如果你的工具不在左侧列表里，只要它支持自定义 Base URL、Bearer API Key 和模型 ID，大多数情况下都可以接入 {{PRODUCT_NAME}}。

这类工具包括自研 Coding Agent、模型路由器、Continue、Aider、Windsurf 或其他兼容 OpenAI 协议的客户端。

## 先判断工具是否适合接入

工具需要支持至少三项：

- 自定义 Base URL
- Bearer API Key
- 自定义模型 ID

如果工具只能填写厂商账号，不能改 Base URL，就不建议接入生产 Key。

## 准备平台参数

在 [**个人中心 → API Keys**](/profile/api-keys)创建 API Key 并选择模型。

将 `<authorized-model-id>` 替换为该密钥「接入信息」中的模型调用标识，格式为 `provider/model`。

```text
Provider: OpenAI Compatible
Base URL: {{PLATFORM_ORIGIN}}/api/llm/v1
API Key: <your-api-key>
Model ID: <authorized-model-id>
```

如果工具要求完整 URL：

```text
Models URL: {{PLATFORM_ORIGIN}}/api/llm/v1/models
Chat URL: {{PLATFORM_ORIGIN}}/api/llm/v1/chat/completions
```

## 环境变量方式

CLI 或服务端工具推荐用环境变量：

```bash
export KEECO_MAAS_API_KEY="<your-api-key>"
export KEECO_MAAS_BASE_URL="{{PLATFORM_ORIGIN}}/api/llm/v1"
export KEECO_MAAS_MODEL="<authorized-model-id>"
```

PowerShell：

```powershell
$env:KEECO_MAAS_API_KEY="<your-api-key>"
$env:KEECO_MAAS_BASE_URL="{{PLATFORM_ORIGIN}}/api/llm/v1"
$env:KEECO_MAAS_MODEL="<authorized-model-id>"
```

## 最小请求验证

先验证模型列表：

```bash
curl "$KEECO_MAAS_BASE_URL/models" \
  -H "Authorization: Bearer $KEECO_MAAS_API_KEY"
```

再验证 Chat Completions：

```bash
curl "$KEECO_MAAS_BASE_URL/chat/completions" \
  -H "Authorization: Bearer $KEECO_MAAS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "<authorized-model-id>",
    "messages": [
      { "role": "user", "content": "请回复：接入成功" }
    ]
  }'
```

如果这两个请求都正常，再把同样的 Base URL、Key 和 Model ID 写到你的工具里。

## 工具要求 Organization 怎么办

Organization 可以留空。平台通过 Bearer Key 和租户上下文识别调用方，不需要额外填写组织 ID。

## 工具只支持完整 URL 怎么办

分别填写：

```text
Models URL: {{PLATFORM_ORIGIN}}/api/llm/v1/models
Chat URL: {{PLATFORM_ORIGIN}}/api/llm/v1/chat/completions
```

如果工具有 Embeddings、Responses、Assistants 等私有入口，先确认平台是否支持对应端点。不能确认时，不要直接使用生产 Key。

## 常见问题

### 返回格式不兼容

确认工具调用的是 Chat Completions，而不是厂商私有协议。部分工具默认使用 Responses、Assistants 或自定义路由，需要手动切换。

### 看不到模型

在「接入信息」确认该密钥已授权目标模型，再将完整的模型调用标识复制到工具里。

### 请求能通但用量没有记录

确认 API Key 已授权目标模型，并且请求走的是平台网关域名，不是外部厂商域名。

## 使用建议

自研工具、CI 和服务器端工具一定要用独立 Key。不要把个人桌面工具和服务器工具共用一个 Key，否则排查请求来源会非常痛苦。
