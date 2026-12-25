import { isBuiltin } from 'node:module';
import { posix } from 'node:path';
import { parse, type AnyNode, type Program } from 'acorn';
import { releasePluginDeclaration } from '@keeco/contracts';
import type { importManifestPackage } from '@keeco/imports';
import { isObject } from './schema.js';

/** An `error` keeps the plugin from starting. A `warning` is read from literals and may be deliberate. */
export interface PluginSourceProblem {
  severity: 'error' | 'warning';
  code:
    | 'entry_missing'
    | 'typescript_source'
    | 'syntax'
    | 'import_missing'
    | 'dependency_missing'
    | 'capability_unavailable'
    | 'tool_undeclared'
    | 'tool_unbound';
  /** The file, package, capability or operation the problem is about. */
  subject: string;
  message: string;
  path?: string;
  line?: number;
  column?: number;
}

const messages: Record<PluginSourceProblem['code'], (subject: string) => string> = {
  entry_missing: (path) => `package.json 指向的入口 ${path} 不存在。`,
  typescript_source: (path) => `${path} 是 TypeScript，需要先编译为 JavaScript。`,
  syntax: (reason) => `语法错误：${reason}`,
  import_missing: (path) => `找不到导入的文件 ${path}。`,
  dependency_missing: (name) => `没有随插件提供依赖 ${name}。`,
  capability_unavailable: (name) => `独立安装的插件不能使用 ${name}。`,
  tool_undeclared: (id) => `代码绑定了 ${id}，但 keeco.yaml 没有声明这项操作。`,
  tool_unbound: (id) => `keeco.yaml 声明了 ${id}，但代码里没有找到它的绑定。`
};
const packageOf = (specifier: string) =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');

function* targetsOf(exported: unknown): Generator<string> {
  if (typeof exported === 'string') yield exported;
  else if (Array.isArray(exported)) for (const value of exported) yield* targetsOf(value);
  else if (isObject(exported))
    for (const [condition, value] of Object.entries(exported))
      if (condition !== 'types') yield* targetsOf(value);
}
function* nodesOf(node: AnyNode): Generator<AnyNode> {
  yield node;
  for (const value of Object.values(node))
    for (const child of Array.isArray(value) ? value : [value])
      if (isObject(child) && typeof child['type'] === 'string')
        yield* nodesOf(child as unknown as AnyNode);
}
const literal = (node: AnyNode | null | undefined) =>
  node?.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined;
function property(node: AnyNode | undefined, name: string): AnyNode | undefined {
  if (node?.type !== 'ObjectExpression') return undefined;
  for (const entry of node.properties)
    if (
      entry.type === 'Property' &&
      !entry.computed &&
      ((entry.key.type === 'Identifier' && entry.key.name === name) || literal(entry.key) === name)
    )
      return entry.value;
  return undefined;
}

/** Read a package's modules without running them. */
export function checkPluginSource(
  supply: Pick<
    ReturnType<typeof importManifestPackage>['supply'],
    'files' | 'originalManifest' | 'components'
  >,
  host: { packages: readonly string[]; capabilities: readonly string[] }
): PluginSourceProblem[] {
  const files = new Map(supply.files.map((file) => [file.path, file.content]));
  const text = (path: string) => new TextDecoder().decode(files.get(path)!);
  const manifest = files.has('package.json') ? (JSON.parse(text('package.json')) as unknown) : null;
  if (!isObject(manifest)) return [];
  const problems: PluginSourceProblem[] = [];
  const report = (problem: Omit<PluginSourceProblem, 'message'>) =>
    problems.push({ ...problem, message: messages[problem.code](problem.subject) });
  const lock: unknown = files.has('keeco.lock.json') ? JSON.parse(text('keeco.lock.json')) : null;
  const supplied = new Set([
    ...host.packages,
    ...(isObject(lock) && Array.isArray(lock['packages'])
      ? lock['packages'].flatMap((entry) => (isObject(entry) ? [String(entry['name'])] : []))
      : []),
    String(manifest['name'])
  ]);

  const exported = [...targetsOf(manifest['exports'])];
  const main =
    typeof manifest['main'] === 'string' ? manifest['main'] : exported.length ? null : 'index.js';
  const queue = [...(main ? [main] : []), ...exported]
    .filter((path) => !path.includes('*'))
    .map((path) => posix.normalize(path));
  for (const path of queue)
    if (!files.has(path))
      report({ severity: 'error', code: 'entry_missing', subject: path, path: 'package.json' });

  const seen = new Set<string>();
  const bound = new Map<string, Pick<PluginSourceProblem, 'path' | 'line' | 'column'>>();
  let dynamic = false;
  while (queue.length) {
    const path = queue.shift()!;
    if (seen.has(path) || !files.has(path)) continue;
    seen.add(path);
    if (/\.[cm]?tsx?$/.test(path)) {
      report({ severity: 'error', code: 'typescript_source', subject: path, path });
      continue;
    }
    if (!/\.[cm]?js$/.test(path)) continue;
    const module =
      path.endsWith('.mjs') || (!path.endsWith('.cjs') && manifest['type'] === 'module');
    let program: Program;
    try {
      program = parse(text(path), {
        ecmaVersion: 'latest',
        sourceType: module ? 'module' : 'script',
        allowReturnOutsideFunction: !module,
        allowHashBang: true,
        locations: true
      });
    } catch (cause) {
      if (!(cause instanceof SyntaxError)) throw cause;
      const at = (cause as SyntaxError & { loc?: { line: number; column: number } }).loc;
      report({
        severity: 'error',
        code: 'syntax',
        subject: cause.message.replace(/ \(\d+:\d+\)$/, ''),
        path,
        ...(at && { line: at.line, column: at.column + 1 })
      });
      continue;
    }
    const at = (node: AnyNode) => ({
      path,
      line: node.loc!.start.line,
      column: node.loc!.start.column + 1
    });
    for (const node of nodesOf(program)) {
      const specifier =
        node.type === 'ImportDeclaration' ||
        node.type === 'ExportAllDeclaration' ||
        node.type === 'ExportNamedDeclaration'
          ? literal(node.source)
          : undefined;
      if (specifier?.startsWith('.')) {
        const target = posix.normalize(posix.join(posix.dirname(path), specifier));
        if (files.has(target)) queue.push(target);
        else
          report({
            severity: 'error',
            code: 'import_missing',
            subject: specifier,
            ...at(node)
          });
      } else if (
        specifier &&
        !isBuiltin(specifier) &&
        !specifier.startsWith('#') &&
        !supplied.has(packageOf(specifier))
      )
        report({
          severity: 'error',
          code: 'dependency_missing',
          subject: packageOf(specifier),
          ...at(node)
        });

      const kernel = property(node, 'kernel');
      const inject = property(node, 'inject');
      if (kernel?.type === 'Literal' && kernel.value === true && inject?.type === 'ArrayExpression')
        for (const element of inject.elements) {
          const name = literal(element);
          if (element && name && !host.capabilities.includes(name))
            report({
              severity: 'error',
              code: 'capability_unavailable',
              subject: name,
              ...at(element)
            });
        }

      if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') continue;
      const { object, property: method } = node.callee;
      const tools =
        (object.type === 'Identifier' && object.name === 'tools') ||
        (object.type === 'MemberExpression' &&
          object.property.type === 'Identifier' &&
          object.property.name === 'tools');
      if (!tools || method.type !== 'Identifier' || !['bind', 'register'].includes(method.name))
        continue;
      const [first] = node.arguments;
      const name = literal(method.name === 'bind' ? first : property(first, 'name'));
      if (name === undefined) dynamic = true;
      else bound.set(name, at(node));
    }
  }

  // Names computed at run time, and files that do not parse, leave nothing to compare with.
  const declaration = releasePluginDeclaration(supply);
  const declared = new Set(
    declaration?.capabilities.flatMap((entry) => (entry.kind === 'tool' ? [entry.id] : []))
  );
  if (declaration)
    for (const [name, place] of bound)
      if (!declared.has(name))
        report({ severity: 'warning', code: 'tool_undeclared', subject: name, ...place });
  if (!dynamic && !problems.some(({ severity }) => severity === 'error'))
    for (const name of declared)
      if (!bound.has(name))
        report({
          severity: 'warning',
          code: 'tool_unbound',
          subject: name,
          path: files.has('keeco.yaml') ? 'keeco.yaml' : 'package.json'
        });
  return problems;
}
