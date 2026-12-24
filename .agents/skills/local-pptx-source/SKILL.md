---
name: local-pptx-source
description: 在 KeeCo 本地开发环境中，根据前端 Office 预览的文件名或 documentId 找到 SQLite 文档记录及对应的 PPTX 内容对象，用于复现和检查本地文档问题。用户提到本地 PPTX、Office 预览里的文件、或要检查某个本机演示文稿时使用。
---

# 查找本地 Office 文档源文件

KeeCo 的 Office 前端通常打开 Document 服务管理的文档。文档元数据和修订索引保存在 SQLite；PPTX 字节通常放在独立的内容对象目录中，文件名是内容摘要，不是原始文件名。不要假设用户的演示文稿会以原名出现在文件系统。

## 定位文档

1. 先从当前 Office 预览状态、分享的链接或用户描述中取得 `documentId` 和显示文件名。前端预览文件有 `documentId` 或 `attachmentId`；优先使用明确的 ID，避免同名文件选错。
2. 先定位数据根。默认 profile 是仓库同级的 `.<仓库名>-keeco-host/`（规则见 `scripts/checkout-profile.ts`），数据库是 `<dataRoot>/data/keeco.sqlite3`。如果当前主机配置了其他位置，只查看 `personal.dataRoot` 这一项，不要打印或提交配置中的凭据。
3. 用只读 SQLite 查询检查文档索引，只选必要字段：

```sh
DATA_ROOT="$(node -e "const p=require('path');console.log(p.resolve('..','.'+p.basename(process.cwd())+'-keeco-host'))")"
sqlite3 -readonly "$DATA_ROOT/data/keeco.sqlite3" \
  "SELECT document_id, json_extract(metadata,'$.name') AS name, json_extract(metadata,'$.version') AS version, json_extract(metadata,'$.digest') AS digest FROM local_document_states WHERE document_id = 'DOCUMENT_ID';"
```

如果只有文件名，可将条件改为 `json_extract(metadata,'$.name') = 'PRESENTATION.pptx'`，再核对候选记录的 ID、版本和预览对象。不要把整张表、整行 `state` 或整库内容输出到会话。

## 找到该修订的 PPTX 字节

`local_document_states.state` 中的 `revisions` 保存各修订；新格式引用 `document-object-v1` 内容对象。用上一步查到的文档 ID 和目标修订 digest，仅查询匹配的对象 key：

```sh
sqlite3 -readonly "$DATA_ROOT/data/keeco.sqlite3" \
  "WITH tree AS (SELECT * FROM json_tree((SELECT state FROM local_document_states WHERE document_id = 'DOCUMENT_ID'))) SELECT key_node.value FROM tree AS digest_node JOIN tree AS storage_node ON storage_node.parent = digest_node.parent AND storage_node.key = 'storage' AND storage_node.value = 'document-object-v1' JOIN tree AS key_node ON key_node.parent = digest_node.parent AND key_node.key = 'key' WHERE digest_node.key = 'digest' AND digest_node.value = 'SHA256_DIGEST';"
```

默认文件对象根目录是 `<dataRoot>/data/document-content/`，对象 key 以相对路径追加到该目录，例如 `documents/v1/<scope>/<digest>`。读取时确认对象 key 与选中修订的 digest 一致；可对临时副本运行 `sha256sum` 校验。不要改写数据库或内容对象来复现只读问题。

旧版 SQLite 状态可能内嵌 `Buffer` 字节而没有对象 key；此时按目标文档 ID 和修订 digest 从该条状态记录中提取到临时目录，并核对摘要，不要 dump 其他文档或收据数据。

## 安全边界与清理

- `<dataRoot>/` 下是个人数据，不纳入 Git，也不要把 PPTX、对象 key、数据库状态或截图复制到仓库。
- 解压或转换 PPTX 时使用 `/tmp` 下的任务专属临时目录；完成后删除临时副本。
- 若前端对象只有 `attachmentId` 而没有 `documentId`，不要在 `local_document_states` 中盲目按同名匹配。先沿附件预览的 API/存储实现确认附件来源，再按授权的本机附件存储定位内容。
- 一旦取得源文件，按 `documentId`、精确修订版本和 slide 编号复现；确认文件名本身不足以识别文档或版本。
