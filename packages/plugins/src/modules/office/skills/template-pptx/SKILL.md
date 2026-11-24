---
name: template-pptx
description: 把内容写进已有演示模板的页面，全程保持模板版式。
metadata:
  version: 1.3.0
---

# 按模板生成 PPT

用户指定已有演示模板，或要从周例会汇报、方案提案、季度经营复盘等内容模板出稿时使用。模板的版式和页序是版面来源。不换主题，不新增版式。

模板里的现有文字不是用户事实，内置模板也一样：内置模板只有页面标题和方括号提示。事实只取自用户材料。材料没有给出的数字、日期、人名和结论，在对应位置写“待提供××”，不要编造。用户说不要提问，也不能把虚构内容写成事实；交付为待补材料的草稿并指出缺口。

内置模板每份都有封面、目录和结束页，版面装饰随版式固定。目录条目跟着后面各页的标题走；章节页只有标题和一行本章要点。页面的标题栏、配色、卡片和图形不要改动，只替换提示。

只填写 inspect 里名为 `Title` 和 `Body …` 的文本框。卡片上方的小标签、序号、页眉是版面的一部分，不在填写范围，也不要重建。`Body …` 框整框替换，新文字按行序沿用原框各行原来的字号和颜色：原框有几行、每行是什么角色（标题、说明），就照着写几行。

## 何时使用

请求点名了模板，或用户的任务与现有内容模板的用途相符。没有模板、要从主题新建整套版式时，改用汇报型 PPT 或主题与模板引导。

## 流程

1. `listtemplates`，`kind` 为 `template`，`format` 为 `pptx`。开周例会选「周例会汇报」；向客户或决策人提交方案选「方案提案」；按期间复盘经营情况选「季度经营复盘」。用户点名其他模板时用那一条。用户上传的模板可能带有示例内容，同样只取它的版式。列表不存在时说明 Office 插件未启用，不要当成没有模板。
2. `create` 时传入选中的 `templateId`。不要同时指定另一套主题。
3. `inspect` 现有页面，按模板的页面职责组织内容，每页标题写该页的结论或事项名。模板原有页面都保留；某页确实没有可写的内容时，把提示换成一句“本期无相关事项”，不留方括号提示。放不下的内容用 `duplicateSlide` 复制同一职责的页，并接在它后面。复制要在 `startgeneration` 之前做完：大纲的每一页对应文档里一个不同的现有页面，启动生成后不能再加页。不要 `insertSlide` 另起一套版式。
4. 发现并使用原生 `office.startgeneration` / `office.generatepage` 工具的完整参数契约。`startgeneration` 只传 `documentId` 和 `outline`：`outline` 含 `title`、`designMode: preserveTemplate`、`pages`；每页含 `title`、`purpose`、真实 `templateSlideId`，不传 layout。复制出来的页沿用被复制页的版式。不要 `applyTheme`、`rearrangeTheme`，不要改成 `newTheme`。
5. 按页 `generatepage`，用本次的材料替换页面上的全部提示。表格用 `transact` 的 `setTableCell` 逐格填写，图表用 `setChartData` 换成实际的分类、系列和数值，再把图表下方说明里的“占位数据”改成正式说明。生成后 `inspect`，页数和标题必须与大纲一致。主题、母版、版式和表格样式部件的摘要必须与模板相同。超出 `estimatedMaxLines` 的文本框只缩短该框，再对该页 `render`。仍超出时不得 `export`。
6. 必须 `export` 后才交付，用文件名说明所用模板名称和页数。

每次 `generatepage` 都携带返回的 `generationId` 和从 1 开始的 `pageIndex`，顺序等待上一页成功。`plan` 只包含当前一页的 `slides`，不重复设置 theme/designMode。从 inspect 的真实元素填写 titleElementId/bodyElementId；封面标题是模板名称，副题写会议主题或方案名称；结束页只有标题和一行署名。正文页的 bullets 只写进实际存在的正文框。失败先核对已保存进度，重试同一个 pageIndex，不重新创建文档。

同一页有多个正文框（如“本周结论”页的结论、问题和协同三张卡片）时，用 `textBodies:[{elementId,paragraphs:[文字]}]` 逐框映射全部正文内容，不再传 bullets/bodyElementId。elementId 必须来自本页 inspect；标题仍用 title/titleElementId。不要把全部内容塞进第一个框而让其余框留着提示。每框的段落数与原框一致；某一行没有内容时写“无”。

最终 inspect 要检查所有正文框、表格单元格和图表：不留方括号提示，也不留模板的占位数值。用户模板里的图片不适用时，换成用户提供的图片或移除。

页面职责见 `references/pages.md`。
