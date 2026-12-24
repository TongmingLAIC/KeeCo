import ts from 'typescript';
import { posix } from 'node:path';
import { bindingDirectories } from '../plugin-capabilities.mjs';
import { importedSymbols, lineOf, publicMembers } from './ast-imports.mjs';

const modules = 'packages/plugins/src/modules/';
export const ownerOf = (file) =>
  file?.startsWith(modules)
    ? /^(system\/[^/]+\/[^/]+|[^/]+)\//.exec(file.slice(modules.length))?.[1]
    : undefined;
const libraries = 'packages/plugins/src/libraries/';

function serviceReferences(source, declare, use, invalid) {
  if (!/workspaceService|WorkspaceService/.test(source.text)) return;
  const imports = new Map();
  for (const statement of source.statements) {
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings))
      for (const spec of bindings.elements)
        imports.set(spec.name.text, (spec.propertyName ?? spec.name).text);
  }
  function visit(node) {
    if (ts.isInterfaceDeclaration(node) && node.name.text === 'WorkspaceServices') {
      for (const member of node.members)
        if (member.name && ts.isStringLiteral(member.name))
          declare(member.name.text, lineOf(source, member));
    }
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const name = ts.isIdentifier(expr)
        ? (imports.get(expr.text) ?? expr.text)
        : ts.isPropertyAccessExpression(expr)
          ? expr.name.text
          : '';
      if (name === 'workspaceService' || name === 'optionalWorkspaceService') {
        const key = node.arguments[0];
        if (key && ts.isStringLiteralLike(key))
          use(key.text, name === 'optionalWorkspaceService', lineOf(source, node));
        else if (name === 'workspaceService') invalid(lineOf(source, node));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

function checkCycles(graph, push) {
  const seen = new Set(),
    visiting = new Set(),
    stack = [];
  function walk(from) {
    if (seen.has(from)) return;
    visiting.add(from);
    for (const edge of graph.get(from) ?? []) {
      if (visiting.has(edge.target)) {
        const cycle =
          from === edge.target
            ? [edge]
            : stack.slice(stack.findIndex((item) => item.from === edge.target)).concat(edge);
        const names = cycle.filter((item) => item.key).map((item) => item.key);
        if (names.length)
          push(
            from,
            edge.line,
            'plugin-dependency-cycle',
            'Circular capability initialization: ' + [...names, names[0]].join(' → ')
          );
        continue;
      }
      stack.push(edge);
      walk(edge.target);
      stack.pop();
    }
    visiting.delete(from);
    seen.add(from);
  }
  for (const file of graph.keys()) walk(file);
}

export function checkPluginDependencies({
  providers,
  relOf,
  edgesByFile,
  sourcesByFile,
  pluginExports,
  noise,
  push
}) {
  const surfaces = new Map();
  const uses = [];
  const graph = new Map();
  const dependencies = [];
  for (const [abs, rel] of relOf) {
    if (noise.test(rel)) continue;
    const owner = ownerOf(rel);
    const library = rel.startsWith(libraries);
    const client = rel.startsWith('src/client/') || rel.includes('/client/');
    const publicBinding = '@keeco/plugins/composition/bindings/';
    if (rel.startsWith(bindingDirectories.server + '/')) continue;
    if (owner && /\/capabilities\/[^/]+\.ts$/.test(rel)) {
      const source = sourcesByFile.get(abs);
      surfaces.set(rel, publicMembers(source));
      for (const statement of source.statements)
        if (
          ts.isExportDeclaration(statement) &&
          (!statement.exportClause || ts.isNamespaceExport(statement.exportClause))
        )
          push(
            rel,
            lineOf(source, statement),
            'plugin-capability-surface',
            'Declare the public capability members explicitly'
          );
    }
    const local = [];
    graph.set(rel, local);
    if (client)
      serviceReferences(
        sourcesByFile.get(abs),
        (name, line) => {
          if (!rel.endsWith('/client/contributions/workspace.services.ts')) return;
          const key = 'workspace/' + name;
          if (providers.has(key))
            push(rel, line, 'plugin-capability-declaration', 'Duplicate workspace service ' + name);
          providers.set(key, { files: [rel] });
        },
        (name, optional, line) =>
          uses.push({
            rel,
            line,
            key: 'workspace/' + name,
            kind: optional ? 'optional' : 'required'
          }),
        (line) =>
          push(rel, line, 'plugin-service-key', 'A required workspace service needs a literal key')
      );
    for (const { ref, resolved } of edgesByFile.get(abs) ?? []) {
      const spec = ref.specifier;
      if (!spec) continue;
      const relative = spec.startsWith('.')
        ? posix.normalize(posix.join(posix.dirname(rel), spec))
        : '';
      const clientKey = spec.startsWith('@keeco/capabilities/')
        ? spec.slice('@keeco/capabilities/'.length)
        : null;
      const serverKey = spec.startsWith(publicBinding)
        ? spec.slice(publicBinding.length)
        : relative.startsWith(bindingDirectories.server + '/')
          ? relative.slice(bindingDirectories.server.length + 1).replace(/\.[jt]s$/, '')
          : null;
      const key =
        clientKey !== null
          ? 'client/' + clientKey
          : serverKey !== null
            ? 'server/' + serverKey
            : null;
      const kind = ref.typeOnly ? 'type' : ref.kind === 'dynamic-import' ? 'lazy' : 'required';
      if (key) {
        if (
          (clientKey !== null) !== client ||
          (clientKey?.startsWith('console.') && !/^(?:tenant|platform)-console$/.test(owner ?? ''))
        )
          push(rel, ref.line, 'plugin-capability-scope', 'Wrong execution environment for ' + key);
        uses.push({
          rel,
          line: ref.line,
          key,
          kind,
          symbols: importedSymbols(sourcesByFile.get(abs), ref)
        });
        continue;
      }
      if (!owner && !library) continue;
      let target =
        resolved?.type === 'file' ? relOf.get(resolved.target) : relOf.get(resolved?.browserTarget);
      if (!target && spec.startsWith('@keeco/plugins/')) {
        const entry = pluginExports?.['.' + spec.slice('@keeco/plugins'.length)];
        const path =
          typeof entry === 'string'
            ? entry
            : (entry?.['keeco-source'] ?? entry?.browser ?? entry?.types ?? entry?.import);
        if (path?.match(/^\.\/(src|dist)\/modules\//))
          target = path.replace(/^\.\/(src|dist)\//, 'packages/plugins/src/');
      }
      if (library && resolved?.type === 'workspace') target ??= resolved.directory + '/';
      target ??= relative;
      const peer = ownerOf(target);
      if (!peer) continue;
      if (library) {
        push(
          rel,
          ref.line,
          'plugin-library-dependency',
          'Shared libraries cannot import the implementation of ' + peer + ': ' + spec
        );
      } else if (peer !== owner) {
        if (!(owner.startsWith('system/') && peer.startsWith('system/')))
          push(
            rel,
            ref.line,
            'plugin-implementation-dependency',
            owner +
              ' imports ' +
              peer +
              ' directly. Consume a published capability instead: ' +
              spec
          );
      } else if (kind === 'required') local.push({ from: rel, target, line: ref.line });
    }
  }
  for (const { rel, line, key, kind, symbols = [] } of uses) {
    const provider = providers.get(key);
    const files = provider?.files ?? [];
    const consumer = ownerOf(rel) ?? 'host';
    if (rel.startsWith(libraries) && !provider?.group && kind !== 'optional')
      push(
        rel,
        line,
        'plugin-library-dependency',
        'Shared libraries cannot require a plugin service: ' + key
      );
    if (!files.length && !providers.get(key)?.group && kind !== 'optional')
      push(
        rel,
        line,
        'plugin-dependency-missing',
        consumer + ' requires ' + key + '; no matching provider'
      );
    const members = surfaces.get(files[0]);
    if (members && !provider.group) {
      const missing = symbols.filter((name) => name !== '*' && !members.has(name));
      if (missing.length)
        push(
          rel,
          line,
          'plugin-capability-member',
          key + ' does not publish ' + missing.join(', ')
        );
    }
    dependencies.push({
      consumer,
      symbols,
      capability: key,
      kind,
      binding: provider?.group
        ? 'contributions'
        : key.startsWith('workspace/')
          ? 'workspace'
          : 'service',
      providers: files.map(ownerOf),
      file: rel,
      line
    });
    if (kind === 'required')
      for (const target of files) graph.get(rel).push({ from: rel, target, line, key });
  }
  checkCycles(graph, push);
  return dependencies;
}
