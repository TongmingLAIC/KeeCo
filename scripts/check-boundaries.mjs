// Architecture & dependency boundary guard.
//
// Two layers, both executable directly with plain node (no build step):
//   1. Textual guards kept from the original script (stack purity, YAML-only
//      configuration, Go exclusion).
//   2. AST guards (TypeScript compiler API — see lib/ast-imports.mjs) over a
//      file-level import graph. Import forms covered: static import (value and
//      `import type`), side-effect import, export-from (incl. `export * as ns`),
//      dynamic import('lit'), require('lit'), import-equals. Expression
//      specifiers (import(var)) are extracted but unresolvable — no rule fires
//      on them and that limitation is reported, not hidden.
//
// Boundary rules:
//   go-stack              no Go sources anywhere in the tree
//   yaml-config           apps/ and packages/ never read process.env / import.meta.env
//   pkg-imports-app       packages/** never references apps/** in any import form
//   contracts-browser     packages/contracts stays browser-safe as a CLOSURE:
//                         relative/alias imports may not escape the package and
//                         nothing transitively reachable may import Node
//                         builtins, Cordis, the database or other workspaces
//   core-vendor-sdk       packages/** must not bind a desktop shell / cloud
//                         vendor SDK. Applies to every package today because no
//                         package tier metadata exists yet — see TIER NOTE below
//                         before weakening it for future protocol/storage adapters.
//   client-browser        src/client browser production code (app/admin/features/shared)
//                         must only reach browser-safe code: the closure
//                         reachable from production files may not import Node
//                         builtins, Cordis, the database, or backend workspace
//                         packages, and relative/alias imports may not escape
//                         src/client. Test/tooling files are not roots, but
//                         once production code reaches a helper, that helper's
//                         imports are checked like any other member — directory
//                         placement alone exempts nothing. @keeco/contracts
//                         is allowed (it is the browser-safe public contract
//                         package; its own closure is verified above), as are
//                         the vendored frontend plugin packages.
//   client-shared-feature shared frontend infrastructure must not import feature
//                         implementations, including types; put transport and
//                         plugin UI contracts in their neutral shared owners.
//   legacy-backend-dep    no old Go backend / old RPC client dependencies
//                         (@tlaic/* outside the client's @keeco/shared alias,
//                         tlaic-*, grpc, connectrpc, cordis-runtime)
//   kernel-identity       no @deepseek-ai/* module references in apps/ or
//                         packages/ source and no @deepseek-ai/* deps in any
//                         workspace manifest — the vendored local kernel
//                         (@keeco/cordis and friends) replaced the DSH
//                         application runtime. Provenance comments stay
//                         legal; this is an AST/manifest check.
//   manifest-closure      workspace package.json dependency graphs respect the
//                         above (contracts → reviewed Zod packages only; core never reaches apps;
//                         client may depend on contracts + vendored plugin
//                         packages only)
//   *-sdk-boundary        official MCP/ACP/A2A SDK imports and manifest deps
//                         belong to their owning adapter package
//                         (packages/protocol-mcp|acp|a2a); business modules use
//                         the adapter contract. Tests may use independent SDK
//                         peers, as documented in the MCP SDK boundary README.
//
// TIER NOTE: architecture distinguishes core packages from platform adapters,
// but the repository carries no machine-readable tier metadata today. This
// guard deliberately applies the conservative rule set to every package rather
// than guessing exemptions. When a legitimate protocol or storage adapter
// needs a vendor SDK, add explicit per-package tier metadata (proposal:
// `keeco.tier: "adapter"` in its package.json, mapped in
// docs/architecture.md) and scope the allowance to that package — do not
// weaken the global rule.
//
// Existing violations in files this task does not own are recorded in
// KNOWN_VIOLATIONS with an owner and reason: they are still reported on every
// run but do not fail the gate — a precise per-file baseline, never a
// rule-level exemption. A KNOWN_VIOLATIONS entry that no longer matches a live
// violation is itself an error (stale-known). Any NEW violation fails the run.
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { bindingDirectories, collectCapabilities } from './plugin-capabilities.mjs';
import { checkFrameworkDependencies } from './lib/framework-dependencies.mjs';
import { checkPluginRemovals } from './lib/plugin-removals.mjs';
import { checkPluginDependencies, ownerOf } from './lib/plugin-dependencies.mjs';
import { hasServiceEnvironmentAccess } from './lib/environment-boundary.mjs';
import {
  extractModuleReferences,
  isSourceFileName,
  parseSource,
  readTsconfigAliases,
  readWorkspaceMap,
  relPath,
  resolveSpecifier,
  walkFiles
} from './lib/ast-imports.mjs';

const invokedAsCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
const args = process.argv.slice(2);

/**
 * Precise baseline for violations that predate this task in files owned by
 * other domains. Each entry must match exactly one live violation string.
 * Add entries only with an owner and a concrete reason.
 */
export const KNOWN_VIOLATIONS = [
  {
    // Upstream Cordis loader semantics: the parent process hands its shared
    // context to a linked loader through CORDIS_SHARED. That is an
    // inter-process Cordis protocol channel, not KeeCo service configuration
    // — KeeCo services read validated YAML only; the vendored loader is
    // preserved verbatim under the P01–P05 adoption rules.
    match:
      'packages/cordis-plugin-loader/src/platform-node.ts:0: yaml-config: services read YAML configuration, not environment variables',
    owner: 'runtime-kernel',
    reason:
      'vendored upstream loader reads process.env.CORDIS_SHARED (Cordis inter-process context protocol), not service config'
  },
  {
    // The memory plugin host is a Node-side process manager: it spawns uv with
    // the host environment so managed Python builds inherit the toolchain.
    // That is host process plumbing, not service configuration.
    match:
      'packages/plugins/src/modules/memory/host/managed-engine.ts:0: yaml-config: services read YAML configuration, not environment variables',
    owner: 'memory-plugin',
    reason:
      'Node host process spawns uv and propagates process.env to the child; service config itself stays in YAML'
  },
  {
    // The external-agent discovery process manager spawns provider executables:
    // it inherits the user environment and resolves cmd.exe through ComSpec so
    // provider CLIs launch the way the user's shell would. No service config
    // is read from the environment.
    match:
      'packages/plugins/src/modules/external-agents/executable-discovery.ts:0: yaml-config: services read YAML configuration, not environment variables',
    owner: 'external-agents',
    reason:
      'discovery host spawns provider executables with process.env and ComSpec; no service configuration is read'
  },
  {
    // Dev-only rcedit shim: resolving the Electron runtime binary is the
    // script's whole purpose (stamping the dev taskbar identity). It is a
    // maintainer tool, never shipped or imported by product code.
    match:
      'scripts/setup-dev-shell.mjs:51: desktop-boundary: Electron may only be imported from apps/desktop/src, not scripts/setup-dev-shell.mjs ("electron")',
    owner: 'desktop',
    reason:
      'dev-shell setup resolves the electron binary path to stamp the dev executable identity; maintainer tooling only'
  }
];

const CLOUD_OR_SHELL_SDK =
  /^(?:aws-sdk|@aws-sdk\/|@azure\/|@google-cloud\/|ali-oss|electron|@electron\/)/;
// The old system lives under the @tlaic npm scope and spoke its own RPC.
// Exception: @keeco/shared(/…) is the migrated frontend's self-referencing
// alias (src/client/tsconfig.json paths + vite alias → src/client/shared) —
// resolved through tsconfig paths here, allowed only inside the client tree.
const LEGACY_BACKEND = /^(?:@tlaic\/|tlaic[-/]|@grpc\/|grpc[-/]|@connectrpc\/|connectrpc[-/])/;
const LEGACY_FRONTEND_ALIAS = /^@keeco\/shared(?:\/|$)/;
const REMOVED_RUNTIME_PACKAGE = '@keeco/cordis-runtime';
// Browser-safe public contracts: legal for the frontend to consume; the
// contracts-browser closure check is what makes this allowance safe.
const CLIENT_ALLOWED_WORKSPACE = new Set(['@keeco/contracts']);
// Public slot types and React bindings are neutral UI infrastructure, not a product view.
// Their source imports are independently restricted below.
const CLIENT_UI_SOURCE = 'packages/client-ui/src/';
// A2UI 0.12 needs Zod 3 beside the main Zod 4 contract dependency. This exact
// npm alias resolves to zod@3.25.76 (package-lock.json); its root ESM export
// is index.js -> v3/external.js, with only relative JS imports, no runtime
// dependencies, Node builtins, process/Buffer access, or I/O. Restrict the
// allowance to that reviewed identity and root export, not arbitrary aliases
// or the unreviewed subpaths shipped in the same package.
const CONTRACTS_BROWSER_ALIASES = new Map([['zod-a2ui', 'file:../../vendor/zod-3.25.76-keeco.1']]);
// Portable SHA-256: reviewed pure JS implementation, pinned identity and entry.
const CONTRACTS_HASH_IDENTITY = '2.4.0';
const CLIENT_BROWSER_PREFIXES = [
  'src/client/app/',
  'src/client/admin/',
  'src/client/shared/',
  'src/client/features/',
  'src/client/components/'
];
const CLIENT_TEST_NOISE =
  /(?:\/|^)(?:test|tests|testdata|__tests__)(?:\/|$)|\.test\.[cm]?[jt]sx?$|\.spec\.[cm]?[jt]sx?$/;
const GRAPH_TREES = ['apps', 'packages', 'scripts', 'src/client'];

// Official protocol SDKs are owned by exactly one adapter package. Business
// modules must reach them through that adapter's contract instead of binding the
// SDK themselves; tests may use the SDK directly to stand up independent peers.
// Keep one row per SDK so a new adapter cannot silently escape the same guard
// that already protects the MCP boundary.
const PROTOCOL_SDK_OWNERS = [
  {
    prefix: '@modelcontextprotocol/',
    workspace: '@keeco/protocol-mcp',
    directory: 'packages/protocol-mcp/',
    adapter: '@keeco/protocol-mcp',
    rule: 'mcp-sdk-boundary',
    label: 'MCP SDK'
  },
  {
    prefix: '@agentclientprotocol/sdk',
    workspace: '@keeco/protocol-acp',
    directory: 'packages/protocol-acp/',
    adapter: '@keeco/protocol-acp',
    rule: 'acp-sdk-boundary',
    label: 'ACP SDK'
  },
  {
    prefix: '@a2a-js/sdk',
    workspace: '@keeco/protocol-a2a',
    directory: 'packages/protocol-a2a/',
    adapter: '@keeco/protocol-a2a',
    rule: 'a2a-sdk-boundary',
    label: 'A2A SDK'
  }
];

const protocolSdkOwner = (spec) =>
  spec ? PROTOCOL_SDK_OWNERS.find((owner) => spec.startsWith(owner.prefix)) : undefined;

const inClientBrowserTree = (rel) =>
  CLIENT_BROWSER_PREFIXES.some((prefix) => rel.startsWith(prefix));
const isClientProductionRoot = (rel) => inClientBrowserTree(rel) && !CLIENT_TEST_NOISE.test(rel);

export async function runBoundaryCheck(rootDir, { checkKnownViolations = true } = {}) {
  const violations = [];
  const push = (file, line, rule, message) => violations.push({ file, line, rule, message });
  const workspaceByPackage = await readWorkspaceMap(rootDir);
  const contractsBrowserDependencies = new Set(['zod']);
  const contractsWorkspace = workspaceByPackage.get('@keeco/contracts');
  if (contractsWorkspace) {
    const manifest = JSON.parse(
      await readFile(resolve(rootDir, contractsWorkspace.directory, 'package.json'), 'utf8')
    );
    if (manifest.dependencies?.['@noble/hashes'] === CONTRACTS_HASH_IDENTITY)
      contractsBrowserDependencies.add('@noble/hashes');
    for (const [alias, reviewedIdentity] of CONTRACTS_BROWSER_ALIASES)
      if (manifest.dependencies?.[alias] === reviewedIdentity)
        contractsBrowserDependencies.add(alias);
  }
  const aliasConfigs = await readTsconfigAliases(rootDir);
  const allFiles = await walkFiles(rootDir);
  let retiredClientPaths = {};
  try {
    retiredClientPaths =
      JSON.parse(await readFile(resolve(rootDir, 'scripts/client-ownership.json'), 'utf8'))
        .retiredPaths ?? {};
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const existingPaths = new Set(allFiles.map((file) => relPath(rootDir, file)));
  let retiredPluginPaths = {};
  try {
    retiredPluginPaths =
      JSON.parse(await readFile(resolve(rootDir, 'scripts/plugin-ownership.json'), 'utf8'))
        .retiredPaths ?? {};
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (const [retired, target] of Object.entries(retiredPluginPaths)) {
    if (existingPaths.has(retired))
      push(
        retired,
        0,
        'plugin-owner-location',
        `Implementation belongs to ${target}; retired paths must not contain implementations or forwarding modules.`
      );
    if (!existingPaths.has(target))
      push(
        'scripts/plugin-ownership.json',
        0,
        'plugin-owner-target',
        `Canonical implementation is missing: ${target}`
      );
  }
  for (const target of new Set(Object.values(retiredClientPaths))) {
    if (!existingPaths.has(target))
      push(
        'scripts/client-ownership.json',
        0,
        'client-owner-target',
        `Canonical implementation is missing: ${target}`
      );
  }
  // Explicit browser exports define ownership, not exemptions. Every declared
  // entry is checked even if no current screen imports it; its closure is checked too.
  const browserEntries = [];
  let providers = new Map();
  try {
    providers = collectCapabilities(
      [...existingPaths].filter((path) => !CLIENT_TEST_NOISE.test(path)).sort()
    );
  } catch (error) {
    push('packages/plugins/src/modules', 1, 'plugin-capability-declaration', error.message);
  }
  for (const provider of providers.values()) {
    if (provider.scope !== 'client') continue;
    for (const file of provider.files) {
      browserEntries.push(resolve(rootDir, file));
      if (file.includes('/portable/capabilities/')) {
        const output = bindingDirectories.server + '/' + provider.name + '.ts';
        if (existingPaths.has(output)) browserEntries.push(resolve(rootDir, output));
      }
    }
  }
  for (const meta of workspaceByPackage.values()) {
    for (const [key, entry] of Object.entries(meta.exports ?? {})) {
      if (!entry?.browser || key.includes('*')) continue;
      const resolved = resolveSpecifier(
        meta.name + (key === '.' ? '' : key.slice(1)),
        resolve(rootDir, 'package.json'),
        rootDir,
        workspaceByPackage
      );
      if (!resolved?.browserTarget) {
        push(
          `${meta.directory}/package.json`,
          0,
          'client-browser',
          `invalid browser source export ${key}`
        );
        continue;
      }
      browserEntries.push(resolved.browserTarget);
    }
  }
  // Vite glob entries need the same browser checks as explicit exports.
  const pluginClient =
    /^packages\/plugins\/src\/(?:modules|libraries)\/(.+?)(?:\/src)?\/client\/(.+)$/;
  const clientContribution = /^packages\/plugins\/src\/modules\/.+\/client\/contributions\/(.+)$/;
  const systemClient =
    /^packages\/plugins\/src\/modules\/system\/(?:android|ios|macos|windows|linux)\/[^/]+\/client\//;
  for (const file of allFiles) {
    const rel = relPath(rootDir, file);
    if (
      (systemClient.test(rel) ||
        (rel.startsWith('packages/plugins/src/libraries/') && pluginClient.test(rel)) ||
        clientContribution.test(rel) ||
        /^packages\/plugins\/src\/modules\/.+\/web-ui\.ts$/.test(rel)) &&
      isSourceFileName(file) &&
      !CLIENT_TEST_NOISE.test(rel)
    )
      browserEntries.push(file);
  }
  const browserOwnedEntries = new Set(browserEntries.map((file) => relPath(rootDir, file)));
  const browserOwnedDirectories = [...browserOwnedEntries]
    .filter((file) => /\/index\.[cm]?[jt]sx?$/.test(file))
    .map((file) => file.slice(0, file.lastIndexOf('/') + 1));
  const browserOwned = (file) => {
    const path = relPath(rootDir, file);
    return (
      pluginClient.test(path) ||
      browserOwnedEntries.has(path) ||
      browserOwnedDirectories.some((dir) => path.startsWith(dir))
    );
  };
  const clientAliasConfigs = aliasConfigs.filter(
    (config) => relPath(rootDir, config.directory) === 'src/client'
  );

  for (const file of allFiles) {
    const rel = relPath(rootDir, file);
    if (Object.hasOwn(retiredClientPaths, rel))
      push(
        rel,
        0,
        'client-owner-location',
        `Implementation belongs to ${retiredClientPaths[rel]}; retired paths must not contain implementations or forwarding modules.`
      );
    if (/^src\/client\/admin\/(?:pages|shells)\//.test(rel) && !CLIENT_TEST_NOISE.test(rel))
      push(
        rel,
        0,
        'console-owner',
        'Keep console pages and layouts inside their plugins. Share reusable presentation through the console library.'
      );
    if (/^src\/client\/features\//.test(rel) && !CLIENT_TEST_NOISE.test(rel))
      push(
        rel,
        0,
        'plugin-client-owner',
        'Retired features directory: plugin business belongs to its builtin client; platform composition belongs to app.'
      );
    if (file.endsWith('.go') || /^(?:go\.mod|go\.sum|go\.work)$/.test(file.split('/').pop() ?? ''))
      push(rel, 0, 'go-stack', 'Go is outside the stack');
    if (/^src\/client\//.test(rel) && /(?:^|\/)assistant\.css$/.test(rel))
      push(
        rel,
        0,
        'session-identity',
        'The retired Assistant stylesheet cannot be restored; Session owns its presentation.'
      );
    if (
      /^src\/client\//.test(rel) &&
      rel.endsWith('.css') &&
      /\.assistant[-_]/.test(await readFile(file, 'utf8'))
    )
      push(
        rel,
        0,
        'session-identity',
        'Retired Assistant presentation selectors cannot be restored.'
      );
    if (!isSourceFileName(file)) continue;
    if (/^(?:apps|packages|src\/client)\//.test(rel) && !CLIENT_TEST_NOISE.test(rel)) {
      const source = await readFile(file, 'utf8');
      // Retired writers may exist only in historical test fixtures.
      {
        const workWriter =
          /\b(?:INSERT\s+INTO|UPDATE)\s+(?:session_work_items|collaboration_work(?:_receipts)?)\b/i.test(
            source
          );
        const workSurface =
          /\b(?:class|function|const|interface)\s+(?:SessionWorkItem\w*|register(?:Session|Collaboration)?Work(?:Item)?Routes)\b/.test(
            source
          );
        if (workWriter || workSurface)
          push(
            rel,
            0,
            'retired-work-items',
            'Independent WorkItem tracking is retired; historical tables are not a production capability. See docs/runtime/WORK-ITEM-RETIREMENT.md.'
          );
      }
      const retiredModule =
        /(?:^|\/)assistant(?:-sessions?|-session-contracts)?\.(?:tsx?|css)$/.test(rel) ||
        rel.includes('/app/assistant/');
      const retiredDeclaration =
        /\b(?:class|function|const|interface|type)\s+(?:Assistant(?:Session|Activity|Submission|Goal|Artifact|Interaction|QueuedInput|Mode|Page|Reducer|Draft|Input|Controller|View|Event|Composer|Workspace)|assistant(?:Api|Session|Activity|Submission|Goal|Artifact|Interaction|QueuedInput|Mode|Page|Reducer|Draft|Input|Controller|View|Event|Composer|Workspace)|useAssistant)\w*/.test(
          source
        );
      const retiredRoute = /\b(?:path|to|href)\s*[:=]\s*['"]\/assistant(?:['"/])/.test(source);
      const retiredWriter = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+assistant_\w+/i.test(
        source
      );
      const retiredMode = /\b(?:mode|key)\s*:\s*['"]assistant['"]/.test(source);
      if (retiredModule || retiredDeclaration || retiredRoute || retiredWriter || retiredMode)
        push(
          rel,
          0,
          'session-identity',
          'Assistant product modules, declarations, routes and business writers are retired; use Session. Model protocol roles and immutable history are not product identities.'
        );
    }
    if (/^(?:apps|packages)\//.test(rel)) {
      const source = await readFile(file, 'utf8');
      if (hasServiceEnvironmentAccess(parseSource(file, source), rel))
        push(rel, 0, 'yaml-config', 'services read YAML configuration, not environment variables');
    }
  }

  // ---- file-level import graph ------------------------------------------------
  const graphFiles = [];
  for (const file of allFiles) {
    if (!isSourceFileName(file)) continue;
    const rel = relPath(rootDir, file);
    if (GRAPH_TREES.some((tree) => rel === tree || rel.startsWith(tree + '/')))
      graphFiles.push(file);
  }
  const edgesByFile = new Map(); // abs file → [{ ref, resolved }]
  const contributionSlots = new Set();
  const sourcesByFile = new Map();
  const relOf = new Map(); // abs file → repo-relative
  for (const file of graphFiles) {
    const rel = relPath(rootDir, file);
    relOf.set(file, rel);
    const sf = parseSource(file, await readFile(file, 'utf8'));
    sourcesByFile.set(file, sf);
    if (
      rel.startsWith('src/client/') &&
      !CLIENT_TEST_NOISE.test(rel) &&
      sf.text.includes('/client/contributions/')
    ) {
      const collect = (node) => {
        if (
          ts.isCallExpression(node) &&
          node.expression.getText(sf) === 'import.meta.glob' &&
          node.arguments.length &&
          ts.isStringLiteralLike(node.arguments[0])
        ) {
          const slot = /\/modules\/\*\*\/client\/contributions\/([\w.-]+\.ts)$/.exec(
            node.arguments[0].text
          );
          if (slot) contributionSlots.add(slot[1]);
        }
        ts.forEachChild(node, collect);
      };
      collect(sf);
    }
    const edges = [];
    for (const ref of extractModuleReferences(sf)) {
      const resolved = ref.specifier
        ? resolveSpecifier(
            ref.specifier,
            file,
            rootDir,
            workspaceByPackage,
            browserOwned(file)
              ? [
                  ...aliasConfigs,
                  ...clientAliasConfigs.map((config) => ({
                    ...config,
                    directory: rootDir,
                    baseUrl: resolve(config.directory, config.baseUrl)
                  }))
                ]
              : aliasConfigs
          )
        : null;
      edges.push({ ref, resolved });
      // P10 kernel identity: the DSH application runtime packages are gone
      // from the production import graph. Provenance comments and attribution
      // stay legal (this is an AST check — it only sees real module forms);
      // any import/export/dynamic-load form of @deepseek-ai/* under apps/ or
      // packages/ is a regression, whatever its resolution outcome — the
      // vendored kernel packages themselves carry none either.
      if (
        (rel.startsWith('apps/') || rel.startsWith('packages/')) &&
        ref.specifier?.startsWith('@deepseek-ai/')
      )
        push(
          rel,
          ref.line,
          'kernel-identity',
          `DSH application runtime module reference "${ref.specifier}" — the local kernel identity (@keeco/cordis & @keeco/harness/runtime/*) replaced these (P10)`
        );
    }
    edgesByFile.set(file, edges);
  }

  for (const file of allFiles) {
    const rel = relPath(rootDir, file);
    const contribution = clientContribution.exec(rel);
    if (contribution && !CLIENT_TEST_NOISE.test(rel) && !contributionSlots.has(contribution[1]))
      push(
        rel,
        1,
        'client-contribution-slot',
        'No client discovery slot matches ' + contribution[1]
      );
  }

  const frameworkDependencies = await checkFrameworkDependencies({
    rootDir,
    existingPaths,
    relOf,
    edgesByFile,
    sourcesByFile,
    pluginExports: workspaceByPackage.get('@keeco/plugins')?.exports,
    noise: CLIENT_TEST_NOISE,
    push
  });
  const pluginDependencies = checkPluginDependencies({
    providers,
    relOf,
    edgesByFile,
    sourcesByFile,
    pluginExports: workspaceByPackage.get('@keeco/plugins')?.exports,
    noise: CLIENT_TEST_NOISE,
    push
  });

  const pluginRemovals = providers.size
    ? await checkPluginRemovals({
        rootDir,
        workspaces: workspaceByPackage,
        existingPaths,
        providers,
        pluginDependencies,
        relOf,
        edgesByFile,
        sourcesByFile,
        pluginExports: workspaceByPackage.get('@keeco/plugins')?.exports,
        noise: CLIENT_TEST_NOISE,
        push
      })
    : [];
  for (const { owner, blockers } of pluginRemovals)
    for (const { file, line, capability, consumer } of blockers)
      push(
        file,
        line,
        'plugin-removal',
        'Removing ' + owner + ' breaks ' + consumer + ' via ' + capability
      );

  // ---- closures ----------------------------------------------------------------
  // BFS over runtime file edges (type-only imports are erased and do not count
  // as runtime reachability, though direct rules still flag them).
  function closure(roots, includeTypes = false, browser = false) {
    const predecessor = new Map();
    const visited = new Set(roots);
    const queue = [...roots];
    while (queue.length) {
      const file = queue.shift();
      for (const { ref, resolved } of edgesByFile.get(file) ?? []) {
        if (!resolved || (!includeTypes && ref.typeOnly)) continue;
        const target =
          resolved.type === 'file' ? resolved.target : browser ? resolved.browserTarget : null;
        if (!target) continue;
        if (visited.has(target)) continue;
        visited.add(target);
        predecessor.set(target, { from: file, ref });
        queue.push(target);
      }
    }
    return { visited, predecessor };
  }
  const chainTo = (predecessor, file) => {
    const links = [];
    let current = file;
    while (predecessor.has(current)) {
      const { from, ref } = predecessor.get(current);
      links.unshift(`${relOf.get(from) ?? from}:${ref.line}`);
      current = from;
    }
    return links.join(' ⇒ ');
  };

  const contractsRoots = graphFiles.filter((file) =>
    (relOf.get(file) ?? '').startsWith('packages/contracts/')
  );
  const contractsClosure = closure(contractsRoots);
  const clientRoots = graphFiles.filter((file) => isClientProductionRoot(relOf.get(file) ?? ''));
  const clientClosure = closure([...clientRoots, ...browserEntries], false, true);

  // Shared contracts and each replaceable component must not acquire the
  // execution engine through either runtime code or type-only helper imports.
  for (const [owner, forbidden] of [
    [
      'agent-protocol',
      ['agent-runtime', 'harness', 'agent-context', 'memory', 'model-gateway', 'model-adapters']
    ],
    [
      'harness',
      ['agent-runtime', 'execution-plane', 'monitor', 'plugins', 'model-gateway', 'model-adapters']
    ],
    ['agent-runtime', ['harness', 'execution-plane', 'monitor', 'plugins']],
    [
      'monitor',
      ['harness', 'agent-runtime', 'execution-plane', 'plugins', 'model-gateway', 'model-adapters']
    ],
    ['model-adapters', ['agent-runtime', 'harness', 'agent-context', 'memory', 'model-gateway']],
    ['model-gateway', ['agent-runtime', 'harness', 'agent-context', 'memory']],
    ['agent-context', ['agent-runtime', 'harness', 'memory', 'model-gateway', 'model-adapters']],
    ['memory', ['agent-runtime', 'harness', 'agent-context', 'model-gateway', 'model-adapters']]
  ]) {
    const directoryOf = (name) =>
      workspaceByPackage.get(`@keeco/${name}`)?.directory ?? `packages/${name}`;
    const roots = graphFiles.filter((file) =>
      (relOf.get(file) ?? '').startsWith(`${directoryOf(owner)}/`)
    );
    const dependencies = closure(roots, true);
    const reported = new Set();
    for (const file of dependencies.visited) {
      const rel = relOf.get(file) ?? '';
      const target = forbidden.find((name) => rel.startsWith(`${directoryOf(name)}/`));
      if (!target || reported.has(target)) continue;
      reported.add(target);
      push(
        rel,
        0,
        'agent-component-separation',
        `${owner} reaches ${target} through ${chainTo(dependencies.predecessor, file)}; use neutral agent-protocol contracts and composition-root wiring`
      );
    }
  }

  // ---- direct rules -------------------------------------------------------------
  for (const file of graphFiles) {
    const rel = relOf.get(file);
    const catalogRenderer =
      rel === 'src/client/app/pages/StandardPluginManagement.tsx' ||
      rel === 'src/client/app/pages/PluginMemberManagement.tsx' ||
      rel === 'src/client/app/pages/PluginLibraryPage.tsx' ||
      rel === 'src/client/app/pages/McpRegistry.tsx' ||
      rel === 'src/client/app/pages/PluginLibraryRecord.tsx' ||
      rel === 'src/client/app/pages/capabilities/MobileDeviceAccess.tsx' ||
      rel === 'src/client/app/pages/capabilities/MobilePluginDetail.tsx' ||
      rel === 'src/client/app/pages/ManagedPluginServicePanel.tsx' ||
      rel === 'src/client/app/plugins/catalog/PluginProductDetail.tsx' ||
      rel === 'src/client/app/plugins/catalog/PluginBundledContents.tsx';
    const modelServiceRenderer = [
      'src/client/app/model-services/ModelServiceCatalogPage.tsx',
      'src/client/app/model-services/ModelServiceConnectionDialog.tsx',
      'src/client/app/model-services/connectionUi.ts',
      'src/client/app/onboarding/ModelConnectionForm.tsx',
      'src/client/components/advanced/ProviderConnectionFields.tsx'
    ].includes(rel);
    const resourceRenderer =
      rel.startsWith('src/client/app/pages/plugin-resources/') && !CLIENT_TEST_NOISE.test(rel);
    const isPackage = rel.startsWith('packages/');
    const isContracts = rel.startsWith('packages/contracts/');
    const inContractsClosure = contractsClosure.visited.has(file);
    const inClientClosure = clientClosure.visited.has(file);

    // Check the production closure too: moving a generator into a helper or
    // aliasing randomUUID must not evade the frontend identity boundary.
    const clientChecked =
      inClientClosure || (inClientBrowserTree(rel) && !CLIENT_TEST_NOISE.test(rel));
    const runtimeHost = [
      'apps/api/src/desktop-file-plugins.ts',
      'apps/api/src/desktop-system-plugins.ts',
      'apps/api/src/desktop-notification-plugin.ts',
      'apps/api/src/desktop-system-audio.ts',
      'apps/api/src/personal/applications.ts',
      'apps/mobile/host/trusted-device-entries.ts',
      'apps/mobile/host/trusted-device-bundles.ts',
      'apps/mobile/host/device-handoffs.ts',
      'apps/mobile/host/mobile-device-discovery.ts',
      'apps/mobile/host/mobile-device-catalog.ts'
    ].includes(rel);
    const sharedView = [
      'src/client/app/mobileSystemEntry.ts',
      'src/client/app/pages/pluginDirectory.ts',
      'src/client/app/plugins/deviceSettings.tsx',
      'src/client/app/plugins/deviceRuntime.tsx',
      'src/client/shared/pluginUI/devicePresentations.ts',
      'src/client/app/session/callPresentation.ts',
      'src/client/app/session/RunTree.tsx',
      'src/client/app/session/SessionTimeline.tsx',
      'src/client/app/plugins/deviceApproval.ts'
    ].includes(rel);
    if (runtimeHost || sharedView) {
      const source = sourcesByFile.get(file);
      const visit = (node) => {
        if (
          ts.isStringLiteralLike(node) &&
          ((sharedView && /^device\.[a-zA-Z]+\./u.test(node.text)) ||
            /^(?:@keeco\/plugins\/)?(?:ios|android|windows|macos|linux)-[a-z]/u.test(node.text))
        ) {
          push(
            rel,
            source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
            'system-plugin-owner',
            'Register system-specific behavior on the owning plugin. Shared hosts and views consume its declared contribution.'
          );
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    if (clientChecked) {
      const sf = sourcesByFile.get(file);
      const zodBindings = new Set(
        sf.statements.flatMap((node) =>
          ts.isImportDeclaration(node) &&
          node.moduleSpecifier.text === 'zod' &&
          node.importClause?.namedBindings &&
          ts.isNamedImports(node.importClause.namedBindings)
            ? node.importClause.namedBindings.elements
                .filter((item) => (item.propertyName ?? item.name).text === 'z')
                .map((item) => item.name.text)
            : []
        )
      );
      const uuidGenerator = /^(?:randomUUID(?:v7)?|(?:generate|create)UUID|uuidv[1-8])$/i;
      const visit = (node) => {
        if (
          (catalogRenderer || resourceRenderer) &&
          ts.isBinaryExpression(node) &&
          [
            ts.SyntaxKind.EqualsEqualsToken,
            ts.SyntaxKind.EqualsEqualsEqualsToken,
            ts.SyntaxKind.ExclamationEqualsToken,
            ts.SyntaxKind.ExclamationEqualsEqualsToken
          ].includes(node.operatorToken.kind)
        ) {
          const key = ts.isStringLiteralLike(node.right)
            ? node.left
            : ts.isStringLiteralLike(node.left)
              ? node.right
              : undefined;
          if (
            key &&
            ts.isPropertyAccessExpression(key) &&
            ['builtin', 'hostKey', 'packageKey', 'brandKey'].includes(key.name.text)
          )
            push(
              rel,
              sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
              'plugin-detail-owner',
              'Select a plugin view through its contribution. The shared detail renderer must not branch on product identity.'
            );
        }
        if (
          modelServiceRenderer &&
          (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
          /^Model\//.test(node.text)
        )
          push(
            rel,
            sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
            'model-service-owner',
            'Read Model service behavior from its registration or plugin contribution, not its identity.'
          );
        const zodValidator =
          node.parent &&
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.name === node &&
          ts.isIdentifier(node.parent.expression) &&
          zodBindings.has(node.parent.expression.text) &&
          /^uuidv[1-8]$/i.test(node.text);
        const namedGenerator =
          ts.isIdentifier(node) && uuidGenerator.test(node.text) && !zodValidator;
        const computedGenerator =
          (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
          uuidGenerator.test(node.text) &&
          (ts.isElementAccessExpression(node.parent) || ts.isBindingElement(node.parent));
        if (namedGenerator || computedGenerator)
          push(
            rel,
            sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
            'client-uuid',
            'Frontend UUID generation is forbidden; consume owner-issued UUID v7 entity IDs and use non-UUID request correlation keys.'
          );
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    const systemOwner = ownerOf(rel);
    for (const { ref, resolved } of edgesByFile.get(file) ?? []) {
      const spec = ref.specifier;
      if (
        (systemOwner || runtimeHost || sharedView) &&
        resolved?.target &&
        !CLIENT_TEST_NOISE.test(rel)
      ) {
        const target = relPath(rootDir, resolved.target);
        const owner = /^packages\/plugins\/src\/modules\/(system\/[^/]+\/[^/]+)\//.exec(
          target
        )?.[1];
        if (owner && owner !== systemOwner)
          push(
            rel,
            ref.line,
            'system-plugin-dependency',
            'Use the generated registry for system contributions. Share portable device code through the device libraries.'
          );
      }
      if (
        rel.startsWith('packages/plugins/src/') &&
        (spec === '@keeco/execution-plane' ||
          spec?.startsWith('@keeco/execution-plane/') ||
          (resolved?.type === 'file' &&
            relPath(rootDir, resolved.target).startsWith('packages/execution-plane/')))
      )
        push(
          rel,
          ref.line,
          'plugin-host-dependency',
          'Plugin implementations consume explicit host ports; they must not import the execution host.'
        );
      if (
        catalogRenderer &&
        (spec?.startsWith('@keeco/plugins/') ||
          (resolved?.type === 'file' &&
            relPath(rootDir, resolved.target).startsWith('packages/plugins/')))
      )
        push(
          rel,
          ref.line,
          'plugin-detail-owner',
          'Render declared catalog data or use the catalog contribution registry. Product-specific UI belongs to the plugin.'
        );
      const owner = protocolSdkOwner(spec);
      if (/^(?:apps|packages)\//.test(rel) && owner && !rel.startsWith(owner.directory))
        push(
          rel,
          ref.line,
          owner.rule,
          `Use ${owner.adapter} adapters; official ${owner.label} imports belong to ${owner.directory.replace(/\/$/, '')}.`
        );
      if (
        rel.startsWith('src/client/shared/') &&
        !CLIENT_TEST_NOISE.test(rel) &&
        (resolved?.type === 'file' || resolved?.type === 'unresolved-relative') &&
        relPath(rootDir, resolved.target).startsWith('src/client/components/')
      )
        push(
          rel,
          ref.line,
          'shared-component-dependency',
          'Shared infrastructure cannot import or re-export UI components; components consume shared contracts and services.'
        );
      if (
        rel.startsWith('src/client/components/') &&
        !CLIENT_TEST_NOISE.test(rel) &&
        (((resolved?.type === 'file' || resolved?.type === 'unresolved-relative') &&
          (/^src\/client\/(?:app|admin|features)\//.test(relPath(rootDir, resolved.target)) ||
            (browserOwned(resolved.target) &&
              !relPath(rootDir, resolved.target).startsWith(CLIENT_UI_SOURCE)))) ||
          (resolved?.type === 'workspace' &&
            resolved.browserTarget &&
            resolved.name !== '@keeco/client-ui'))
      )
        push(
          rel,
          ref.line,
          'component-business-dependency',
          'Reusable components cannot depend on application features or plugin browser implementations; inject business views or share neutral primitives.'
        );
      if (
        rel.startsWith(CLIENT_UI_SOURCE) &&
        !CLIENT_TEST_NOISE.test(rel) &&
        !(
          (resolved?.type === 'external' && resolved.name === 'react') ||
          ((resolved?.type === 'file' || resolved?.type === 'unresolved-relative') &&
            relPath(rootDir, resolved.target).startsWith(CLIENT_UI_SOURCE))
        )
      )
        push(
          rel,
          ref.line,
          'client-ui-boundary',
          'The public client UI SDK may depend only on React and its own browser contracts.'
        );
      if (
        browserOwned(file) &&
        !CLIENT_TEST_NOISE.test(rel) &&
        (resolved?.type === 'file' || resolved?.type === 'unresolved-relative') &&
        /^src\/client\/(?:app|admin|features)\//.test(relPath(rootDir, resolved.target))
      )
        push(
          rel,
          ref.line,
          'plugin-browser-page',
          'Plugin browser implementations cannot import application pages; use shared contracts and reusable components.'
        );
      if (
        rel.startsWith('src/client/shared/') &&
        !CLIENT_TEST_NOISE.test(rel) &&
        (spec?.startsWith('@keeco/features/') ||
          ((resolved?.type === 'file' || resolved?.type === 'unresolved-relative') &&
            /^src\/client\/(?:app|admin|features)\//.test(relPath(rootDir, resolved.target))))
      )
        push(
          rel,
          ref.line,
          'client-shared-feature',
          'Shared frontend infrastructure cannot import feature implementations; keep API and plugin UI contracts in shared owners.'
        );
      const browserTarget =
        resolved?.type === 'workspace' ? resolved.browserTarget : resolved?.target;
      if (
        !CLIENT_TEST_NOISE.test(rel) &&
        rel.startsWith('src/client/app/') &&
        ((spec?.startsWith('@keeco/plugins/') && !spec.startsWith('@keeco/plugins/composition/')) ||
          (browserTarget &&
            relPath(rootDir, browserTarget).startsWith('packages/plugins/src/modules/')))
      )
        push(
          rel,
          ref.line,
          'client-plugin-assembly',
          'Discover plugin contributions by slot. Individual plugin imports belong in plugin directories.'
        );
      if (browserTarget && !CLIENT_TEST_NOISE.test(rel)) {
        if (
          (rel.startsWith('src/client/app/session/') ||
            rel.startsWith('src/client/app/genui/') ||
            rel === 'src/client/app/desktop/DesktopHome.tsx') &&
          (spec?.startsWith('@keeco/plugins/') ||
            relPath(rootDir, browserTarget).startsWith('packages/plugins/src/modules/'))
        )
          push(
            rel,
            ref.line,
            'session-plugin-owner',
            'Consume Session contributions from the host registry. Product UI, tool behavior and presentation belong to the owning plugin.'
          );
        const owner =
          /^packages\/plugins\/src\/modules\/(platform-console|tenant-console)\/client\/(.*)$/.exec(
            relPath(rootDir, browserTarget)
          );
        if (
          owner &&
          !rel.startsWith(`packages/plugins/src/modules/${owner[1]}/client/`) &&
          (pluginClient.test(rel) || rel.startsWith('src/client/'))
        )
          push(
            rel,
            ref.line,
            'console-owner',
            'Console implementations are loaded only from verified plugin releases.'
          );
      }
      if (
        rel.startsWith('src/client/shared/') &&
        !CLIENT_TEST_NOISE.test(rel) &&
        browserTarget &&
        /^packages\/plugins\/src\/modules\/.*\/client\//.test(relPath(rootDir, browserTarget))
      )
        push(
          rel,
          ref.line,
          'shared-plugin-business',
          'Shared infrastructure cannot import or re-export plugin business; consumers must import the owning plugin directly.'
        );
      if (
        clientChecked &&
        /^(?:uuid(?:\/|$)|uuidv[1-8](?:\/|$)|@lukeed\/uuid(?:\/|$))/.test(spec ?? '')
      )
        push(
          rel,
          ref.line,
          'client-uuid',
          'Frontend UUID libraries are forbidden; IDs are allocated by the data owner.'
        );
      const retiredWorkImport =
        spec === '@keeco/collaboration' ||
        spec?.startsWith('@keeco/collaboration/') ||
        spec === '@keeco/matter' ||
        spec?.startsWith('@keeco/matter/') ||
        (spec ?? '').includes('tests/helpers/retired-') ||
        ((resolved?.type === 'file' || resolved?.type === 'unresolved-relative') &&
          ['packages/collaboration/', 'packages/matter/', 'tests/helpers/retired-'].some((prefix) =>
            relPath(rootDir, resolved.target).startsWith(prefix)
          ));
      if (
        retiredWorkImport &&
        /^(?:apps|packages|src\/client)\//.test(rel) &&
        !CLIENT_TEST_NOISE.test(rel)
      )
        push(
          rel,
          ref.line,
          'retired-work-items',
          'Production cannot import retired Collaboration/Matter implementations or their historical test fixtures; use Session or the read-only legacy-history port.'
        );

      if (
        spec &&
        (/(?:^|\/)assistant(?:-sessions?)?(?:\.[cm]?[jt]sx?|\.css)?$/.test(spec) ||
          /(?:^|\/)app\/assistant\//.test(spec))
      )
        push(rel, ref.line, 'session-identity', `retired Assistant product import "${spec}"`);

      if (spec && (LEGACY_BACKEND.test(spec) || spec === REMOVED_RUNTIME_PACKAGE)) {
        const clientTree = inClientBrowserTree(rel);
        const legacy =
          spec === REMOVED_RUNTIME_PACKAGE ||
          (!clientTree && LEGACY_BACKEND.test(spec)) ||
          (clientTree && LEGACY_BACKEND.test(spec) && !LEGACY_FRONTEND_ALIAS.test(spec)) ||
          (!clientTree && LEGACY_FRONTEND_ALIAS.test(spec));
        if (
          legacy &&
          (isPackage ||
            rel.startsWith('apps/') ||
            rel.startsWith('scripts/') ||
            (inClientBrowserTree(rel) && !CLIENT_TEST_NOISE.test(rel)) ||
            inClientClosure)
        )
          push(
            rel,
            ref.line,
            'legacy-backend-dep',
            `legacy Go backend / RPC client dependency "${spec}" (${ref.kind})`
          );
      }

      if (spec && isPackage && !isContracts) {
        // packages → apps, in any import form, including unresolved relatives
        // and template heads pointing into apps/.
        const candidates = [
          resolved?.type === 'file' || resolved?.type === 'unresolved-relative'
            ? resolved.target
            : null,
          ref.templateHead ? resolve(dirname(file), ref.templateHead) : null
        ].filter(Boolean);
        const escapesApps = candidates.some(
          (target) =>
            relPath(rootDir, target).startsWith('apps/') ||
            (resolved?.type === 'workspace' && /^apps\//.test(resolved.directory))
        );
        const workspaceApp = resolved?.type === 'workspace' && /^apps\//.test(resolved.directory);
        if (escapesApps || workspaceApp)
          push(
            rel,
            ref.line,
            'pkg-imports-app',
            `package references app via ${ref.kind} "${spec}"`
          );
      }

      if (isContracts || inContractsClosure) {
        // Every member of the contracts closure must stay inside the package
        // and browser-safe; the escape itself and any Node-flavoured import
        // are violations with the chain that reached them.
        if (resolved?.type === 'file' || resolved?.type === 'unresolved-relative') {
          const targetRel = relPath(rootDir, resolved.target);
          if (!targetRel.startsWith('packages/contracts/')) {
            push(
              rel,
              ref.line,
              'contracts-browser',
              `contracts closure escapes to ${targetRel} via ${ref.kind} "${spec}"${
                inContractsClosure && !isContracts
                  ? ` (reached from ${chainTo(contractsClosure.predecessor, file)})`
                  : ''
              }`
            );
            continue;
          }
        }
        const forbiddenExternal =
          resolved?.type === 'builtin' ||
          resolved?.name === '@deepseek-ai/cordis' ||
          resolved?.name === 'pg' ||
          (resolved?.type === 'workspace' && resolved.name !== '@keeco/contracts') ||
          (resolved?.type === 'external' &&
            (!contractsBrowserDependencies.has(resolved.name) ||
              (CONTRACTS_BROWSER_ALIASES.has(resolved.name) && spec !== resolved.name) ||
              (resolved.name === '@noble/hashes' && spec !== '@noble/hashes/sha2.js')));
        if (spec && forbiddenExternal)
          push(
            rel,
            ref.line,
            'contracts-browser',
            `contracts must be browser-safe: ${ref.kind} "${spec}"${
              inContractsClosure && !isContracts
                ? ` (via ${chainTo(contractsClosure.predecessor, file)})`
                : ''
            }`
          );
      }

      if (!isContracts && isPackage && resolved?.type === 'external') {
        if (CLOUD_OR_SHELL_SDK.test(spec) || CLOUD_OR_SHELL_SDK.test(resolved.name))
          push(
            rel,
            ref.line,
            'core-vendor-sdk',
            `core packages must not bind a desktop shell or cloud vendor SDK ("${spec}")`
          );
      }

      // Desktop host boundary: Electron is the host shell, not a business
      // runtime. Only apps/desktop/src may import it, the shared protocol leaf
      // must stay compilable for the preload/browser, and the main process talks
      // to business code over the control channel instead of importing it.
      const isDesktopSource = rel.startsWith('apps/desktop/src/');
      const isElectronSpec =
        spec === 'electron' || spec?.startsWith('electron/') || spec === '@electron/remote';
      if (resolved?.type === 'external' && isElectronSpec && !isDesktopSource)
        push(
          rel,
          ref.line,
          'desktop-boundary',
          `Electron may only be imported from apps/desktop/src, not ${rel} ("${spec}")`
        );
      if (
        rel === 'apps/desktop/src/protocol.ts' &&
        (resolved?.type === 'builtin' || isElectronSpec)
      )
        push(
          rel,
          ref.line,
          'desktop-protocol-leaf',
          'protocol.ts is compiled by the preload and the renderer; keep it free of Node/Electron imports'
        );
      if (
        isDesktopSource &&
        resolved?.type === 'workspace' &&
        resolved.name !== '@keeco/contracts' &&
        !resolved.directory.startsWith('apps/desktop')
      )
        push(
          rel,
          ref.line,
          'desktop-boundary',
          `the desktop host must not import ${resolved.name} business code; use the private control channel`
        );
      if (
        rel === 'apps/api/src/host-key-provider.ts' &&
        ((resolved?.type === 'workspace' && resolved.name !== '@keeco/contracts') ||
          resolved?.type === 'external' ||
          ((resolved?.type === 'file' || resolved?.type === 'unresolved-relative') &&
            !relPath(rootDir, resolved.target).startsWith('packages/contracts/')))
      )
        push(
          rel,
          ref.line,
          'host-key-provider',
          `the host key provider may use only Node builtins and shared contracts; "${spec}" would pull Electron, Cordis or desktop code into the API`
        );

      // Restricted-device / mobile hosts (design E): both are thin adapters,
      // never business runtimes. The device host receives sensors, actions and
      // pairing as injected ports and must not pull workspace business code or
      // a Cordis kernel in; the mobile entry is bundled into a browser
      // container, so it must stay browser-safe.
      const isDeviceHostSource = rel.startsWith('apps/device-host/src/');
      const deviceHostForbidden =
        (resolved?.type === 'workspace' && resolved.name !== '@keeco/contracts') ||
        resolved?.name === '@deepseek-ai/cordis' ||
        resolved?.name === 'electron' ||
        resolved?.name === 'pg';
      if (isDeviceHostSource && deviceHostForbidden)
        push(
          rel,
          ref.line,
          'device-host-boundary',
          `the restricted-device host must not import ${resolved?.name ?? spec}; sensors, actions and pairing stay injected ports`
        );
      if (
        (rel === 'apps/device-host/src/protocol.ts' ||
          rel === 'apps/device-host/src/gateway-adapter.ts') &&
        resolved?.type === 'builtin'
      )
        push(
          rel,
          ref.line,
          'device-host-protocol-leaf',
          'the device protocol/frame adapter is shared with gateway adapters; keep it free of Node builtins'
        );
      const isMobileSource = rel.startsWith('apps/mobile/src/');
      if (
        isMobileSource &&
        (resolved?.type === 'builtin' ||
          (resolved?.type === 'workspace' && resolved.name !== '@keeco/contracts') ||
          resolved?.name === 'electron' ||
          resolved?.name === '@deepseek-ai/cordis')
      )
        push(
          rel,
          ref.line,
          'mobile-browser',
          `the mobile entry is bundled for a browser container and must stay browser-safe: "${spec}"`
        );

      if (spec && clientChecked) {
        // Relative/alias escapes out of src/client land the browser in
        // backend code; apply the backend rule to the resolved target.
        if (resolved?.type === 'file' || resolved?.type === 'unresolved-relative') {
          const targetRel = relPath(rootDir, resolved.target);
          const escaped =
            !targetRel.startsWith('src/client/') &&
            !targetRel.startsWith('packages/contracts/') &&
            !browserOwned(resolved.target);
          if (escaped)
            push(
              rel,
              ref.line,
              'client-browser',
              `browser code imports backend file ${targetRel} via ${ref.kind} "${spec}"`
            );
        }
        const backendWorkspace =
          resolved?.type === 'workspace' &&
          !CLIENT_ALLOWED_WORKSPACE.has(resolved.name) &&
          !resolved.browserTarget &&
          (resolved.directory.startsWith('packages/') || resolved.directory.startsWith('apps/'));
        const forbiddenVendor =
          resolved?.type === 'workspace' &&
          resolved.directory === 'src/client' &&
          !CLIENT_ALLOWED_WORKSPACE.has(resolved.name);
        const forbiddenExternalKeeCo =
          resolved?.type === 'external' && resolved.name.startsWith('@keeco/');
        if (
          resolved?.type === 'builtin' ||
          resolved?.name === '@deepseek-ai/cordis' ||
          resolved?.name === 'pg' ||
          resolved?.name === 'typescript' ||
          (resolved?.type === 'external' && CLOUD_OR_SHELL_SDK.test(spec)) ||
          backendWorkspace ||
          forbiddenVendor ||
          forbiddenExternalKeeCo
        )
          push(
            rel,
            ref.line,
            'client-browser',
            `browser runtime closure must stay browser-safe: ${ref.kind} "${spec}"${
              inClientClosure && !isClientProductionRoot(rel)
                ? ` (reached from production via ${chainTo(clientClosure.predecessor, file)})`
                : ''
            }`
          );
      }
    }
  }

  // ---- workspace manifest dependency closure -----------------------------------
  function reachable(name, edge, seen = new Set()) {
    if (seen.has(name)) return [];
    seen.add(name);
    const direct = (workspaceByPackage.get(name)?.deps ?? []).filter(edge);
    return [...new Set([...direct, ...direct.flatMap((dep) => reachable(dep, edge, seen))])];
  }
  for (const dep of reachable('@keeco/contracts', (dep) => dep !== '@keeco/contracts'))
    if (!contractsBrowserDependencies.has(dep))
      push(
        'packages/contracts/package.json',
        0,
        'manifest-closure',
        `public contracts must stay browser-safe (transitive dependency ${dep})`
      );
  for (const [name, meta] of workspaceByPackage) {
    for (const dep of meta.deps) {
      const owner = PROTOCOL_SDK_OWNERS.find(
        (candidate) => dep.startsWith(candidate.prefix) && name !== candidate.workspace
      );
      if (owner)
        push(
          `${meta.directory}/package.json`,
          0,
          owner.rule,
          `${name} must depend on ${owner.adapter} instead of the official ${owner.label}.`
        );
    }
    if (!meta.directory.startsWith('packages/')) continue;
    for (const dep of reachable(name, () => true))
      if (/^@keeco\/(?:(?:api|cli|client)(?:$|\/)|os-|device-|cloud-)/.test(dep))
        push(
          `${meta.directory}/package.json`,
          0,
          'manifest-closure',
          `core package reaches forbidden dependency ${dep}`
        );
  }
  // P10 kernel identity, manifest side: no workspace may declare an
  // @deepseek-ai/* dependency anymore — production imports already refuse
  // them (kernel-identity above), so a declared dep could only pull the
  // retired packages into the install graph.
  for (const [name, meta] of workspaceByPackage) {
    for (const dep of meta.deps)
      if (dep.startsWith('@deepseek-ai/'))
        push(
          `${meta.directory}/package.json`,
          0,
          'kernel-identity',
          `${name} still depends on the retired DSH package ${dep} — replace with the local kernel identity (P10)`
        );
  }
  const client = workspaceByPackage.get('@keeco/client');
  if (client)
    for (const dep of client.deps) {
      if (
        /^@keeco\//.test(dep) &&
        !CLIENT_ALLOWED_WORKSPACE.has(dep) &&
        !Object.keys(workspaceByPackage.get(dep)?.exports ?? {}).some(
          (key) =>
            !key.includes('*') &&
            resolveSpecifier(
              dep + (key === '.' ? '' : key.slice(1)),
              resolve(rootDir, 'src/client/package.json'),
              rootDir,
              workspaceByPackage
            )?.browserTarget
        )
      )
        push(
          'src/client/package.json',
          0,
          'manifest-closure',
          `frontend must not depend on backend workspace package ${dep}`
        );
    }

  // ---- known-violation baseline matching ---------------------------------------
  const rendered = violations
    .filter((v) => !v.rule.startsWith('plugin-removal'))
    .map(renderViolation);
  const matchedKnown = new Set();
  const presentFiles = new Set(allFiles.map((file) => relPath(rootDir, file)));
  for (const known of checkKnownViolations ? KNOWN_VIOLATIONS : []) {
    const matches = rendered.filter((line) => line === known.match);
    // The baseline documents THIS repository's state. A checked tree that
    // does not even contain the entry's file (an isolated fixture root)
    // cannot reproduce it, so staleness is only decidable where the file
    // exists — fixture runs never inherit the repo baseline.
    if (matches.length === 0 && presentFiles.has(known.match.split(':')[0]))
      violations.push({
        file: '<baseline>',
        line: 0,
        rule: 'stale-known',
        message: `KNOWN_VIOLATIONS entry no longer matches anything: ${known.match} (${known.reason})`
      });
    else matches.forEach((line) => matchedKnown.add(line));
  }
  return {
    violations,
    matchedKnown: [...matchedKnown],
    pluginDependencies,
    pluginRemovals,
    frameworkDependencies,
    stats: {
      graphFiles: graphFiles.length,
      contractsClosure: contractsClosure.visited.size,
      clientClosure: clientClosure.visited.size
    },
    isNew: (v) => !matchedKnown.has(renderViolation(v))
  };
}

export function renderViolation(v) {
  return `${v.file}:${v.line}: ${v.rule}: ${v.message}`;
}

if (invokedAsCli) {
  const rootIndex = args.indexOf('--root');
  const root =
    rootIndex >= 0 && args[rootIndex + 1]
      ? resolve(args[rootIndex + 1])
      : dirname(dirname(fileURLToPath(import.meta.url)));
  const jsonOutput = args.includes('--json');
  const result = await runBoundaryCheck(root);
  const fresh = result.violations.filter(result.isNew);
  if (jsonOutput) {
    console.log(
      JSON.stringify(
        {
          root,
          stats: result.stats,
          pluginDependencies: result.pluginDependencies,
          pluginRemovals: result.pluginRemovals,
          frameworkDependencies: result.frameworkDependencies,
          newViolations: fresh.map(renderViolation),
          knownViolations: result.matchedKnown,
          allViolations: result.violations.map(renderViolation)
        },
        null,
        2
      )
    );
  } else {
    const blocked = result.pluginRemovals.filter((row) => row.blockers.length);
    console.log(
      'Plugin removal checks: ' +
        result.pluginRemovals.length +
        ' owners, ' +
        blocked.length +
        ' blocked (' +
        blocked.filter((row) => row.blockers.some((b) => b.consumer === 'host')).length +
        ' affect the host).'
    );
    for (const line of result.matchedKnown) console.warn(`known violation (baseline): ${line}`);
    for (const v of fresh) console.error(renderViolation(v));
  }
  if (fresh.length > 0) {
    console.error(
      `${fresh.length} boundary violation(s). Fix them or, for pre-existing issues in files you do not own, add a precise KNOWN_VIOLATIONS entry with owner and reason.`
    );
    process.exitCode = 1;
  } else if (!jsonOutput)
    console.log(
      `Architecture guards passed (graph ${result.stats.graphFiles} files; contracts closure ${result.stats.contractsClosure}; browser closure ${result.stats.clientClosure}): Node-only stack, YAML configuration, import-form boundary rules, browser-safe closure verification, workspace dependency closure.`
    );
}
