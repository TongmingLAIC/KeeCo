# 在 KeeCo 使用灵玑•织语

织语是桌面预置插件。它把「理解一个业务系统」拆成六层：网站证据、数据库结构、语境模型、语义映射、技能开发与自定义任务。引擎是公开的 [AppWeave](https://gitee.com/tlaic/appweave) 固定提交，在 KeeCo 进程内运行；网站采集借用当前会话已授权的标签，不另开浏览器。

- [插件包](../../packages/plugins/src/modules/appweave/plugin.package.json)、[工具声明](../../packages/plugins/src/modules/appweave/keeco.yaml)与[上游锁](../../packages/plugins/src/modules/appweave/upstream.lock.json)
- [会话指南](../../packages/plugins/src/modules/appweave/guides/appweave.md)
- [引擎实现](../../packages/plugins/src/modules/appweave/engine)、[宿主实现](../../packages/plugins/src/modules/appweave/host)与[引擎栈来源](../../vendor/appweave/PROVENANCE.md)
- [织语 MCP 版退役记录](../../docs/integration/appweave-mcp-retirement.md)

## 在会话中使用

1. 在插件库的灵玑专区确认「灵玑•织语」已启用，在会话里选择它。安装和启用不代表用户已授权采集、业务操作或执行生成代码。
2. 说「用织语检查任务」。首次使用时 `appweave.setup` 把随应用分发的固定版本引擎解包到个人数据目录，不需要联网。
3. 打开目标网站并按需登录，说「用织语录制这次查询」。录制没有时长上限；操作完成后停止这次运行，录制随之收尾并保留证据。
4. 说「根据刚才的录制建模」。会话准备逐页任务、写入概念并收卷；数据库结构与语义映射使用宿主登记的数据源。
5. 技能收卷后说「安装这个技能」，再在会话中选择生成的插件、授权网站标签并授予权限。收卷和安装不代表业务可执行，以实际运行回执为准。

## 引擎栈

`vendor/appweave/` 保存封存的上游树，随桌面后端分发。上游锁随插件包封存并固定归档的摘要；首次使用时校验摘要、只解出普通文件、复核封存，并以原子改名准入。引擎每次加载都会逐文件复核封存。没有归档的开发宿主回退为按同一提交从公开源获取。

归档按上游自身的打包规则做了中性化，不含真实业务材料、文档、上游网页界面和开发依赖。重新构建：

```sh
npm run appweave:stack     # Node 24、Git、corepack，需要联网
```

把脚本输出的新摘要登记到上游锁和 `scripts/public-archive-checksums.json`。同一提交重新构建的归档不保证逐字节一致。

## 数据源

`appweave.database.probe` 只接受 `sourceRef`，拒绝由模型指定连接串、主机、数据库范围或 SQL。默认读取个人数据目录中的 `appweave/database-sources.json`（Unix 权限 `0600`）。每条记录含 `engine`（mysql、postgres、oracle）、`url`、必需的 `databases` 数组、可选的 `tables` 数组与 `profile`。真实连接串只能填写到该私有文件，不进入应用包、工具参数、文档或版本控制。每次探查都重新读取结构，不采集样例行；隔离验收可显式提供 `databaseSourcesFile`。

## 历史数据

原生版早期的 `appweave_plugin_recovery` 表和 `appweave-plugin-recovery` 迁移记录保留不动，当前宿主不再创建或写入它。

## 验证

```sh
# 归档解出的上游树；也可以用 prepare.mjs 准备一个封存的源码检出。
tar -xzf vendor/appweave/upstream-<提交>.tar.gz -C <目录>
APPWEAVE_UPSTREAM_ROOT=<目录> node --test integrations/appweave/tests/*.test.mjs

npm exec -- vitest run tests/appweave-installation.test.ts tests/appweave-stack.test.ts \
  tests/appweave-toolchain.test.ts tests/appweave-materialization.test.ts \
  tests/appweave-session-selection.test.ts tests/appweave.test.ts
```

测试使用临时 SQLite、附件目录和独立 Chromium。`tests/appweave-installation.test.ts` 启动完整的个人宿主：目录与选中、通过生产者工具安装生成插件、在系统隔离下经授权标签执行、停用、重启与恢复。真实数据库测试通过 `APPWEAVE_TEST_DATABASE_CONFIG` 使用一次性 PostgreSQL 数据库与只读账号；MySQL、Oracle 和其他桌面平台未做联合验收。真实模型端到端验收没有纳入这些用例。

上游源码与补丁采用 MulanPSL-2.0 授权，准备结果与归档包含上游 LICENSE。
