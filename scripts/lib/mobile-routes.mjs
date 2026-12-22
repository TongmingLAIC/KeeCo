// Static extraction of the HTTP routes the mobile native transport answers.
//
// The transport matches requests with a fixed set of idioms: `METHOD /path`
// and `/path` string comparisons, `startsWith('/api/…')` prefixes, anchored
// regular expressions, and `segments[i] === 'x'` chains bounded by
// `segments.length === N`. A matcher written any other way is returned in
// `unrecognized`, so the check fails instead of losing sight of a route.
import ts from 'typescript';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { lineOf, parseSource, relPath } from './ast-imports.mjs';

export const MOBILE_TRANSPORT_ENTRY = 'src/client/shared/api/mobileNativeTransport.ts';

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const PARAMETER = '\u0000';
const MAX_VARIANTS = 256;

class Unsupported extends Error {}

function product(left, right) {
  if (left.length * right.length > MAX_VARIANTS) throw new Unsupported('too many alternatives');
  const out = [];
  for (const a of left) for (const b of right) out.push(a + b);
  return out;
}

/**
 * Concrete paths an anchored path regular expression accepts, with `[^/]+`
 * rendered as a `:` segment. Returns null for constructs outside the subset
 * the transport uses.
 */
export function regexPaths(source) {
  let at = 0;
  const optional = (values) => {
    if (source[at] === '?') {
      at += 1;
      return [...new Set([...values, ''])];
    }
    if ('*+{'.includes(source[at] ?? ' ')) throw new Unsupported(`quantifier at ${at}`);
    return values;
  };
  const atom = () => {
    const char = source[at];
    if (char === '^' || char === '$') {
      at += 1;
      return [''];
    }
    if (char === '(') {
      at += 1;
      if (source.startsWith('?:', at)) at += 2;
      else if (source[at] === '?') throw new Unsupported(`group at ${at}`);
      const inner = alternatives();
      if (source[at] !== ')') throw new Unsupported('unclosed group');
      at += 1;
      return optional(inner);
    }
    if (char === '[') {
      if (!source.startsWith('[^/]+', at)) throw new Unsupported(`class at ${at}`);
      at += 5;
      if ('?*+{'.includes(source[at] ?? ' ')) throw new Unsupported(`quantifier at ${at}`);
      return [PARAMETER];
    }
    if (char === '\\') {
      const escaped = source[at + 1];
      if (escaped === undefined || /[A-Za-z0-9]/.test(escaped))
        throw new Unsupported(`escape \\${escaped}`);
      at += 2;
      return optional([escaped]);
    }
    if ('.*+?{'.includes(char)) throw new Unsupported(`metacharacter ${char}`);
    at += 1;
    return optional([char]);
  };
  const sequence = () => {
    let out = [''];
    while (at < source.length && source[at] !== '|' && source[at] !== ')')
      out = product(out, atom());
    return out;
  };
  const alternatives = () => {
    const out = sequence();
    while (source[at] === '|') {
      at += 1;
      out.push(...sequence());
    }
    return [...new Set(out)];
  };
  try {
    if (!source.startsWith('^') || !source.endsWith('$')) throw new Unsupported('not anchored');
    const paths = alternatives();
    if (at !== source.length) throw new Unsupported('unbalanced group');
    return paths.map((path) =>
      path
        .split('/')
        .map((segment) => {
          if (segment === PARAMETER) return ':';
          if (segment.includes(PARAMETER)) throw new Unsupported('partial segment');
          return segment;
        })
        .join('/')
    );
  } catch (error) {
    if (error instanceof Unsupported) return null;
    throw error;
  }
}

function unwrap(node) {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isAsExpression(current))
  )
    current = current.expression;
  return current;
}

function isLogical(node, kind) {
  return ts.isBinaryExpression(node) && node.operatorToken.kind === kind;
}

const AND = ts.SyntaxKind.AmpersandAmpersandToken;
const OR = ts.SyntaxKind.BarBarToken;
const EQUALS = ts.SyntaxKind.EqualsEqualsEqualsToken;

function flatten(node, kind, out = []) {
  const value = unwrap(node);
  if (isLogical(value, kind)) {
    flatten(value.left, kind, out);
    flatten(value.right, kind, out);
  } else out.push(value);
  return out;
}

function stringOf(node) {
  const value = unwrap(node);
  return value && (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value))
    ? value.text
    : null;
}

/** [other operand, literal text] of `x === 'literal'`, either way round. */
function comparison(node) {
  if (!isLogical(node, EQUALS)) return null;
  const right = stringOf(node.right);
  if (right !== null) return [unwrap(node.left), right];
  const left = stringOf(node.left);
  return left !== null ? [unwrap(node.right), left] : null;
}

/** Methods named by `method === 'X'` or an `||` of such comparisons, else null. */
function methodsOf(node) {
  const methods = [];
  for (const part of flatten(node, OR)) {
    const compared = comparison(part);
    if (
      !compared ||
      !ts.isIdentifier(compared[0]) ||
      compared[0].text !== 'method' ||
      !METHODS.has(compared[1])
    )
      return null;
    methods.push(compared[1]);
  }
  return methods;
}

/** Methods required by the `&&` conjuncts surrounding a matcher, else null. */
function methodContext(node) {
  let methods = null;
  for (let current = node, parent = node.parent; parent; current = parent, parent = parent.parent) {
    if (isLogical(parent, AND)) {
      const other = parent.left === current ? parent.right : parent.left;
      for (const conjunct of flatten(other, AND)) methods = methodsOf(conjunct) ?? methods;
    } else if (
      !ts.isParenthesizedExpression(parent) &&
      !ts.isNonNullExpression(parent) &&
      !isLogical(parent, OR) &&
      !isLogical(parent, EQUALS) &&
      !ts.isPropertyAccessExpression(parent) &&
      !(ts.isCallExpression(parent) && parent.expression === current) &&
      !(ts.isCallExpression(parent) && parent.arguments.includes(current)) &&
      !ts.isPrefixUnaryExpression(parent)
    )
      break;
  }
  return methods;
}

function segmentNames(sf) {
  const names = new Set();
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      /\.split\(\s*'\/'\s*\)/.test(node.initializer.getText(sf))
    )
      names.add(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

/** Index of `segments[i]`, or null. */
function segmentIndex(node, names) {
  return ts.isElementAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    names.has(node.expression.text) &&
    ts.isNumericLiteral(node.argumentExpression)
    ? Number(node.argumentExpression.text)
    : null;
}

/**
 * Path shapes a `segments.length === N && segments[i] === 'x' …` chain
 * accepts, or null when the chain does not bound the segment count.
 */
function segmentShapes(conjuncts, names) {
  let length = null;
  const fixed = new Map();
  for (const conjunct of conjuncts) {
    if (isLogical(conjunct, EQUALS)) {
      const [left, right] = [unwrap(conjunct.left), unwrap(conjunct.right)];
      if (
        ts.isPropertyAccessExpression(left) &&
        left.name.text === 'length' &&
        ts.isIdentifier(left.expression) &&
        names.has(left.expression.text) &&
        ts.isNumericLiteral(right)
      ) {
        length = Number(right.text);
        continue;
      }
    }
    const alternatives = flatten(conjunct, OR).map(comparison);
    if (alternatives.some((alternative) => alternative === null)) continue;
    const [subject] = alternatives[0];
    const index = segmentIndex(subject, names);
    if (index !== null) {
      if (alternatives.every(([other]) => segmentIndex(other, names) === index))
        fixed.set(
          index,
          alternatives.map(([, text]) => text)
        );
      continue;
    }
    // segments.slice(0, n).join('/') === 'api/…'
    if (
      alternatives.length === 1 &&
      ts.isCallExpression(subject) &&
      ts.isPropertyAccessExpression(subject.expression) &&
      subject.expression.name.text === 'join' &&
      stringOf(subject.arguments[0]) === '/'
    ) {
      const slice = unwrap(subject.expression.expression);
      if (
        ts.isCallExpression(slice) &&
        ts.isPropertyAccessExpression(slice.expression) &&
        slice.expression.name.text === 'slice' &&
        ts.isIdentifier(slice.expression.expression) &&
        names.has(slice.expression.expression.text) &&
        slice.arguments.length === 2 &&
        ts.isNumericLiteral(slice.arguments[0]) &&
        slice.arguments[0].text === '0'
      )
        alternatives[0][1].split('/').forEach((text, offset) => fixed.set(offset, [text]));
    }
  }
  if (fixed.size === 0) return [];
  if (length === null) return null;
  let shapes = [[]];
  for (let index = 0; index < length; index += 1)
    shapes = shapes.flatMap((shape) =>
      (fixed.get(index) ?? [':']).map((segment) => [...shape, segment])
    );
  return shapes;
}

/** Matchers found in one transport source file. */
export function extractMobileRoutes(sf, file) {
  const served = [];
  const unrecognized = [];
  const names = segmentNames(sf);
  const at = (node) => ({ file, line: lineOf(sf, node) });
  const route = (node, methods, path) =>
    served.push({
      kind: 'route',
      methods,
      segments: path.split('/').filter((segment) => segment.length > 0),
      ...at(node)
    });
  const bounded = new Set();
  const segmentTests = [];

  const visit = (node) => {
    if (ts.isRegularExpressionLiteral(node)) {
      const source = node.text.slice(1, node.text.lastIndexOf('/'));
      if (source.startsWith('^\\/api\\/')) {
        const paths = regexPaths(source);
        if (paths === null) unrecognized.push({ ...at(node), text: node.text });
        else for (const path of paths) route(node, methodContext(node), path);
      }
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const text = node.text;
      const [verb, rest] = text.split(' ');
      const parent = node.parent;
      if (METHODS.has(verb) && rest?.startsWith('/api/')) {
        if (isLogical(parent, EQUALS)) route(node, [verb], rest);
        else unrecognized.push({ ...at(node), text });
      } else if (text.startsWith('/api/') && text !== '/api/') {
        if (isLogical(parent, EQUALS)) route(node, methodContext(parent), text);
        else if (
          ts.isCallExpression(parent) &&
          ts.isPropertyAccessExpression(parent.expression) &&
          parent.expression.name.text === 'startsWith'
        ) {
          // A query delimiter ends the pathname, even in a startsWith check.
          const query = text.indexOf('?');
          if (query !== -1) route(node, methodContext(parent), text.slice(0, query));
          else
            served.push({
              kind: 'prefix',
              methods: methodContext(parent),
              prefix: text,
              ...at(node)
            });
        }
        // `'/api/…'.length` only strips a prefix that is matched elsewhere.
        else if (!(ts.isPropertyAccessExpression(parent) && parent.name.text === 'length'))
          unrecognized.push({ ...at(node), text });
      }
    } else if (isLogical(node, AND)) {
      let outer = node.parent;
      while (ts.isParenthesizedExpression(outer)) outer = outer.parent;
      if (!isLogical(outer, AND)) {
        const conjuncts = flatten(node, AND);
        const shapes = segmentShapes(conjuncts, names);
        if (shapes !== null && shapes.length > 0) {
          bounded.add(node);
          let methods = null;
          for (const conjunct of conjuncts) methods = methodsOf(conjunct) ?? methods;
          for (const shape of shapes) route(node, methods, shape.join('/'));
        }
      }
    } else if (isLogical(node, EQUALS)) {
      const compared = comparison(node);
      if (compared && segmentIndex(compared[0], names) !== null) segmentTests.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  // A segment test outside a length-bounded chain is a refinement only when
  // it sits in the body of an `if` whose condition is such a chain.
  for (const node of segmentTests) {
    let covered = false;
    for (
      let child = node, current = node.parent;
      current && !covered;
      child = current, current = current.parent
    )
      covered =
        bounded.has(current) ||
        (ts.isIfStatement(current) &&
          child !== current.expression &&
          bounded.has(unwrap(current.expression)));
    if (!covered) unrecognized.push({ ...at(node), text: node.getText(sf) });
  }
  unrecognized.sort((a, b) => a.line - b.line);
  return { served, unrecognized };
}

/** Matchers of the transport entry and the `mobileNative*` handlers it imports. */
export function collectMobileRoutes(rootDir, entry = MOBILE_TRANSPORT_ENTRY) {
  const entryPath = resolve(rootDir, entry);
  const files = [entryPath];
  const entrySource = parseSource(entryPath, readFileSync(entryPath, 'utf8'));
  for (const statement of entrySource.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    const specifier = statement.moduleSpecifier.text;
    if (!specifier.startsWith('./mobileNative')) continue;
    const path = resolve(dirname(entryPath), `${specifier}.ts`);
    if (existsSync(path)) files.push(path);
  }
  const served = [];
  const unrecognized = [];
  for (const path of files) {
    const sf = path === entryPath ? entrySource : parseSource(path, readFileSync(path, 'utf8'));
    const found = extractMobileRoutes(sf, relPath(rootDir, path));
    served.push(...found.served);
    unrecognized.push(...found.unrecognized);
  }
  return { served, unrecognized, files: files.map((path) => relPath(rootDir, path)) };
}
