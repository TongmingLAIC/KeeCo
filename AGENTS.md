# KeeCo contributor instructions

This file is the rulebook for people and agents working in the repository. Each rule lives here once; code, checks and other documents point to it instead of restating it.

## Build, submit, release

- Node.js 24 and npm 11. Install with `npm ci` and run `npm run check` against an isolated test database before submitting changes. Procedure: [CONTRIBUTING.md](CONTRIBUTING.md#checks).
- Work on the current branch, including new tasks and chats. Changes to upstream `dev`, `release` and `master` go through [pull requests](CONTRIBUTING.md#branches-and-pull-requests).
- Android production releases use the existing production signing identity and pass the [APK staging and official QR checks](apps/mobile/README.md#android-production-releases) before they are announced.
- Keep credentials, deployment-specific files, local operator records and private artifacts outside version control. Report security issues through [SECURITY.md](SECURITY.md).

## Identity and authorization

Preserve data ownership, identity, authorization and persistent references.

- **Account boundary** (accountId 边界): the account is the authoritative identity. Resolve every principal through the authoritative account directory and refuse when it cannot be resolved. Never key access by another id space; a legacy user id is only a membership and history reference.
- **Enterprise policy follows the specific resource and operation** (企业策略跟随具体资源及操作): enterprise use is judged at the moment of use against the exact sealed endpoint row and a live membership. A revoked or re-registered row never matches.
- **Enterprise revocation boundary** (企业资源撤销边界): revoking an endpoint invalidates every resource sealed to that endpoint id. Leases, tokens and tickets end at the fence rather than at their own expiry.
- A retrievable secret never appears in plaintext in a database or a backup; key material stays in the keyring.
- Entities receive lowercase UUID v7 IDs from the backend or trusted host through `@keeco/ids`. UI code consumes these IDs.
- Append database migrations and keep recovery paths for existing data.

## Architecture

- Reuse shared Session components and the existing Cordis, model gateway, resource authorization and audit paths.
- External integrations require explicit authorization. Setup and model debugging use real configured providers. Deterministic test adapters establish only the protocol or storage behavior under test.
- Personal data uses the personal-local desktop host and SQLite. Web deployments and PostgreSQL are configured separately.
- The plugin catalog renders the shared detail layout, declared data and host-owned installation and authorization controls. Product-specific views stay in their owning plugin, and active runtime views use the existing plugin surface. Register a shipped catalog contribution only for an interaction that needs a custom UI or must work before activation, and record the reason in the host.

## Interface

- Follow the [shared design tokens and page skeletons](docs/plans/2026-10-30-design-tokens-and-page-skeletons.md). Choose tab, filter and choice presentations for their task and content. Preserve real content, keyboard access, actionable failures and navigation context. Use the shared QRCode for downloadable and connectable resources.

## Comments, documentation, tests

- **Acceptance isolation** (验收隔离纪律): tests and acceptance runs use isolated throwaway storage, attachments and cookies, and receive their test resources explicitly. Nothing touches a daily database.
- Keep comments, documentation and tests to the minimum. A comment states only what the code cannot: a security, authorization or data invariant, or a non-obvious reason. A document teaches only what a reader needs in order to use or change the product.
- Leave history, plan and review references, migration provenance and restatements of the code out of comments and documents. Git holds the history.
- Put a rule where it is enforced — a check script, a schema, a type or a `keeco.yaml` manifest — rather than in prose.
- Tests cover behavior that production can reach. Delete a test together with the code it covers.

<!-- aoci:begin -->
## AOCI 仓库认知

本仓库接入 AOCI 认知层（机器绑定，本地运行）：`aoci.txt` 为认知索引，项目 `.mcp.json` 注册 `aoci` MCP 服务，运行态在 `.aoci/`；三者均不入版本库。

入口为 `aoci_rules` / `aoci_overview` / `aoci_maintain` / `aoci_update_entry` 四个 MCP 工具；仅当当前会话中这些工具实际可用时使用。工具不可用时按本文件其余指令正常工作，不视为违反本节。

会话合同、执行顺序、机器结构与判据、安全停点与故障恢复，全部以工具自身返回的 Guide、Schema 与 `--help` 为准；本文件不承载手册，也不重复其规则。
<!-- aoci:end -->
