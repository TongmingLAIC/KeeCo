---
name: excel-table
description: 用公式和数字格式做数据表，只写入可填写区域，并用计算引擎核对结果。
metadata:
  version: 1.0.6
---

# Excel 数据表

整理可复核的表。计算用公式，不用写死的结果冒充计算。

## 何时使用

用户要汇总表、清单、预算或需要核对的数字表。

用户明确指定主题时，create 必须传该主题的短标识（briefing、launch、defense、civic、studio、plain）；不要把目录 key 或 templateId 传给 theme。目录模板用 template:{templateId}。不能漏传后退回默认样式。

## 流程

1. 先读已有材料，确认工作表、表头、可填写区域和哪些格是公式。
2. 表头和合计行按 `references/formulas.md` 放置。输入格写值，合计、占比、差额写公式。
3. 只写入可填写区域。工作簿有名为「输入」的区域时，区域外的普通写入会被拒绝。已有公式格不覆盖；改公式仍用公式命令。
4. 写入后 `inspect` 计算状态。能重算的结果与公式分开说明；未重算的公式不得说成已核对。
5. 数字格式与原始资料的单位、小数和百分号一致。核对失败先改公式再报告完成。

`transact.commands` 的数字写入为 `{type:"setTableCell",sheetId:"s1",cell:"B2",number:120}`，文本使用 `value:"收入"`，二者只能选一个；不传 valueType，不把数字放在 value 字段。公式使用 `{type:"setFormula",sheetId:"s1",cell:"B4",formula:"=B2-B3"}`。sheetId 必须取自 inspect。普通 `render` 传 documentId 和可选 target，不传 baseVersion/baseDigest；修正并检查后，用户要成品文件时再 export。

命令形状见 `references/example-plan.json`。
