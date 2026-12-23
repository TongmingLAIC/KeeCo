---
name: template-pptx
description: 以已有演示文稿的版式组织内容，按大纲生成可编辑的 PPT。
metadata:
  version: 1.5.2
---

# 按模板生成 PPT

用户指定演示模板，或提出适合已有内容模板的任务时使用。模板提供配色、母版和可复用的页面版式。页数、顺序和每页的数据量取决于用户材料。标题、数字、人名及结论都应有材料依据。上传的示例与图表占位数据需要替换；材料确有缺项时标明待补内容。

1. 用 `listtemplates`（`kind: template`、`format: pptx`）选择模板及修订，再用 `create` 建稿，传 `format: pptx` 和 `template: {templateId, revisionId}`。内置周例会汇报、方案提案与季度经营分析报告的版式见 `references/pages.md`。
2. 用 `inspect` 读取页面、版式和内容槽。按需要选择原型并安排大纲，可以多次引用同一原型。未列入大纲的原页会保留。如果新建草稿有明确用不到的原页，在启动前以 `transact` 的 `deleteSlide` 移除。已有文稿中用户保留的页面应继续保留。
3. 调用 `startgeneration`，传 `documentId` 和 `outline: {title, designMode: "preserveTemplate", pages}`。每页给出标题 `title`、内容目标 `purpose` 和真实的 `templateSlideId`。文档会按大纲安放页面。中途需要增减或重排待生成页时，以 `updateoutline` 提交完整大纲，保留已完成的部分。每次变更后重新 `inspect`，从 `generation.pages` 读取各页实际绑定的 `slideId`。复制页上的对象有自己的标识。
4. 用 `generatepage` 顺序生成，每次传本轮 `generationId`、从 1 开始的 `pageIndex` 和单页 `plan`。从该页的 `slots` 读取键，再传 `plan: {slots: {...}}`。标题与文本槽可取字符串或逐段文字数组。列表槽接受逐项文字或逐项段落数组，卡片随条数调整。表格槽取不含表头的二维文字数组，有合计行时合计放在最后一行，图表槽取真实的 `categories` 和 `series`。空数组或 `null` 表示移除该槽。缺省槽保留，因此要核对所有提示和示例均已处理。固定标签、页眉和装饰应沿用原版式。若内容仍放不下，拆分材料并在大纲中再使用一页同样的版式。
5. 没有合适内容槽的上传模板，可以用单页 `slides` 计划指定 inspect 返回的 `titleElementId` 和 `textBodies: [{elementId, paragraphs}]`。先完成该页 `generatepage`，再按需用 `transact` 的 `setTableCell`、`setChartData` 更新原生对象。已完成页面的回执丢失时，重试同一页的相同请求。出现手动修改冲突时保留当前版本；用户明确要求覆盖该页后才传 `overwrite: true`。
6. 逐页 `render`，检查目录与成稿页序、文本密度、表格行数、图表数值及所有保留原页。检查标题、署名、说明和表格中是否还有占位提示。所有大纲页完成并检查后即可交付；用户要成品文件时再 `export`。如果用户决定放弃整轮生成，`undo` 的 `targetVersion` 可取 `generation.baseVersion`，需要告知生成期间的手动修改也会一并撤回。
