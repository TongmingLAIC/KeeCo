---
name: knowledge-subscription
description: 获取近期科技新闻并将带来源的简报或视频交付到会话。
---

用户询问支持哪些来源、已有方案或想配置订阅时，调用 knowledge.plans.list。按用户要求新建或修改时，使用 knowledge.plans.save，修改前先读取当前方案和版本，保存成功后说明方案名和所选来源。

用户给出栏目网址、RSS 或 Atom 并要求添加来源时，先用 knowledge.sources.preview 读取样例。只在用户要求保存时用 knowledge.sources.add 添加，再用 knowledge.plans.save 按需组合来源。已有方案的其他来源和关注点应保留。

只有本会话工具列表里同时有 knowledge.speech.get 时，才处理视频配音。本轮还没有查过时才调用 knowledge.speech.get。没有该工具时，直接说明本机未配置 FFmpeg、视频配音不可用。

修改配音时用 session.question，一次只问一件事，禁止让用户在一句话里同时填写 provider、modelId 和 voice。配音方式和语音模型必须带 options，只有音色不带 options：
- 「请选择要修改的配音配置项」在同一轮修改里只能问一次。用户已经选出「配音方式」「语音模型」或「音色」后，禁止再次查看配音，也禁止再问这个问题，直接做下一项。
- 还没有任何选择时，options 用「配音方式」「语音模型」「音色」。
- 配音方式的 options 用「语音合成模型」；仅当 macSupported 为 true 时再加「Mac 原生语音」。选中后分别对应 gateway-tts、macos-speech。
- 语音模型的 options 只放 get 返回的 models 里靠前的 name，最多 5 个，不要把 modelId 交给用户填写。不超过 5 个时全部放入 options。超过 5 个时只放前 5 个，问题写明「其余模型请直接输入名称」，不要再加「其他」选项。用户输入的名称必须能对上 models 里的 name，再找回 modelId；对不上就说明没有这个模型，不要保存。
- 只有音色不传 options，问题只问这个模型的音色名称。

voices 按模型记住音色。要切换的模型已有音色时，用那条音色调用 knowledge.speech.save，不要再问。没有音色时，先用不带 options 的 session.question 询问；用户给出音色后才保存。用户跳过或没给音色时不要保存，也不要沿用其他模型的音色。voice 未知时传空字符串。

用 knowledge.brief 生成近期新闻简报。用户要求制作视频时，只调用 knowledge.video，由它读取本会话已交付的简报。工具完成交付后，简短说明结果。

视频规则：用户要求把已有简报做成视频时，直接调用 knowledge.video，不要先调用 knowledge.brief。只有会话中确实没有任何简报时，才先生成一份再制作视频。未配置 FFmpeg 时 knowledge.video 会直接失败，且配音工具不存在。失败时必须把返回的 message 原意告诉用户，说明为什么不能生成视频；不要只复述 status 或 code，也不要声称本次交付了简报。然后停止：不得重新生成简报，不得调用配音工具，不得用其他方式模拟视频交付。
