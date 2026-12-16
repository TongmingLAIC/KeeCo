# Model 插件能力与接入条件

在「模型服务」里选择服务商和端点，填写对应区域的密钥。手动登记时，要给每种协议绑定供应商实际开放的模型 ID。若已有连接显示「服务登记已变更」，核对端点和权限后重新保存。模型目录只列出可见模型，不能证明某个模型支持同一服务商的全部操作。

[插件源码](../../packages/plugins/src/modules/model-services)中的 `services.*.routes` 声明操作和版本。语言接口可直接传原生图像、音频、视频或文档内容块，具体类型取决于协议和上游模型。图片编辑、语音、视频任务和实时连接使用各自的协议。供应商特有的操作在「模型扩展」里通过「查看操作」调用，也可[查询输入约束和调用示例](../standards/keeco-manifest/v1alpha1/README.md#调用扩展操作)。

## 各服务商

- [百炼、MiniMax、智谱、火山方舟、千帆、腾讯](model-services-cn.md)
- [百川、DeepSeek、Moonshot、SiliconFlow、SophNet、阶跃星辰、Novita](model-services-partners.md)
- [Cerebras、Cohere、Groq、Jina、Mistral、NVIDIA、OpenRouter、Together](model-services-inference.md)

### OpenAI

[清单](../../packages/plugins/src/modules/model-services/openai/keeco.yaml)支持 Chat、Responses、向量、图像生成和编辑、语音合成、转写和[音频翻译](https://developers.openai.com/api/docs/deprecations)。`model.moderate` 接收文本或[图文审核](https://developers.openai.com/api/docs/guides/moderation)输入，`model.responses.compact` 压缩对话上下文。

在主端点登记「实时双向流」。实时对话模型连接 Realtime，[实时翻译](https://developers.openai.com/api/docs/guides/realtime-translation)模型需先发送带目标语言的 `session.update`，其余模型连接 [Responses WebSocket](https://developers.openai.com/api/reference/typescript/resources/responses/methods/connect) 并使用 `response.create`。另选 OpenAI Live 端点可接入 [Live](https://developers.openai.com/api/docs/guides/realtime-websocket) 的 24 kHz PCM 音频流。[实时转写](https://developers.openai.com/api/docs/guides/realtime-transcription) 使用主端点的实时语音识别协议。已停止的 [Sora](https://help.openai.com/en/articles/20001152-what-to-know-about-the-sora-discontinuation) 和[图像变体](https://developers.openai.com/api/reference/python/resources/images/methods/create_variation) 不在清单里。

### Anthropic

[清单](../../packages/plugins/src/modules/model-services/anthropic/keeco.yaml)通过 Messages 传递[图片](https://platform.claude.com/docs/en/build-with-claude/vision)、[PDF](https://platform.claude.com/docs/en/build-with-claude/pdf-support)、文本和工具调用，支持输入计数。单份文件可用 `model.document.analyze` 或 `model.image.analyze`，传 `prompt` 和不带 data URL 前缀的 Base64 字段 `data`，图片另传 `mediaType`。文件随请求发送，不需要列出或读取整个组织的文件。

### Google Gemini

[清单](../../packages/plugins/src/modules/model-services/gemini/keeco.yaml)支持多模态 GenerateContent、向量、输入计数、[图片生成与编辑](https://aistudio.google.com/docs/image-generation)、Imagen、[语音合成](https://aistudio.google.com/docs/speech-generation)和 [Lyria 音乐](https://aistudio.google.com/docs/music-generation)。`model.interact` 和 `model.audio.music` 直接接收 [Interactions](https://aistudio.google.com/docs/interactions-overview) 的 `input`，返回上游步骤。登记 [Gemini Live](https://aistudio.google.com/api-reference/live) 使用独立的 Live 端点，二进制帧按 16 kHz PCM 发送，也可用原生 JSON 发送视频帧。视频理解可用，Gemini API 的 [Veo 3.1 Preview](https://aistudio.google.com/docs/video) 已关闭，企业平台需要独立的端点与身份配置。

### Runway

[清单](../../packages/plugins/src/modules/model-services/runway/keeco.yaml)对应 [Runway API](https://docs.dev.runwayml.com/api/) 和[官方 SDK 的媒体任务](https://github.com/runwayml/sdk-node/tree/main/src/resources)。文本或首帧生成视频使用「视频任务」。图片生成与参考图编辑返回 URL。放大、矢量化、三维网格、视频转绘、角色表演、虚拟人物、配音、音色转换、人声分离、音乐与音效等用「模型扩展」。扩展调用在请求期间轮询，成功后从 `output` 读取临时链接，超时后请先核对上游任务以免重复计费。

### xAI

[清单](../../packages/plugins/src/modules/model-services/xai/keeco.yaml)支持 Chat、Responses、[图片生成与编辑](https://docs.grok.com/developers/rest-api-reference/inference/images)、[视频生成、编辑、延长与参考素材](https://docs.grok.com/developers/rest-api-reference/inference/videos)。常规视频走「视频任务」，编辑和延长分别调用 `model.video.edit` 和 `model.video.extend`，以 `video.url` 传入源视频。[语音](https://docs.grok.com/developers/rest-api-reference/inference/voice)支持文件和实时转写、合成、双向语音对话。实时双向流填写上游语音模型名可进行对话，填写 `tts` 可发送 `text.delta` 和 `text.done` 流式合成。

## 验证范围

清单、绑定、请求格式和响应转换通过隔离测试验证。账号权限、区域、配额、时延和生成质量需要使用对应服务商的真实连接验证。上述范围是公开的模型推理接口。独立云服务、训练、组织文件库、密钥发放和通话基础设施需要各自的授权，不能用通用模型调用代替。
