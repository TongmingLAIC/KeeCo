---
name: klein-author
description: 以项目文件编写并迭代 MCPWorkflow 任务图：查询源码提取结果、读源码、写工作目录、校验、取证、编译、安装与现场修复，供已选择工作目录的会话使用。
---

# 编写工作流

需要会话已选择网站项目作为工作目录。先发现可用的 `project.files.*` 工具。制作工具是 `klein.inspect`、`klein.observe`、`klein.validate`、`klein.compile` 和 `klein.install`。中间产物全部保存在项目内的 `klein/<任务>/`，可读、可改、可重放：

```text
klein/<任务>/
  workflow.json            任务图
  catalog.json             任务用到的接口
  evidence/evidence.json   源码、页面与响应形状证据
  evidence/proposal.json   页面绑定与证据引用，保存后重放不再调用模型
```

## 循环

编译器只输出它能证明的部分，运行时只执行符合自己契约的任务图。两者之间的缺口由你对照源码补上，见下面第 1、2 步。

1. **定位接口。** `klein.inspect` 传 `discover: true`，用 `query` 按 `method`、`pathContains` 缩小范围。未解析的请求点也按它参数原文里的路径片段参与匹配。
   - `tools` 是编译器提取出的接口。`runtime.entry` 是它在运行时契约下的条目，`runtime.blocking` 为空才能直接使用；`runtime.reads` 为 `true` 表示可以用于读取节点。
   - `interfaces` 是编译器没能变成工具的请求点。`draft` 是 KeeCo 从它保留的请求行生成的草稿条目，`compatible` 为 `true` 表示运行时校验器接受。没有 `draft` 时，按 `call.arguments`、`request.urlParts` 和 `evidence` 里的文件与行号读源码。
   - `dependencies` 说明哪个请求消费另一个响应的哪个字段，`outputPointer` 相对原始响应体。
2. **对照源码整理目录。** `catalog.json` 只放任务需要的接口，每个条目取自 `runtime.entry` 或 `draft.entry`，不要原样复制提取出的工具（其中的 `response`、`outputSchema` 是编译器自己的记录）。给条目起任务导向的名字，例如 `plane.cycle.create`。草稿只描述请求行：读对应的源码行，确认接口确实存在，以及请求体的字段来源。用 POST 读取的接口必须对照源码确认后标 `"effect": "read"`。`runtime.blocking` 非空或没有草稿、而任务离不开的接口，读源码后自己写出条目。
3. **写任务图。** 按下面的速查写 `workflow.json`。字段策略按用户意图逐个决定：`required` 先填已知值再等用户补充，`confirm` 必须由用户给值，`optional` 可以省略，`default` 使用图中声明的默认值，`derived` 读取原页面派生的值。不要把所有字段都设成必须由用户填写。
4. **校验。** `klein.validate` 传 `workflowDirectory`，不调用模型。`status` 为 `invalid` 时按 `errors`（`stage` 为 `catalog`、`graph`、`bindings` 或 `evidence`；`catalog` 阶段的 `tool` 指出是哪个目录条目）和 `missing`（每个节点缺 `references`、`source`、`page`、`network` 中的哪一类）逐项修正；`awaiting_proposal` 表示任务图和目录已通过，等待页面绑定。
5. **取证。** 在用户授权的已登录标签上调用 `klein.observe`：`nodeId` 对应任务图节点，`resourceId` 可以省略（会话里只有一个网站标签时自动选用），可以带 `entrances`、`widgets`、`formStates` 以及同源 GET 的 `reads`。不带 `reads` 时返回的就是页面证据条目；带 `reads` 时页面条目在 `page` 字段，响应形状在 `network` 数组。把它们追加进 `evidence/evidence.json`；`source` 条目直接取自 `klein.inspect` 的 `sourceEvidence.items`，连同 `sha256` 原样复制。只放完成任务必需的脱敏证据。让模型提出绑定时，任务图、目录和证据合计不能超过约 95KB；带 `proposal` 重放没有这个限制。
6. **绑定并编译。** 自己编写 `evidence/proposal.json`，或者省略它直接调用 `klein.compile`，由 KeeCo 已配置的模型提出绑定。编译成功后把返回的 `proposal` 保存为 `evidence/proposal.json`。返回 `needs_evidence` 或 `unsupported` 时按 `details` 补证据或调整任务图后重编。
7. **安装与验收。** 用户确认后对同一个 `compiledPluginId` 调用 `klein.install`；需要绑定网站时传 `bindCurrentWebsite: true` 或 `resourceId`。在会话中选中该业务插件，用 `run_workflow`（`action: "start"`）做现场验收。失败按 `klein-repair` 处理。

## 协议速查

**workflow.json** 的顶层只有 `schema`（`mcp.workflow/2`）、`id`、`description`、`input_schema`、`nodes`。节点的键只有 `id`、`type`、`tool`、`depends_on`、`when`、`arguments`、`input`、`fields`、`verify`、`output`，`type` 为 `read` 或 `form`。

- 表达式不执行代码：`{"literal": 值}`、`{"from": "input", "path": "/指针"}`、`{"from": "祖先节点", "path": "/指针"}`、`{"object": {…}}`、`{"array": […]}`。表单节点的 `arguments` 还可以引用 `fields`，`verify.arguments` 还可以引用 `receipt`。
- `read` 节点：`tool` 是 GET 接口，或目录中标明 `effect: "read"` 的接口；带 `arguments` 和可选的 `output` 指针。
- `form` 节点：`fields` 为每个字段声明 `schema` 和 `intent`；`input` 为每个非 `derived` 字段声明取值来源；`verify` 带 `tool`、`arguments`、`pointer`，`equals` 必须覆盖全部字段。
- 条件写作 `when: {value, equals}` 或 `when: {value, exists: true}`，不满足的节点记为 `skipped`。
- 节点 `arguments` 的键必须与接口路径、`body`、`query` 中引用的参数名完全一致，不能多也不能少。

**catalog.json** 的形状是 `{"tools": [{"name": …, "request": {"method": …, "path": …, "body": …, "query": …}}]}`。路径参数写成 `{名称}`；`body` 和 `query` 的值用 `{"arg": "参数名"}` 或 `{"literal": 值}`。条目不要带提取结果的 `response` 投影：`dependencies` 的 `outputPointer`、节点的 `output` 和 `verify.pointer` 都相对原始响应体。

**evidence/evidence.json** 的形状是 `{"schema": "mcp.graph-evidence/2", "items": […]}`。`plan_sha256` 可以省略，Klein 按当前任务图补齐。身份接口和每个表单节点的回读接口都需要 `network` 证据，其 `method`、`path_template` 要与目录条目一致。

**evidence/proposal.json** 的形状是 `{"bindings": {"schema": "mcp.bindings/2", "identity": {"tool": …, "pointers": […]}, "nodes": {…}}, "evidence_refs": {"identity": [条目 id], "节点 id": [条目 id]}}`。

- `read` 节点只有 `page.path`。
- `form` 节点带 `driver`（`native-form` 或 `controlled-react`）、`form` 选择器和按逻辑字段名组织的 `fields`。普通字段写 `{selector, codec, change}`；React Hook Form 的状态字段写 `{state, codec: "json"}`，并在节点上声明 `form_state`；原生编辑器写 `widget: {path, read, write, container}`。
- 选择器、回调、控件和状态名都必须是 `klein.observe` 观察到的，不能推测。

## 示例

编译器对 Plane 源码没有产出任何工具。`klein.inspect` 传 `{"discover": true, "query": {"method": "POST", "pathContains": "/cycles/"}}`，会返回 `cycle.service.ts` 里的调用点 `this.post(\`/api/workspaces/${workspaceSlug}/projects/${projectId}/cycles/\`, data)`，以及草稿 `{"method": "POST", "path": "/api/workspaces/{workspaceSlug}/projects/{projectId}/cycles/", "body": {"arg": "body"}}`。读那一行源码确认后，把它以 `plane.cycle.create`的名字写进`catalog.json`。

下面是完整的任务示例：创建一条记录，缺少标题时由用户在原表单填写。尖括号里是占位说明。

`workflow.json`：

```json
{
  "schema": "mcp.workflow/2",
  "id": "records.create",
  "description": "创建一条记录，缺少标题时由用户在原表单填写",
  "input_schema": { "type": "object", "properties": { "title": { "type": "string" } } },
  "nodes": [
    {
      "id": "record",
      "type": "form",
      "tool": "create",
      "fields": { "title": { "schema": { "type": "string" }, "intent": "confirm" } },
      "input": { "title": { "from": "input", "path": "/title" } },
      "arguments": { "title": { "from": "fields", "path": "/title" } },
      "verify": {
        "tool": "read",
        "arguments": { "id": { "from": "receipt", "path": "/id" } },
        "pointer": "",
        "equals": { "title": "/title" }
      }
    }
  ]
}
```

`catalog.json`：

```json
{
  "tools": [
    { "name": "me", "request": { "method": "GET", "path": "/me" } },
    {
      "name": "create",
      "request": { "method": "POST", "path": "/records", "body": { "title": { "arg": "title" } } }
    },
    { "name": "read", "request": { "method": "GET", "path": "/records/{id}" } }
  ]
}
```

`evidence/evidence.json`：

```json
{
  "schema": "mcp.graph-evidence/2",
  "items": [
    {
      "kind": "source",
      "id": "<sourceEvidence.items 里的 id>",
      "path": "<源码路径>",
      "line": 12,
      "text": "<sourceEvidence.items 里的片段>",
      "sha256": "<sourceEvidence.items 里的 sha256>"
    },
    { "kind": "page", "id": "page-record", "node_id": "record", "path": "/", "forms": [<klein.observe 返回的 page.forms>] },
    { "kind": "network", "id": "network-me", "tool": "me", "method": "GET", "path_template": "/me", "response_shape": { "id": "number" } },
    { "kind": "network", "id": "network-read", "tool": "read", "method": "GET", "path_template": "/records/{id}", "response_shape": { "id": "number", "title": "string" } }
  ]
}
```

`evidence/proposal.json`：

```json
{
  "bindings": {
    "schema": "mcp.bindings/2",
    "identity": { "tool": "me", "pointers": ["/id"] },
    "nodes": {
      "record": {
        "page": { "path": "/" },
        "driver": "native-form",
        "form": "#record",
        "fields": { "title": { "selector": "input[name=\"title\"]", "codec": "string" } }
      }
    }
  },
  "evidence_refs": {
    "identity": ["network-me"],
    "record": ["<source 条目 id>", "page-record", "network-read"]
  }
}
```

## 完成

`klein.validate` 返回 `valid`、编译成功并完成一次现场运行之后，才算接好了这个任务。只通过校验或只生成候选包都不算完成。
