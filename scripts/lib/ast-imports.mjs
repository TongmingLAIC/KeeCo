// AST-based module reference extraction and specifier resolution.
//
// Shared by scripts/check-boundaries.mjs and tests/boundaries.test.ts (via the
// CLI). Uses the installed TypeScript compiler API instead of source regexes so
// every import form is covered exactly once:
//   static import ... from 'x'   (value and type-only)
//   side-effect import 'x'
//   export { .. } from 'x' / export * from 'x'
//   dynamic import('x') / import(`x`)
//   require('x')
// Only string-literal (and constant template-literal) specifiers are treated as
// resolvable references; expression specifiers are reported as unresolvable.
import ts from 'typescript';
import { builtinModules } from 'node:module';
import { statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

const BUILTIN_SET = new Set(builtinModules);
const SOURCE_RE = /\.[cm]?[jt]sx?$/;

export const DEFAULT_SKIP_DIRS = [
  'node_modules',
  'dist',
  'build',
  '.git',
  '.local',
  '.worktree',
  'public',
  'coverage',
  'test-results',
  'playwright-report',
  // Generated mobile container outputs (trusted bundle / Capacitor webDir).
  // Same rule as `dist`: build products are never source-graph inputs, so
  // minified chunks cannot leak into boundary rules or baselines.
  'dist-trusted',
  'dist-ui'
];

export function isSourceFileName(name) {
  return SOURCE_RE.test(name);
}

/** Walk a tree collecting files; skips the usual generated/vendor directories. */
export async function walkFiles(root, { skipDirs = DEFAULT_SKIP_DIRS } = {}) {
  const files = [];
  // Native packaging copies the trusted carrier and web assets here. Keep this
  // exclusion scoped to the build output; a source directory named Generated
  // elsewhere must still be checked.
  const nativeOutput = resolve(root, 'apps/mobile/ios/App/Generated');
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.') && entry.name !== '.github') continue;
      if (skipDirs.includes(entry.name)) continue;
      const path = join(directory, entry.name);
      if (path === nativeOutput) continue;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.push(path);
    }
  }
  await walk(root);
  return files;
}

export function parseSource(path, text) {
  const kind = path.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : path.endsWith('.jsx')
      ? ts.ScriptKind.JSX
      : path.endsWith('.js') || path.endsWith('.mjs') || path.endsWith('.cjs')
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  return ts.createSourceFile(path, text, ts.ScriptTarget.ES2023, /* setParentNodes */ true, kind);
}

export async function parseFile(path) {
  return parseSource(path, await readFile(path, 'utf8'));
}

export function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/**
 * Cooked text of a string/template literal. `dynamic` marks real template
 * substitutions; each substitution is rendered as `${}` in `text`, and the
 * source expression texts are returned in `expressions`.
 */
export function literalText(node) {
  if (ts.isStringLiteral(node)) return { text: node.text, dynamic: false, expressions: [] };
  if (ts.isNoSubstitutionTemplateLiteral(node))
    return { text: node.text, dynamic: false, expressions: [] };
  if (ts.isTemplateExpression(node)) {
    const expressions = [];
    let text = node.head.text;
    for (const span of node.templateSpans) {
      expressions.push(span.expression.getText());
      text += `\${}${span.literal.text}`;
    }
    return { text, dynamic: true, expressions };
  }
  return null;
}

export function publicMembers(source) {
  const members = new Set();
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      const names = statement.exportClause;
      if (names && ts.isNamedExports(names))
        for (const item of names.elements) members.add(item.name.text);
    } else if (ts.isExportAssignment(statement)) members.add('default');
    else if (statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if (statement.modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword))
        members.add('default');
      else if (ts.isVariableStatement(statement)) {
        for (const entry of statement.declarationList.declarations) {
          if (ts.isIdentifier(entry.name)) members.add(entry.name.text);
          else for (const item of entry.name.elements) if (item.name) members.add(item.name.text);
        }
      } else if (statement.name) members.add(statement.name.text);
    }
  }
  return members;
}

export function importedSymbols(source, ref) {
  if (!source) return [];
  const symbols = new Set();
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier?.text !== ref.specifier || lineOf(source, node) !== ref.line) return;
      const clause = node.importClause ?? node.exportClause;
      if (node.importClause?.name) symbols.add('default');
      const names = clause?.namedBindings ?? clause;
      if (names?.elements) {
        for (const item of names.elements) symbols.add((item.propertyName ?? item.name).text);
      } else if (node.importClause?.namedBindings || ts.isExportDeclaration(node)) symbols.add('*');
    } else if (
      ts.isImportTypeNode(node) &&
      node.argument.literal?.text === ref.specifier &&
      lineOf(source, node) === ref.line
    ) {
      symbols.add(node.qualifier?.getText(source).split('.')[0] ?? '*');
    } else if (
      ts.isCallExpression(node) &&
      node.arguments[0]?.text === ref.specifier &&
      lineOf(source, node) === ref.line
    ) {
      const parent = ts.isAwaitExpression(node.parent) ? node.parent.parent : node.parent;
      if (ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name)) {
        for (const item of parent.name.elements)
          symbols.add((item.propertyName ?? item.name).getText(source));
      } else symbols.add('*');
    } else if (
      source.getLineAndCharacterOfPosition(node.pos).line < ref.line &&
      source.getLineAndCharacterOfPosition(node.end).line >= ref.line - 1
    )
      ts.forEachChild(node, visit);
  }
  if (ref.kind === 'import' || ref.kind === 'export-from') source.statements.forEach(visit);
  else visit(source);
  return [...symbols];
}

/** Module reference kinds emitted by extractModuleReferences. */
export const REF_KINDS = [
  'import',
  'side-effect',
  'export-from',
  'dynamic-import',
  'require',
  'import-equals',
  'import-type'
];

/**
 * Extract every module reference in a parsed source file.
 * Returns [{ kind, specifier | null, templateHead | null, literal, dynamic,
 *            typeOnly, line }] — specifier is non-null only for resolvable
 * literals (string or constant template); templateHead carries the constant
 * prefix of a template with substitutions (for directional sniffing).
 *
 * Covered forms: static import (value, inline-`type`, and `import type`),
 * side-effect import, export-from (incl. `export * as ns from`), dynamic
 * import('lit') / import(`lit`), require('lit'), import-equals
 * (`import x = require('lit')`), and type-position `import('lit').T`
 * (ImportTypeNode — always type-only). Expression specifiers (import(var),
 * require(var)) are extracted with specifier null — they are unresolvable and
 * no rule fires on them; that limitation is reported rather than hidden.
 */
export function extractModuleReferences(sf) {
  const refs = [];
  function push(kind, node, specNode, typeOnly = false) {
    const cooked = literalText(specNode);
    const line = lineOf(sf, node);
    if (!cooked) {
      let prefix = specNode;
      while (ts.isBinaryExpression(prefix) && prefix.operatorToken.kind === ts.SyntaxKind.PlusToken)
        prefix = prefix.left;
      refs.push({
        kind,
        specifier: null,
        templateHead: ts.isStringLiteralLike(prefix) ? prefix.text : null,
        literal: false,
        dynamic: false,
        typeOnly,
        line
      });
      return;
    }
    refs.push({
      kind,
      specifier: cooked.text,
      templateHead: cooked.dynamic ? cooked.text.split('${}', 1)[0] : null,
      literal: !cooked.dynamic,
      dynamic: cooked.dynamic,
      typeOnly,
      line
    });
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier) {
      push(
        node.importClause ? 'import' : 'side-effect',
        node,
        node.moduleSpecifier,
        Boolean(
          node.importClause?.isTypeOnly ||
          (!node.importClause?.name &&
            node.importClause?.namedBindings &&
            ts.isNamedImports(node.importClause.namedBindings) &&
            node.importClause.namedBindings.elements.length &&
            node.importClause.namedBindings.elements.every((item) => item.isTypeOnly))
        )
      );
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      push(
        'export-from',
        node,
        node.moduleSpecifier,
        node.isTypeOnly ||
          Boolean(
            node.exportClause &&
            ts.isNamedExports(node.exportClause) &&
            node.exportClause.elements.length &&
            node.exportClause.elements.every((item) => item.isTypeOnly)
          )
      );
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      node.moduleReference &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      push('import-equals', node, node.moduleReference.expression);
    } else if (
      // type-position `import('mod').T` — a distinct AST shape from dynamic import
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      push('import-type', node, node.argument.literal, true);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const callee = node.expression;
      const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
      if (isDynamicImport || isRequire)
        push(isDynamicImport ? 'dynamic-import' : 'require', node, node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return refs;
}

function topLevelName(specifier) {
  if (specifier.startsWith('@')) return specifier.split('/').slice(0, 2).join('/');
  return specifier.split('/', 1)[0];
}

const RESOLUTION_EXTENSIONS = [
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '/index.ts',
  '/index.tsx',
  '/index.mts',
  '/index.js',
  '/index.mjs'
];

function resolveFileCandidate(base) {
  const candidates = [base, ...RESOLUTION_EXTENSIONS.map((ext) => base + ext)];
  // TypeScript sources are imported with .js extensions (NodeNext style).
  if (/\.[cm]?js$/.test(base)) {
    const stem = base.replace(/\.[cm]?js$/, '');
    candidates.push(stem + '.ts', stem + '.tsx', stem + '.mts', stem + '.cts');
  }
  for (const candidate of candidates)
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // try next candidate
    }
  return null;
}

/**
 * tsconfig.json paths aliases, read (not guessed) from the tree the importing
 * file belongs to. Each config keeps its directory so baseUrl-relative
 * substitutions resolve to real files.
 */
export async function readTsconfigAliases(root) {
  const configs = [];
  async function scan(directory, depth) {
    if (depth > 3) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.'))
        continue;
      await scan(join(directory, entry.name), depth + 1);
    }
    const configPath = join(directory, 'tsconfig.json');
    try {
      const raw = JSON.parse(await readFile(configPath, 'utf8'));
      const extendsPath = raw.extends;
      const paths = raw.compilerOptions?.paths;
      const baseUrl = raw.compilerOptions?.baseUrl ?? '.';
      if (paths)
        configs.push({
          directory,
          extends: extendsPath ?? null,
          baseUrl,
          paths: Object.entries(paths)
        });
    } catch {
      // not a tsconfig with paths; skip
    }
  }
  await scan(root, 0);
  return configs;
}

/**
 * Resolve a specifier through tsconfig paths aliases (longest-prefix match per
 * TypeScript semantics). Returns the resolved file or null.
 */
export function aliasResolve(specifier, fromFile, aliasConfigs) {
  for (const config of aliasConfigs) {
    const rel = relative(config.directory, dirname(fromFile));
    if (rel.startsWith('..')) continue; // file not under this tsconfig
    let best = null;
    for (const [key, targets] of config.paths) {
      let captured = null;
      if (key.endsWith('/*')) {
        const prefix = key.slice(0, -1);
        if (specifier.startsWith(prefix)) captured = specifier.slice(prefix.length);
      } else if (specifier === key) captured = '';
      if (captured === null) continue;
      if (!best || key.length > best.key.length) best = { key, targets, captured };
    }
    if (!best) continue;
    for (const target of best.targets) {
      const substituted = target.replace(/\*$/, best.captured);
      const base = resolve(config.directory, config.baseUrl, substituted);
      const file = resolveFileCandidate(base);
      if (file) return file;
    }
  }
  return null;
}

/** Read workspace manifests, including private build units owned by builtin plugins. */
export async function readWorkspaceMap(root) {
  const map = new Map();
  const directories = ['packages', 'apps', 'packages/plugins/src/modules'];
  for (const directory of directories) {
    let entries;
    try {
      entries = await readdir(join(root, directory), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const manifestPath = join(root, directory, entry.name, 'package.json');
      try {
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
        map.set(manifest.name, {
          name: manifest.name,
          directory: `${directory}/${entry.name}`,
          exports: manifest.exports,
          deps: Object.keys({ ...manifest.dependencies })
        });
      } catch {
        // Grouping directories have no package.json. Descend without treating
        // source/build directories inside an actual package as workspaces.
        if (
          directory.startsWith('packages') &&
          !['node_modules', 'dist', 'src'].includes(entry.name)
        )
          directories.push(`${directory}/${entry.name}`);
      }
    }
  }
  const clientManifest = join(root, 'src/client/package.json');
  try {
    const manifest = JSON.parse(await readFile(clientManifest, 'utf8'));
    map.set(manifest.name, {
      name: manifest.name,
      directory: 'src/client',
      exports: manifest.exports,
      deps: Object.keys({ ...manifest.dependencies })
    });
  } catch {
    // fixture roots may omit the client workspace
  }
  return map;
}

/**
 * Resolve a literal specifier. Returned shapes:
 *   { type: 'file', target }                       relative/alias import resolving in-repo
 *   { type: 'unresolved-relative', target }        relative but no file found
 *   { type: 'workspace', name, directory }         @keeco/* workspace package
 *   { type: 'builtin', name }                      node:fs / fs builtin
 *   { type: 'external', name }                     bare third-party specifier
 */
export function resolveSpecifier(specifier, fromFile, root, workspaceByPackage, aliasConfigs = []) {
  if (specifier.startsWith('.') || specifier.startsWith('/')) {
    const base = resolve(dirname(fromFile), specifier);
    const target = resolveFileCandidate(base);
    return target ? { type: 'file', target } : { type: 'unresolved-relative', target: base };
  }
  if (specifier.startsWith('node:')) return { type: 'builtin', name: specifier.slice(5) };
  // tsconfig paths aliases apply before package resolution (e.g. the client's
  // @keeco/shared/* → src/client/shared/* mapping).
  const aliased = aliasResolve(specifier, fromFile, aliasConfigs);
  if (aliased) return { type: 'file', target: aliased, alias: true };
  const top = topLevelName(specifier);
  const workspace = workspaceByPackage.get(specifier) ?? workspaceByPackage.get(top);
  if (workspace) {
    const subpath =
      specifier === workspace.name ? '.' : '.' + specifier.slice(workspace.name.length);
    const browser = workspace.exports?.[subpath]?.browser;
    const base =
      typeof browser === 'string' && browser.startsWith('./')
        ? resolve(root, workspace.directory, browser)
        : null;
    const browserTarget =
      base && relPath(resolve(root, workspace.directory), base).startsWith('src/')
        ? resolveFileCandidate(base)
        : null;
    return {
      type: 'workspace',
      name: workspace.name,
      directory: workspace.directory,
      browserTarget
    };
  }
  if (BUILTIN_SET.has(top) && !specifier.startsWith('@')) return { type: 'builtin', name: top };
  return { type: 'external', name: top };
}

/** Repo-relative POSIX path for reporting. */
export function relPath(root, path) {
  return relative(root, path).split('\\').join('/');
}
