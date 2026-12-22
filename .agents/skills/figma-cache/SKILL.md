---
name: figma-cache
description: 经济地访问 KeeCo Figma 设计稿并缓存到 .figma/（本地缓存，不提交）。当用户提供 figma.com 链接、或要求查看/对比 KeeCo 设计原型页面时使用。Figma MCP 读取类调用限流约 200 次/天（账号级），本 skill 通过缓存复用与精确取数把调用降到最少。
---

# KeeCo Figma 缓存访问

## fileKey 与 nodeId：从链接拆解，不写入任何入库文件

- **不要把真实 fileKey 写进 skill / AGENTS.md / 代码注释等入库文件。** 它只应出现在两处：
  用户贴的链接、`.figma/` 本地缓存目录名（已 gitignore）。
- URL 拆解规则：
  - `https://www.figma.com/design/<fileKey>/<文件名>?node-id=110-1274`
    → fileKey 取 URL 中 `design/` 后的那段 ID；nodeId = `110:1274`（把 `node-id` 里的 `-` 还原为 `:`）
  - 分支链接 `…/design/<fileKey>/branch/<branchKey>/<文件名>` → 以 `branchKey` 作为 fileKey
  - 链接没有 `node-id` 时只有文件级信息：先不传 nodeId 调 `get_metadata` 列页面清单，
    请用户指认具体节点，不要自己猜 nodeId
- 缓存路径映射：`.figma/<fileKey>/<nodeId 将 : 写成 ->/`
- 用户只说"看设计稿"没贴链接：先 `ls .figma/`，从已有缓存目录名取 fileKey；
  缓存为空则请用户贴链接。

## 背景与限额

- 读取类 MCP 工具（`get_metadata` / `get_screenshot` / `get_design_context` …）计入**账号级**滚动限流：
  Dev 席位 @ Pro 团队约 **200 次/天、10 次/分**。多团队的席位不叠加，取最高档。
- 文档明确免限流的工具：`whoami`、`create_new_file`、`add_code_connect_map`；写入类不计。
  `create_session` 是否计数无文档，按 1 次预算对待（每个任务只调一次）。
- 限额无法查询余额，只能少调 + 缓存复用。

## 缓存目录

`.figma/` 只做本地缓存，已在 `.gitignore` 中排除，**绝不提交**。结构（nodeId 中的 `:` 写成 `-`）：

```
.figma/
  <fileKey>/
    index.json                    # 已缓存节点清单（见下）
    page-<pageId>.xml             # 整页 metadata，仅在无法避免时拉取/留存
    <nodeId>/
      metadata.xml                # get_metadata 原始输出
      screenshot.png              # get_screenshot 下载的 PNG
      design-context.md           # get_design_context 输出（仅实现设计时）
```

`index.json` 示例：

```json
{
  "110:1274": {
    "name": "供应商 · 新建 · 抽屉",
    "fetched_at": "2026-11-12",
    "files": ["110-1274/metadata.xml", "110-1274/screenshot.png"]
  }
}
```

## 工作流程

1. 解析 URL 得到 fileKey 与 nodeId（`node-id=110-1274` → `110:1274`）。按 MCP 服务器要求，
   每个任务先 `create_session` 一次。
2. **先查缓存**：读 `.figma/<fileKey>/index.json`。命中且用户未表示"设计已更新/重新拉取"，
   直接用缓存，**零 MCP 调用**。
3. 未命中才调 MCP。每次调用前自问：已有缓存或本次输出能否回答？
   - **按具体 nodeId 调 `get_metadata`，绝不整页 dump**。一次整页（如 110:711）拉过 137KB，
     是最费钱的调用形态。需要页面级结构时先要具体节点，或列页面清单后再逐节点取。
   - 万一输出超限被转存到 tool-results 文件：用 `jq` / `grep` 从转存文件里筛出需要的子树，
     **不要重新调 MCP**；并把有用子树拆存进缓存。
   - `get_screenshot` 后按返回的 curl URL 下载 PNG 进缓存再 `Read` 查看（asset URL 短时效）。
     同一节点不要为调分辨率反复重截。
   - **抄文案 / 文字比对用 `get_metadata` 即可**：text 节点的 `name` 属性就是文字内容。
     标点敏感的字符串（en-dash、全角标点）用 `grep` 从缓存 metadata 取精确字符，不要凭截图辨认。
   - 只有真正要生成/修改代码实现设计时才调 `get_design_context`，且必须先加载
     `figma-design-to-code` skill（MCP 服务器强制要求）。
4. **落缓存**：MCP 返回后立即写入上述结构并更新 `index.json`（`fetched_at` 用当天日期）。
5. 引用缓存内容时向用户注明「来自缓存，拉取于 <日期>」。用户说设计稿有改动、或缓存与代码
   预期明显冲突时，重拉该节点（单节点 1 次调用，便宜）覆盖缓存。

## 调用预算参考

- 单节点 `get_metadata` = 1 次；`get_screenshot` = 1 次；缓存命中 = 0 次。
- "设计稿里某段文案/结构是什么" 这类问题，目标 ≤1 次调用解决。
- 先并行、后深挖：一次调用拿到的 metadata 里常已含子节点文字，够答就不追加调用。
