# 六家模型服务的接入范围

在模型服务中按端点添加连接，选择协议并填写该账户已开通的模型 ID。不同地域、Coding Plan 和管理端点分别授权。只有声明了模型列表的连接可发现模型。下列能力来自插件清单和隔离协议测试，实际可用性取决于地域、账户权限与配额。

扩展操作使用 `POST /api/self/v1/gateway/operations`，例如 `{"model":"已绑定的模型 ID","operation":"model.glm.tokenize","version":"1.0.0","input":{"text":"你好"}}`。字段见[插件清单](../../packages/plugins/src/modules/model-services)。视频使用 `/api/self/v1/gateway/videos`，创建时指定时长、尺寸和幂等键。上游临时链接需在有效期内取回。图片、音频和扩展输入还受宿主体积限制。

## 阿里云百炼（中国）

- 兼容端点支持 Chat、[Responses](https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-responses)、[文本向量](https://help.aliyun.com/zh/model-studio/text-embedding-synchronous-api/) 与 [Qwen ASR](https://help.aliyun.com/zh/model-studio/qwen-asr-api-reference)。[Messages](https://help.aliyun.com/zh/model-studio/anthropic-api-messages) 独立连接。
- DashScope 端点提供[重排](https://help.aliyun.com/zh/model-studio/rerank)、[文本、图片及视频向量](https://help.aliyun.com/zh/model-studio/multimodal-embedding-api-reference)、[Qwen 图像生成与参考图编辑](https://help.aliyun.com/zh/model-studio/qwen-image-generation-and-editing-api-reference) 和返回临时音频链接的 [`model.qwen.tts`](https://help.aliyun.com/zh/model-studio/qwen-tts-api)。向量支持独立输入或单个融合组。视频支持[万相 2.6 首帧](https://help.aliyun.com/zh/model-studio/image-to-video-api-reference)、[2.7 文生](https://help.aliyun.com/zh/model-studio/text-to-video-api-reference)、[2.7 首尾帧](https://help.aliyun.com/zh/model-studio/image-to-video-general-api-reference)及 [3.0](https://help.aliyun.com/zh/model-studio/wan3-video-generation-api-reference)，3.0 时长为 2–30 秒。
- 实时端点提供 Paraformer 和 Qwen WebSocket。后者使用 `model.realtime` 传递 [Omni](https://help.aliyun.com/en/model-studio/omni-realtime-websocket-access)、[实时翻译](https://help.aliyun.com/zh/model-studio/livetranslate-realtime-websocket-access)、[识别](https://help.aliyun.com/en/model-studio/qwen-asr-realtime-client-events)与[合成](https://help.aliyun.com/en/model-studio/interactive-process-of-qwen-tts-realtime-synthesis)的原生事件。连接就绪后先发 `session.update`，收到 `session.updated` 后再传音频。内置地址为北京共享域名。要求[工作空间专属域名](https://help.aliyun.com/zh/model-studio/base-url)的型号（如 Qwen3.8 Omni Realtime）需导入独立命名的 Model 包，把相应端点固定到自己的空间。

## MiniMax

- 中国和国际连接独立。原中国 Chat 地址保留。中国新接口选择 `api.minimax.cn`，国际接口选择 `api.minimax.io`。支持 [Messages](https://platform.minimax.io/docs/api-reference/text-chat-anthropic)、[Responses](https://platform.minimax.io/docs/api-reference/responses-create)、[`model.minimax.tokens`](https://platform.minimax.cn/docs/api-reference/responses-input-tokens)、H3 [生图](https://platform.minimax.io/docs/api-reference/image-generation-h3-generations)及[参考图编辑](https://platform.minimax.cn/docs/api-reference/image-generation-h3-edits)、[录音转写](https://platform.minimax.io/docs/api-reference/speech-to-text)、[同步语音合成](https://platform.minimax.io/docs/api-reference/speech-t2a-http)与[实时语音合成](https://platform.minimax.cn/docs/guides/speech-t2a-websocket)。实时连接就绪后发送 `task_start` 和音色配置，收到 `task_started` 后用 `task_continue` 传文本。
- [H3 视频](https://platform.minimax.cn/docs/guides/video-generation)使用 v2 端点，支持文生、首帧、首尾帧。768P 横屏可填 `1366x768`。H3 的 [DELETE](https://platform.minimax.cn/docs/api-reference/video-generation-v2-delete) 会删除已结束任务，插件未开放该操作。国际 v1 另支持 [Hailuo](https://platform.minimax.io/docs/api-reference/video-generation-i2v)，6 秒或 10 秒，1080P 仅 6 秒。[`model.minimax.music`](https://platform.minimax.io/docs/api-reference/music-generation) 与 [`model.minimax.lyrics`](https://platform.minimax.io/docs/api-reference/lyrics-generation) 只供保有该权限的国际账户。

## 智谱 GLM

标准端点提供 Chat、[向量](https://docs.bigmodel.cn/api-reference/模型-api/文本嵌入)、[重排](https://docs.bigmodel.cn/api-reference/模型-api/文本重排序)、[文生图](https://docs.bigmodel.cn/api-reference/模型-api/图像生成)、[语音合成](https://docs.bigmodel.cn/api-reference/模型-api/文本转语音)、[转写](https://docs.bigmodel.cn/api-reference/模型-api/语音转文本)、[视频](https://docs.bigmodel.cn/api-reference/模型-api/视频生成异步)（5 或 10 秒，可传首尾帧）。[Responses](https://docs.bigmodel.cn/api-reference/response/创建-response) 与 Coding Plan Messages 用各自端点。扩展包括 [`model.glm.ocr`](https://docs.bigmodel.cn/api-reference/模型-api/文档解析)、[`model.glm.tokenize`](https://docs.bigmodel.cn/api-reference/模型-api/文本分词器) 和 [`model.glm.search`](https://docs.bigmodel.cn/api-reference/工具-api/网络搜索)，搜索模型 ID 填搜索引擎名，如 `search_std`。

## 火山引擎方舟

标准端点提供 Chat、Responses、[文本向量](https://docs.volcengine.com/docs/ark/TextVectorizationAPI?lang=zh)、[多模态向量](https://docs.volcengine.com/docs/ark/multimodal-vectorization-api?lang=zh)、[Seedream 生成与参考图编辑](https://docs.volcengine.com/docs/ark/image-generation?lang=zh)、[音频生成](https://docs.volcengine.com/docs/ark/generate-audio-api?lang=zh)、Seedance 视频及基础模型查询。推理接入点查询使用单独的 IAM 管理凭据。Coding Plan 用独立 Chat 连接。[`model.ark.tokenize`](https://docs.volcengine.com/docs/ark/tokenization-api?lang=en) 返回 token 数及 ID。[`model.ark.seed3d`](https://docs.volcengine.com/docs/ark/create-3d-generation-task-api?lang=zh) 以一张 HTTPS 图片创建任务并[查询临时文件链接](https://docs.volcengine.com/docs/ark/get-3d-generation-task-api?lang=zh)，仅传有权交给供应商的图片。

## 百度千帆

- v2 提供 Chat、[Responses](https://cloud.baidu.com/doc/qianfan-api/s/dmwbl48vd)、[向量](https://cloud.baidu.com/doc/qianfan-api/s/qmwbl45cf)、[重排](https://cloud.baidu.com/doc/qianfan-api/s/Umwbqlwwc)、[生图](https://cloud.baidu.com/doc/qianfan-api/s/Lmwbk7eil)与[编辑](https://cloud.baidu.com/doc/qianfan-api/s/vmwbk7eka)。`ernie-irag-edit` 生成变体必须上传原图并提供提示词。`qwen-image-edit` 接受最多三张图。视频端点提供[文生](https://cloud.baidu.com/doc/qianfan-api/s/Emwbl4e6q)、[图生](https://cloud.baidu.com/doc/qianfan-api/s/omwbl4e4u)及[查询](https://cloud.baidu.com/doc/qianfan-api/s/xmwbl4dta)，K 系列各型号时长和画质权限不同。
- 转写端点的 [`model.qianfan.asr`](https://cloud.baidu.com/doc/qianfan-api/s/Tmwkh4e2e) 使用 16 kHz Base64 音频。[短文本合成](https://cloud.baidu.com/doc/qianfan-api/s/2mwbqlw10) 端点以数字音色 ID 合成 MP3 或 WAV。两者的 `cuid` 默认使用宿主按授权连接与调用人生成的匿名标识，无调用人凭证时按连接生成。也可显式提供 1–60 位字母、数字、下划线或短横线的匿名标识。

## 腾讯混元与 TokenHub

混元原连接提供 Chat 与[文本向量](https://cloud.tencent.com/document/product/1729/111007)。TokenHub 使用独立密钥，提供[Chat、Responses、Messages](https://cloud.tencent.com/document/product/1823/130079)、[文本和融合向量](https://cloud.tencent.com/document/product/1823/133515)、[Hy Image v3 生成与参考图编辑](https://cloud.tencent.com/document/product/1823/135745)、[Hy Video v1.5](https://cloud.tencent.com/document/product/1823/137202)（5 秒、720p）。融合向量每次只接收一个输入或融合组。另有 [MiniMax 实时合成](https://cloud.tencent.com/document/product/1823/141634)、[`model.tokenhub.tts`](https://cloud.tencent.com/document/product/1823/135796)、[`model.tokenhub.music`](https://cloud.tencent.com/document/product/1823/135323) 和 [`model.tokenhub.hi3d`](https://cloud.tencent.com/document/product/1823/137207)，后三项返回临时链接。Hi3D 以单张 Base64 图片生成模型，和 Seed3D 一样最多轮询 60 次，每次间隔 5 秒；超时仍可能产生上游费用。
