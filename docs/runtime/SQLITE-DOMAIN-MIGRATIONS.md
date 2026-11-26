# SQLite 域迁移策略

> 2026-11-12。本文描述个人本地（desktop/mobile）SQLite 存储的 schema 演进机制，与
> PostgreSQL 迁移树（`migrations/`，顺序 SQL 文件）是两套并行且互不替代的机制。

## 两种迁移树的分工

| 树                   | 引擎       | 形态                                       | 演进方式                        |
| -------------------- | ---------- | ------------------------------------------ | ------------------------------- |
| `migrations/`        | PostgreSQL | 顺序编号 SQL 文件（`0001`–`0401`，追加式） | `npm run db:migrate`（CLI）应用 |
| `migrations-sqlite/` | SQLite     | 仅 1 个文件 `0001_runtime_sessions.sql`    | **不是**通用迁移树，见下        |

`migrations-sqlite/` 只承载 A03 会话日志域的**原始 DDL 字节**：其内容与
`packages/plugin-platform/src/runtime-session-schema.ts` 导出的
`RUNTIME_SESSION_SCHEMA` 常量逐字一致（Node 与可信 portable host 共用同一份字节）。
新 SQLite schema **不要**往这个目录追加文件——SQLite 的 schema 演进不在文件树里，在代码里。

## SQLite 的实际演进机制：代码内域迁移（domain migrations）

每个业务域在代码中声明自己的迁移步骤序列，通过共享驱动统一记账：

- 声明侧：域包导出 `SCHEMA_VERSION` 常量 + 步骤语句列表，例如
  `packages/identity/src/sqlite-schema.ts`（`IDENTITY_SQLITE_SCHEMA_VERSION = 12`）、
  `packages/agent-runtime/src/store/sqlite-schema.ts`。
- 执行侧：`@keeco/storage` 的 `applyDomainMigrations`（`packages/storage/src/domain-migrations.ts`）
  在每次打开数据库时按版本号顺序补跑未应用步骤。
- 记账侧：驱动（`packages/storage/src/sqlite.ts` 的 `migrate()`）把版本和语句校验和
  写进库内两张表：`keeco_schema_versions(domain, version)` 与
  `keeco_domain_migrations(domain, version, checksum)`。

驱动在每次 `migrate()` 调用时强制：

1. **校验和不变**：同版本号重复运行必须给出完全相同的语句（SHA-256 记账），
   不一致拒绝（`sqlite_migration_checksum_mismatch`）——已发布步骤不可改写。
2. **不许跳版**：版本必须逐级 +1（`sqlite_domain_migration_gap`）。
3. **不许降级**：库版本高于运行时声明即拒绝（`sqlite_domain_schema_newer_than_runtime`）。
4. **迁移前备份**：每步迁移前做一次校验备份到 `<db>.migration-*` 临时目录，
   提交后更新备份记录——与 CONTRIBUTING 的"迁移需保留恢复路径"要求对应。

## 新增/修改一个 SQLite schema 的流程

1. 在域包的 schema 文件里**追加**新步骤（`version: N+1`），旧步骤语句保持逐字节不变。
2. 若是新建域：首次 `CREATE TABLE` 用 `IF NOT EXISTS`；声明本域依赖的其它域前置版本
   （参考 `agent-runtime` 对 `sessions` 域的"声明前置、不得代建表"约定）。
3. 与 PG 侧对齐：同一业务表的 SQLite 形状应在其 schema 文件头部注明对应的 PG 迁移号
   （如 `agent-runtime` 头注列出 `0002/0146/…/0261` 的镜像关系）。
4. 表的 DDL 唯一所有权：一个表只允许一个域 CREATE；跨域需要列变更时走属主域的新版本，
   不在消费方域里 ALTER。
5. CI 的 `local-sqlite` job（`.github/workflows/verify.yml`）在无 PostgreSQL 服务下验证
   本地存储与 host 契约；SQLite 侧行为改动应能在该 job 的测试清单中体现。

## 为什么不是文件树迁移

- 个人本地库是**单所有者单文件**（桌面 host 托管），驱动在打开时即可原子补跑，
  不需要独立的迁移执行器或 CLI 步骤。
- mobile 可信 host 不能引入 Node transport（`node:worker_threads`），域迁移声明必须
  以纯数据形式随域包走（`applyDomainMigrations` 因此只依赖 `./driver` 的可移植类型）。
- 校验和记账把"已应用步骤不可改写"的纪律放进运行时强制，而非依赖人工评审。
