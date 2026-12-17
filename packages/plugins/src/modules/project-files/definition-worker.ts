import { parentPort, workerData } from 'node:worker_threads';
import ts from 'typescript';
import type { DefinitionJob, DefinitionLocation, DefinitionResult } from './definition.js';

const ext = new URL(import.meta.url).pathname.endsWith('.ts') ? 'ts' : 'js';
const { definitionProjects }: typeof import('./definition-config.js') = await import(
  `./definition-config.${ext}`
);
const { query, files, buffer }: DefinitionJob = workerData;
const length = new Int32Array(buffer, 0, 1);
const texts = new Map<string, string>();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function read(path: string) {
  const cached = texts.get(path);
  if (cached !== undefined) return cached;
  Atomics.store(length, 0, -1);
  parentPort!.postMessage({ read: path });
  Atomics.wait(length, 0, -1);
  const text = decoder.decode(new Uint8Array(buffer, 4, Atomics.load(length, 0)));
  texts.set(path, text);
  return text;
}

// Bind lexical scope in one module at a time. Only the queried import and its
// static re-exports may pull in another source file, never the full import graph.
function bind(path: string) {
  const source = ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true);
  const program = ts.createProgram(
    [path],
    {
      noLib: true,
      noResolve: true,
      types: [],
      allowJs: true,
      jsx: ts.JsxEmit.Preserve
    },
    {
      getSourceFile: (name) => (name === path ? source : undefined),
      getDefaultLibFileName: () => '',
      getCurrentDirectory: () => '',
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      fileExists: (name) => name === path,
      readFile: (name) => (name === path ? source.text : undefined),
      writeFile() {}
    }
  );
  return { source, checker: program.getTypeChecker() };
}

const modules = new Map<string, ReturnType<typeof bind>>();
function moduleAt(path: string) {
  let unit = modules.get(path);
  if (!unit) {
    unit = bind(path);
    modules.set(path, unit);
  }
  return unit;
}

function identifierAt(node: ts.Node, position: number): ts.Identifier | undefined {
  if (position < node.getStart() || position >= node.end) return;
  if (ts.isIdentifier(node)) return node;
  return ts.forEachChild(node, (child) => identifierAt(child, position));
}

function location(node: ts.Declaration | ts.ExportDeclaration): DefinitionLocation {
  const file = node.getSourceFile();
  const anchor = ts.isExportDeclaration(node) ? node : (ts.getNameOfDeclaration(node) ?? node);
  const { line, character } = file.getLineAndCharacterOfPosition(anchor.getStart(file));
  return {
    path: file.fileName,
    line: line + 1,
    column: character + 1,
    kind: ts.SyntaxKind[node.kind]!
  };
}

function declarationOnly(node: ts.Declaration) {
  return (
    node.getSourceFile().isDeclarationFile ||
    !!(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Ambient) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeParameterDeclaration(node) ||
    ts.isPropertySignature(node) ||
    (ts.isFunctionLike(node) && !('body' in node && node.body))
  );
}

function lookup(): DefinitionResult {
  const { source, checker } = moduleAt(query.path);
  const start = source.getLineStarts()[query.line - 1];
  const position = (start ?? -1) + query.column - 1;
  const token =
    start !== undefined &&
    position < source.text.length &&
    source.getLineAndCharacterOfPosition(position).line === query.line - 1
      ? identifierAt(source, position)
      : undefined;
  if (!token)
    return { status: 'unsupported', reason: '该行列未落在标识符上，请核对源码和 UTF-16 列号。' };
  const name = token.text;
  if (name.length > 256) return { status: 'limited', reason: '标识符过长，请直接读取调用位置。' };
  const parent = token.parent;
  let symbol = ts.isShorthandPropertyAssignment(parent)
    ? checker.getShorthandAssignmentValueSymbol(parent)
    : checker.getSymbolAtLocation(token);
  if (!symbol && (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)))
    symbol = checker.getSymbolAtLocation(parent.name);
  let member: string | undefined;
  if (!symbol && ts.isPropertyAccessExpression(parent) && parent.name === token) {
    const base = checker.getSymbolAtLocation(parent.expression);
    if (base?.declarations?.some(ts.isNamespaceImport)) {
      symbol = base;
      member = name;
    }
  }
  if (!symbol?.declarations?.length)
    return {
      status: 'unresolved',
      name,
      reason: '当前文件无法静态确定该符号，请检查对象类型、依赖或动态调用。'
    };

  const hits = new Map<
    string,
    { place: DefinitionLocation; via: DefinitionLocation[]; typeOnly: boolean }
  >();
  let alias: DefinitionLocation | undefined;
  const imported = symbol.declarations.some(
    (d) =>
      ts.isImportSpecifier(d) ||
      ts.isNamespaceImport(d) ||
      ts.isImportClause(d) ||
      ts.isExportSpecifier(d)
  );
  const options = imported ? definitionProjects(query.path, files, read) : undefined;
  let reason = options?.limited;
  for (const project of options?.projects ?? [undefined]) {
    const visited = new Set<string>();
    const seen = new Set<ts.Symbol>();
    let found = false;
    function follow(
      from: ts.Node,
      specifier: ts.Expression,
      key: string,
      via: DefinitionLocation[]
    ) {
      const file =
        ts.isStringLiteralLike(specifier) &&
        project?.resolve(specifier.text, from.getSourceFile().fileName);
      if (!file || !/\.[cm]?[jt]sx?$/i.test(file)) {
        reason ??= '模块或路径映射在当前授权范围内无法解析。';
        return;
      }
      const id = file + ':' + key;
      if (visited.has(id)) return;
      visited.add(id);
      const unit = moduleAt(file);
      const mod = unit.checker.getSymbolAtLocation(unit.source);
      const match = mod && unit.checker.getExportsOfModule(mod).find((item) => item.name === key);
      if (match) return visit(match, via);
      if (key === 'default') return;
      for (const stmt of unit.source.statements) {
        if (ts.isExportDeclaration(stmt) && !stmt.exportClause && stmt.moduleSpecifier)
          follow(stmt, stmt.moduleSpecifier, key, [...via, location(stmt)]);
      }
    }
    function visit(current: ts.Symbol, via: DefinitionLocation[]) {
      if (seen.has(current)) return;
      seen.add(current);
      const declarations = current.declarations ?? [];
      for (const d of declarations) {
        const place = location(d);
        if (ts.isImportSpecifier(d) || ts.isImportClause(d) || ts.isNamespaceImport(d)) {
          alias ??= place;
          const clause = ts.isImportSpecifier(d)
            ? d.parent.parent
            : ts.isNamespaceImport(d)
              ? d.parent
              : d;
          const key = ts.isImportSpecifier(d)
            ? (d.propertyName ?? d.name).text
            : ts.isNamespaceImport(d)
              ? member
              : 'default';
          if (key && ts.isImportDeclaration(clause.parent))
            follow(d, clause.parent.moduleSpecifier, key, [...via, place]);
        } else if (ts.isExportSpecifier(d)) {
          alias ??= place;
          const specifier = d.parent.parent.moduleSpecifier;
          if (specifier) follow(d, specifier, (d.propertyName ?? d.name).text, [...via, place]);
          else {
            const local = moduleAt(place.path).checker.getExportSpecifierLocalTargetSymbol(d);
            if (local) visit(local, [...via, place]);
          }
        } else if (ts.isExportAssignment(d) && ts.isIdentifier(d.expression)) {
          const local = moduleAt(place.path).checker.getSymbolAtLocation(d.expression);
          if (local) visit(local, [...via, place]);
        } else if (
          ts.isImportEqualsDeclaration(d) ||
          ts.isNamespaceExport(d) ||
          (ts.isVariableDeclaration(d) &&
            d.initializer &&
            ts.isCallExpression(d.initializer) &&
            ts.isIdentifier(d.initializer.expression) &&
            d.initializer.expression.text === 'require')
        ) {
          alias ??= place;
          reason ??= '该导入形式需要继续核对模块导出。';
        } else {
          const typeOnly = declarationOnly(d);
          if (typeOnly && declarations.some((other) => !declarationOnly(other))) continue;
          found = true;
          hits.set(place.path + ':' + d.pos, { place, via, typeOnly });
        }
      }
    }
    visit(symbol, []);
    if (!found) reason ??= '未能在匹配的配置中确认该导出。';
  }
  const targets = [...hits.values()];
  if (targets.length === 0) {
    if (alias)
      return {
        status: 'alias',
        name,
        locations: [alias],
        reason: reason ?? '只能确认别名，请核对导出和依赖。'
      };
    return { status: 'unresolved', name, reason: reason ?? '当前范围未找到可确认的声明。' };
  }
  const locations = targets.slice(0, 6).map((t) => t.place);
  if (targets.length > 1)
    return {
      status: 'ambiguous',
      name,
      locations,
      reason: `不同声明、转导出或编译配置给出 ${targets.length} 个位置，请核对实际调用。`
    };
  const hit = targets[0]!;
  const via = hit.via.slice(0, 6);
  if (reason) return { status: 'limited', name, locations, via, reason };
  return { status: hit.typeOnly ? 'declaration' : 'resolved', name, locations, via };
}

parentPort!.postMessage(lookup());
