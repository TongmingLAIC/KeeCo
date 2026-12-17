# OpenClaw 接入教程

OpenClaw 是自托管 AI 助手，通常部署在本机 Docker、内网服务器或长期运行的实例里。它不像 IDE 插件那样只在当前电脑临时使用，所以 Key 管理要更谨慎。

建议为每个 OpenClaw 实例创建独立的 API Key，Key 名称包含部署位置和实例用途。

## 准备部署环境

你需要：

- 一台可以访问 {{PRODUCT_NAME}} 网关的机器。
- Docker / Docker Compose，或企业提供的 OpenClaw 部署包。
- 一个已授权目标模型的 API Key。
- 该密钥「接入信息」中 `provider/model` 格式的模型调用标识。

平台参数：

```text
Base URL: {{PLATFORM_ORIGIN}}/api/llm/v1
API Key: <your-api-key>
Model ID: <authorized-model-id>
```

## 创建 .env

在 OpenClaw 部署目录创建 `.env`：

```bash
KEECO_MAAS_API_KEY=<your-api-key>
KEECO_MAAS_BASE_URL={{PLATFORM_ORIGIN}}/api/llm/v1
KEECO_MAAS_MODEL=<authorized-model-id>
```

把 `.env` 加入 `.gitignore`。不要把真实 Key 写进 `docker-compose.yml` 或部署文档。

## Docker Compose 中引用环境变量

示例：

```yaml
services:
  openclaw:
    image: <openclaw-image>
    env_file:
      - .env
    environment:
      OPENAI_API_KEY: ${KEECO_MAAS_API_KEY}
      OPENAI_BASE_URL: ${KEECO_MAAS_BASE_URL}
      OPENAI_MODEL: ${KEECO_MAAS_MODEL}
```

具体变量名以 OpenClaw 部署包为准。如果管理后台支持模型供应商配置，也可以在后台新增 OpenAI-compatible Provider。

## 在 OpenClaw 后台配置 Provider

如果 OpenClaw 有管理后台，进入：

```text
OpenClaw Admin → Models / Providers → Add Provider
```

填写：

```text
Provider 类型: OpenAI Compatible
Base URL: {{PLATFORM_ORIGIN}}/api/llm/v1
API Key: 从服务端环境变量读取
Default Model: <authorized-model-id>
```

保存后重启 runtime 或点击重新加载模型配置。

## 启动服务

```bash
docker compose up -d
docker compose logs -f
```

日志中不应该出现完整 API Key。如果日志打印了完整 Key，先停止服务并清理日志，再调整配置。

## 验证

在 OpenClaw 会话里输入：

```text
当前可用模型有哪些？请只返回模型列表。
```

然后检查 API Key 的最近使用时间是否更新。管理员也可以按 Key 名称或实例标识排查请求。

## 常见问题

### 启动后仍然使用旧模型

重启 OpenClaw runtime，并清理旧 Provider 缓存。服务端应用通常不会像桌面工具那样实时读取新配置。

### 渠道可访问但模型失败

消息渠道认证和 MaaS 模型认证是两套配置。重点检查 OpenClaw 服务端的 Base URL、API Key 和模型 ID。

### 用量难追踪

不要多个 OpenClaw 实例共用同一个 Key。每个实例单独 Key，排查和撤销都会简单很多。

## 使用建议

OpenClaw 是常驻服务，建议设置更严格的 Key 轮换周期。部署在服务器上的 Key 不要由个人聊天窗口、群机器人配置或前端页面持有。
