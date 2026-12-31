import ts from 'typescript';
import type { EntryOptions } from '@keeco/cordis-plugin-loader/portable';
import {
  canonicalPluginContract,
  pluginDeclarationSchema,
  type PluginDeclaration
} from '@keeco/contracts';
import {
  assertSupportedJsonSchema,
  parameterSchemaSpecToJsonSchema,
  valueSchemaSpecToJsonSchema
} from '@keeco/harness/runtime/tools';

type Current = Extract<PluginDeclaration, { specVersion: '1.1' }>;
type Tool = Extract<Current['capabilities'][number], { kind: 'tool' }>;

function fields(node: ts.Node | undefined) {
  if (!node || !ts.isObjectLiteralExpression(node)) throw Error('需要对象字面量');
  const result = new Map<string, ts.Node>();
  for (const prop of node.properties) {
    if (!prop.name || !(ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)))
      throw Error('计算属性与展开语法需要显式的目标绑定');
    const name = prop.name.text;
    if (result.has(name) || ['__proto__', 'constructor', 'prototype'].includes(name))
      throw Error('工具属性重复或不受支持：' + name);
    result.set(name, ts.isPropertyAssignment(prop) ? prop.initializer : prop);
  }
  return result;
}

function literal(node: ts.Node | undefined): unknown {
  if (!node) throw Error('工具声明缺少必需字段');
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword)
    return node.kind === ts.SyntaxKind.TrueKeyword;
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(literal);
  return Object.fromEntries([...fields(node)].map(([name, value]) => [name, literal(value)]));
}

/** Inspect data only. The installation host independently verifies registrations on activation. */
export function registeredTool(
  call: ts.CallExpression,
  file: ts.SourceFile,
  version: string
): Tool {
  let arg = call.arguments[0];
  let typed = false;
  if (arg && ts.isCallExpression(arg)) {
    const callee = arg.expression;
    typed =
      ts.isIdentifier(callee) &&
      file.statements.some((s) => {
        if (
          !ts.isImportDeclaration(s) ||
          !ts.isStringLiteral(s.moduleSpecifier) ||
          !['@deepseek-ai/dsh-tools', '@keeco/harness/runtime/tools'].includes(
            s.moduleSpecifier.text
          )
        )
          return false;
        const imports = s.importClause?.namedBindings;
        return (
          imports &&
          ts.isNamedImports(imports) &&
          imports.elements.some(
            (binding) =>
              (binding.propertyName ?? binding.name).text === 'defineTool' &&
              binding.name.text === callee.text
          )
        );
      });
    if (!typed || arg.arguments.length !== 1) throw Error('工具工厂需要显式的目标绑定');
    arg = arg.arguments[0];
  }
  const options = fields(arg);
  const id = literal(options.get('name'));
  const input = literal(options.get('parameters'));
  const output = literal(fields(options.get('output')).get('schema'));
  if (!typed) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw Error('工具输入必须声明 JSON schema 对象');
    assertSupportedJsonSchema(output);
  }
  return {
    kind: 'tool',
    id,
    title: id,
    version,
    description: literal(options.get('description')),
    input: typed
      ? parameterSchemaSpecToJsonSchema(
          input as Parameters<typeof parameterSchemaSpecToJsonSchema>[0]
        )
      : input,
    output: typed
      ? valueSchemaSpecToJsonSchema(output as Parameters<typeof valueSchemaSpecToJsonSchema>[0])
      : output,
    effect: options.has('sideEffect') ? literal(options.get('sideEffect')) : 'external-unknown',
    permissions: options.has('permissions') ? literal(options.get('permissions')) : []
  } as Tool;
}

/** Attribute literal registrations to their Cordis entry across static local module imports. */
export function assignToolOwners(
  registrations: { path: string; tool: Tool }[],
  entries: EntryOptions[],
  manifest: Record<string, unknown>,
  packageName: string,
  imports: Map<string, Set<string>>
): Tool[] {
  const roots = entries.flatMap(function flatten(entry): EntryOptions[] {
    return entry.group && Array.isArray(entry.config) ? entry.config.flatMap(flatten) : [entry];
  });
  const owners = new Map<string, Set<string>>();
  function condition(value: unknown): string | undefined {
    if (typeof value === 'string') return value;
    if (!value || typeof value !== 'object') return;
    for (const [key, target] of Object.entries(value))
      if (['node', 'import', 'default'].includes(key)) {
        const path = condition(target);
        if (path) return path;
      }
  }
  for (const entry of roots) {
    if (entry.name !== packageName && !entry.name?.startsWith(packageName + '/')) continue;
    const key = '.' + entry.name.slice(packageName.length);
    const exports = manifest.exports;
    const target =
      exports && typeof exports === 'object' && Object.hasOwn(exports, key)
        ? (exports as Record<string, unknown>)[key]
        : key === '.'
          ? (exports ?? manifest.main ?? 'index.js')
          : undefined;
    const path = condition(target)?.replace(/^\.\//, '');
    if (!path) continue;
    const stack = [path];
    while (stack.length) {
      const module = stack.pop()!;
      const ids = owners.get(module) ?? new Set<string>();
      if (ids.has(entry.id)) continue;
      ids.add(entry.id);
      owners.set(module, ids);
      for (const imported of imports.get(module) ?? []) stack.push(imported);
    }
  }
  return registrations.map(({ tool, path }) => {
    const ids = owners.get(path);
    if (ids?.size !== 1)
      throw Error('无法确定 ' + tool.id + ' 在 ' + path + ' 中归属的 Cordis 条目');
    return { ...tool, entry: [...ids][0]! };
  });
}

export function portableDeclaration(
  raw: unknown,
  tools: Tool[],
  name: string,
  description: unknown
) {
  const declaration = pluginDeclarationSchema.parse(
    raw ?? {
      specVersion: '1.1',
      displayName: name,
      summary: typeof description === 'string' && description.trim() ? description : name,
      purpose: 'other',
      capabilities: tools
    }
  );
  if (
    declaration.specVersion !== '1.1' ||
    declaration.connections?.length ||
    declaration.permissions?.length ||
    declaration.skills?.length ||
    declaration.mcps?.length ||
    declaration.clientMembers?.length ||
    declaration.agents?.length ||
    declaration.workflows?.length
  )
    throw Error('宿主专属成员、权限或连接需要显式的 DSH 目标');
  const signature = (t: Tool) =>
    canonicalPluginContract([t.id, t.entry, t.input, t.output, t.effect, t.permissions]);
  const actual = new Map(tools.map((t) => [t.id, signature(t)]));
  if (
    actual.size !== tools.length ||
    declaration.capabilities.length !== actual.size ||
    declaration.capabilities.some(
      (t) => t.kind !== 'tool' || t.permissions.length || actual.get(t.id) !== signature(t)
    )
  )
    throw Error('能力清单与可移植注册不一致，或需要宿主权限');
  return declaration;
}
