---
name: excel-table
description: 用公式和数字格式做数据表，只写入可填写区域，并用计算引擎核对结果。
metadata:
  version: 1.0.9
---

# Excel 数据表

用户要汇总、清单、预算或核对数据时，让读者能从结果追到公式和输入格。比较前确认期间、单位、分母和范围。前版数据或判断标准缺失时说明缺口，别编造数字和行动。

测算一个决策时，让读者能改动假设、核对结果。尽量让选项各占一行。只保留参与计算的输入、判断条件和有助于比较的结果。只在口径容易误解处给一句短注。不另加原材料摘要、活动安排或与测算无关的注意事项。

## 新建工作簿

用户没有指定版式或模板时，`create` 只传 `format:"xlsx"` 和简短的 `title`，省略 `theme`、`variant`、`template`，让用户已设的偏好生效。不要自行选用 plain。明确指定主题时传对应短名 briefing、launch、defense、civic、studio 或 plain。指定目录模板时传 `template:{templateId}`。

1. 先 `inspect`。普通新表的 A1 已有标题，保留它，从 A2 写表头，A3 起每行一条明细。纯数据清单可以直接从 A1 写表头。模板按原有结构填写。
2. 把期间、对象、可比较的指标和单位写清楚。让读者能并排看基准、实际和差额。只在数据支持时加合计、占比或图表。比率按汇总后的分子分母重算，不能相加。
3. 用 `setRangeValues` 一次写入矩形明细和公式。默认新表会排表头、列宽、数字和合计。不要重复套主题、逐格上色或给每张表强加图表。文本编号保留前导零。比率保留除法原值，别乘 100。确需指定精度时，用 `{type:"setRangeStyle",sheetId:"s1",range:"B5:C5",style:{numberFormat:"0.0%"}}`。公式和小数精度见 `references/formulas.md`。

## 修改和核对

- 只写允许的区域，保留用户原有格式。名为「输入」的区域存在时，仅往其中填值。工作表 ID 取自 `inspect`。单格数字用 `{type:"setTableCell",sheetId:"s1",cell:"B3",number:120}`，文本改用 `value:"收入"`。已有公式用 `setCellFormula` 改。
- `inspect` 核对公式范围、合计和异常值。确认 `calculation` 状态，未重算的公式不能当成已验证结果。复盘时明确哪项变化影响原定行动。
- `render` 只传 documentId 和可选 target。用返回的结构核对列宽、换行、表头、合计和打印设置。结构预览无法证明实际分页效果。修正后再 `export`。示例见 `references/example-plan.json`。
