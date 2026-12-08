<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/logo-dark.svg" />
    <img src="public/logo.svg" alt="KeeCo" width="300" />
  </picture>
</p>

<p align="center">Lin<strong>KeeCo</strong>-<br />Linkee-native open-source agent framework</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="#core-explorations">Core explorations</a> · <a href="#architecture">Architecture</a> · <a href="#standard-contracts-and-formats">Standard contracts</a> · <a href="#protocol-and-plugin-compatibility">Protocols</a> · <a href="#plugin-ecosystem">Plugins</a> · <a href="#quick-start">Quick start</a> · <a href="#contributing">Contributing</a> · <a href="#contributors">Contributors</a> · <a href="#licensing">License</a> · <a href="#about-us">About us</a>
</p>

## What is KeeCo?

**KeeCo is a Linkee-native open-source agent framework.** It uses conversations as the starting point for work and plugins to bring together models, skills, tools, memory and external systems. People and agents can continue work across sessions and hand it off within their permissions.

**Kee(p) Connect: maintain connections and continuity.** The **Co-** in Lin**KeeCo**- represents connection, composition, collaboration, co-creation and shared evolution. The project investigates continuity of personal context, task-specific capability composition, coordination among participants and the reuse of validated experience.

**[Cordis](https://github.com/cordiverse/cordis) is KeeCo's composition kernel.** Its design is based on [**Spatiotemporal Composability**](https://arxiv.org/abs/2608.25512): managing service scopes and component dependencies across the system, and component activation, resource registration and cleanup over time.

- **Context and Service**: expose service interfaces through contexts, supporting independent implementation and composition of models, tools, memory and other capabilities.
- **[DI · Dependency Injection](https://deepseek-harness.github.io/deepseek-harness/reference/cordis-primer)**: organize plugin assembly through explicit service dependencies, with activation and deactivation governed by dependency readiness.
- **Fiber and Effect**: manage the lifecycle of plugin instances, tool registrations and event listeners, with corresponding cleanup during teardown or reload.

KeeCo uses Cordis to organize conversations, the model gateway and plugin capabilities. The host is responsible for identity management, resource authorization and execution management. References: [Cordis primer](https://deepseek-harness.github.io/deepseek-harness/reference/cordis-primer) · [Research paper](https://arxiv.org/abs/2608.25512) · [KeeCo plugin authoring](docs/runtime/CORDIS-PLUGIN-AUTHORING.md).

KeeCo supports desktop and Web access. Personal local deployments use local data and user-configured model services; separate Web deployments provide accounts and shared resources. Most domain capabilities are provided through plugins that can be selected, configured and extended for specific tasks.

## Core explorations

KeeCo conducts research and engineering exploration in four areas: **personal agents, capability composition, collaboration and collective intelligence**. Lin**KeeCo**- connects contextual access, work continuity, capability composition, collaboration and experience reuse. The objective is to evaluate these mechanisms on concrete tasks and establish their conditions of applicability.

<a id="personal-agents"></a>

### Personal agents · Connection and continuity ![Connect：Testing](docs/assets/readme/connect-testing.svg) ![Continue：Experimental](docs/assets/readme/continue-experimental.svg)

Lin[**KeeCo**](#personal-agents)nnect investigates contextual connections among individuals, agents, materials and external systems as a foundation for capability discovery and resource access. KeeCo's local identity, conversations, file management and external integrations provide the current implementation base. Research focuses on preserving provenance, visibility and access permissions so that agents operate within a clearly defined context.

Building on these connections, Lin[**KeeCo**](#personal-agents)ntinue investigates continuity across conversations and tasks. Persistent conversations, task records and LinkeeMem integration support the retention and retrieval of prior work. Further exploration addresses the distinction between long-term memory and temporary context, the timing of retrieval, and mechanisms for users to inspect, correct and manage memory.

Validation uses tasks that span multiple conversations, such as research and document analysis, to assess constraint retention, recognition of outdated information and the effect of user corrections on subsequent behavior. Evaluation also considers the contribution of memory to task outcomes and users' ability to understand and control its use.

<a id="capability-composition"></a>

### Capability composition · Organizing capabilities around a task ![Testing](docs/assets/readme/testing.svg)

Lin[**KeeCo**](#capability-composition)mpose investigates task-specific capability composition, organizing models, skills, tools, plugins and memory into reusable configurations. Document research involves retrieval, citation and synthesis; code changes involve workspace access, execution and verification; external business operations require the relevant connections and authorization. KeeCo organizes these capabilities through conversation-level selection, Cordis plugins and the model gateway, with protocols such as MCP providing external tool access.

The research covers capability selection, input and output coordination, reuse of execution results and adaptation when capabilities are unavailable. Configurations and their provenance need to remain recorded and interpretable to support reproduction, transfer and improvement. Actual invocations remain subject to current authorization.

Evaluation will use controlled comparisons on fixed tasks to assess quality, time, cost and failure causes across model and plugin combinations. Reproducible configurations and process records will support analysis of each capability's contribution, the overhead introduced by composition and the applicability of working methods across tasks.

<a id="collaboration"></a>

### Collaboration · From shared understanding to shared outcomes ![Experimental](docs/assets/readme/experimental.svg)

Lin[**KeeCo**](#collaboration)llaborate investigates goal alignment and context sharing between people and agents, and among agents. KeeCo's conversations, materials and agent connections provide foundations for organizing task information and feedback. This direction examines shared understanding of goals, source materials and prior progress while preserving participant identity, visibility and resource permissions.

Lin[**KeeCo**](#collaboration)ordinate investigates task assignment, dependencies, execution tracking, human intervention and handoffs. The objective is to preserve the goals, evidence and progress needed by subsequent participants when tasks change, information is missing or execution fails. This includes clear responsibility, conditions for continuation and opportunities for users to redirect execution.

Lin[**KeeCo**](#collaboration)-create investigates the relationship between collaborative processes and work products, organizing discussion, tool execution and participants' contributions into documents, code and other editable outcomes. Document plugins provide editing and inspection capabilities. Further exploration addresses provenance, reasons for changes and review feedback to support continued revision and reuse.

Evaluation will use tasks involving multiple people or agents to assess information retention during handoffs, repeated work and waiting time, incorporation of user feedback, and the interpretability and continued usability of outcomes.

<a id="collective-intelligence"></a>

### Collective intelligence · Shared judgment and evolving experience ![Exploring](docs/assets/readme/exploring.svg)

Lin[**KeeCo**](#collective-intelligence)llective Intelligence investigates how participants with different knowledge, roles and methods form collective judgments that can be traced to evidence. Research includes independent analysis, evidence comparison, cross-review and synthesis. It examines the preservation of distinct perspectives, the evidential basis of conclusions and the effects of task allocation and communication on judgment quality.

Lin[**KeeCo**](#collective-intelligence)-evolve investigates the organization and transfer of validated experience into memory, skills or reusable workflows for personal agents and subsequent collaboration. Experience records need to specify provenance, conditions of applicability and validation procedures. Users also need mechanisms to review, correct or discontinue an approach to limit the continued propagation of unsuitable experience.

Evaluation will compare groups with individual agents on quality, time and cost, testing whether participant diversity and review mechanisms produce repeatable benefits. Experience transfer also requires evaluation across tasks to assess continued validity, changes in applicable conditions and the evidence supporting revisions to earlier methods.

**Stage key**: _Testing_ indicates an existing implementation undergoing behavioral and compatibility checks. _Experimental_ indicates evaluation of methods and outcomes on concrete tasks. _Exploring_ indicates research and mechanism design. Labels describe the current stage of each direction; plugin and platform availability is defined by the corresponding documentation and validation records.

![Core exploration directions and feedback paths](docs/assets/readme/core-explorations.svg)

These directions are connected within a shared workspace. Solid lines represent working relationships; dotted lines represent collective review and experience feedback paths that require further validation.

> Demonstrations, videos and experiment records will be published as research and development progresses.

## Architecture

Desktop and browser interfaces share the client and Session conversation system. The backend manages identity, execution, resource access and storage; the model gateway and plugin system integrate and organize specific capabilities.

![KeeCo architecture and deployment modes](docs/assets/readme/architecture.svg)

Personal local mode uses SQLite, local file storage and the operating system keychain. A browser can connect to the same local host. Web deployments configure PostgreSQL, attachment storage and account services independently. External model and tool services process the requests sent to them; availability depends on installation, configuration and authorization.

Developer references: [Architecture overview](docs/architecture-deployment.md) · [Plugin workspace](packages/plugins/README.md) · [Cordis authoring](docs/runtime/CORDIS-PLUGIN-AUTHORING.md) · [MCP](packages/protocol-mcp/README.md) · [A2A](packages/protocol-a2a/README.md) · [ACP](packages/protocol-acp/README.md)

<a id="capability-manifest-contract"></a>

## Standard contracts and formats

KeeCo uses standard contracts to connect **resource declarations, capability composition, package installation and execution**. The root-level `keeco.yaml` declares what a package ships, which resources it uses, and what the host checks before binding or calling them. The current authoring format is **`keeco.dev/v1alpha1`, an alpha project-level standard for KeeCo**.

[Detailed contract guide and minimal package](docs/standards/README.md) · [Manifest specification](docs/standards/keeco-manifest/v1alpha1/README.md) · [Complete field reference](docs/standards/keeco-manifest/v1alpha1/authoring.md) · [JSON Schema](packages/imports/src/local-preview/manifest/resource.schema.json)

### Contract layers and file formats

| Layer                         | Format                                                                     | Responsibility                                                                    |
| ----------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Resource declarations         | `keeco.yaml`, YAML 1.2 multi-document                                      | Resource identity, ownership, references, dependencies and native operations.     |
| Member implementations        | Agent / Workflow graph JSON, `SKILL.md`, MCP configuration, Cordis modules | Execution graphs, skill instructions, service connections and code.               |
| Distribution and installation | Manifest release directories, Bundle 1.1, Agent Plugins                    | Packaged files, host assembly, installation targets and revision bindings.        |
| External communication        | MCP, ACP, A2A                                                              | Connections to external tools or agents, capability negotiation and call results. |

Resources reference implementation files by path. Graph definitions retain their own format versions: `agent.tlaic.io/v1alpha1` for Agent and `workflow.tlaic.io/v1alpha1` for Workflow. Skills use Markdown with YAML frontmatter, and MCP configurations select a service from `mcpServers`.

### Packages and resources

The manifest uses YAML 1.2. Each document declares one resource, with `---` between documents. Every document requires `apiVersion`, a case-sensitive `kind` and `metadata.name`. The package has exactly one root resource with no owner. To declare a package release version, set `metadata.version` on the root to a SemVer version.

| Document field                          | Meaning                                                                                   |
| --------------------------------------- | ----------------------------------------------------------------------------------------- |
| `apiVersion`, `kind`                    | Declaration format version and resource kind.                                             |
| `metadata.name`, `namespace`            | Stable package-local identity, separate from display names and host installation IDs.     |
| `metadata.version`                      | Package release version declared by the root resource.                                    |
| `metadata.title`, `description`, `i18n` | Display name, description and localized text.                                             |
| `spec`                                  | Implementation paths, member relationships or operation interfaces for the resource kind. |

Within a package, a resource is addressed as `Kind/namespace/name`, for example `Agent/editorial/reviewer`. Each document declares its own namespace. The `default` namespace uses the shortened key `Kind/name`. The host assigns installation IDs.

| `kind`     | What the resource provides                                                                                                                         |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Plugin`   | Organizes packaged members. It can assemble Cordis modules with `spec.patches` and declare native operations with `spec.operations`.               |
| `Agent`    | Points to an agent graph with `spec.path`, declares native operations with `spec.operations`, or composes capabilities with `contains` and `uses`. |
| `Skill`    | Points `spec.path` to a `SKILL.md`. Its `name` must match `spec.sourceName` if set, or `metadata.name` otherwise.                                  |
| `Mcp`      | Points `spec.path` to an MCP configuration. Selects the `mcpServers` key given by `spec.sourceName`, or `metadata.name` if omitted.                |
| `Workflow` | Points `spec.path` to a workflow graph that defines execution order.                                                                               |

Implementation paths are relative to the package root and must resolve within the release. [Authoring guide for all five resource kinds](docs/standards/keeco-manifest/v1alpha1/authoring.md#五类资源)

### Ownership, references and dependencies

| Field               | Contract                                                                                                                                                                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `spec.contains`     | An Agent or Plugin declares the members it directly owns in its own package. Every non-root resource has exactly one direct owner, forming a single tree.                                                                                                    |
| `spec.uses`         | Any resource can reference members in its own package or a dependency by kind, namespace and name. Multiple consumers can share a member. If a short name matches both a local member and a dependency alias, use a mapping to select the source explicitly. |
| `spec.dependencies` | Only the root declares dependencies, keyed by alias. It can use a built-in or HTTPS manifest URL, or select an installed package by name and SemVer range. A `sha256:` release digest can pin a particular revision.                                         |

A local reference defaults to the consumer's namespace. An external reference defaults to the provider root's namespace. Set `namespace` on the reference to select a different namespace.

Here, `review-team` ships and uses a `reviewer` in the same namespace. The reviewer uses `code-review` as its local reference name for `Agent/keeco/codex` from the `codex-provider` dependency.

```yaml
apiVersion: keeco.dev/v1alpha1
kind: Agent
metadata: { namespace: editorial, name: review-team, version: 1.0.0 }
spec:
  contains:
    agents: [reviewer]
  uses:
    agents: [reviewer]
  dependencies:
    codex-provider: keeco://plugins/codex/keeco.yaml
---
apiVersion: keeco.dev/v1alpha1
kind: Agent
metadata: { namespace: editorial, name: reviewer }
spec:
  uses:
    agents:
      code-review: { dependency: codex-provider, namespace: keeco, name: codex }
```

### Operation interfaces and authorization contracts

Native Plugin and Agent resources declare interfaces in `spec.operations`, keyed by operation ID. Each operation uses `entry` to reference a Cordis assembly entry. The host uses these declarations to present capabilities and check their implementations.

| Field                                   | Meaning                                                                                 |
| --------------------------------------- | --------------------------------------------------------------------------------------- |
| `spec.patches`                          | Module assembly; an inserted entry's `id` is referenced by the operation's `entry`.     |
| `operations.<id>.kind`, `version`       | Operation kind and exact SemVer interface version.                                      |
| `operations.<id>.input`, `output`       | Input and output schemas, using inline definitions or packaged JSON Schema references.  |
| `operations.<id>.effect`, `permissions` | Declared effects and required resource, identity and service permissions.               |
| `spec.connections`, `identities`        | Service connection and identity declarations; the host manages credentials.             |
| `spec.platforms`                        | Supported operating systems or Web; the host also checks available native capabilities. |

The authoring fields `requiredFields`, `anyOfVariants` and `dialect` normalize to JSON Schema's `required`, `anyOf` and `$schema`. The [JSON data tools](examples/cordis/data-tools/keeco.yaml) show complete input and output declarations; the [Feishu manifest](packages/plugins/src/modules/feishu/keeco.yaml) combines connections, identities and permissions.

### Validation, installation and execution

1. **Import preview** validates document structure, the ownership tree and package-local references, then reads the packaged implementations. It reports duplicate names in the same kind and namespace, conflicting owners, unresolved local references and paths outside the package.
2. **Dependency binding** checks the declared source, package name, version range, release digest and the kind, namespace and name of each target member. The binding records the provider's installation ID and resolved revision for later calls and audits.
3. **Execution** requires a host that supports the capability. Native operations declare an ID, version, entry point and required permissions through `spec.operations`. The host checks each call against the current principal, installation and target resource. The example above describes resource relationships for preview. Running a review also requires a supported implementation and authorization.

After installing dependencies and building `packages/imports`, run these offline checks from the repository root against the complete five-kind example:

```sh
node scripts/protocols/check-keeco-manifest.mjs docs/integration/examples/feishu/keeco.yaml
node scripts/protocols/check-keeco-manifest.mjs --assemble docs/integration/examples/feishu
```

`apiVersion` governs manifest semantics, root `metadata.version` governs the package release, operation `version` governs the interface, and the release digest identifies its content. Installations and dependency bindings retain the selected revisions; each execution still requires current authorization. [Versioning and validation guide](docs/standards/README.md#校验与可复现样例)

[Full composition example](docs/standards/keeco-manifest/v1alpha1/authoring.md#通过清单地址组合能力) · [Codex task execution manifest](packages/plugins/src/modules/external-agents/codex/keeco.yaml) · [Kimi Work manifest for read-only local project and session access](packages/plugins/src/modules/external-agents/kimi-work/keeco.yaml)

## Protocol and plugin compatibility

KeeCo uses protocol adapters to connect external agents and tools, and plugin formats to import reusable capabilities. The table defines the scope of the current implementation. Protocol capabilities are negotiated when a connection is established; plugin capabilities depend on package contents and host support.

| Protocol or format                                                                                                       | Integration and supported scope                                                                                                                                                                                                              | References                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [**A2A**](packages/protocol-a2a/README.md) · **A**gent**2A**gent                                                         | Bidirectional A2A 1.0 adaptation: discover agents through Agent Cards and exchange tasks and streaming results through HTTP JSON-RPC and SSE.                                                                                                | [Adapter guide](packages/protocol-a2a/README.md)                                                                                                           |
| [**ACP**](packages/protocol-acp/README.md) · **A**gent **C**lient **P**rotocol                                           | ACP v1 client and agent roles with stdio connections, session interaction, permission requests and session resumption. Capabilities are negotiated during the handshake.                                                                     | [Adapter guide](packages/protocol-acp/README.md)                                                                                                           |
| [**ATI**](https://keeco.ac.cn/docs/app/agent-creation/)                                                                  | Included in the agent integration roadmap. The current guide marks it as awaiting connection; no operational integration flow is available. ![Exploring](docs/assets/readme/exploring.svg)                                                   | [Current integration status](https://keeco.ac.cn/docs/app/agent-creation/)                                                                                 |
| [**MCP**](packages/protocol-mcp/README.md) · **M**odel **C**ontext **P**rotocol                                          | Official SDK integration for tool services over stdio and HTTP, including discovery and invocation. The host manages connections, credentials and invocation authorization.                                                                  | [Adapter guide](packages/protocol-mcp/README.md)                                                                                                           |
| [**Agent Plugins**](https://agent-plugins.org/)                                                                          | Parse `plugin.json`, `skills/` and `mcp.json`; import and assemble supported Skill and MCP members while retaining provenance and diagnostics.                                                                                               | [Component admission](docs/integration/component-admission.md) · [KeeCo manifests and format conversion](docs/standards/keeco-manifest/v1alpha1/README.md) |
| [**DeepSeek Harness Plugins**](https://github.com/deepseek-ai/deepseek-harness) · **D**eep**S**eek **H**arness (**DSH**) | Recognize legacy DSH Bundle formats and adapt Cordis assembly. Client compatibility is limited to the service contracts and slots implemented by the current adapter. ![Partial compatibility](docs/assets/readme/partial-compatibility.svg) | [Component admission](docs/integration/component-admission.md) · [Client adapter scope](src/client/app/plugins/dshClientAdapter.ts)                        |

Integrated capabilities share installation management, conversation-level selection, permission checks and invocation records. Native plugin development is described in the [Cordis plugin guide](docs/runtime/CORDIS-PLUGIN-AUTHORING.md); licensing boundaries are described in the [plugin ecosystem](#plugin-ecosystem).

## Plugin ecosystem

KeeCo provides materials and memory management, document creation, business tools and external system connections through plugins. The host manages identity, installation, authorization, execution and resource access; plugins implement the corresponding domain functions. Users can select plugins for specific tasks, and developers can provide additional capabilities through the existing extension mechanisms.

- **KeeCo-developed plugins**: original code follows the project's AGPL-3.0-only license; included third-party code retains its existing terms.
- **Independent third-party plugins**: copyright remains with their developers or other rights holders, who choose and declare their licenses. Installation, redistribution, commercial use and support are governed by each plugin's terms.
- **Using and developing plugins**: review capabilities, dependencies and authorization requirements before installation. Developers can refer to the [plugin workspace](packages/plugins/README.md) and [Cordis guide](docs/runtime/CORDIS-PLUGIN-AUTHORING.md) to declare licenses, dependencies and required permissions.

Software licensing and runtime permissions are managed separately. Plugin integration grants no additional rights to code, models or external services. Copying KeeCo code or creating a combined work covered by the AGPL remains subject to the applicable obligations; see [plugin licensing boundaries](LICENSING.md#plugins-and-extensions).

## Quick start

Read the [safety and disclaimer notice](SAFETY.md#english) before use. KeeCo is provided as is under its license's warranty exclusions and liability limitations. Independently assess model output, plugins, tools and the permissions you grant. Report vulnerabilities privately through [SECURITY.md](SECURITY.md).

The development environment requires **Node.js 24** and **npm 11**. Retrieve the source, install dependencies and start the development environment with:

```sh
git clone https://github.com/TongmingLAIC/KeeCo.git
cd KeeCo
npm ci
npm run setup
npm run dev
```

The default command starts the personal desktop host at **<http://127.0.0.1:9900>**. `npm run setup` creates the local configuration while preserving existing settings. Platform prerequisites and Windows/WSL configuration are documented in [desktop development](apps/desktop/README.md); Linux browser dependencies are covered in [development setup](CONTRIBUTING.md#checks).

| Entry point                              | Command            |
| ---------------------------------------- | ------------------ |
| Desktop window                           | `npm run dev`      |
| Browser connected to the same local host | `npm run dev web`  |
| Desktop and browser together             | `npm run dev both` |

Stop the current development process before changing entry points. All three entry points share local identity and data. Browser access uses the application address rather than the Vite port directly.

After startup, configure an authorized model service, create a conversation and add the materials and capabilities required for the task. Model requests are sent to the configured provider services.

For a separate PostgreSQL deployment, see [Web development](CONTRIBUTING.md#debugging-the-account-backed-web-server).

## Contributing

The project welcomes contributions to code, documentation, translation, design, testing and research. Contributions to the four core exploration areas may include task designs, capability configurations, reproducible experiments and evaluations, including results that do not meet expectations or support an initial hypothesis.

- **Issues and proposals**: submit requirements, problem reports or improvement proposals through [GitHub Issues](https://github.com/TongmingLAIC/KeeCo/issues).
- **Code and documentation**: follow [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md), and submit changes through a pull request.
- **Experiment records**: provide task definitions, configurations, methods and results to support reproduction and further research.
- **Security reports**: use the private reporting process in [SECURITY.md](SECURITY.md).

Before submitting code, run `npm run check` with isolated test resources. GitHub is the project's contribution and review platform; [Gitee](https://gitee.com/tlaic-se/KeeCo) provides a read-only mirror. Related references are available in the [documentation index](docs/README.md).

## Contributors

<!-- ALL-CONTRIBUTORS-BADGE:START - Do not remove or modify this section -->

[![All Contributors](https://img.shields.io/badge/all_contributors-25-orange.svg?style=flat-square)](#contributors)
<!-- ALL-CONTRIBUTORS-BADGE:END -->

KeeCo follows the [All Contributors specification](https://allcontributors.org/en/project/specification/requirements/) to record and recognize contributions of all types and scales. The project acknowledges all contributors to its research, development and maintenance.

Additions, nominations and attribution corrections can be submitted through a [contributor request](https://github.com/TongmingLAIC/KeeCo/issues/new?template=contributor.yml). The process is described in the [recognition guide](CONTRIBUTING.md#recognizing-contributions), with categories defined in the [contribution emoji key](https://allcontributors.org/en/project/specification/emoji-key/).

<!-- ALL-CONTRIBUTORS-LIST:START - Do not remove or modify this section -->
<!-- prettier-ignore-start -->
<!-- markdownlint-disable -->
<table>
  <tbody>
    <tr>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/zhpeng24-tsinghua"><img src="https://avatars.githubusercontent.com/u/103248962?v=4&size=80" width="80px" height="80px" alt="zhpeng24-tsinghua"/><br /><sub><b>zhpeng24-tsinghua</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/ce4149eb1ec7014958ebc01c39ec17ab27cb1d74" title="Documentation">📖</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/ce4149eb1ec7014958ebc01c39ec17ab27cb1d74" title="Infrastructure (Hosting, Build-Tools, etc)">🚇</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/ce4149eb1ec7014958ebc01c39ec17ab27cb1d74" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/zjp-CN"><img src="https://avatars.githubusercontent.com/u/25300418?v=4&size=80" width="80px" height="80px" alt="zh-JP"/><br /><sub><b>zh-JP</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/efabbd3811719eaced6c3281ab9afa68bdc80dfa" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/efabbd3811719eaced6c3281ab9afa68bdc80dfa" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/zhpeng24"><img src="https://avatars.githubusercontent.com/u/37097636?v=4&size=80" width="80px" height="80px" alt="zhpeng24"/><br /><sub><b>zhpeng24</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/329cb2b6d4ae6e288b34bacf09f426c4b1d35b74" title="Documentation">📖</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/329cb2b6d4ae6e288b34bacf09f426c4b1d35b74" title="Tools">🔧</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/chinrw"><img src="https://avatars.githubusercontent.com/u/16910912?v=4&size=80" width="80px" height="80px" alt="chinrw"/><br /><sub><b>chinrw</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/3b6ec598a8a12011c421e30557dd1ed23bdf2932" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/3b6ec598a8a12011c421e30557dd1ed23bdf2932" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/jokemanfire"><img src="https://avatars.githubusercontent.com/u/26783504?v=4&size=80" width="80px" height="80px" alt="jokemanfire"/><br /><sub><b>jokemanfire</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/cd64c0d51de86fd92fc0db748bba52d254e7b6aa" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/cd64c0d51de86fd92fc0db748bba52d254e7b6aa" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/jxxralf"><img src="https://avatars.githubusercontent.com/u/106021140?v=4&size=80" width="80px" height="80px" alt="jxxralf"/><br /><sub><b>jxxralf</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/018975259f8723fde1bf161a947e5d4451ceabd1" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/wangmiao0668000666"><img src="https://avatars.githubusercontent.com/u/290215524?v=4&size=80" width="80px" height="80px" alt="wangmiao0668000666"/><br /><sub><b>wangmiao0668000666</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/13496783aa744c0d826f2da084002a5e8b2d889c" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/13496783aa744c0d826f2da084002a5e8b2d889c" title="Tests">⚠️</a></td>
    </tr>
    <tr>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/hburaylee"><img src="https://avatars.githubusercontent.com/u/64597510?v=4&size=80" width="80px" height="80px" alt="hburaylee"/><br /><sub><b>hburaylee</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/62a5980e20ec7abc7cf1f2559a0b4b8cad067aa3" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/110013873"><img src="https://avatars.githubusercontent.com/u/44796129?v=4&size=80" width="80px" height="80px" alt="110013873"/><br /><sub><b>110013873</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/66b4c842983b37b43da589d00982dbdd773f2b19" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/66b4c842983b37b43da589d00982dbdd773f2b19" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/LiuwqGit"><img src="https://avatars.githubusercontent.com/u/7065327?v=4&size=80" width="80px" height="80px" alt="LiuwqGit"/><br /><sub><b>LiuwqGit</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/2757b71476b8aaf7c2654f914adc36dad2f69b33" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/2757b71476b8aaf7c2654f914adc36dad2f69b33" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/zhangguiping-xydt"><img src="https://avatars.githubusercontent.com/u/275915537?v=4&size=80" width="80px" height="80px" alt="zhangguiping-xydt"/><br /><sub><b>zhangguiping-xydt</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/7365277b74c51177c7c9d074275017decb8301a0" title="Code">💻</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/WEB-05"><img src="https://avatars.githubusercontent.com/u/189466838?v=4&size=80" width="80px" height="80px" alt="WEB-05"/><br /><sub><b>WEB-05</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/2286b4833c164fbc0f378c7f64f9be93f93e3da0" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/2286b4833c164fbc0f378c7f64f9be93f93e3da0" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/Cosica"><img src="https://avatars.githubusercontent.com/u/63365345?v=4&size=80" width="80px" height="80px" alt="Cosica"/><br /><sub><b>Cosica</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/6f64e7127d1ed11fea59f17693be858f1fd1b45a" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/6f64e7127d1ed11fea59f17693be858f1fd1b45a" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/Alix-007"><img src="https://avatars.githubusercontent.com/u/267018309?v=4&size=80" width="80px" height="80px" alt="Alix-007"/><br /><sub><b>Alix-007</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/3dfb5bd1468c9b1a8ebfe0a749049793df5e4b34" title="Tests">⚠️</a></td>
    </tr>
    <tr>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/ly85206559"><img src="https://avatars.githubusercontent.com/u/12526624?v=4&size=80" width="80px" height="80px" alt="ly85206559"/><br /><sub><b>ly85206559</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/7e69017b1e98f04dd09b6a371bb747b56bc06abe" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/7e69017b1e98f04dd09b6a371bb747b56bc06abe" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/xialonglee"><img src="https://avatars.githubusercontent.com/u/22994703?v=4&size=80" width="80px" height="80px" alt="xialonglee"/><br /><sub><b>xialonglee</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/d9f21b2fde97f208fcbe6dc984808989db29c2b3" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/d9f21b2fde97f208fcbe6dc984808989db29c2b3" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/EvanLee88"><img src="https://avatars.githubusercontent.com/u/44671456?v=4&size=80" width="80px" height="80px" alt="EvanLee88"/><br /><sub><b>EvanLee88</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/8e08bb3cdf2147210fb87edc07b0fcbdee475705" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/8e08bb3cdf2147210fb87edc07b0fcbdee475705" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/SunnyShu0925"><img src="https://avatars.githubusercontent.com/u/265248434?v=4&size=80" width="80px" height="80px" alt="SunnyShu0925"/><br /><sub><b>SunnyShu0925</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/d9829eca540f744495c1c073da2f49b4e068e6a1" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/d9829eca540f744495c1c073da2f49b4e068e6a1" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/ZengWen-DT"><img src="https://avatars.githubusercontent.com/u/290981215?v=4&size=80" width="80px" height="80px" alt="ZengWen-DT"/><br /><sub><b>ZengWen-DT</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/43efc203b58bc95103235bd9e23dbca10a17aaa2" title="Code">💻</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/ralf003"><img src="https://avatars.githubusercontent.com/u/206904126?v=4&size=80" width="80px" height="80px" alt="ralf003"/><br /><sub><b>ralf003</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/1de2e011c76e2f2cfd859790636590f85ab59132" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/1de2e011c76e2f2cfd859790636590f85ab59132" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/mushuiyu886"><img src="https://avatars.githubusercontent.com/u/266724580?v=4&size=80" width="80px" height="80px" alt="mushuiyu886"/><br /><sub><b>mushuiyu886</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/de8a825d9b0385aafd5a50e31d6e4b9b0bc5f594" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/de8a825d9b0385aafd5a50e31d6e4b9b0bc5f594" title="Tests">⚠️</a></td>
    </tr>
    <tr>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/fauhbh"><img src="https://avatars.githubusercontent.com/u/127614928?v=4&size=80" width="80px" height="80px" alt="fauhbh"/><br /><sub><b>fauhbh</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/bdf3a756b8f61ee4005f25fc379b62d306c1839f" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/bdf3a756b8f61ee4005f25fc379b62d306c1839f" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/zwb1991318"><img src="https://avatars.githubusercontent.com/u/7835119?v=4&size=80" width="80px" height="80px" alt="zwb1991318"/><br /><sub><b>zwb1991318</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/9dc71788b76d58810606a6ad5100d8286b7ecff0" title="Code">💻</a> <a href="https://github.com/TongmingLAIC/KeeCo/commit/9dc71788b76d58810606a6ad5100d8286b7ecff0" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/sunlit-deng"><img src="https://avatars.githubusercontent.com/u/253064511?v=4&size=80" width="80px" height="80px" alt="sunlit-deng"/><br /><sub><b>sunlit-deng</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/4582707c54ebd0dd11bcbbe9d5a8672a76da0f0f" title="Code">💻</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/tangluxin"><img src="https://avatars.githubusercontent.com/u/19270720?v=4&size=80" width="80px" height="80px" alt="tangluxin"/><br /><sub><b>tangluxin</b></sub></a><br /><a href="https://github.com/TongmingLAIC/KeeCo/commit/7682e7bb47fc17b7fc011d91d6c1793bcccc5716" title="Code">💻</a></td>
    </tr>
  </tbody>
</table>

<!-- markdownlint-restore -->
<!-- prettier-ignore-end -->

<!-- ALL-CONTRIBUTORS-LIST:END -->

## Licensing

**Original code in KeeCo's core and KeeCo-developed plugins is licensed under AGPL-3.0-only. Commercial use is permitted subject to compliance with the license.** Files or components carrying their own licenses retain those terms. For closed-source distribution of AGPL-covered works, or uses that cannot meet applicable source-availability obligations, request a separate commercial agreement.

**Independent third-party plugin developers declare their own licenses and retain their respective rights.** KeeCo's open-source license or commercial agreement does not replace those terms. Integration must still comply with the licenses governing incorporated code and any combined work.

See [LICENSE](LICENSE) for the full terms and the [licensing guide](LICENSING.md#english) for plugin boundaries, commercial inquiries and contributor rights.

## Acknowledgements

KeeCo thanks the projects that provide implementation foundations, design references and development support, along with their authors, maintainers and communities.

| Project                                                             | Role in KeeCo                                                                               | Sources and integration notes                                                                                                                       |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| [OmniRoute](https://github.com/cheaper-inference/OmniRoute)         | Model protocol conversion, through codecs adapted into KeeCo's model adapters.              | [Source integration](packages/model-adapters/upstream/README.md)                                                                                    |
| [Cordis](https://github.com/cordiverse/cordis)                      | Plugin composition, service injection and lifecycle management.                             | [Plugin authoring](docs/runtime/CORDIS-PLUGIN-AUTHORING.md)                                                                                         |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | Upstream foundations for KeeCo's plugin-based agent runtime.                                | [Runtime provenance](docs/runtime/THIRD-PARTY-NOTICES.md)                                                                                           |
| [ZCode](https://github.com/zai-org/ZCode)                           | Adapted tool-result views and design references for tool summaries and permission rechecks. | [UI provenance](src/client/app/session/tool-presentation/provenance.md) · [Permission design](docs/integration/builtin-permission-plugin-design.md) |
| [LinkeeMem](https://gitee.com/tlaic/link-to-memory)                 | Long-term memory storage, recall and forgetting.                                            | [Embedded memory integration](vendor/linkeemem/README.md)                                                                                           |

KeeCo also acknowledges the use of [Codex](https://openai.com/codex/) and [Claude Code](https://code.claude.com/docs/en/overview) in development and documentation. Submitters and maintainers are responsible for reviewing, validating and accepting the resulting changes.

Third-party code retains its own licenses and copyright notices. See the [runtime notices](docs/runtime/THIRD-PARTY-NOTICES.md) and each component's license files.

## About us

**[Tongming Lake Center](https://tlaic.ac.cn/)** (北京通明湖信息技术应用创新中心) is a nonprofit research institution working on shared infrastructure for agent frameworks and an open operating-system ecosystem.

**[Linkee OS](https://linkee.tlaic.ac.cn/)** is an open-source agent operating-system framework led by the center, exploring infrastructure and software for collaboration among people, computing systems and connected things. KeeCo contributes to the ecosystem by connecting capabilities and applications and conducting applied research and engineering on personal agents, capability composition, collaboration and collective intelligence.

The project welcomes collaboration with researchers, developers, designers and users on research validation, plugin development and practical evaluation. Project discussions and contributions take place on [GitHub](https://github.com/TongmingLAIC/KeeCo). Institutional and ecosystem information is available from [Tongming Lake Center](https://tlaic.ac.cn/) and the [Linkee OS ecosystem portal](https://linkee.tlaic.ac.cn/).
