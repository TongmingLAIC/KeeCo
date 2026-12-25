import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import ts from 'typescript';
import { parseAllDocuments } from 'yaml';
import { importedSymbols, lineOf } from './ast-imports.mjs';

const modules = 'packages/plugins/src/modules/';
const platform =
  /^packages\/(?:agent-(?:context|runtime|protocol)|cordis(?:-plugin-[\w-]+)?|harness|plugin-(?:platform|permissions|metadata)|connections|channels|model-gateway|identity|credentials|contracts)\/src\//;
const catalog = /^packages\/plugins\/src\/modules\/(?:catalog|index)\.ts$/;
const composition = /^packages\/plugins\/src\/composition\/(?!bindings\/)/;
const execution =
  /^packages\/execution-plane\/src\/(?:harness\/|(?:application-lane-guards|application-permission-declarations-core|native-agent-tools|web-application-call|session-run-port|session-advance|application-permission-port|capability-permissions-core|capability-plugins|capability-presentation|system-capability-catalog|session-tool-roles|session-internal-tools|tool-result-preview|delivery-reminder)\.ts$)/;
const client =
  /^src\/client\/(?:shared\/pluginUI\/|app\/(?:session\/|plugins\/|pages\/(?:CollaborationRunInvocationTrace|CollaborationInlineProcess|collaborationInvocationGroups|McpRegistry|PluginLibraryPage|StandardPluginManagement)\.tsx?$))/;

const businessAdapter =
  /^(?:apps\/[^/]+\/(?:src|host)|packages\/(?:execution-plane|automation|conversion|highlights)\/src)\//;
const hostAssembly =
  /^(?:apps\/(?:api\/src\/(?:composition\/|personal\/|web\/|(?:app|runtime|skill-providers|local-entry|local-builtin-tools|local-plugin-platform|local-plugin-engines|standard-plugin-[^/]+|custom-mcp-connector|plugin-market|plugin-host-capabilities)\.ts$)|cli\/src\/worker\.ts$|mobile\/host\/trusted-(?:entries|plugin-registry)\.ts$)|packages\/execution-plane\/src\/worker\.ts$)/;

const pluginPath = (path) =>
  path?.startsWith(modules) ? /^([^/]+)\//.exec(path.slice(modules.length))?.[1] : undefined;

function selector(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
    return node.argumentExpression.text;
}

// Cordis plugin declarations identify their own service, independently of host dispatch.
function declaresService(node) {
  const field = node.parent;
  return (
    ts.isPropertyAssignment(field) &&
    field.name.text === 'name' &&
    ts.isObjectLiteralExpression(field.parent) &&
    field.parent.properties.some(
      (method) => ts.isMethodDeclaration(method) && method.name.text === 'apply'
    )
  );
}

function comparedField(node) {
  const parent = node.parent;
  if (
    ts.isBinaryExpression(parent) &&
    ['===', '!==', '==', '!='].includes(parent.operatorToken.getText())
  )
    return selector(parent.left === node ? parent.right : parent.left);
  if (ts.isCaseClause(parent)) return selector(parent.parent.parent.expression);
  if (
    ts.isCallExpression(parent) &&
    ts.isPropertyAccessExpression(parent.expression) &&
    ['startsWith', 'endsWith', 'includes'].includes(parent.expression.name.text)
  )
    return selector(parent.expression.expression);
}

export async function checkFrameworkDependencies({
  rootDir,
  existingPaths,
  relOf,
  edgesByFile,
  sourcesByFile,
  pluginExports,
  noise,
  push
}) {
  const operations = new Set(),
    owners = new Set(),
    entries = new Set();
  for (const file of existingPaths) {
    if (!file.startsWith(modules)) continue;
    if (file.endsWith('/tool-permissions.json')) {
      const selected = JSON.parse(await readFile(resolve(rootDir, file), 'utf8'));
      for (const id of Object.values(selected.aliases ?? {}).flat())
        if (typeof id === 'string') operations.add(id);
    }
    if (
      file.endsWith('/contributions/tool.catalog.ts') ||
      file.endsWith('/contributions/host.profile.ts')
    ) {
      owners.add(pluginPath(file));
      const source =
        sourcesByFile.get(resolve(rootDir, file)) ??
        ts.createSourceFile(
          file,
          await readFile(resolve(rootDir, file), 'utf8'),
          ts.ScriptTarget.ESNext
        );
      function collect(node) {
        if (
          ts.isPropertyAssignment(node) &&
          node.name.text === 'id' &&
          file.endsWith('/contributions/host.profile.ts') &&
          ts.isStringLiteralLike(node.initializer)
        )
          entries.add(node.initializer.text);
        if (
          ts.isPropertyAssignment(node) &&
          node.name.text === 'capabilities' &&
          ts.isArrayLiteralExpression(node.initializer)
        ) {
          for (const entry of node.initializer.elements) {
            const id = ts.isObjectLiteralExpression(entry)
              ? entry.properties.find((p) => p.name?.text === 'id')?.initializer
              : entry;
            if (id && ts.isStringLiteralLike(id)) operations.add(id.text);
          }
        }
        ts.forEachChild(node, collect);
      }
      collect(source);
    }
    if (!file.endsWith('/keeco.yaml')) continue;
    const owner = pluginPath(file);
    for (const doc of parseAllDocuments(await readFile(resolve(rootDir, file), 'utf8'), {
      logLevel: 'silent'
    })) {
      if (doc.get('kind') !== 'Plugin') continue;
      const { spec, metadata } = doc.toJS();
      if (owner) owners.add(owner);
      if (metadata?.name) owners.add(metadata.name);
      for (const patch of spec?.patches?.insert ?? []) if (patch.id) entries.add(patch.id);
      for (const [id, operation] of Object.entries(spec?.operations ?? {}))
        if (operation?.kind === 'application' && id.includes('.')) operations.add(id);
    }
  }
  const prefixes = new Set([...operations].map((id) => id.split('.')[0] + '.'));
  const references = [];
  for (const [abs, rel] of relOf) {
    if (
      noise.test(rel) ||
      (rel.endsWith('.generated.ts') &&
        /^\/\/ Generated .*?by (?:scripts\/)?build-plugin-bundles\.mjs/.test(
          sourcesByFile.get(abs)?.text
        )) ||
      !/^(?:packages|apps|src\/client)\//.test(rel)
    )
      continue;
    if (rel.startsWith('packages/plugins/') && !catalog.test(rel) && !composition.test(rel))
      continue;
    const kernel = platform.test(rel);
    const assembly = hostAssembly.test(rel);
    const adapter = businessAdapter.test(rel);
    const source = sourcesByFile.get(abs);
    const framework =
      kernel ||
      execution.test(rel) ||
      client.test(rel) ||
      catalog.test(rel) ||
      composition.test(rel);
    for (const { ref, resolved } of edgesByFile.get(abs) ?? []) {
      const spec = ref.specifier;
      if (!spec) {
        if ((assembly || adapter || framework) && ref.templateHead?.startsWith('@keeco/plugins/'))
          push(
            rel,
            ref.line,
            'framework-plugin-import',
            'Use a declared capability instead of a dynamic plugin path'
          );
        continue;
      }
      const target = relOf.get(resolved?.target) ?? relOf.get(resolved?.browserTarget);
      const pkg = /^@keeco\/plugins\/([^/]+)/.exec(spec)?.[1];
      const alias = spec.startsWith('@keeco/capabilities/');
      const published = pkg && pluginExports?.['.' + spec.slice('@keeco/plugins'.length)];
      const path =
        typeof published === 'string'
          ? published
          : (published?.['keeco-source'] ?? published?.types ?? published?.import);
      const publishedOwner = path && /^\.\/(?:src|dist)\/modules\/([^/]+)\//.exec(path)?.[1];
      const shared =
        (spec === '@keeco/plugins/package.json' && path === './package.json') ||
        (spec === '@keeco/plugins/platform-links' && path === './dist/platform-links.d.ts');
      const concrete =
        pluginPath(target) ??
        pluginPath(resolved?.directory) ??
        (publishedOwner === 'catalog' ? undefined : publishedOwner) ??
        (pkg && !['catalog', 'composition'].includes(pkg) ? pkg : undefined);
      if (!concrete && !alias && !(kernel && /^@keeco\/plugins(?:\/|$)/.test(spec))) continue;
      if (target && catalog.test(target) && !kernel) continue;
      references.push({
        file: rel,
        line: ref.line,
        specifier: spec,
        symbols: importedSymbols(source, ref),
        scope: framework
          ? 'framework'
          : assembly
            ? 'assembly'
            : rel.startsWith('src/client/')
              ? 'client'
              : 'adapter',
        access: alias ? 'contract' : shared ? 'shared' : 'implementation',
        kind: ref.typeOnly ? 'type' : ref.kind
      });
      if (framework || (concrete && !shared)) {
        push(
          rel,
          ref.line,
          'framework-plugin-import',
          'Discover providers through a host extension point. Concrete dependency: ' + spec
        );
      }
    }
    if (
      (!framework && !assembly && !adapter) ||
      (rel.startsWith('packages/contracts/') && !/\/(?:plugin-|mcp-)/.test(rel))
    )
      continue;
    function visit(node) {
      if (ts.isStringLiteralLike(node)) {
        const id = node.text;
        if (
          ts.isImportDeclaration(node.parent) ||
          ts.isExportDeclaration(node.parent) ||
          (ts.isCallExpression(node.parent) &&
            (node.parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
              node.parent.expression.getText(source) === 'require')) ||
          (ts.isLiteralTypeNode(node.parent) && ts.isImportTypeNode(node.parent.parent))
        )
          return;
        const field = comparedField(node);
        const identity = field && /^(?:pluginKey|packageKey|pluginId|serviceKey)$/.test(field);
        const tool = field && /^(?:tool|toolName|name|capability|capabilityId|id)$/.test(field);
        const packageIdentity =
          id !== '@keeco/plugins/package.json' && /^@keeco\/plugins\/[a-z][\w.-]+$/.test(id);
        if (!assembly && !framework && !identity && !packageIdentity) return;
        if (
          packageIdentity ||
          (identity && /^[a-z][\w.-]+$/.test(id)) ||
          (tool &&
            (prefixes.has(id) || owners.has(id.replace(/[._-]$/, ''))) &&
            ts.isCallExpression(node.parent)) ||
          operations.has(id) ||
          (entries.has(id) && !declaresService(node)) ||
          (field &&
            /^(?:pluginKey|packageKey|pluginId|providerId|serviceKey|builtin|plugin|provider)$/.test(
              field
            ) &&
            owners.has(id)) ||
          (field &&
            /^(?:pluginKey|packageKey|pluginId|tool|capability|toolName|serviceKey)$/.test(field) &&
            /^(?:keeco-|@keeco\/plugins\/)/.test(id))
        ) {
          push(
            rel,
            lineOf(source, node),
            'framework-plugin-identity',
            'Use declared plugin metadata or a registered policy for ' + id
          );
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return references.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}
