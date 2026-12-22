# 部署形态、数据库引擎与前端交互

把「个人本机宿主 / Web 部署」两种形态、SQLite / PostgreSQL 双引擎、以及同一份
SPA 与后端的交互方式集中成一篇总览。实现状态以代码与可复现测试为准，本文提供
导航与决策依据；各节末尾给出代码锚点。

## 1. 两种部署形态

| 维度     | 个人本机宿主（personal-local）                    | Web 部署                                                |
| -------- | ------------------------------------------------- | ------------------------------------------------------- |
| 装配入口 | `apps/api/src/local-entry.ts`，各段在 `personal/` | `apps/api/src/app.ts`（`dist/index.js`），各段在 `web/` |
| 数据库   | SQLite（`node:sqlite`，单文件 + WAL）             | PostgreSQL（`pg` 连接池，独立 schema）                  |
| 账号体系 | 无——单一本机所有者（owner），loopback 信任        | 有——每人注册个人账号（managed 认证）                    |
| 认证模式 | `local-host`：自动引导本机所有者                  | `managed`：登录页 / 注册 / 找回密码                     |
| 典型场景 | 个人数据、本机智能体、连接本人设备                | 企业成员、共享模型目录、用量 / 配额 / 审计              |

每个应用实例选择一个业务数据库。`scripts/dev.ts` 在启动子进程前校验配置：

- 配置 `personal.dataRoot` 使用本机 SQLite 宿主。`npm run dev` 打开桌面窗口，
  `npm run dev web` 打开默认浏览器，`npm run dev both` 同时打开两者。三个命令默认
  读取 `config/local.yaml`，共用本机所有者、数据目录和 API。
- 使用 PostgreSQL 时，以 `npm run dev web -- --config <file>` 显式选择包含
  `database.connectionString` 的独立配置。`packages/config` 校验 PostgreSQL 连接地址，
  默认 schema 名为 `keeco`。`storage.engine` 可显式选择引擎，必须与所提供的存储位置匹配。

### 接入企业内网模型

先在企业控制台保存供应商和 API Key。从 `GET /api/v1/model-providers` 取得供应商记录的 `id`，`tenantId` 使用当前管理范围的企业 ID。在 API 和执行 Worker 使用的部署 YAML 中添加授权，然后重启这些进程。

```yaml
modelGateway:
  privateProviders:
    - tenantId: 01942f29-580e-7c54-81a1-1f4a8fb0a977
      providerId: 01942f29-580e-7c54-81a1-1f4a8fb0a978
      baseUrl: 'https://<模型服务域名>/v1'
      addresses: ['<允许连接的内网 IP>']
```

将示例值替换为实际的企业 ID、供应商记录 ID 和连接地址。域名必须列出允许连接的私网 IP，直接填写 IP 的连接地址可省略 `addresses`。私网 HTTPS 使用部署进程信任的证书。保存授权后，在供应商页面读取模型并验证实际推理。更换供应商记录或连接地址时，更新对应的部署授权。

磁盘余量策略（feat/disk-policy）：个人宿主启动预检不再看全盘比例，最低空闲要求由
数据根自身占用推导——`minFree = clamp(2 × dataRoot 实际占用, 1 GiB, 32 GiB)`，分级
`ok / warn / critical`；warn/critical 仅打日志并按 EC-08 设置 SQLite 写预留
（`min(256 MiB, ⌊free/4⌋)`），advisory 语义不变，从不拦截启动。实现与纯函数见
`packages/storage/src/dataroot.ts`，接线见 `apps/api/src/local-entry.ts`。

## 2. 数据库引擎：共享契约、双轨实现

核心原则（见 [CONTRIBUTING.md](../CONTRIBUTING.md)「存储端口」段）：管理页、HTTP
契约、校验与鉴权必须共享；存储端口注入服务与路由，引擎特定的查询和事务留在适配
器；**不得**添加本地专用管理页，也**不得**把业务处理器复制进第二后端。共享管理组
合在 `apps/api/src/management-application.ts`：凭据、租户与成员管理、团队、配额、
用量与账单、审计、标签、品牌、登录主机、企业认证、运维监控。

- 两份同构 schema：`packages/identity/src/sqlite-schema.ts`（确定性建表 + 播种）
  与 `migrations/*.sql`（PG 迁移账本，经 `npm run db:migrate` 应用）。
- 装配是 fail-closed 的：`web/` 各段中大量 `pool ? <PG 实现> : null`——依赖缺失时
  能力整体不装配，绝不以内存实现降级模拟。例：租户权限判定在资源授权面缺席时
  一律拒绝（`hasTenantPermission`）。
- 能力差异由此产生：企业邀请码（`EnterpriseCodeService`，PG-only）、角色改派
  （目录权威）等只存在于有连接池的装配；SQLite 宿主的管理面是「共享路由 + SQLite
  适配器」的子集。

## 3. 前端与后端的交互

**同一份 SPA 构建服务两种形态**。Web 形态由 API 进程同源托管静态产物
（`@fastify/static`，`dist/client`）；桌面宿主可托管同一产物，或经 `dev.ui`
代理到 Vite。浏览器与后端同源，无 CORS。

### 自举

SPA 首先请求 `/api/public/v1/auth-mode`：

- `local-host` → 自动引导本机所有者会话（`x-keeco-local-bootstrap` 头 + 受信
  loopback 源校验，`apps/api/src/local-host-auth.ts`）；
- `managed` → 渲染登录页，走账号体系。

### 两层凭据

1. **普通会话**：HttpOnly cookie（`config.identity.cookieName`）。
2. **管理控制台**：第二个 HttpOnly cookie `<cookie>_management`（15 分钟）。进入
   管理需显式选择**管理范围**（management scope）并通过
   `ManagementSessionService` 校验——管理授权与会话是两份独立凭据。

管理面请求由前端附加标记头：`x-keeco-credential-audience: management`、
`x-keeco-management-tab`（每个标签页独立凭据）、`x-keeco-management-scope`；
后端以 `managementOperation()` 判定路径族并执行管理凭据钩子
（`apps/api/src/management-credentials.ts`）。管理凭据过期应答
`403 management_session_required`，前端广播 `keeco:management-session-expired`
重新拉起管理入口。

### 角色投影

进入管理后，`ManagementCredentialBoundary` 用所选范围的成员角色覆盖界面内的当前
用户，菜单可见性由此驱动。前端 `src/client/shared/auth/rbac.ts` 的静态角色映射
**只决定入口可见性**，最终授权始终在后端逐请求判定。

### 能力差异的表达原则：诚实缺席（honest absence）

后端不假装支持缺席的能力，也不把缺席表述成权限不足；前端兜底文案按错误码分流：

| 语义           | 应答                                     | 例                                                                                                                         |
| -------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 业务操作未实现 | `501 business_operation_not_implemented` | 组织同步 / Excel 导入桩（`longtail.ts`、`residual.ts`）                                                                    |
| 部署级缺席     | `503 identity_unavailable`               | 本机宿主以 `codes: null` 挂载企业邀请码路由族（`enterprise-codes.ts`）；前端据此提示「当前部署不支持成员邀请」而非权限错误 |
| 概念缺席       | `404 personal_space` / `team_space`      | 成员 / 团队管理面在个人、团队空间不存在（`admin-surfaces.ts` 的 `requireOrgActor`）——是「没有这个概念」，不是「无权限」    |

## 4. 角色事实源与租户 kind

- **Web**：目录是唯一权威（`identity_roles` / `identity_role_permissions` / 按租户
  的角色分配），每次判定重读目录，写操作落审计；管理员经
  `POST /api/v1/users/roles/update`（`user.create` 门禁）改派成员角色。
- **本机宿主**：`LocalOwnerManagementAuthority` 常量投影——owner 与本机组织一律
  `tenant_admin`、平台范围 `system_admin`；没有可管理的角色目录，也没有改派通道。
- **租户 kind**（`identity_tenants.kind`：`personal` / `team` / `organization`）
  是「能力是否存在」的权威轴：成员管理面按 kind 判定概念缺席；企业邀请码领域层
  对非 `organization` 租户答 `not_organization`。

已知差异：Web 侧管理范围列表会过滤 `personal` 成员
（`packages/identity/src/management-sessions-pg.ts`）；本机宿主的范围包含 owner 的
personal 租户（以设备名展示），选择它进入企业管理会得到概念缺席应答。防呆方案
（范围携带 kind + 前端按 kind 收敛菜单）见下节。

## 5. 已知边界与待办

| 项                                   | 现状                                                                | 锚点                                                           |
| ------------------------------------ | ------------------------------------------------------------------- | -------------------------------------------------------------- |
| 企业邀请码                           | 仅 Web（PG）；本机答 `503 identity_unavailable`，前端说明部署限制   | `apps/api/src/enterprise-codes.ts`、`personal/identity.ts`     |
| 组织同步（飞书 / 钉钉）与 Excel 导入 | `501` 桩（模板仅表头）                                              | `apps/api/src/longtail.ts`、`residual.ts`                      |
| 角色改派 `roles/update`              | 仅 Web（目录权威）；本机未装配                                      | `web/platform-routes.ts` `registerIdentityAuthorizationRoutes` |
| 范围携带租户 kind、按 kind 收敛菜单  | 待办：本机 personal 范围误显企业控制台菜单                          | `ManagementScope`、前端导航                                    |
| 直接创建成员 `POST /api/v1/users`    | 全形态 `409 member_invitation_required`——账号由本人注册，企业不代建 | `apps/api/src/admin-surfaces.ts`                               |

## 6. 代码锚点索引

| 文件                                                                   | 内容                                                                                 |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `packages/config/src/index.ts`                                         | 部署配置 schema（`database`、`personal`、`identity`）                                |
| `scripts/dev.ts`                                                       | 形态互斥校验、dev 编排（编译 watch + 自动重启 + Vite）                               |
| `apps/api/src/app.ts`、`apps/api/src/web/`                             | Web 装配：连接池、fail-closed 组合、受保护前缀、静态托管                             |
| `apps/api/src/local-entry.ts`、`apps/api/src/personal/`                | 本机宿主装配：SQLite 存储、管理组合、邀请码 `codes: null`                            |
| `apps/api/src/host.ts`、`apps/api/src/shared-domains.ts`               | 主机接口（存储、当前用户及其数据所有者、权限）与两种宿主按同一顺序挂载的共用产品领域 |
| `apps/api/src/management-credentials.ts`                               | 管理凭据钩子、`managementOperation()`、范围不匹配防护                                |
| `packages/identity/src/management-sessions.ts`                         | 管理会话服务与范围契约                                                               |
| `packages/identity/src/management-authority-local.ts`                  | 本机角色投影                                                                         |
| `packages/identity/src/sqlite-schema.ts`                               | SQLite 建表与播种（与 `migrations/` 同构）                                           |
| `migrations/`                                                          | PG 迁移账本（`npm run db:migrate`）                                                  |
| `src/client/shared/api/credentialAudience.ts`                          | 前端管理面标记头与受众选择                                                           |
| `src/client/components/advanced/auth/ManagementCredentialBoundary.tsx` | 管理入口、范围选择、角色投影                                                         |
| `src/client/shared/auth/rbac.ts`                                       | 前端静态角色映射（仅入口可见性）                                                     |
| `deploy/compose.yaml`                                                  | 开发依赖（PostgreSQL、对象存储）                                                     |

## 7. 上手路径

- **默认 SQLite 桌面**：`npm run dev`——宿主 `http://127.0.0.1:9900`，Vite
  `9901`（详见根 [README.md](../README.md)）。
- **本机 SQLite 的浏览器入口**：`npm run dev web` 打开同一个宿主的应用地址。
- **Web + PostgreSQL**：`npm run infra:up` 起依赖 → 准备带 `database` 段的配置 →
  `npm run db:migrate -- --config <file>` → `npm run dev web -- --config <file>`。
  凭据与实例配置保存在 Git 忽略的本地文件中，不得提交（见
  [docs/README.md](README.md) 的边界规则）。
