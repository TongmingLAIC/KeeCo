# TRAE 接入教程

TRAE 是智能 IDE。接入 {{PRODUCT_NAME}} 时，重点不是写配置文件，而是在 IDE 的模型设置里新增 Custom OpenAI Provider，并分别确认 Chat、Agent、Completion 是否都使用平台模型。

## 准备平台参数

在 [**个人中心 → API Keys**](/profile/api-keys)创建 API Key 并选择模型。

准备：

```text
Provider Name: {{PRODUCT_NAME}}
Provider Type: OpenAI Compatible
Base URL: {{PLATFORM_ORIGIN}}/api/llm/v1
API Key: <your-api-key>
Chat Model: <authorized-model-id>
Agent Model: <authorized-model-id>
```

从「接入信息」中复制 `provider/model` 格式的模型调用标识，填入 Chat Model 和 Agent Model。

## 打开模型设置

安装并打开 TRAE 后，进入类似下面的入口：

```text
Settings → Models → Provider
```

不同版本名称可能略有不同，找 Custom Provider、OpenAI Compatible 或 API Provider 相关入口。

## 新增平台 Provider

新增一个 Provider：

```text
Name: {{PRODUCT_NAME}}
Type: OpenAI Compatible
Base URL: {{PLATFORM_ORIGIN}}/api/llm/v1
API Key: <your-api-key>
```

保存后，检查 Chat、Agent、Completion 三类模型是否都切换到这个 Provider。

如果 TRAE 支持系统密钥存储，优先把真实 Key 放进 Secret Storage。否则只保存在本机设置里，不要同步到团队项目文件。

## 工作区设置

如果只想让某个项目使用平台模型，可以在当前 Workspace / Project Settings 中指定 Provider 和模型。

注意：工作区设置可能被同步或提交到仓库。项目文件里只能写 Provider 名称和模型 ID，不能写真实 API Key。

## 验证

在 Chat 面板输入：

```text
解释当前打开文件的主要逻辑，不要修改文件。
```

然后让 Agent 做一个很小的任务：

```text
只整理一个注释或变量名，修改前先告诉我会改哪个文件。
```

回到 Coding Agent 页面，确认 Key 的最后使用时间更新。

## 常见问题

### 补全可用但 Chat 不可用

TRAE 可能区分补全模型、对话模型和 Agent 模型。逐一检查三类模型是否都指向平台 Provider。

### 模型下拉里没有自定义项

升级 TRAE，或切换到支持 Custom Provider 的版本。如果当前版本不支持第三方 Provider，可以先使用 Cline、Cursor 或 OpenCode。

### 频繁 429

IDE 补全请求频率高。可以降低自动补全频率，或选择低延迟模型作为默认补全模型。

## 使用建议

补全和 Agent 可以使用不同模型。补全建议选择低延迟模型，复杂改代码任务再切换到更强模型。共享电脑上不要开启密钥同步。
