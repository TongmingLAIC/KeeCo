# Contributing

Read [AGENTS.md](AGENTS.md) before changing architecture or product behavior. Use Node.js 24, npm 11 and the npm lockfile. Keep changes focused, preserve unrelated workspace edits, and explain the user-visible result and verification in the pull request.

## Recognizing contributions

KeeCo follows the [All Contributors specification](https://allcontributors.org/en/project/specification/requirements/). Code, non-code and one-time contributions all count; there is no minimum commit count. We recognize work on personal agents, capability composition, collaboration and collective intelligence, including experiment designs and results that challenge an assumption.

KeeCo 遵循 All Contributors 规范，认可代码、非代码和一次性的贡献，不设提交次数门槛。个人智能体、能力组合、协作和群体智能的实验设计、复现与反例，同样值得记录。

| Contribution / 贡献                    | Examples / 示例                                                                         | All Contributors types                                          |
| -------------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Implementation / 开发                  | Features, plugins, tools / 功能、插件、工具                                             | `code`, `plugin`, `tool`                                        |
| Documentation / 文档                   | Guides, translations, examples / 指南、翻译、示例                                       | `doc`, `translation`, `example`                                 |
| Design / 设计                          | Interaction, accessibility, visual design / 交互、无障碍、视觉设计                      | `design`, `a11y`                                                |
| Experiments / 实验                     | Research questions, evaluation data, reproducible checks / 研究问题、评估数据、复现验证 | `research`, `data`, `test`                                      |
| Feedback / 反馈                        | Bug reports, ideas, user testing / 问题报告、想法、使用体验测试                         | `bug`, `ideas`, `userTesting`                                   |
| Community and maintenance / 社区与维护 | Reviews, answering questions, events, infrastructure / 评审、答疑、活动、基础设施       | `review`, `question`, `eventOrganizing`, `infra`, `maintenance` |

Use the [full contribution key](https://allcontributors.org/en/project/specification/emoji-key/) when another category fits better. All Contributors records attribution; it does not replace [KeeCo's license](LICENSING.md) or transfer copyright.

### Add or correct a credit

Open a [contributor request](https://github.com/TongmingLAIC/KeeCo/issues/new?template=contributor.yml), or include the credit in a pull request. You can nominate yourself or someone else. Include the preferred public name/profile, contribution types and a link or description of the work. A code commit is not required. Avoid private information, and report security work through [SECURITY.md](SECURITY.md) before agreeing on public credit.

添加或更正署名时，可[提交贡献者登记](https://github.com/TongmingLAIC/KeeCo/issues/new?template=contributor.yml)，也可以随 PR 一起提交。请提供公开署名与主页、贡献类型，以及相关链接或说明；可以登记自己或推荐他人，不要求有代码提交。安全相关贡献先按 [SECURITY.md](SECURITY.md) 私下沟通，再确认公开署名。

Maintainers verify the contribution and update [.all-contributorsrc](.all-contributorsrc), which generates the same contributor table in both README languages. The initial entries come from verified repository contributions; they are a starting point for recognizing work outside Git as well. Respect requests to correct or remove a public credit, and do not merge different accounts without confirmation from the contributor.

Keep `contributorsSortAlphabetically` set to `false` so the generator preserves the configured order. Place `zhpeng24-tsinghua` first and `zjp-CN` (displayed as `zh-JP`) second. Sort the remaining entries by the total added and deleted lines reported by GitHub's contributor statistics, descending; break ties by case-insensitive account name. Contributors without line statistics remain after counted entries, ordered by account name. This is a display rule, not a minimum contribution threshold or a measure of contribution quality or non-code work. When refreshing the list, verify new credits, preserve existing profiles and contribution types, and regenerate both README tables. Read the current contributors and line totals with:

```sh
gh api repos/TongmingLAIC/KeeCo/contributors --paginate --jq '.[] | [.login, .contributions] | @tsv'
gh api repos/TongmingLAIC/KeeCo/stats/contributors --jq '.[] | [.author.login, ([.weeks[] | .a + .d] | add)] | @tsv'
```

`zhpeng24-tsinghua` 固定第一，`zjp-CN`（展示名 `zh-JP`）固定第二；其余按 GitHub 贡献统计中的新增与删除行数之和降序排列，同量按账号名排序，没有行数统计的贡献者保留在名单后方。该统计按 GitHub 返回的文件变更口径，不用于评价贡献质量或非代码工作。更新时核实新增署名，保留既有资料和贡献类型，同步调整配置数组并重新生成两份 README 的贡献者表格，不合并不同账号。已确认属于 AI 工具的提交身份沿用下方工具致谢，不作为个人贡献者加入名单。

For a GitHub account, replace `USERNAME` and select the actual contribution types:

```sh
npx --yes all-contributors-cli@7.0.3 add USERNAME code,doc
npx --yes all-contributors-cli@7.0.3 generate
```

To credit someone without a GitHub account, add their preferred name and public profile manually to `.all-contributorsrc`, using a unique `login` identifier and the applicable types, then run `generate`. Check both README tables and submit the config and generated changes together through a PR. The CLI is pinned and configured not to commit automatically. This workflow does not require the All Contributors GitHub App.

维护者核对贡献后更新 `.all-contributorsrc`，运行上述命令同步生成中英文名单，并将配置和生成结果一并提交 PR。没有 GitHub 账号的贡献者也可手工登记公开署名与主页。署名更正或移除请求应予尊重；未经本人确认，不合并不同账号。

### AI-assisted contributions

AI-assisted work is welcome. The READMEs acknowledge Codex and Claude Code as development collaboration tools, separately from contributor account counts. Submitters remain responsible for understanding the proposed change, verifying its behavior and checking the rights to contributed material. Describe relevant tool assistance and verification in the PR when it helps reviewers assess the work; maintainers review and accept the resulting contribution.

欢迎使用 AI 协助开发、实验与文档工作。Codex 和 Claude Code 作为开发协作工具单独致谢；提交者仍负责理解改动、验证行为与确认材料权利，并在有助于评审时说明工具参与和验证情况。

### Agent skills

Add each new project skill only under `.agents/skills/<skill-name>/`. To make it available to Claude Code, add `.claude/skills/<skill-name>` as a relative symlink to `../../.agents/skills/<skill-name>`. Keep one copy of the skill and its supporting files; do not duplicate skill files under `.claude/skills/`.

新项目 skill 只放在 `.agents/skills/<skill-name>/`。如需供 Claude Code 使用，在 `.claude/skills/<skill-name>` 创建指向 `../../.agents/skills/<skill-name>` 的相对符号链接。技能文件及其配套文件只保留一份，不要在 `.claude/skills/` 下重复存放。

## Branches and pull requests

In the upstream repository, `main` is the integration branch and the default target for pull requests (PRs). Use `release` for release preparation and `master` for published code. All changes to these three branches, including version bumps and urgent fixes, must go through a PR. Direct pushes, force pushes and branch deletion are prohibited for all three.

`dev` is retired and read-only. Move outstanding work to `main` by December 30, 2026. On December 31 (UTC+8), the retirement task may delete the remote `dev` branch only after verifying that `main` contains its entire history, no open PRs (including drafts) use it as their source or target, and the archive tag `archive/dev-20261231` points to its exact tip. If a check fails, keep the branch read-only. See the [migration notice](https://github.com/TongmingLAIC/KeeCo/issues/2297).

When submitting a PR, name its source branch `<type>/<short-description>`. Choose the type that describes the main change. Write the description in lowercase letters and digits, with hyphens between words.

| Change                                     | Prefix      | Example                     |
| ------------------------------------------ | ----------- | --------------------------- |
| New feature or enhancement                 | `feature/`  | `feature/session-search`    |
| Bug fix, including urgent production fixes | `hotfix/`   | `hotfix/sidebar-focus-loss` |
| Documentation only                         | `docs/`     | `docs/contributor-branches` |
| Refactoring without a behavior change      | `refactor/` | `refactor/model-routing`    |
| Tests only                                 | `test/`     | `test/session-recovery`     |
| Tooling, dependencies or other maintenance | `chore/`    | `chore/update-test-runner`  |

Target `main` for normal PRs, including work previously staged on `dev`. Create the source branch from the latest target branch in the repository that will receive the PR. Push the source branch to your fork if you have read-only access upstream. For a fix targeting `release` or `master`, branch from that target, open the fix PR against it, and bring the fix back to `main` through a PR if it is still needed there.

## Repository mirrors

`gitee.com/tlaic-se/KeeCo` is a read-only mirror of this repository. Open pull requests and issues and review changes on GitHub. Maintainers refresh the mirror through Gitee's one-way sync from GitHub. Desktop release attachments are published to Gitee through `scripts/release/gitee-release.mjs`.

## Reporting and review

Open an issue in the repository that distributes your copy. Include the version, platform, steps, expected result and actual result. Send suspected vulnerabilities through [SECURITY.md](SECURITY.md).

For a pull request, identify the affected component and link the issue when one exists. The repository maintainers triage incoming changes and request a reviewer for the affected area. Track requests and replies on the pull request. There is currently no guaranteed review turnaround.

## Checks

Install dependencies with `npm ci` and run `npm run setup` in the test checkout. Set up the isolated database and Docker resources described below before running `npm run check`. This is the submission check and includes the backend and client suites, lint, type checks, builds and formatting.

`npm run setup` installs the pinned Chromium used by the session browser panel and browser integration tests. Use `npm run setup -- --config-only` when a job only needs the configuration or has already provisioned the browser. To install or repair it manually, run `npm exec --workspace @keeco/browser-use-playwright -- playwright install chromium`. Linux hosts additionally need the browser's system dependencies, which local setup does not install; the repository CI workflow shows the isolated database flags and the `--with-deps` install for that.

For a focused client check, `npm run frontend:check` exercises API, authentication, streaming and development-proxy behavior. `npm run test -w @keeco/client -- <test-path>` runs an individual suite.

For a focused unit test outside the client workspace, use `npm run test -- --project=unit <test-path>`. The root test command runs `build:test` first to generate artifacts required by a clean checkout. If invoking Vitest directly, run `npm run build:test` first.

Backend tests run with `npm test`. PostgreSQL suites require an isolated disposable database configured through the ignored `.local/test-database.yaml`; never point it at personal, shared development or production data. Some suites skip when that configuration is absent, so report skipped tests separately. Tests that support `KEECO_TEST_DATABASE_CONFIG` may select another isolated configuration explicitly; this variable is not supported by every historical suite. Prefer the shared private-schema helper for new PostgreSQL fixtures, and always clean up test schemas and attachments.

Linux verification defaults to GitHub-hosted `ubuntu-latest`. The hosted `scope` job measures its queue delay for this attempt, not the time spent waiting on dependencies. With `HYGON_OVERFLOW=true` and a wait of at least 60 seconds, eligible runs send preparation, source checks, client tests and client builds to `keeco-hygon`. When `HYGON_BACKEND_OVERFLOW=true` is also set alongside `HYGON_OVERFLOW=true`, eligible overflow runs additionally send `backend-tests` to the repository-scoped 16 GiB `keeco-hygon-backend` runner scale set (unsetting `HYGON_BACKEND_OVERFLOW` returns routine backend jobs to `ubuntu-latest` independently). Missing data or API errors keep jobs on GitHub. This decision precedes scheduling; it never moves queued jobs or duplicates a run.

For one backend canary, a writer can dispatch `verify.yml` on upstream `main` with `hygon_backend_canary` enabled. Only the backend matrix bypasses the queue and variable gates. The build runner selection and the dependency on source checks stay unchanged. To return to normal routing, start a new dispatch with the input off instead of re-running the canary.

Only same-repository PRs can use Hygon overflow. On fork PRs, jobs eligible for overflow stay on GitHub-hosted runners even after approval. Authors running their own same-repository PRs can qualify through write access or membership plus inclusion in `HYGON_TRUSTED_MEMBERS` (comma-separated logins). Other eligible same-repository PRs need independent approval from a writer on the current head commit. First-time contributors stay hosted. After approval, re-run all jobs to refresh the decision. Pushes and manual runs require a writer on an integration branch. Enable overflow only after validating runner capacity and enforcing trusted workflow access outside PR-controlled code. The routing step alone cannot prevent a modified workflow from requesting a runner label directly.

Full system CI assigns batches across ten backend shards, with up to ten running concurrently. Workers retain file-level Vitest JSON and batch receipts. Use **Re-run failed jobs** to retry missing or failed batches. Run a specific file locally with `npm test -- --project=serial tests/<file>.test.ts` or the corresponding unit project. Each backend job provisions its own PostgreSQL service and builds the sandbox image. It also installs `bubblewrap` when missing and probes actual user/network namespace creation before running tests; unavailable native isolation fails the job. The critical execution policy below covers the native sandbox and coding verifier. The independent deployment-image build starts after preparation so it does not delay the build artifact needed by every test shard.

The CI currently verifies the KeeCo system. A lightweight scope job reads both sides of the actual Git diff for PRs, pushes and merge groups. When a shallow checkout lacks the base commit, it attempts one fetch of that exact commit with a 60-second timeout; unavailable history still selects system verification. The source receipt is generated inside the deployment-image build from the files that build actually contains and is never committed, so a change to shipped files cannot conflict with another pull request through it. Changes under `packages/plugins/src/modules/` must rebuild `packages/plugins/src/composition/host-bundles.generated.ts`. `npm run setup` installs a pre-commit hook that regenerates the affected generated bundles from staged files. Use `git commit --no-verify` for a single commit or `KEECO_SKIP_GENERATED_HOOKS=1` for the session to skip the hook. Plugin-only changes run preparation and source checks. They schedule no backend queue, client test suite, client build or image job. Manual runs, shared contracts, dependencies, CI changes, backend changes, unknown paths and plugin changes mixed with host UI use the full system gate. The [scope classifier](scripts/ci/system-scope.mjs) defines the paths selected by each gate.

Impact selection also supports documentation and host UI changes. Markdown in the root contributor documents or `docs/` selects documentation validation and formatting. Host UI sources/assets under `src/client/app/` and `src/client/admin/` select all system client tests, the client build and related browser/cross-layer backend contracts, using two serial and two unit shards. Related contracts include direct client references and transitive test helpers, fixtures and build scripts; they retain the normal PostgreSQL, sandbox and browser resources. UI plus documentation retains the client build and documentation checks. Shared client code/components, authentication/permission/credential paths, configuration, dependencies, migrations and any unclassified file keep full system coverage. Documentation configuration or executable code also selects the full gate. Renames/deletions are classified from both sides of the Git diff; unavailable history and manual dispatch never guess a reduced scope.

The first impact tier keeps the common preparation/build artifact checks. Documentation changes skip backend/client test execution, SQLite, scanner and deployment-image jobs; UI changes skip unrelated backend tests and the dedicated SQLite/scanner/deployment-image jobs. The plan lists selected files and system files deferred by scope, separately from plugin-owned tests. Final verification recomputes the allowed suite definitions and requires exactly the jobs and test receipts selected by the scope: a selected job/report cannot be missing or skipped, and an out-of-scope job must be skipped. UI plans retain all critical client contracts and applicable critical backend contracts. Full system plans retain every critical backend contract. Changing the scope mechanism itself always selects full system CI. This is coarse impact selection, not a claim that arbitrary backend changes are safe to test in isolation.

System discovery omits plugin-owned product tests. The test plan records their paths separately and reconciles every included and deferred file against full Vitest discovery. Normal local Vitest commands retain their full suites. The temporary [test ownership inventory](scripts/ci/plugin-test-owners.json) identifies product tests still located outside their package. Changes to host code, plugin platform/loader, composition, catalog contracts, authorization, sandboxing and recovery retain system coverage. The shared Session service, agent platform, credential service and device-authorization flow also select system CI at their physical paths inside the plugin workspace. The system typecheck follows plugin exports and checks host call sites. Diagnostics located inside deferred product files are counted separately. The required client and image jobs bundle the actual application. Standalone production builds retain their full client typecheck. Public-source, documentation and ownership checks also inspect the complete delivery tree. Prefer placing new product tests with their plugin.

The application-permission matrix is divided into separate serial files so each group gets a fresh test process and releases its host module graphs at process exit. The [critical test policy](scripts/ci/critical-tests.mjs) defines the minimum passing case count for each group. Keep those groups isolated when adding scenarios.

Each system test file has one Linux job owner. The twelve standalone SQLite files and the external scanner files run only in their dedicated jobs, with the required storage and scanner resources; backend shards exclude them. Local `npm test` still discovers them. Preparation reconciles the union of backend, SQLite and scanner files against full backend discovery, and verification rejects files assigned to multiple jobs. The optional macOS scanner intentionally repeats the Linux scanner inventory to check a different platform.

The native process-recovery matrix runs in four files: admission and committed inputs (19 cases), model recovery (23), tool recovery (23), and continuation/response coordination (27). Each file has its own PostgreSQL schema and child-process cleanup. All 92 cases retain real SIGKILL, lease-expiry and recovery assertions. The critical execution policy requires every partition and its minimum passing case count; a skipped recovery assertion fails CI. Collect the cases with `vitest list --no-staticParse` when reviewing the shared registration helper; static parsing does not expand these parameterized suites.

The Office native-receipt permission matrix is divided by format: text/code/Markdown (9 cases), Word (6), spreadsheets (9), and presentations/PDF (10). Each of the 34 scenarios still starts a fresh personal-local host with temporary storage and independent keys. These host authorization contracts remain in system CI. The Docker project workspace flow is divided into file materialization/sync-back, Git API/native operations, and interrupted execution/history. Each file owns its PostgreSQL schema, accounts, attachments and Docker workspace; dependent commands remain ordered within the scenario. All seven files stay in the serial project, and the critical execution policy rejects missing partitions or skipped assertions. Git availability is required for the Git partition. Splitting lets CI schedule the files across serial shards without starting concurrent full hosts inside a worker; it does not replace real Docker execution with mocks.

The CI preparation job checks the generated bundles, builds the server and mobile trusted runtime once, and discovers the test files for every shard. Discovery starts Vitest once per working directory, project and filter set, then uses its configured sequencer for all shards in that group. Backend discovery partitions the complete project lists into deterministic batches shared by all workers. It does not execute test modules or change which tests run. Dependent jobs use the exact Node version resolved by preparation. Linux jobs restore that run's build using its immutable artifact ID and verify the commit, lockfile, Node version, platform and checksums before executing tests. The macOS scanner builds its own artifacts. CI typechecks system roots against the restored build. Use `npm run typecheck` for a standalone local check including plugin tests.

Each Vitest job uploads its JSON results and a receipt bound to the test plan, commit and workflow run. Failed assertions and module errors are also printed as soon as they finish, so long or cancelled shards retain diagnostic logs before their final report is available. Missing evidence fails the upload step. Final verification checks every expected shard and file, rejects missing reports and jobs with no passing assertions, and reports skipped and todo counts. Individual environment-dependent skips remain visible in the reports. Failed-job reruns use the latest report for each shard in the same run. Use **Re-run failed jobs** on a run of **KeeCo verification**, or run `gh run rerun RUN_ID --failed`. Build and plan artifacts are retained for two days; after they expire, rerun all jobs to regenerate them. `npm run test:ci` exercises the artifact and verification failure cases and is included in `npm run check`. CI reports are stored under the ignored `.local/ci` directory and uploaded as workflow artifacts.

For full system CI, the critical execution policy in `scripts/ci/critical-tests.mjs` keeps authentication, authorization, tenant isolation, migrations, storage, Docker workspaces, real Chromium and client permission contracts in the test plan and enforces their required case counts. Every SQLite and dedicated scanner file has the same requirement. An unexpected skip or todo in those files fails verification even if Vitest reports the shard as successful. The temporary [backend baseline list](scripts/ci/deferred-backend-tests.json) identifies individual cases deferred on hosted CI. Run the file with local Vitest to verify a fix, then remove the case from the list. The named macOS browser assertion, the four named Seatbelt sandbox assertions, the named AppWeave Seatbelt execution case and the opt-in public npm registry scenario are exempt in the Linux backend jobs. Linux must execute the sandbox refusal and no-host-fallback checks, plus the AppWeave installation/disable/restart lifecycle and generated-code refusal. Docker-specific project cancellation fixtures explicitly select Docker and keep their selected source directories outside hidden application storage. Repository worker integration runs in the serial lane with the other full API and Docker hosts. A successful Linux CI does not establish positive macOS Seatbelt behavior; run the macOS-specific suites on a compatible runner to validate that behavior. Other optional integrations, including real-model and separately configured browser-MCP acceptance, are reported as skipped and are not claimed as validated by this CI.

External package scanning supports Apple silicon macOS and glibc Linux x64 with `uname` in `/usr/bin` or `/bin`. Run `npm run test:scanner:install` after `npm ci` to install the pinned Gitleaks and Semgrep engines. The installer verifies the archives and every engine and library before installing or reusing the tools in `.local/app-store-scanner/tools`. On Linux, set `KEECO_TEST_EXTERNAL_SCANNER=1` to run tests that use the real engines. CI runs those tests on Linux with a disposable PostgreSQL database. Set the repository variable `ENABLE_MACOS_SCANNER` to `true` to also run them on an Apple silicon runner.

Project workspace and Git integration tests run commands inside Docker. Start a Docker daemon and build the runtime image before running the backend suite:

```sh
docker build -t keeco-project-runtime:local - < deploy/project-runtime.Dockerfile
```

The daemon must be able to bind-mount the checkout's `.local/project-runtime` directory. When using a Docker VM with restricted file sharing, set `KEECO_TEST_DOCKER_MOUNT_ROOT` to a writable scratch directory shared at the same absolute path. Each test creates and removes its own subdirectory.

CI runs a separate `local-sqlite` job with temporary SQLite stores for host identity, application authorization, session admission, scheduling and artifact recovery. Its test list is `sqliteFiles` in `scripts/ci/test-plan.mjs`. Backend shards each build the sandbox image and provision a disposable PostgreSQL service. For a full system run the `verify` job requires the source checks, SQLite contracts, client tests and builds, backend shards, deployment image and external scanner checks to pass. In a full system run, the macOS scanner may be skipped only when `ENABLE_MACOS_SCANNER` is not `true`; reduced scopes do not schedule it. Set the repository variable `ENABLE_WINDOWS_DESKTOP` to `true` to also run the SQLite contracts and the desktop host tests listed as `windowsDesktopFiles` in `scripts/ci/test-plan.mjs` on a GitHub-hosted Windows runner, followed by an unsigned installer build; the same skip rule applies. That job builds its own artifacts and runs no code sandbox: Windows has no native sandbox, and project commands there use the Docker project runtime. Report the commands actually run, failures, skipped suites and unverified acceptance scenarios. Deterministic adapters may test protocol, persistence and authorization logic; real-model behavior requires real calls through the authorized gateway.

## Debugging the account-backed Web server

Use the default SQLite desktop host when developing shared product behavior. Fresh checkouts keep its private profile beside the repository so a Coding Session can select the full checkout. With an existing in-repository profile, run `npm run setup -- --self-development` and start the separate host using the printed command. The existing profile and its sessions stay available through the original configuration. The following setup exercises the account service and its PostgreSQL adapter from a browser on the development machine.

Run `npm run dev web` to open the local SQLite application in the default browser. Desktop and browser development use the same trusted host, local owner and data root. The host opens the browser at its configured origin. Vite and the backend use the same service configuration. To test a PostgreSQL deployment, explicitly pass `npm run dev web -- --config config/web.local.yaml`. A separately launched Vite instance reads `config/web.local.yaml` when present, falling back to `config/local.yaml` and then `config/example.yaml`.

Use `npm run dev both` to open the desktop window and browser together. Local Web and desktop establish the same owner session without a cloud account or desktop approval. Opening the Vite port directly redirects to the application's configured origin, preserving the page path. Any local browser or development preview can use that address; sessions, attachments and WebSockets share the same origin. The desktop menu's Open in Browser action only opens this address.

For a fresh PostgreSQL development database, build the CLI with `npm run build:server` and apply migrations with `npm run db:migrate -- --config config/web.local.yaml`. Start the browser development stack with `npm run dev web -- --config config/web.local.yaml`. To run just the compiled backend, use `npm start -- --config config/web.local.yaml`. Restart Vite after changing the selected YAML configuration.

Direct browser requests, login and WebSockets use the selected Web API. Desktop browser requests continue through the desktop host's gateway. Verify both identity modes independently, and perform login acceptance against isolated test storage and cookies.

## Change boundaries

- Preserve authoritative entity IDs, ownership, permissions and persisted history. Applied database migrations are immutable; add forward migrations with a recovery plan.
- Keep shared UI behavior in shared components. Test loading, failure, retry, keyboard use and narrow layouts for affected paths.
- Include regression tests for behavioral bugs. Removing a retired implementation also requires checking routes, exports, dynamic loading, styles and tests.
- Keep actual environment settings, credentials, internal deployment instructions and acceptance evidence outside Git tracking. Public documentation may contain generic instructions and sanitized templates. Run `npm run check:documentation` and `npm run check:public-source` before submitting. The latter rejects local data, private-key material, symbolic links and new or changed archives. Review archive members and embedded metadata before updating their SHA-256 entries in `scripts/public-archive-checksums.json`.
- Follow [SECURITY.md](SECURITY.md) for vulnerabilities. Do not post secrets or private data in issues or pull requests.

New original contributions to AGPL-covered KeeCo core code and KeeCo-developed plugins are submitted under `AGPL-3.0-only`; preserve the applicable terms when modifying separately licensed components. Independent third-party plugin developers retain their rights and declare their own licenses, subject to the licenses of incorporated code and any covered combined work. A catalog contribution alone does not relicense the plugin implementation. Only submit work you have the right to contribute. Contributors retain their copyright. Submission alone does not grant commercial relicensing permission or transfer ownership; any additional rights needed for a commercial agreement must be obtained separately. See [LICENSE](LICENSE) and [the licensing guide](LICENSING.md).

Contributors retain the warranty exclusions and liability limitations available under the applicable licenses. Contributing, reviewing or answering questions does not by itself create additional contractual support or warranty obligations, or authorize commitments on another contributor's behalf. See the [safety and disclaimer notice](SAFETY.md#english).

贡献者保留适用许可证中的担保排除与责任限制保护。提交贡献、评审或答疑，本身不产生额外的支持或担保合同义务，也不授予代表其他贡献者作出承诺的权限，详见[安全与免责声明](SAFETY.md#中文说明)。

## Application storage boundary

Select one business database for each application instance. `storage.engine` may explicitly name `sqlite` or `postgresql`; existing configurations infer the engine from `personal.dataRoot` or `database`. Configuring both stores, or selecting an engine without its matching location, is rejected before startup. Storage selection does not grant an identity or permission.

Management pages, HTTP contracts, validation and authorization must remain shared. Inject storage ports into services and routes; keep engine-specific queries and transactions in adapters that borrow the application's database handle. Do not add local-only management pages or copy business handlers into a second backend. The shared management composition covers credentials, tenant and member administration, teams, quota policies, usage and billing reports, audit, tags, branding, login hosts, enterprise authentication settings, and operations monitoring. Model protocol graphs also use a common storage port. The monthly budget engine, receipt validation, durable outbox and reconciliation rules are shared; each engine commits receipts and quota settlement atomically. SQLite uses exact decimal arithmetic rather than floating-point SQL sums. A trusted local owner remains a local identity, with optional cloud connections; enabling management never fabricates a cloud account. Host-specific integrations are injected capabilities. Unassembled executors and external services report their actual availability through the shared contract.
