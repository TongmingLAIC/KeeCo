// Static extraction of backend HTTP route registrations.
//
// Paths are resolved without running the code: literals, `+` and template
// concatenation, `const` bindings, `for … of` and `.forEach` over array
// literals, function parameters (substituted from every call site), constants
// imported from other modules, and `register(…, { prefix })`. A registration
// whose path cannot be resolved is returned in `unresolved`, never dropped.
import ts from 'typescript';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { lineOf, parseSource, readWorkspaceMap, relPath, walkFiles } from './ast-imports.mjs';

export const ROUTE_ROOTS = ['apps/api/src', 'packages'];

export const API_HOSTS = {
  web: { file: 'apps/api/src/app.ts', name: 'buildApp' },
  local: { file: 'apps/api/src/local-entry.ts', name: 'startPersonalLocal' }
};

const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all']);
const TEST_PATH =
  /(\.test\.|\.spec\.|\.d\.ts$|\/tests?\/|\/__tests__\/|\/fixtures?\/|\/testdata\/)/;
const MAX_VARIANTS = 512;
const MAX_DEPTH = 16;

function unwrap(node) {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current))
  )
    current = current.expression;
  return current;
}

function isFunctionLike(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  );
}

function bindingNames(name, out = []) {
  if (ts.isIdentifier(name)) out.push(name);
  else
    for (const element of name.elements)
      if (!ts.isOmittedExpression(element)) bindingNames(element.name, out);
  return out;
}

function declaredName(names, text) {
  for (const name of names) if (name.text === text) return name;
  return null;
}

function declarationIn(scope, text) {
  if (isFunctionLike(scope))
    return declaredName(
      scope.parameters.flatMap((parameter) => bindingNames(parameter.name)),
      text
    );
  if (ts.isForOfStatement(scope) || ts.isForInStatement(scope) || ts.isForStatement(scope)) {
    const initializer = scope.initializer;
    return initializer && ts.isVariableDeclarationList(initializer)
      ? declaredName(
          initializer.declarations.flatMap((declaration) => bindingNames(declaration.name)),
          text
        )
      : null;
  }
  if (ts.isCatchClause(scope))
    return scope.variableDeclaration
      ? declaredName(bindingNames(scope.variableDeclaration.name), text)
      : null;
  if (
    !ts.isSourceFile(scope) &&
    !ts.isBlock(scope) &&
    !ts.isModuleBlock(scope) &&
    !ts.isCaseClause(scope) &&
    !ts.isDefaultClause(scope)
  )
    return null;
  for (const statement of scope.statements) {
    if (ts.isVariableStatement(statement)) {
      const found = declaredName(
        statement.declarationList.declarations.flatMap((declaration) =>
          bindingNames(declaration.name)
        ),
        text
      );
      if (found) return found;
    } else if (ts.isFunctionDeclaration(statement) && statement.name?.text === text) {
      return statement.name;
    } else if (ts.isImportDeclaration(statement)) {
      if (statement.importClause?.name?.text === text) return statement.importClause.name;
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        const found = declaredName(
          bindings.elements.map((element) => element.name),
          text
        );
        if (found) return found;
      }
    }
  }
  return null;
}

/** Declaring identifier for a reference, by lexical scope; no type checker. */
function findDeclaration(reference) {
  for (let scope = reference.parent; scope; scope = scope.parent) {
    const found = declarationIn(scope, reference.text);
    if (found) return found;
  }
  return null;
}

function product(left, right) {
  if (left === null || right === null) return null;
  if (left.length * right.length > MAX_VARIANTS) return null;
  const out = [];
  for (const a of left) for (const b of right) out.push(a + b);
  return out;
}

function union(parts) {
  const out = new Set();
  for (const part of parts) {
    if (part === null) return null;
    for (const value of part) out.add(value);
  }
  return out.size > MAX_VARIANTS ? null : [...out];
}

function concat(parts) {
  const out = [];
  for (const part of parts) {
    if (part === null) return null;
    out.push(...part);
  }
  return out;
}

function functionName(fn) {
  if (
    (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) &&
    fn.name &&
    ts.isIdentifier(fn.name)
  )
    return fn.name;
  let holder = fn.parent;
  while (holder && (ts.isParenthesizedExpression(holder) || ts.isAsExpression(holder)))
    holder = holder.parent;
  if (holder && ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name))
    return holder.name;
  if (holder && ts.isPropertyAssignment(holder) && ts.isIdentifier(holder.name)) return holder.name;
  return null;
}

/** The top-level statement declaring a named function, or null when nested. */
function topLevelStatement(fn, name) {
  const statement = ts.isFunctionDeclaration(fn) ? fn : name.parent?.parent?.parent;
  return statement?.parent && ts.isSourceFile(statement.parent) ? statement : null;
}

function isExported(statement) {
  return Boolean(
    ts.canHaveModifiers(statement) &&
    ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
  );
}

function isConst(declaration) {
  const list = declaration.parent;
  return ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0;
}

function propertyInitializer(object, key) {
  for (const property of object.properties) {
    if (
      ts.isPropertyAssignment(property) &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
      property.name.text === key
    )
      return property.initializer;
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === key)
      return property.name;
  }
  return null;
}

const MISSING = Symbol('missing');

class Evaluator {
  constructor(host, parent) {
    this.host = host;
    this.indexes = parent?.indexes ?? new WeakMap();
    this.bindings = parent ? new Map(parent.bindings) : null;
  }

  // While pairing a method and a path, both expressions must see the same call
  // arguments and loop item. Defer expansion until the next binding is pinned.
  alternatives(binding, resolve) {
    if (this.bindings?.has(binding)) return [this.bindings.get(binding)];
    const values = resolve();
    if (!this.bindings || !values?.length) return values;
    this.pending ??= { binding, values };
    return null;
  }

  index(sf) {
    let index = this.indexes.get(sf);
    if (index) return index;
    index = { callee: new Map(), firstArgument: new Map() };
    const add = (map, key, node) => map.set(key, [...(map.get(key) ?? []), node]);
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        if (ts.isIdentifier(node.expression)) add(index.callee, node.expression.text, node);
        const first = node.arguments[0];
        if (first && ts.isIdentifier(first)) add(index.firstArgument, first.text, node);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    this.indexes.set(sf, index);
    return index;
  }

  /** Call sites of a named function: lexical in its file, by import elsewhere. */
  callSites(fn, name) {
    const sf = fn.getSourceFile();
    const sites = (this.index(sf).callee.get(name.text) ?? []).filter(
      (site) => findDeclaration(site.expression) === name
    );
    const statement = topLevelStatement(fn, name);
    if (statement && isExported(statement))
      for (const other of this.host.sourcesMentioning(name.text, sf))
        for (const declaration of other.statements) {
          if (!ts.isImportDeclaration(declaration) || declaration.importClause?.isTypeOnly)
            continue;
          const imports = declaration.importClause?.namedBindings;
          if (!imports || !ts.isNamedImports(imports)) continue;
          for (const specifier of imports.elements) {
            if (
              specifier.isTypeOnly ||
              (specifier.propertyName ?? specifier.name).text !== name.text
            )
              continue;
            if (!this.imported(specifier, 0)?.some((source) => unwrap(source) === fn)) continue;
            for (const site of this.index(other).callee.get(specifier.name.text) ?? [])
              if (findDeclaration(site.expression) === specifier.name) sites.push(site);
          }
        }
    return sites;
  }

  /** One level of destructuring applied to a source expression. */
  pick(source, binding, depth) {
    const pattern = binding.parent;
    if (ts.isArrayBindingPattern(pattern)) {
      const item = this.elements(source, depth + 1)?.[pattern.elements.indexOf(binding)];
      return item ? [item] : null;
    }
    const key = binding.propertyName ?? binding.name;
    if (!ts.isIdentifier(key) && !ts.isStringLiteral(key)) return null;
    const values = this.property(source, key.text, depth + 1);
    return values === null || values.includes(MISSING) ? null : values;
  }

  /**
   * Initializers a key can take across the object literals an expression can
   * be; MISSING marks a literal that may leave the key unset.
   */
  property(expression, key, depth) {
    const node = unwrap(expression);
    if (depth > MAX_DEPTH || !node) return null;
    if (ts.isConditionalExpression(node))
      return concat([
        this.property(node.whenTrue, key, depth + 1),
        this.property(node.whenFalse, key, depth + 1)
      ]);
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    )
      return concat([[MISSING], this.property(node.right, key, depth + 1)]);
    const objects = this.objects(node, depth + 1);
    if (objects === null) return null;
    return concat(
      objects.map((object) => {
        let values = [MISSING];
        for (const member of object.properties) {
          if (ts.isSpreadAssignment(member)) {
            const spread = this.property(member.expression, key, depth + 1);
            if (spread === null) return null;
            values = spread.flatMap((value) => (value === MISSING ? values : [value]));
          } else {
            const initializer = propertyInitializer({ properties: [member] }, key);
            if (initializer) values = [initializer];
          }
        }
        return values;
      })
    );
  }

  /** Expressions a declared name can be bound to, or null when not static. */
  sources(nameNode, depth) {
    if (depth > MAX_DEPTH) return null;
    const parent = nameNode.parent;
    if (ts.isImportSpecifier(parent)) return this.imported(parent, depth);
    const binding = ts.isBindingElement(parent) ? parent : null;
    if (binding && !ts.isIdentifier(binding.name)) return null;
    const owner = binding ? binding.parent.parent : parent;
    if (binding && ts.isBindingElement(owner)) return null;
    const narrowed = (candidates) =>
      candidates === null || !binding
        ? candidates
        : concat(candidates.map((candidate) => this.pick(candidate, binding, depth)));

    if (ts.isVariableDeclaration(owner)) {
      const statement = owner.parent.parent;
      if (ts.isForOfStatement(statement))
        return narrowed(
          this.alternatives(owner, () => this.elements(statement.expression, depth + 1))
        );
      return isConst(owner) && owner.initializer ? narrowed([owner.initializer]) : null;
    }
    if (!ts.isParameter(owner)) return null;

    const fn = owner.parent;
    const index = fn.parameters.indexOf(owner);
    const call = fn.parent;
    if (
      ts.isCallExpression(call) &&
      call.arguments[0] === fn &&
      index === 0 &&
      ts.isPropertyAccessExpression(call.expression) &&
      ['forEach', 'map', 'flatMap'].includes(call.expression.name.text)
    )
      return narrowed(
        this.alternatives(owner, () => this.elements(call.expression.expression, depth + 1))
      );
    const name = functionName(fn);
    const sites = this.alternatives(fn, () => (name ? this.callSites(fn, name) : []));
    if (!sites) return null;
    if (sites.length === 0) return owner.initializer ? narrowed([owner.initializer]) : null;
    return narrowed(
      concat(
        sites.map((site) => {
          const argument = site.arguments[index];
          if (site.arguments.some((candidate) => ts.isSpreadElement(candidate))) return null;
          if (argument) return [argument];
          return owner.initializer ? [owner.initializer] : null;
        })
      )
    );
  }

  exportedSources(sf, wanted, depth) {
    if (depth > MAX_DEPTH) return null;
    for (const statement of sf.statements) {
      if (
        ts.isFunctionDeclaration(statement) &&
        isExported(statement) &&
        statement.name?.text === wanted
      )
        return [statement];
      if (ts.isVariableStatement(statement) && isExported(statement)) {
        for (const candidate of statement.declarationList.declarations)
          if (ts.isIdentifier(candidate.name) && candidate.name.text === wanted)
            return this.sources(candidate.name, depth + 1);
      } else if (
        ts.isExportDeclaration(statement) &&
        statement.moduleSpecifier &&
        ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        const clause = statement.exportClause;
        const renamed =
          clause && ts.isNamedExports(clause)
            ? clause.elements.find((element) => element.name.text === wanted)
            : null;
        if (clause && !renamed) continue;
        const target = this.host.resolveImport(statement.moduleSpecifier.text, sf.fileName);
        const found = target
          ? this.exportedSources(
              target,
              renamed ? (renamed.propertyName ?? renamed.name).text : wanted,
              depth + 1
            )
          : null;
        if (found) return found;
      }
    }
    return null;
  }

  imported(specifier, depth) {
    const declaration = specifier.parent.parent.parent;
    const sf = this.host.resolveImport(
      declaration.moduleSpecifier.text,
      specifier.getSourceFile().fileName
    );
    return sf
      ? this.exportedSources(sf, (specifier.propertyName ?? specifier.name).text, depth)
      : null;
  }

  resolved(identifier, depth) {
    const declaration = findDeclaration(identifier);
    return declaration ? this.sources(declaration, depth) : null;
  }

  /** Element expressions of an array-valued expression, or null. */
  elements(expression, depth) {
    const node = unwrap(expression);
    if (depth > MAX_DEPTH || !node) return null;
    if (ts.isArrayLiteralExpression(node))
      return concat(
        node.elements.map((element) =>
          ts.isSpreadElement(element)
            ? (this.elements(element.expression, depth + 1) ?? [element])
            : [element]
        )
      );
    if (ts.isPropertyAccessExpression(node)) {
      const sources = this.property(node.expression, node.name.text, depth + 1);
      return sources && !sources.includes(MISSING)
        ? concat(sources.map((source) => this.elements(source, depth + 1)))
        : null;
    }
    if (ts.isIdentifier(node)) {
      const sources = this.resolved(node, depth);
      return sources && concat(sources.map((source) => this.elements(source, depth + 1)));
    }
    return null;
  }

  // Only follow the generated single-provider slot when the host actually
  // reads its value. An empty or conflicting slot contributes no route.
  providerValue(call, depth) {
    if (!ts.isIdentifier(call.expression)) return null;
    const ref = findDeclaration(call.expression);
    const owner = ref?.parent;
    if (!owner) return null;
    if (ts.isVariableDeclaration(owner) && isConst(owner) && !call.arguments.length) {
      const fn = unwrap(owner.initializer);
      if (!fn || !ts.isArrowFunction(fn) || fn.parameters.length) return null;
      call = unwrap(fn.body);
      if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return null;
    }
    const helper = findDeclaration(call.expression)?.parent;
    if (
      !helper ||
      !ts.isImportSpecifier(helper) ||
      helper.isTypeOnly ||
      helper.parent.parent.isTypeOnly ||
      (helper.propertyName ?? helper.name).text !== 'optionalProvider'
    )
      return null;
    const fromFile = call.getSourceFile().fileName;
    const provider = this.host.resolveImport(
      helper.parent.parent.parent.moduleSpecifier.text,
      fromFile
    );
    if (
      !provider ||
      relPath(this.host.rootDir, provider.fileName) !== 'packages/plugins/src/libraries/provider.ts'
    )
      return null;
    const input = call.arguments[0];
    if (!input || !ts.isIdentifier(input)) return null;
    const binding = findDeclaration(input)?.parent;
    if (!binding || !ts.isImportClause(binding) || binding.isTypeOnly) return null;
    const registry = this.host.resolveImport(binding.parent.moduleSpecifier.text, fromFile);
    if (
      !registry ||
      !relPath(this.host.rootDir, registry.fileName).startsWith(
        'packages/plugins/src/composition/bindings/'
      )
    )
      return null;
    const exports = unwrap(registry.statements.find(ts.isExportAssignment)?.expression);
    const method = (node, name) =>
      node &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === name
        ? node.expression.expression
        : null;
    const sorted = method(exports, 'map');
    const mapper = sorted && exports.arguments[0];
    if (
      !mapper ||
      !ts.isArrowFunction(mapper) ||
      mapper.parameters.length !== 1 ||
      !ts.isIdentifier(mapper.parameters[0].name) ||
      !ts.isPropertyAccessExpression(mapper.body) ||
      mapper.body.name.text !== 'value' ||
      !ts.isIdentifier(mapper.body.expression) ||
      findDeclaration(mapper.body.expression) !== mapper.parameters[0].name
    )
      return null;
    const entries = method(sorted, 'sort');
    if (!entries || !ts.isArrayLiteralExpression(entries) || entries.elements.length !== 1)
      return null;
    const entry = entries.elements[0];
    if (!ts.isIdentifier(entry)) return null;
    const registration = findDeclaration(entry)?.parent;
    if (!registration || !ts.isImportClause(registration) || registration.isTypeOnly) return null;
    const target = this.host.resolveImport(
      registration.parent.moduleSpecifier.text,
      registry.fileName
    );
    const contribution = unwrap(target?.statements.find(ts.isExportAssignment)?.expression);
    if (!contribution || !ts.isObjectLiteralExpression(contribution)) return null;
    const value = unwrap(propertyInitializer(contribution, 'value'));
    return this.objects(value, depth + 1);
  }

  /** Object literals an expression can be, or null. */
  objects(expression, depth) {
    const node = unwrap(expression);
    if (depth > MAX_DEPTH || !node) return null;
    if (ts.isCallExpression(node)) return this.providerValue(node, depth);
    if (ts.isObjectLiteralExpression(node)) return [node];
    if (ts.isIdentifier(node)) {
      const sources = this.resolved(node, depth);
      return sources && concat(sources.map((source) => this.objects(source, depth + 1)));
    }
    return null;
  }

  /** Every string the expression can evaluate to, or null when not static. */
  strings(expression, depth = 0) {
    const node = unwrap(expression);
    if (depth > MAX_DEPTH || !node) return null;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
    if (ts.isTemplateExpression(node)) {
      let out = [node.head.text];
      for (const span of node.templateSpans)
        out = product(product(out, this.strings(span.expression, depth + 1)), [span.literal.text]);
      return out;
    }
    if (ts.isConditionalExpression(node)) {
      const condition = unwrap(node.condition);
      if (ts.isBinaryExpression(condition)) {
        const op = condition.operatorToken.kind;
        if (
          op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsEqualsToken
        ) {
          const left = this.strings(condition.left, depth + 1);
          const right = this.strings(condition.right, depth + 1);
          if (left?.length === 1 && right?.length === 1) {
            const truth = (left[0] === right[0]) === (op === ts.SyntaxKind.EqualsEqualsEqualsToken);
            return this.strings(truth ? node.whenTrue : node.whenFalse, depth + 1);
          }
        }
      }
      return union([
        this.strings(node.whenTrue, depth + 1),
        this.strings(node.whenFalse, depth + 1)
      ]);
    }
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      if (operator === ts.SyntaxKind.PlusToken)
        return product(this.strings(node.left, depth + 1), this.strings(node.right, depth + 1));
      if (
        operator !== ts.SyntaxKind.QuestionQuestionToken &&
        operator !== ts.SyntaxKind.BarBarToken
      )
        return null;
      const fallback = this.strings(node.right, depth + 1);
      const left = unwrap(node.left);
      if (!ts.isPropertyAccessExpression(left))
        return union([this.strings(left, depth + 1), fallback]);
      const values = this.property(left.expression, left.name.text, depth + 1);
      return (
        values &&
        union(
          values.map((value) => (value === MISSING ? fallback : this.strings(value, depth + 1)))
        )
      );
    }
    if (ts.isPropertyAccessExpression(node)) {
      const values = this.property(node.expression, node.name.text, depth + 1);
      return (
        values &&
        union(values.map((value) => (value === MISSING ? null : this.strings(value, depth + 1))))
      );
    }
    if (ts.isIdentifier(node)) {
      const sources = this.resolved(node, depth);
      return sources && union(sources.map((source) => this.strings(source, depth + 1)));
    }
    return null;
  }
}

/** Prefixes applied by enclosing `register(plugin, { prefix })` calls; [''] when none. */
function prefixesFor(nodes, evaluator) {
  let prefixes = [''];
  const scopes = new Set();
  for (const node of nodes)
    for (let current = node.parent; current; current = current.parent)
      if (isFunctionLike(current)) scopes.add(current);
  for (const current of scopes) {
    const registrations = [];
    const inline = current.parent;
    if (ts.isCallExpression(inline) && inline.arguments[0] === current) registrations.push(inline);
    const name = functionName(current);
    if (name)
      for (const call of evaluator.index(current.getSourceFile()).firstArgument.get(name.text) ??
        [])
        if (findDeclaration(call.arguments[0]) === name) registrations.push(call);
    const scoped = [];
    let unprefixed = false;
    for (const call of registrations) {
      const options =
        ts.isPropertyAccessExpression(call.expression) &&
        call.expression.name.text === 'register' &&
        call.arguments[1]
          ? unwrap(call.arguments[1])
          : null;
      const prefix =
        options && ts.isObjectLiteralExpression(options)
          ? propertyInitializer(options, 'prefix')
          : null;
      if (options && !ts.isObjectLiteralExpression(options)) return null;
      if (!prefix) {
        unprefixed = true;
        continue;
      }
      const values = evaluator.strings(prefix);
      if (values === null) return null;
      scoped.push(...values);
    }
    if (scoped.length === 0) continue;
    prefixes = product(unprefixed ? ['', ...scoped] : scoped, prefixes);
    if (prefixes === null) return null;
  }
  return prefixes;
}

/** Names a top-level statement declares, mapped to the node that defines each. */
function topLevelDeclarations(statement) {
  if (ts.isExportAssignment(statement) && !statement.isExportEquals)
    return [['default', statement]];
  if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name)
    return [[statement.name.text, statement]];
  if (ts.isVariableStatement(statement))
    return statement.declarationList.declarations.flatMap((declaration) =>
      bindingNames(declaration.name).map((name) => [name.text, declaration])
    );
  return [];
}

function owners(node) {
  let enclosingFunction = null;
  let topLevelDeclaration = null;
  let exported = false;
  for (
    let child = node, current = node.parent;
    current;
    child = current, current = current.parent
  ) {
    if (isFunctionLike(current)) enclosingFunction ??= functionName(current)?.text ?? null;
    if (!ts.isSourceFile(current)) continue;
    const declared = topLevelDeclarations(child);
    const containing = declared.find(([, definition]) => {
      for (let inner = node; inner; inner = inner.parent) if (inner === definition) return true;
      return false;
    });
    topLevelDeclaration = containing?.[0] ?? null;
    exported = isExported(child);
  }
  return { enclosingFunction, topLevelDeclaration, exported };
}

function isHandler(node) {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

function routeMethods(node, evaluator) {
  const value = unwrap(node);
  const methods = ts.isArrayLiteralExpression(value)
    ? union(value.elements.map((element) => evaluator.strings(element)))
    : evaluator.strings(value);
  return methods?.map((method) => method.toUpperCase()) ?? null;
}

/** Each definition's own method and path when both are read from one object, or null. */
function routeDefinitions(method, url, evaluator) {
  const from = unwrap(method);
  const to = unwrap(url);
  if (
    !ts.isPropertyAccessExpression(from) ||
    !ts.isPropertyAccessExpression(to) ||
    !ts.isIdentifier(from.expression) ||
    !ts.isIdentifier(to.expression) ||
    from.expression.text !== to.expression.text
  )
    return null;
  const definitions = evaluator.objects(from.expression, 0);
  if (!definitions) return null;
  const pairs = [];
  for (const definition of definitions) {
    const ownMethods = evaluator.property(definition, from.name.text, 0);
    const ownUrls = evaluator.property(definition, to.name.text, 0);
    if (!ownMethods || !ownUrls || [...ownMethods, ...ownUrls].includes(MISSING)) return null;
    for (const ownUrl of ownUrls)
      pairs.push({
        methods: union(ownMethods.map((own) => routeMethods(own, evaluator))),
        url: ownUrl
      });
  }
  return pairs;
}

const ISOLATED_HOST = { resolveImport: () => null, sourcesMentioning: () => [] };

/**
 * Routes registered in one parsed source file. `host.resolveImport(specifier,
 * fromFile)` returns the imported module's SourceFile; `host.sourcesMentioning(
 * name, except)` returns other SourceFiles that may call an exported function.
 * Each route names its nearest named `enclosingFunction` and the
 * `topLevelDeclaration` of its file that contains it. A path read from a
 * route object also names its `definition` site (file and line).
 */
export function extractApiRoutes(sf, file, host = ISOLATED_HOST) {
  const evaluator = new Evaluator(host);
  const routes = [];
  const unresolved = [];
  const location = (pathNode) => {
    const source = pathNode.getSourceFile();
    return {
      file: source === sf ? file : relPath(host.rootDir, source.fileName),
      line: lineOf(source, pathNode)
    };
  };
  const emit = (node, methods, pathNode, paths, prefixes, fromDefinition = false) => {
    const where = {
      ...location(node),
      ...owners(node),
      ...(fromDefinition ? { definition: location(pathNode) } : {})
    };
    if (paths === null || prefixes === null || methods === null) {
      unresolved.push({ ...where, expression: pathNode.getText().slice(0, 120) });
      return;
    }
    for (const prefix of prefixes)
      for (const path of paths)
        for (const method of methods) routes.push({ method, path: prefix + path, ...where });
  };
  const paired = (node, method, url) => {
    const queue = [new Evaluator(host, evaluator)];
    let variants = 1;
    while (queue.length) {
      const current = queue.pop();
      const sites = [node];
      for (const [binding, value] of current.bindings)
        if (isFunctionLike(binding)) sites.push(value);
      const definitions = routeDefinitions(method, url, current);
      const pairs = definitions ?? [{ methods: routeMethods(method, current), url }];
      const resolved = pairs.map((pair) => ({ ...pair, paths: current.strings(pair.url) }));
      const prefixes = prefixesFor(sites, current);
      if (!current.pending) {
        for (const pair of resolved)
          emit(sites.at(-1), pair.methods, pair.url, pair.paths, prefixes, !!definitions);
        continue;
      }
      const { binding, values } = current.pending;
      variants += values.length - 1;
      if (current.bindings.size >= MAX_DEPTH || variants > MAX_VARIANTS) {
        emit(sites.at(-1), null, url, null, null);
        continue;
      }
      for (const value of values.toReversed()) {
        const next = new Evaluator(host, current);
        next.bindings.set(binding, value);
        queue.push(next);
      }
    }
  };
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const name = node.expression.name.text;
      const args = node.arguments;
      if (VERBS.has(name) && args.length >= 2) {
        const paths = evaluator.strings(args[0]);
        // Map lookups and HTTP clients share the verb names. A registration
        // ends in its handler, never in a literal (a fallback or a client's
        // body), and its path is a URL path or, when not static, precedes an
        // inline handler.
        const last = unwrap(args[args.length - 1]);
        const isRoute =
          paths === null
            ? isHandler(last)
            : (isHandler(last) ||
                ts.isIdentifier(last) ||
                ts.isCallExpression(last) ||
                ts.isPropertyAccessExpression(last)) &&
              paths.length > 0 &&
              paths.every((path) => path.startsWith('/'));
        if (isRoute) {
          const methods = [name === 'all' ? '*' : name.toUpperCase()];
          const prefixes = prefixesFor([node], evaluator);
          const path = unwrap(args[0]);
          const definitions = ts.isPropertyAccessExpression(path)
            ? evaluator.property(path.expression, path.name.text, 0)
            : null;
          if (paths && definitions?.length && !definitions.includes(MISSING)) {
            for (const definition of definitions)
              emit(node, methods, definition, evaluator.strings(definition), prefixes, true);
          } else emit(node, methods, path, paths, prefixes);
        }
      } else if (name === 'route' && args.length === 1) {
        const options = unwrap(args[0]);
        if (ts.isObjectLiteralExpression(options)) {
          const method = propertyInitializer(options, 'method');
          const url = propertyInitializer(options, 'url');
          if (method && url) paired(node, method, url);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { routes, unresolved };
}

function exportTarget(entry) {
  if (typeof entry === 'string') return entry;
  return entry?.['keeco-source'] ?? entry?.import ?? entry?.default ?? null;
}

/** Source file behind a workspace package specifier, read from its export map. */
function workspaceSource(specifier, rootDir, workspaces) {
  for (const workspace of workspaces.values()) {
    if (specifier !== workspace.name && !specifier.startsWith(`${workspace.name}/`)) continue;
    const subpath = `.${specifier.slice(workspace.name.length)}`;
    const exports = workspace.exports ?? {};
    let target = exportTarget(exports[subpath]);
    if (!target)
      for (const [pattern, entry] of Object.entries(exports)) {
        const star = pattern.indexOf('*');
        if (star < 0 || !subpath.startsWith(pattern.slice(0, star))) continue;
        const candidate = exportTarget(entry);
        if (candidate) target = candidate.replace('*', subpath.slice(star));
      }
    if (!target) return null;
    return resolve(
      rootDir,
      workspace.directory,
      target.replace(/^\.\/dist\//, './src/').replace(/\.js$/, '.ts')
    );
  }
  return null;
}

/** Parsed backend sources with import and call-site lookup across them. */
export async function loadApiSources(rootDir, { roots = ROUTE_ROOTS } = {}) {
  const workspaces = await readWorkspaceMap(rootDir);
  const texts = new Map();
  for (const root of roots) {
    const directory = resolve(rootDir, root);
    if (!existsSync(directory)) continue;
    for (const path of (await walkFiles(directory)).sort()) {
      const file = relPath(rootDir, path);
      if (file.endsWith('.ts') && !TEST_PATH.test(file))
        texts.set(path, readFileSync(path, 'utf8'));
    }
  }
  const parsed = new Map();
  const mentions = new Map();
  const load = (path) => {
    if (!parsed.has(path)) {
      const text = texts.get(path) ?? (existsSync(path) ? readFileSync(path, 'utf8') : null);
      parsed.set(path, text === null ? null : parseSource(path, text));
    }
    return parsed.get(path);
  };
  return {
    rootDir,
    texts,
    load,
    resolveImport(specifier, fromFile) {
      if (!specifier.startsWith('.')) {
        const path = workspaceSource(specifier, rootDir, workspaces);
        return path ? load(path) : null;
      }
      const base = resolve(dirname(fromFile), specifier).replace(/\.js$/, '');
      return load(`${base}.ts`) ?? load(`${base}/index.ts`);
    },
    sourcesMentioning(name, except) {
      if (!mentions.has(name)) {
        const paths = [];
        for (const [path, text] of texts) if (text.includes(name)) paths.push(path);
        mentions.set(name, paths);
      }
      return mentions
        .get(name)
        .filter((path) => path !== except.fileName)
        .map(load);
    }
  };
}

/** Every backend route registration under ROUTE_ROOTS. */
export async function collectApiRoutes(rootDir, options = {}) {
  const sources = options.sources ?? (await loadApiSources(rootDir, options));
  const routes = [];
  const unresolved = [];
  for (const [path, text] of sources.texts) {
    // A route registration always names a verb or `route`.
    if (!/\.\s*(get|post|put|patch|delete|head|options|all|route)\b/.test(text)) continue;
    const found = extractApiRoutes(sources.load(path), relPath(rootDir, path), sources);
    routes.push(...found.routes);
    unresolved.push(...found.unresolved);
  }
  return { routes, unresolved };
}

function isReference(identifier) {
  const parent = identifier.parent;
  return !(
    (ts.isPropertyAccessExpression(parent) && parent.name === identifier) ||
    (ts.isPropertyAssignment(parent) && parent.name === identifier) ||
    (ts.isMethodDeclaration(parent) && parent.name === identifier) ||
    (ts.isPropertySignature(parent) && parent.name === identifier) ||
    (ts.isPropertyDeclaration(parent) && parent.name === identifier) ||
    (ts.isBindingElement(parent) && parent.propertyName === identifier)
  );
}

/**
 * `file#name` keys of the top-level declarations reachable by reference from
 * `entries` ([{ file, name }], repo-relative). References are followed through
 * imports and re-exports; anything mounted through a value the graph cannot
 * see (a registry, a dynamic import) is not reached.
 */
export function reachableDeclarations(sources, entries) {
  const reached = new Set();
  const tables = new WeakMap();
  const table = (sf) => {
    let found = tables.get(sf);
    if (!found) {
      found = new Map(sf.statements.flatMap(topLevelDeclarations));
      tables.set(sf, found);
    }
    return found;
  };
  const queue = entries.map(({ file, name }) => [
    sources.load(resolve(sources.rootDir, file)),
    name
  ]);
  const follow = (sf, specifier, name) => {
    const target = sources.resolveImport(specifier, sf.fileName);
    if (target) queue.push([target, name]);
  };
  while (queue.length > 0) {
    const [sf, name] = queue.pop();
    if (!sf) continue;
    const key = `${relPath(sources.rootDir, sf.fileName)}#${name}`;
    if (reached.has(key)) continue;
    reached.add(key);
    const definition = table(sf).get(name);
    if (!definition) {
      for (const statement of sf.statements) {
        if (!ts.isExportDeclaration(statement) || !statement.moduleSpecifier) continue;
        const clause = statement.exportClause;
        if (!clause) follow(sf, statement.moduleSpecifier.text, name);
        else if (ts.isNamedExports(clause))
          for (const element of clause.elements)
            if (element.name.text === name)
              follow(
                sf,
                statement.moduleSpecifier.text,
                (element.propertyName ?? element.name).text
              );
      }
      continue;
    }
    const visit = (node) => {
      if (ts.isIdentifier(node) && isReference(node)) {
        const declaration = findDeclaration(node);
        const holder = declaration?.parent;
        if (holder && ts.isImportClause(holder))
          follow(sf, holder.parent.moduleSpecifier.text, 'default');
        else if (holder && ts.isImportSpecifier(holder))
          follow(
            sf,
            holder.parent.parent.parent.moduleSpecifier.text,
            (holder.propertyName ?? holder.name).text
          );
        else if (declaration) {
          const owner = table(sf).get(node.text);
          const names = owner
            ? ts.isVariableDeclaration(owner)
              ? bindingNames(owner.name)
              : [owner.name]
            : [];
          if (names.includes(declaration)) queue.push([sf, node.text]);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(definition);
  }
  return reached;
}

/** Path segments with Fastify parameters collapsed to `:` and wildcards to `*`. */
export function routeSegments(path) {
  return path
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => (segment.startsWith(':') ? ':' : segment === '*' ? '*' : segment));
}

/** True when a request shape (`:` = any one segment) can reach the registered path. */
export function pathReaches(requestSegments, registered) {
  const target = routeSegments(registered);
  const wildcard = target.at(-1) === '*';
  if (
    wildcard ? requestSegments.length < target.length - 1 : requestSegments.length !== target.length
  )
    return false;
  return target.every(
    (segment, index) =>
      (wildcard && index === target.length - 1) ||
      segment === ':' ||
      requestSegments[index] === ':' ||
      segment === requestSegments[index]
  );
}
