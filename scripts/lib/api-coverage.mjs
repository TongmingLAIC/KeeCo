import pluginClientPaths from './plugin-client-roots.cjs';
// Machine-readable frontend API contract ledger: discovery, build, validate.
//
// The ledger (docs/migration/api-coverage.json) is regenerated from read-only
// sources — never hand-typed for facts — while human annotations (status
// overrides, reasons, gaps, acceptance evidence) are preserved per entry key.
//
// Discovery extracts, via the TypeScript compiler API (no source regexes):
//   frontend: shared/api helper calls (apiQuery/apiGet/apiCommand/apiUpdate/
//             apiUpsert/apiRemove/apiRequest/apiResponse), gatewayFetch,
//             sendBeacon, new WebSocket / new EventSource, direct fetch — plus
//             remaining literal '/api/…' '/prometheus/…' strings flagged
//             literal-context for manual confirmation. Same-file string-const
//             folding resolves `${BASE}/detail` style call sites; helper calls
//             whose path still cannot be folded are recorded in
//             review.unresolvedCallSites instead of being dropped.
//   node:     Fastify route registrations (app.get/post/…/route) in apps/api,
//             shared route definitions apps/api mounts (located at their
//             definition), plus '/api/…' literal anchors (WS path constants).
//   evidence: '/api/…' literals in tests/** — locators, never proof.
//
// Statuses are migration bookkeeping. A route existing, a 403/404, or a name
// looking similar is NOT compatibility; only `accepted` (which requires
// acceptance evidence and no unresolved review flags) records verified
// behaviour, and endpoint counts never close the migration.
import ts from 'typescript';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import {
  isSourceFileName,
  lineOf,
  literalText,
  parseSource,
  relPath,
  walkFiles
} from './ast-imports.mjs';
import {
  API_HOSTS,
  collectApiRoutes,
  loadApiSources,
  reachableDeclarations
} from './api-routes.mjs';

export const LEDGER_VERSION = 1;
export const LEDGER_STATUSES = [
  'pending-migration',
  'implemented-unverified',
  'partial',
  'accepted',
  'explicitly-unsupported'
];
// Transport protocols an entry may declare — strictly enumerated, required for
// every entry. A missing or unknown protocol must NEVER fall into a non-HTTP
// evidence branch: there is no default upgrade authority.
export const LEDGER_PROTOCOLS = ['http', 'ws', 'sse', 'beacon'];
const MANUAL_STATUSES = new Set(['partial', 'accepted', 'explicitly-unsupported']);

const FRONTEND_TREES = [
  'src/client/shared',
  'src/client/features',
  'src/client/components',
  'src/client/app',
  'src/client/admin'
];
const NODE_TREE = 'apps/api/src';
// Where a node locator points: apps/api, or a shared route definition it mounts.
const isNodeSource = (file) => file.startsWith('apps/api/') || file.startsWith('packages/');
const TEST_TREE = 'tests';
const CLIENT_TEST_NOISE =
  /(?:\/|^)(?:test|tests|testdata|__tests__)(?:\/|$)|\.test\.[cm]?[jt]sx?$|\.spec\.[cm]?[jt]sx?$/;

const GET_HELPERS = new Set(['apiQuery', 'apiGet']);
const POST_HELPERS = new Set(['apiCommand', 'apiUpdate', 'apiUpsert', 'apiRemove']);
const GENERIC_HELPERS = new Set(['apiRequest', 'apiResponse']);

// Literal strings that look like endpoints but are prefix checks / UI strings.
// Each exclusion is deliberate; keep this list short and commented.
const EXCLUDED_LITERALS = new Set([
  '/api/', // client.ts isServicePath prefix check
  '/api/self/v1', // collaborationRuntime.ts gatewayUrl prefix check
  '/api', // generic prefix checks
  // surface roots are base fragments, never endpoints themselves
  '/api/v1',
  '/api/public/v1',
  '/api/center/v1',
  '/api/self/v1',
  '/api/runtime/v1',
  '/api/llm/v1'
]);

// Template marker sentinel, built at runtime so the source stays plain ASCII.
const MARK = String.fromCharCode(0);

const lastIdentifierOfExpr = (expr) => {
  const match = /([A-Za-z_$][\w$]*)\s*$/.exec(expr);
  return match ? match[1] : 'param';
};

/** Slice a cooked literal to the protocol root ('/api/…', '/prometheus/…'). */
function slicePathRoot(text) {
  const api = text.indexOf('/api/');
  const prom = text.indexOf('/prometheus/');
  const idx = api === -1 ? prom : prom === -1 ? api : Math.min(api, prom);
  if (idx <= 0) return idx === 0 ? text : null;
  return text.slice(idx);
}

/**
 * Normalize a cooked literal (may contain '${}' markers) into
 * { display, match, dynamic, query }.
 *   display: params named from expression texts ({installation})
 *   match:   params erased ({})
 * Substitutions before the protocol root (transport bases like
 * `${apiBaseUrl()}/api/…`) are dropped, not treated as path params.
 */
function normalizePath(cooked, expressions) {
  let text = cooked;
  const named = [];
  let i = 0;
  while (true) {
    const marker = text.indexOf('${}');
    if (marker === -1) break;
    const name = expressions[i] ? lastIdentifierOfExpr(expressions[i]) : 'param';
    named.push(name);
    text = text.slice(0, marker) + MARK + i + MARK + text.slice(marker + 3); // '${}' is 3 chars
    i += 1;
  }
  const sliced = slicePathRoot(text);
  if (!sliced) return null;
  const [pathOnly, query = ''] = sliced.split('?');
  const markerRe = new RegExp(MARK + '(\\d+)' + MARK, 'g');
  // dynamic only when a substitution survives the root-slice as a path/query param
  const dynamic = markerRe.test(pathOnly) || new RegExp(MARK + '\\d+' + MARK).test(query);
  const display = pathOnly.replace(markerRe, (_, n) => `{${named[Number(n)] ?? 'param'}}`);
  const match = pathOnly
    .replace(new RegExp(MARK + '(\\d+)' + MARK, 'g'), '{}')
    // Brace params with a colon-action suffix erase the whole segment
    // (`/models/{model}:generateContent` is one URL segment — the action
    // rides inside it — so it matches a single `:param` node segment). The
    // action may itself be a template span (`:{operation}` —
    // nativeInference.ts), which rides inside the same segment too.
    .replace(/\{[^{}]*\}(?::(?:[A-Za-z][A-Za-z0-9_]*|\{\}))?(?=\/|$)/g, '{}');
  const queryNorm = query.replace(new RegExp(MARK + '\\d+' + MARK, 'g'), '{}');
  return {
    display: display.replace(/\/+$/, '') || display,
    match: match.replace(/\/+$/, '') || match,
    dynamic,
    query: queryNorm
  };
}

function normalizeNodePath(raw) {
  // Fastify ':param' and wildcard '*' segments and template markers → {}.
  const withParams = raw
    .replace(/(^|\/):[^/]+/g, '$1{}')
    .replace(/\/\*$/, '/{}')
    .replace(/\$\{\}/g, '{}');
  return withParams.replace(/\/+$/, '') || withParams;
}

function segments(path) {
  return path.split('/').filter((segment) => segment.length > 0);
}

/**
 * Param-aware equality: same segment count; a '{}' segment matches any single
 * literal segment. Used for frontend↔node↔test matching.
 */
export function paramAwareEqual(a, b) {
  if (a === b) return true;
  const as = segments(a);
  const bs = segments(b);
  if (as.length !== bs.length) return false;
  for (let i = 0; i < as.length; i += 1) {
    if (as[i] === '{}' || bs[i] === '{}') continue;
    if (as[i] !== bs[i]) return false;
  }
  return true;
}

/** A parameterized server route covers a concrete caller, never the reverse. */
function routeCoversPath(route, caller) {
  const registered = segments(route);
  const requested = segments(caller);
  return (
    registered.length === requested.length &&
    registered.every((part, index) => part === '{}' || part === requested[index])
  );
}

function surfaceOf(path) {
  if (path.startsWith('/api/public/v1/')) return 'public';
  if (path.startsWith('/api/center/v1/')) return 'center';
  if (path.startsWith('/api/self/v1/')) return 'self';
  if (path.startsWith('/api/runtime/v1/')) return 'runtime';
  if (path.startsWith('/api/llm/')) return 'gateway';
  if (path.startsWith('/api/v1/')) return 'tenant';
  if (path.startsWith('/prometheus/')) return 'prometheus';
  if (path.startsWith('/api/')) return 'api-root';
  return 'other';
}

function domainOf(path, surface) {
  const prefix = {
    public: '/api/public/v1/',
    center: '/api/center/v1/',
    self: '/api/self/v1/',
    runtime: '/api/runtime/v1/',
    gateway: '/api/llm/',
    tenant: '/api/v1/',
    prometheus: '/prometheus/'
  }[surface];
  if (!prefix) return surface === 'api-root' ? 'api-root' : 'other';
  const rest = path.slice(prefix.length);
  return rest.split('/', 1)[0] || 'root';
}

/** Group label: exported object/function the call site lives in. */
function groupLabel(sf, node) {
  const parts = [];
  let current = node.parent;
  while (current && parts.length < 3) {
    if (ts.isPropertyAssignment(current) && ts.isIdentifier(current.name)) {
      parts.unshift(current.name.text);
      current = current.parent;
      continue;
    }
    break;
  }
  while (current) {
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) {
      parts.unshift(current.name.text);
      break;
    }
    if (ts.isFunctionDeclaration(current) && current.name) {
      parts.unshift(current.name.text);
      break;
    }
    current = current.parent;
  }
  return parts.join('.') || 'module';
}

/**
 * Same-file folding context for path arguments. Names resolve by lexical
 * container — a declaration binds its nearest enclosing block / function body
 * / module scope, and a use site resolves by walking outward from itself, so
 * same-name locals in sibling functions never collide (the last-initializer
 * wins-by-name bug is gone). Duplicate declarations inside ONE container are
 * ambiguous and resolve to nothing — unresolved beats guessing.
 * Trackers:
 *   const X = <foldable>                 module- or function-scoped bindings
 *   const url = new URL(<arg>, base)     for WebSocket(url.toString()) unwraps
 *   function f(..) { return <foldable> } single-expression local functions
 * Folding produces a SET of concrete path variants, because conditional bases
 * are the repo's dominant dual-surface idiom:
 *   const root = scope === 'self' ? '/api/self/v1/x' : '/api/v1/x'
 *   `${opsBase(scope)}/instances-runtime`   → center + tenant endpoints
 * Sites nothing folds stay in review.unresolvedCallSites — never guessed.
 */
const MAX_PATH_VARIANTS = 8;

function isLexicalContainer(node) {
  return (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isForOfStatement(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function lexicalContainerOf(node) {
  for (let current = node.parent; current; current = current.parent)
    if (isLexicalContainer(current)) return current;
  return null;
}

/** Resolve a declared name for a use site, innermost container first. */
function lookupName(declarations, name, useNode) {
  for (let scope = useNode; scope; scope = scope.parent) {
    if (!isLexicalContainer(scope)) continue;
    const hits = declarations.filter((d) => d.name === name && d.container === scope);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return null; // ambiguous in one scope — never guess
  }
  return null;
}

function foldContext(sf) {
  const bindings = []; // { name, container, init }
  const fnReturns = []; // { name, container, body }
  const urlArgs = []; // { name, container, arg }
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = node.initializer;
      const record = { name: node.name.text, container: lexicalContainerOf(node), init };
      bindings.push(record);
      if (
        ts.isNewExpression(init) &&
        ts.isIdentifier(init.expression) &&
        init.expression.text === 'URL' &&
        init.arguments?.length
      )
        urlArgs.push({ name: node.name.text, container: record.container, arg: init.arguments[0] });
      const arrowBody = singleReturnBody(init);
      if (arrowBody)
        fnReturns.push({ name: node.name.text, container: record.container, body: arrowBody });
    } else if (
      (ts.isParameter(node) || ts.isVariableDeclaration(node)) &&
      ts.isIdentifier(node.name)
    ) {
      // A parameter or loop binding shadows same-name constants in outer scopes.
      bindings.push({ name: node.name.text, container: lexicalContainerOf(node), init: null });
    } else if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      const body = singleReturnBody(node);
      if (body) fnReturns.push({ name: node.name.text, container: lexicalContainerOf(node), body });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return {
    bindingInit: (name, useNode) => lookupName(bindings, name, useNode)?.init ?? null,
    fnReturn: (name, useNode) => lookupName(fnReturns, name, useNode)?.body ?? null,
    urlArg: (name, useNode) => lookupName(urlArgs, name, useNode)?.arg ?? null
  };
}

/** Expression body of `=> expr`, or the sole `return expr;` of a block body. */
function singleReturnBody(fn) {
  if (!ts.isArrowFunction(fn) && !ts.isFunctionDeclaration(fn) && !ts.isFunctionExpression(fn))
    return null;
  if (!ts.isBlock(fn.body)) return fn.body;
  const statements = fn.body.statements.filter((statement) => ts.isReturnStatement(statement));
  if (statements.length !== 1 || fn.body.statements.length !== 1) return null;
  return statements[0].expression ?? null;
}

/**
 * Fold an expression into concrete path variants [{text, expressions}], or
 * null when not statically foldable. `expressions` carries the source text of
 * substitutions left as dynamic markers inside `text` ('${}').
 * `sources` (optional out-param) accumulates the literal nodes whose text
 * actually contributed — used to mark them attributed and to anchor callers.
 */
function foldVariants(node, ctx, seen = new Set(), sources = null) {
  if (!node) return null;
  // tryFold rolls back sources collected by a branch that ends up failing
  const tryFold = (target) => {
    const mark = sources?.length ?? 0;
    const variants = foldVariants(target, ctx, seen, sources);
    if (!variants?.length && sources) sources.length = mark;
    return variants;
  };
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    sources?.push(node);
    return [{ text: node.text, expressions: [] }];
  }
  if (ts.isParenthesizedExpression(node)) return foldVariants(node.expression, ctx, seen, sources);
  if (ts.isTemplateExpression(node)) {
    let acc = [{ text: node.head.text, expressions: [] }];
    for (const span of node.templateSpans) {
      const inner = foldVariants(span.expression, ctx, seen, sources);
      const next = [];
      for (const base of acc) {
        if (inner?.length) {
          for (const variant of inner)
            next.push({
              text: base.text + variant.text + span.literal.text,
              expressions: [...base.expressions, ...variant.expressions]
            });
        } else {
          // not foldable → dynamic path parameter, kept as a marker
          next.push({
            text: base.text + '${}' + span.literal.text,
            expressions: [...base.expressions, span.expression.getText()]
          });
        }
      }
      acc = next;
      if (acc.length > MAX_PATH_VARIANTS) return null;
    }
    sources?.push(node);
    return acc;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = tryFold(node.left);
    const right = tryFold(node.right);
    if (!left?.length || !right?.length) return null;
    const out = [];
    for (const l of left)
      for (const r of right)
        out.push({ text: l.text + r.text, expressions: [...l.expressions, ...r.expressions] });
    return out.length > MAX_PATH_VARIANTS ? null : out;
  }
  if (ts.isConditionalExpression(node)) {
    const whenTrue = tryFold(node.whenTrue);
    const whenFalse = tryFold(node.whenFalse);
    if (!whenTrue?.length || !whenFalse?.length) return null;
    return [...whenTrue, ...whenFalse];
  }
  if (ts.isIdentifier(node)) {
    const init = ctx.bindingInit(node.text, node);
    if (init && !seen.has(init)) {
      seen.add(init);
      const variants = tryFold(init);
      seen.delete(init);
      if (variants?.length) return variants;
    }
    return null;
  }
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    const body = ctx.fnReturn(node.expression.text, node);
    if (body && !seen.has(body)) {
      seen.add(body);
      const variants = tryFold(body);
      seen.delete(body);
      if (variants?.length) return variants;
    }
    return null;
  }
  return null;
}

/**
 * Resolve a path argument to concrete variants, or a pass-through/unresolved
 * verdict:
 *   1. direct folding (literals, templates, conditionals, local consts/fns)
 *   2. builder call — localFn(<foldable>, …) declares that literal as its path
 *      (apiURL('/api/…', query) at a fetch call site)
 *   3. pass-through — the argument (or the first actual of a local call)
 *      forwards an enclosing function's path parameter: transport plumbing,
 *      the endpoint is declared where the literal is passed
 *   4. unresolved — genuinely opaque (multi-statement builders); recorded in
 *      review.unresolvedCallSites, never guessed
 */
function resolvePathArg(arg, ctx, sources = null) {
  const variants = foldVariants(arg, ctx, new Set(), sources);
  if (variants?.length) return { variants };
  // builder-call shapes, direct or through one identifier binding
  // (fetch(apiURL('/api/…')), fetch(requestURL) with const requestURL = apiURL(path, …))
  const call =
    arg && ts.isCallExpression(arg)
      ? arg
      : arg && ts.isIdentifier(arg)
        ? ctx.bindingInit(arg.text, arg)
        : null;
  if (call && ts.isCallExpression(call) && call.arguments.length) {
    const inner = foldVariants(call.arguments[0], ctx, new Set(), sources);
    if (inner?.length) return { variants: inner };
    if (isParameterRef(call.arguments[0])) return { passThrough: true };
  }
  if (isParameterRef(arg)) return { passThrough: true };
  return { unresolved: true };
}

/** True when `node` is an Identifier naming a parameter of an enclosing function. */
function isParameterRef(node) {
  if (!node || !ts.isIdentifier(node)) return false;
  let current = node.parent;
  while (current) {
    if (
      ts.isFunctionDeclaration(current) ||
      ts.isFunctionExpression(current) ||
      ts.isArrowFunction(current)
    )
      for (const param of current.parameters)
        if (ts.isIdentifier(param.name) && param.name.text === node.text) return true;
    current = current.parent;
  }
  return false;
}

/**
 * Content anchor for a folded call site: the longest literal chunk among the
 * sources the fold actually consumed, so validation can prove the caller
 * still exists even when the final path is assembled from pieces and appears
 * nowhere verbatim.
 */
function anchorOf(sources) {
  let best = '';
  for (const node of sources) {
    if (ts.isTemplateExpression(node)) {
      const chunks = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)];
      for (const chunk of chunks) if (chunk.length > best.length) best = chunk;
    } else if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      node.text.length > best.length
    )
      best = node.text;
  }
  return best || null;
}

/** True when the literal is a module specifier (import/export/require/dynamic/type). */
function isModuleSpecifier(node) {
  const parent = node.parent;
  if (!parent) return false;
  if (
    (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) &&
    parent.moduleSpecifier === node
  )
    return true;
  if (ts.isExternalModuleReference(parent) && parent.expression === node) return true;
  // Lazy SDK maps repeat the import specifier as their lookup key.
  if (
    ts.isPropertyAssignment(parent) &&
    parent.name === node &&
    ts.isStringLiteral(node) &&
    ts.isArrowFunction(parent.initializer)
  ) {
    const call = parent.initializer.body;
    if (
      ts.isCallExpression(call) &&
      call.expression.kind === ts.SyntaxKind.ImportKeyword &&
      call.arguments[0] &&
      ts.isStringLiteral(call.arguments[0]) &&
      call.arguments[0].text === node.text
    )
      return true;
  }
  // type-position `import('../api/types').T` parses as ImportTypeNode, not a call
  if (
    ts.isLiteralTypeNode(parent) &&
    ts.isImportTypeNode(parent.parent) &&
    parent.parent.argument === parent
  )
    return true;
  return Boolean(
    ts.isCallExpression(parent) &&
    parent.arguments[0] === node &&
    (parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(parent.expression) && parent.expression.text === 'require'))
  );
}

function methodFromOptions(arg) {
  if (!arg || !ts.isObjectLiteralExpression(arg)) return null;
  for (const property of arg.properties) {
    if (
      ts.isPropertyAssignment(property) &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
      property.name.text === 'method' &&
      ts.isStringLiteral(property.initializer)
    )
      return property.initializer.text.toUpperCase();
  }
  return null;
}

function hasOption(arg, name) {
  if (!arg || !ts.isObjectLiteralExpression(arg)) return false;
  return arg.properties.some(
    (property) =>
      (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
      property.name.text === name
  );
}

/** Discover frontend endpoint call sites (HTTP/WS/SSE/beacon + literals). */
export async function discoverFrontend(root) {
  const callSites = [];
  const literals = [];
  const unresolved = [];
  for (const tree of [...FRONTEND_TREES, ...pluginClientPaths.pluginClientRoots(root)]) {
    let files;
    try {
      files = await walkFiles(join(root, tree), { skipDirs: ['node_modules', 'dist', 'testdata'] });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!isSourceFileName(file) || CLIENT_TEST_NOISE.test(file)) continue;
      const rel = relPath(root, file);
      const sf = parseSource(file, await readFile(file, 'utf8'));
      const ctx = foldContext(sf);
      const covered = new Set(); // literal offsets already attributed to a call
      const visit = (node) => {
        for (const site of classifyCall(sf, node, ctx) ?? []) {
          if (site.passThrough) continue; // plumbing: forwards its own path parameter
          if (site.unresolved)
            unresolved.push({
              file: rel,
              line: lineOf(sf, node),
              group: site.group,
              kind: site.kind
            });
          else {
            const { pathNode, sources: foldSourcesNodes, ...rest } = site;
            void pathNode;
            // every literal the fold consumed is attributed to this call — base
            // fragments and const paths must not resurface as standalone entries
            for (const source of foldSourcesNodes ?? []) covered.add(source.getStart(sf));
            callSites.push({
              ...rest,
              file: rel,
              line: lineOf(sf, node),
              anchor: anchorOf(foldSourcesNodes ?? [])
            });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      collectLiterals(sf, literals, rel, covered);
    }
  }
  return { callSites, literals, unresolved };
}

/**
 * Classify one call/new expression into endpoint call sites — usually one,
 * one per folded path variant for conditional dual-surface bases. Returns
 * null for non-endpoint expressions. A site is either {unresolved}, {passThrough},
 * or concrete with method/path/flags.
 */
function classifyCall(sf, node, ctx) {
  if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return null;
  const group = groupLabel(sf, node);

  if (ts.isNewExpression(node)) {
    const callee = node.expression;
    if (ts.isIdentifier(callee) && (callee.text === 'WebSocket' || callee.text === 'EventSource')) {
      let arg = node.arguments?.[0];
      if (
        arg &&
        ts.isNewExpression(arg) &&
        ts.isIdentifier(arg.expression) &&
        arg.expression.text === 'URL' &&
        arg.arguments?.length
      )
        arg = arg.arguments[0];
      else if (
        arg &&
        ts.isCallExpression(arg) &&
        ts.isPropertyAccessExpression(arg.expression) &&
        arg.expression.name.text === 'toString' &&
        ts.isIdentifier(arg.expression.expression)
      )
        arg = ctx.urlArg(arg.expression.expression.text, arg.expression.expression); // const url = new URL(…)
      const sources = [];
      const resolved = arg ? resolvePathArg(arg, ctx, sources) : { unresolved: true };
      const protocol = callee.text === 'WebSocket' ? 'ws' : 'sse';
      const normalizeds = (resolved.variants ?? [])
        .map((variant) => normalizePath(variant.text, variant.expressions))
        .filter(Boolean);
      if (!normalizeds.length) {
        if (resolved.passThrough)
          return [{ kind: callee.text, group, passThrough: true, protocol }];
        return [{ kind: callee.text, group, unresolved: true, protocol }];
      }
      return normalizeds.map((normalized) => ({
        kind: callee.text,
        group,
        protocol,
        method: 'GET',
        pathNode: arg,
        sources,
        flags: normalized.dynamic ? ['dynamic-path'] : [],
        ...normalized
      }));
    }
    return null;
  }

  const callee = node.expression;
  const args = node.arguments ?? [];
  const helperName = ts.isIdentifier(callee) ? callee.text : '';

  const pathArg =
    ts.isPropertyAccessExpression(callee) && callee.name.text === 'sendBeacon'
      ? args[0]
      : GET_HELPERS.has(helperName) ||
          POST_HELPERS.has(helperName) ||
          GENERIC_HELPERS.has(helperName) ||
          helperName === 'gatewayFetch' ||
          helperName === 'fetch'
        ? args[0]
        : null;
  if (pathArg === undefined || pathArg === null) return null;

  const kind =
    ts.isPropertyAccessExpression(callee) && callee.name.text === 'sendBeacon'
      ? 'sendBeacon'
      : helperName;
  const baseProtocol =
    ts.isPropertyAccessExpression(callee) && callee.name.text === 'sendBeacon' ? 'beacon' : 'http';
  const sources = [];
  const resolved = resolvePathArg(pathArg, ctx, sources);
  if (resolved.passThrough) return [{ kind, group, passThrough: true }];
  if (resolved.unresolved) return [{ kind, group, unresolved: true }];
  const normalizeds = resolved.variants
    .map((variant) => normalizePath(variant.text, variant.expressions))
    .filter(Boolean);
  if (!normalizeds.length) return null; // foldable but no protocol root — not an endpoint call

  let fixedMethod = null;
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'sendBeacon')
    fixedMethod = 'POST';
  else if (GET_HELPERS.has(helperName)) fixedMethod = 'GET';
  else if (POST_HELPERS.has(helperName)) fixedMethod = 'POST';
  else if (helperName === 'fetch' || helperName === 'gatewayFetch')
    fixedMethod = methodFromOptions(args[1]) ?? 'GET';

  return normalizeds.map((normalized) => {
    const method =
      fixedMethod ??
      methodFromOptions(args[1]) ??
      (hasOption(args[1], 'body') || hasOption(args[1], 'rawBody') ? 'POST' : 'GET');
    const flags = [];
    if (baseProtocol === 'beacon') flags.push('beacon');
    if (hasOption(args[1], 'rawBody')) flags.push('multipart-upload');
    if (/\/download$|\/assets|bundle/.test(normalized.match)) flags.push('file-bytes');
    if (normalized.dynamic) flags.push('dynamic-path');
    return {
      kind,
      group,
      protocol: baseProtocol,
      method,
      pathNode: pathArg,
      sources,
      flags,
      ...normalized
    };
  });
}

function isAbsoluteUrlPrefix(node, text) {
  const call = node.parent;
  return (
    /^https?:\/\//i.test(text) &&
    ts.isCallExpression(call) &&
    call.arguments[0] === node &&
    ts.isPropertyAccessExpression(call.expression) &&
    call.expression.name.text === 'startsWith'
  );
}

/** Remaining '/api/…' literals not attributed to a classified call site. */
function collectLiterals(sf, literals, rel, covered) {
  const visit = (node) => {
    if (!isModuleSpecifier(node)) {
      const cooked = literalText(node);
      if (cooked && !isAbsoluteUrlPrefix(node, cooked.text)) {
        const normalized = normalizePath(cooked.text, cooked.expressions);
        if (
          normalized &&
          !covered.has(node.getStart(sf)) &&
          !EXCLUDED_LITERALS.has(normalized.match)
        )
          literals.push({
            file: rel,
            line: lineOf(sf, node),
            context: contextOf(sf, node),
            ...normalized
          });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function contextOf(sf, node) {
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent)) return 'variable';
  if (ts.isCallExpression(parent)) return 'call-argument';
  if (ts.isPropertyAssignment(parent)) return 'property';
  if (ts.isBinaryExpression(parent)) return 'comparison';
  return 'other';
}

/** Fastify `app.get(path, { websocket: true }, …)` registration? */
function routeIsWebsocket(optionsNode) {
  return Boolean(
    optionsNode &&
    ts.isObjectLiteralExpression(optionsNode) &&
    optionsNode.properties.some(
      (property) =>
        ts.isPropertyAssignment(property) &&
        ts.isIdentifier(property.name) &&
        property.name.text === 'websocket' &&
        property.initializer.kind === ts.SyntaxKind.TrueKeyword
    )
  );
}

/** Expand registration helpers and finite loops only when their arguments are statically known. */
function registeredPathVariants(call, path, ctx) {
  const direct = foldVariants(path, ctx);
  if (direct?.length) return direct;
  const statement = call.parent;
  if (!ts.isExpressionStatement(statement) || !ts.isBlock(statement.parent)) return [];
  const owner = statement.parent.parent;
  let parameter, values;
  if (ts.isForOfStatement(owner) && ts.isVariableDeclarationList(owner.initializer)) {
    const declaration = owner.initializer.declarations[0];
    const source = ts.isAsExpression(owner.expression)
      ? owner.expression.expression
      : owner.expression;
    if (
      !(owner.initializer.flags & ts.NodeFlags.Const) ||
      !declaration ||
      !ts.isIdentifier(declaration.name) ||
      !ts.isArrayLiteralExpression(source) ||
      !source.elements.every(ts.isStringLiteral)
    )
      return [];
    parameter = declaration.name.text;
    values = source.elements;
  } else if (ts.isArrowFunction(owner) && ts.isVariableDeclaration(owner.parent)) {
    const declaration = owner.parent;
    const first = owner.parameters[0];
    const scope = lexicalContainerOf(declaration);
    if (
      !ts.isIdentifier(declaration.name) ||
      !first ||
      !ts.isIdentifier(first.name) ||
      !(declaration.parent.flags & ts.NodeFlags.Const) ||
      !scope?.statements
    )
      return [];
    parameter = first.name.text;
    values = [];
    for (const sibling of scope.statements) {
      if (!ts.isExpressionStatement(sibling) || !ts.isCallExpression(sibling.expression)) continue;
      const invocation = sibling.expression;
      if (
        ts.isIdentifier(invocation.expression) &&
        invocation.expression.text === declaration.name.text &&
        invocation.arguments[0] &&
        ts.isStringLiteral(invocation.arguments[0])
      )
        values.push(invocation.arguments[0]);
    }
  } else return [];

  return values.flatMap(
    (literal) =>
      foldVariants(path, {
        ...ctx,
        bindingInit: (name, useNode) =>
          name === parameter && useNode.pos >= path.pos && useNode.end <= path.end
            ? literal
            : ctx.bindingInit(name, useNode)
      }) ?? []
  );
}

/** Discover Fastify route registrations and literal anchors in apps/api. */
export async function discoverNodeRoutes(root) {
  const routes = [];
  const literalAnchors = [];
  let files;
  try {
    files = await walkFiles(join(root, NODE_TREE), { skipDirs: ['dist'] });
  } catch {
    return { routes, literalAnchors };
  }
  for (const file of files) {
    if (!isSourceFileName(file) || file.endsWith('.test.ts')) continue;
    const rel = relPath(root, file);
    const sf = parseSource(file, await readFile(file, 'utf8'));
    const ctx = foldContext(sf); // route paths often sit in consts (CHANNEL_PATH)
    const routeCallOffsets = new Set();
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const methodName = node.expression.name.text;
        let pathNode = node.arguments[0];
        let methods =
          ['get', 'post', 'put', 'delete', 'patch', 'head', 'options'].includes(methodName) ||
          methodName === 'all'
            ? [methodName.toUpperCase()]
            : [];
        if (methodName === 'route' && pathNode && ts.isObjectLiteralExpression(pathNode)) {
          for (const property of pathNode.properties) {
            if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) continue;
            if (property.name.text === 'url') pathNode = property.initializer;
            if (property.name.text === 'method') {
              const value = property.initializer;
              methods = (ts.isArrayLiteralExpression(value) ? value.elements : [value])
                .filter(ts.isStringLiteral)
                .map((method) => method.text.toUpperCase());
            }
          }
        }
        if (pathNode && methods.length) {
          for (const variant of registeredPathVariants(node, pathNode, ctx)) {
            const normalized = normalizePath(variant.text, variant.expressions);
            if (normalized) {
              for (const method of methods)
                routes.push({
                  file: rel,
                  line: lineOf(sf, node),
                  method,
                  match: normalizeNodePath(normalized.match),
                  display: normalized.display,
                  websocket: routeIsWebsocket(node.arguments[1])
                });
              routeCallOffsets.add(pathNode.getStart(sf));
            }
          }
        }
      }
      const cooked = literalText(node);
      if (cooked) {
        const normalized = normalizePath(cooked.text, cooked.expressions);
        if (normalized && !EXCLUDED_LITERALS.has(normalized.match))
          literalAnchors.push({
            file: rel,
            line: lineOf(sf, node),
            kind: routeCallOffsets.has(node.getStart(sf))
              ? 'route-call'
              : ts.isVariableDeclaration(node.parent)
                ? 'variable'
                : 'other',
            match: normalizeNodePath(normalized.match),
            display: normalized.display
          });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  const sources = await loadApiSources(root);
  const reached = reachableDeclarations(sources, Object.values(API_HOSTS));
  for (const declaration of reached) {
    if (!declaration.endsWith('/contributions/standard.lifecycle.ts#default')) continue;
    const [file] = declaration.split('#');
    const sf = sources.load(join(root, file));
    function collect(node) {
      if (
        ts.isPropertyAssignment(node) &&
        node.name.text === 'routes' &&
        ts.isArrayLiteralExpression(node.initializer)
      ) {
        for (const entry of node.initializer.elements) {
          if (!ts.isObjectLiteralExpression(entry)) continue;
          const field = (name) =>
            entry.properties.find(
              (prop) => ts.isPropertyAssignment(prop) && prop.name.text === name
            )?.initializer;
          const path = field('path'),
            method = field('method');
          if (!path || !method || !ts.isStringLiteralLike(path) || !ts.isStringLiteralLike(method))
            continue;
          const normalized = normalizePath(path.text, []);
          if (normalized)
            routes.push({
              file,
              line: lineOf(sf, path),
              method: method.text.toUpperCase(),
              match: normalizeNodePath(normalized.match),
              display: normalized.display,
              websocket: false
            });
        }
      }
      ts.forEachChild(node, collect);
    }
    collect(sf);
  }
  // A source file can also contain unused registrations. Only credit a plugin
  // route when its enclosing declaration is reachable from a live host.
  const shared = await collectApiRoutes(root, { sources });
  for (const route of shared.routes) {
    const registered =
      route.file.startsWith('packages/plugins/src/modules/') &&
      reached.has(route.file + '#' + route.topLevelDeclaration);
    if (!registered && !(route.definition && route.file.startsWith(NODE_TREE + '/'))) continue;
    const location = route.definition ?? route;
    const normalized = normalizePath(route.path, []);
    if (!normalized) continue;
    routes.push({
      file: location.file,
      line: location.line,
      method: route.method === '*' ? 'ALL' : route.method,
      match: normalizeNodePath(normalized.match),
      display: normalized.display,
      websocket: false
    });
  }
  return { routes, literalAnchors };
}

/** Index '/api/…' literals in tests as evidence locators. */
export async function discoverTestEvidence(root) {
  const index = new Map(); // file → Set(matchPath)
  let files;
  try {
    files = await walkFiles(join(root, TEST_TREE), { skipDirs: ['node_modules'] });
  } catch {
    return index;
  }
  for (const file of files) {
    if (!isSourceFileName(file)) continue;
    const rel = relPath(root, file);
    const sf = parseSource(file, await readFile(file, 'utf8'));
    const set = new Set();
    const visit = (node) => {
      const cooked = literalText(node);
      if (cooked) {
        const normalized = normalizePath(cooked.text, cooked.expressions);
        if (normalized && !EXCLUDED_LITERALS.has(normalized.match))
          set.add(normalizeNodePath(normalized.match));
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (set.size) index.set(rel, set);
  }
  return index;
}

/** Build a fresh ledger from discovery results (no manual annotations). */
export function buildLedger({ frontend, node, evidenceIndex, previous }) {
  const previousEvidence = new Map(
    (previous?.entries ?? []).map((entry) => [entry.key, entry.evidence])
  );
  const entries = new Map();

  const addSite = (site) => {
    const key = `${site.method} ${site.match}`;
    let entry = entries.get(key);
    if (!entry) {
      const surface = surfaceOf(site.match);
      entry = {
        key,
        method: site.method,
        path: site.display,
        matchPath: site.match,
        protocol: site.protocol,
        surface,
        domain: domainOf(site.match, surface),
        queryTemplate: site.query || null,
        frontendCallers: [],
        node: null,
        evidence: [],
        status: 'pending-migration',
        statusReason: null,
        gaps: [],
        needsReview: [],
        notes: null,
        reviewOverrides: null
      };
      entries.set(key, entry);
    }
    entry.frontendCallers.push({
      file: site.file,
      line: site.line,
      group: site.group ?? null,
      ...(site.anchor ? { anchor: site.anchor } : {})
    });
    if (site.protocol === 'ws') addFlag(entry, 'ws-protocol');
    if (site.protocol === 'sse') addFlag(entry, 'sse-protocol');
    if (site.protocol === 'beacon') addFlag(entry, 'beacon');
    for (const flag of site.flags ?? []) addFlag(entry, flag);
  };

  for (const site of frontend.callSites) addSite(site);

  // literal-context candidates not already covered by a call-site entry
  const literalEntries = [];
  for (const literal of frontend.literals) {
    const key = `GET ${literal.match}`;
    if (entries.has(key)) continue;
    const existing = literalEntries.find((entry) => entry.key === key);
    const caller = { file: literal.file, line: literal.line, group: `literal:${literal.context}` };
    if (existing) existing.frontendCallers.push(caller);
    else {
      const surface = surfaceOf(literal.match);
      literalEntries.push({
        key,
        method: 'GET',
        path: literal.display,
        matchPath: literal.match,
        protocol: 'http',
        surface,
        domain: domainOf(literal.match, surface),
        queryTemplate: literal.query || null,
        frontendCallers: [caller],
        node: null,
        evidence: [],
        status: 'pending-migration',
        statusReason: null,
        gaps: [],
        needsReview: ['literal-context'],
        notes: null,
        reviewOverrides: null
      });
    }
  }

  const allEntries = [...entries.values(), ...literalEntries];

  // node matching (exact method+path, or param-aware equality)
  const routeByMatch = new Map();
  for (const route of node.routes) {
    const list = routeByMatch.get(route.match) ?? [];
    list.push(route);
    routeByMatch.set(route.match, list);
  }
  const anchorByMatch = new Map();
  for (const anchor of node.literalAnchors) {
    const best = anchorByMatch.get(anchor.match);
    if (!best || rank(anchor) < rank(best)) anchorByMatch.set(anchor.match, anchor);
  }
  for (const entry of allEntries) {
    entry.evidence = evidenceFor(entry, evidenceIndex, previousEvidence.get(entry.key));
    if (entry.protocol === 'http') {
      const routes =
        routeByMatch.get(entry.matchPath) ??
        node.routes.filter((route) => routeCoversPath(route.match, entry.matchPath));
      const exact = routes.filter(
        (route) => route.method === entry.method || route.method === 'ALL'
      );
      if (exact.length) {
        const route = exact[0];
        entry.node = {
          locator: `${route.file}:${route.line}`,
          route: `${route.method} ${route.display}`
        };
        entry.status = 'implemented-unverified';
        // a websocket-upgrade route proves the wire protocol even when the
        // frontend path reached the ledger through a URL-template literal
        if (route.websocket && entry.protocol === 'http') {
          entry.protocol = 'ws';
          entry.method = 'GET';
          addFlag(entry, 'ws-protocol');
          addFlag(entry, 'ws-from-node-route');
        }
        if (!entry.evidence.length) entry.gaps.push('no-test-locator-found');
      } else if (routes.length) {
        entry.needsReview.push('node-method-mismatch');
        entry.gaps.push(
          `node registers ${[...new Set(routes.map((r) => r.method))].join('/')} but frontend uses ${entry.method}`
        );
      }
    } else {
      const anchor = anchorByMatch.get(entry.matchPath);
      if (anchor) {
        entry.node = { locator: `${anchor.file}:${anchor.line}`, route: anchor.display };
        entry.status = 'implemented-unverified';
        if (!entry.evidence.length) entry.gaps.push('no-test-locator-found');
      }
    }
  }

  const frontendMatched = new Set(allEntries.map((entry) => `${entry.method} ${entry.matchPath}`));
  const nodeOnly = node.routes
    .filter(
      (route) =>
        !allEntries.some(
          (entry) =>
            paramAwareEqual(entry.matchPath, route.match) &&
            (entry.method === route.method || route.method === 'ALL' || entry.protocol !== 'http')
        )
    )
    .map((route) => ({
      method: route.method,
      path: route.display,
      matchPath: route.match,
      locator: `${route.file}:${route.line}`
    }));
  void frontendMatched;

  allEntries.sort(
    (a, b) => a.matchPath.localeCompare(b.matchPath) || a.method.localeCompare(b.method)
  );
  return {
    entries: allEntries,
    nodeOnlyRoutes: nodeOnly,
    review: { unresolvedCallSites: frontend.unresolved ?? [] }
  };
}

function rank(anchor) {
  return anchor.kind === 'route-call' ? 0 : anchor.kind === 'variable' ? 1 : 2;
}

function addFlag(entry, flag) {
  if (!entry.needsReview.includes(flag)) entry.needsReview.push(flag);
}

function evidenceFor(entry, evidenceIndex, previous = []) {
  const refs = new Set();
  function consider(file) {
    if (
      refs.size < 6 &&
      [...(evidenceIndex.get(file) ?? [])].some((literal) =>
        paramAwareEqual(literal, entry.matchPath)
      )
    )
      refs.add(file);
  }
  // New test files must not evict still-valid evidence from the bounded list.
  for (const item of previous) if (item.kind === 'test-locator') consider(item.ref);
  for (const file of evidenceIndex.keys()) {
    if (refs.size >= 6) break;
    consider(file);
  }
  return [...refs].map((ref) => ({ kind: 'test-locator', ref }));
}

/** Summary counts; explicitly not an acceptance signal. */
function hasBusinessEffect(item) {
  const effect = item.businessEffect;
  return (
    item.kind === 'acceptance' &&
    item.result?.outcome === 'pass' &&
    effect &&
    ['readback', 'observable-effect'].includes(effect.kind) &&
    typeof effect.assertion === 'string' &&
    effect.assertion.trim().length > 0 &&
    Array.isArray(effect.statusCodes) &&
    effect.statusCodes.length > 0 &&
    effect.statusCodes.every((code) => Number.isInteger(code) && code >= 200 && code < 300)
  );
}

export function summarizeLedger(ledger) {
  const byStatus = {};
  for (const status of LEDGER_STATUSES) byStatus[status] = 0;
  let needsReview = 0;
  let dynamicPaths = 0;
  for (const entry of ledger.entries) {
    if (byStatus[entry.status] === undefined) byStatus[entry.status] = 0;
    byStatus[entry.status] += 1;
    if ((entry.needsReview ?? []).length) needsReview += 1;
    if ((entry.needsReview ?? []).includes('dynamic-path')) dynamicPaths += 1;
  }
  return {
    total: ledger.entries.length,
    manual: (ledger.manualEntries ?? []).length,
    nodeOnlyRoutes: (ledger.nodeOnlyRoutes ?? []).length,
    byStatus,
    businessVerified: ledger.entries.filter(
      (entry) => entry.status === 'accepted' && (entry.evidence ?? []).some(hasBusinessEffect)
    ).length,
    needsReview,
    dynamicPaths,
    unresolvedCallSites: (ledger.review?.unresolvedCallSites ?? []).length,
    note: 'Static discovery bookkeeping only. Route existence or name similarity is not compatibility; endpoint counts never close the migration.'
  };
}

/**
 * Validate a ledger against fresh discovery and the filesystem.
 * Returns { errors, warnings, summary }.
 */
export async function validateLedger({ ledger, frontend, node, evidenceIndex, root }) {
  const errors = [];
  const warnings = [];

  if (!ledger || !Array.isArray(ledger.entries) || !Array.isArray(ledger.manualEntries ?? [])) {
    return { errors: ['ledger: missing entries/manualEntries arrays'], warnings, summary: null };
  }
  if (ledger.pendingDisposition?.length)
    errors.push(
      `pending-disposition: ${ledger.pendingDisposition.map((item) => item.key).join(', ')} — confirm removal or move to manualEntries`
    );

  const all = [...ledger.entries, ...(ledger.manualEntries ?? [])];
  const unsupported = [];
  const seen = new Map();
  for (const entry of all) {
    if (seen.has(entry.key))
      errors.push(`duplicate-key: ${entry.key} (also listed as ${seen.get(entry.key)})`);
    else seen.set(entry.key, 'entry');
    if (!LEDGER_STATUSES.includes(entry.status))
      errors.push(`illegal-status: ${entry.key} has status "${entry.status}"`);
    if (!entry.method || !entry.matchPath)
      errors.push(`malformed-entry: ${JSON.stringify(entry.key)} missing method/matchPath`);
    if (entry.method && entry.matchPath && entry.key !== `${entry.method} ${entry.matchPath}`)
      errors.push(
        `inconsistent-key: ${entry.key} does not match its own method/matchPath "${entry.method} ${entry.matchPath}" — the key must state the full route identity`
      );
    if (!LEDGER_PROTOCOLS.includes(entry.protocol))
      errors.push(
        `illegal-protocol: ${entry.key} has protocol ${JSON.stringify(entry.protocol ?? null)} — must be one of ${LEDGER_PROTOCOLS.join(' | ')}; a missing or unknown protocol never earns upgrade evidence`
      );
    if (entry.status === 'explicitly-unsupported') {
      if (!entry.statusReason)
        errors.push(`missing-reason: ${entry.key} is explicitly-unsupported without statusReason`);
      const decision = entry.unsupportedDecision ?? null;
      if (!decision?.source || !decision?.approvedBy || !decision?.scope)
        errors.push(
          `unsupported-decision-missing: ${entry.key} needs unsupportedDecision {source, approvedBy, scope} — an inventory note is availability, not a retirement approval`
        );
      else unsupported.push(entry);
    }
    if (entry.status === 'partial' && !(entry.gaps ?? []).length)
      errors.push(`missing-gaps: ${entry.key} is partial without gaps`);
    if (entry.status === 'accepted') {
      if ((entry.gaps ?? []).length)
        errors.push(
          `acceptance-gaps-open: ${entry.key} still has gaps — ${(entry.gaps ?? []).join('; ')}`
        );
      const acceptance = (entry.evidence ?? []).filter((item) => item.kind === 'acceptance');
      if (!acceptance.some(hasBusinessEffect))
        errors.push(
          `acceptance-business-effect-missing: ${entry.key} — error-contract checks cannot accept business migration`
        );
      if (!acceptance.length) errors.push(`acceptance-evidence-missing: ${entry.key}`);
      for (const item of acceptance) {
        // the result must be a structured SUCCESS record — a failed run can
        // never carry acceptance, for discovered entries and manual ones alike
        const record = item.result;
        const failRecord =
          record &&
          typeof record === 'object' &&
          (record.outcome === 'fail' ||
            (typeof record.exitCode === 'number' && record.exitCode !== 0));
        const passRecord =
          record &&
          typeof record === 'object' &&
          record.outcome === 'pass' &&
          (record.exitCode === undefined || record.exitCode === 0);
        const problems = [];
        if (!item.command || typeof item.command !== 'string') problems.push('command');
        if (typeof item.sourceDigest !== 'string' || !/^[0-9a-f]{64}$/.test(item.sourceDigest))
          problems.push('sourceDigest (64 lowercase hex of the verified implementation)');
        if (!passRecord && !failRecord) problems.push('result {outcome:"pass", exitCode:0}');
        if (failRecord)
          errors.push(
            `acceptance-result-failed: ${entry.key} — recorded result is a failure; acceptance cannot rest on it`
          );
        if (problems.length)
          errors.push(
            `acceptance-evidence-malformed: ${entry.key} acceptance evidence needs ${problems.join(', ')} — file existence proves nothing`
          );
      }
      const resolved = entry.reviewOverrides?.resolvedFlags ?? [];
      const unresolved = (entry.needsReview ?? []).filter((flag) => !resolved.includes(flag));
      if (unresolved.length)
        errors.push(`acceptance-review-open: ${entry.key} still has ${unresolved.join(', ')}`);
    }
    if (
      (entry.status === 'implemented-unverified' ||
        entry.status === 'partial' ||
        entry.status === 'accepted') &&
      !entry.node?.locator
    )
      errors.push(`missing-node-locator: ${entry.key} is ${entry.status} without node locator`);
  }
  for (const manual of ledger.manualEntries ?? []) {
    if (!manual.origin || !manual.note)
      errors.push(`manual-entry-unexplained: ${manual.key} needs origin and note`);
  }

  // unsupported decisions: the source must be resolvable, existing, in-repo
  // reviewable evidence, fragment resolved against the file — a fabricated
  // path is not a decision, and three truthy fields are not a check. This is
  // an evidence-COMPLETENESS check only: passing it never establishes that a
  // human approved, so every structurally valid decision also emits an
  // approval-unverified warning instead of posing as authorization.
  for (const entry of unsupported) {
    const decision = entry.unsupportedDecision;
    const parsed = parseDecisionSource(decision.source);
    const abs = parsed ? await resolveRepoFile(root, parsed.path) : null;
    let sourceOk = Boolean(abs);
    if (abs && parsed) {
      const text = await readFile(abs, 'utf8');
      if (parsed.anchor && !text.includes(parsed.anchor)) sourceOk = false;
      if (parsed.line && parsed.line > text.split('\n').length) sourceOk = false;
    }
    if (!sourceOk)
      errors.push(
        `unsupported-decision-source-invalid: ${entry.key} decision source "${decision.source}" is not an existing in-repo reviewable evidence path`
      );
    const approver = String(decision.approvedBy).trim();
    const approverOk = approver.length >= 2 && !PLACEHOLDER_APPROVERS.has(approver.toLowerCase());
    if (!approverOk)
      errors.push(
        `unsupported-decision-approver-invalid: ${entry.key} approvedBy "${decision.approvedBy}" is not a plausible approver identity`
      );
    const scope = String(decision.scope).trim();
    const scopeOk = scope.length >= 4 && DECISION_SCOPE_RE.test(scope);
    if (!scopeOk)
      errors.push(
        `unsupported-decision-scope-invalid: ${entry.key} scope "${decision.scope}" does not state what the retirement covers`
      );
    if (sourceOk && approverOk && scopeOk)
      warnings.push(
        `unsupported-approval-unverified: ${entry.key} — evidence completeness checked only; machine validation cannot establish human approval (audit "${decision.source}" manually)`
      );
  }

  // dangling frontend callers / node locators / evidence refs — manual entries
  // face the SAME reference checks as discovered entries
  for (const entry of all) {
    for (const caller of entry.frontendCallers ?? []) {
      // folded call sites carry their own content anchor; literals fall back
      // to the static prefix of the match path
      const anchor = caller.anchor ?? staticAnchor(entry.matchPath);
      const result = await fileContains(root, caller.file, anchor);
      if (result === 'outside-repo')
        errors.push(
          `invalid-reference: ${entry.key} caller path "${caller.file}" is not a canonical in-repo relative path`
        );
      else if (result === 'missing-file')
        errors.push(`dangling-source: ${entry.key} references missing file ${caller.file}`);
      else if (result === 'missing-anchor')
        errors.push(
          `dangling-source: ${entry.key} anchor "${anchor}" no longer in ${caller.file} (regenerate ledger)`
        );
    }
    if (entry.node?.locator) {
      const [file] = entry.node.locator.split(':');
      const anchor = staticAnchor(entry.matchPath);
      const result = await fileContains(root, file, anchor);
      if (result === 'outside-repo')
        errors.push(
          `invalid-reference: ${entry.key} node locator "${file}" is not a canonical in-repo relative path`
        );
      else if (result === 'missing-file')
        errors.push(`dangling-evidence: ${entry.key} node locator file ${file} missing`);
      else if (
        result === 'missing-anchor' &&
        !node.routes.some(
          (route) =>
            `${route.file}:${route.line}` === entry.node.locator &&
            routeMethodMatches(route, entry) &&
            routeCoversPath(route.match, entry.matchPath)
        )
      )
        errors.push(
          `dangling-evidence: ${entry.key} anchor "${anchor}" no longer in ${file} (route moved; regenerate ledger)`
        );
    }
    for (const item of entry.evidence ?? []) {
      const result = await fileContains(root, item.ref, null);
      if (result === 'outside-repo')
        errors.push(
          `invalid-reference: ${entry.key} evidence ref "${item.ref}" is not a canonical in-repo relative path`
        );
      else if (result === 'missing-file')
        errors.push(`dangling-evidence: ${entry.key} evidence ref ${item.ref} missing`);
    }
  }

  // discovery ⇄ ledger reconciliation
  const fresh = buildLedger({ frontend, node, evidenceIndex });
  const ledgerKeys = new Set(ledger.entries.map((entry) => entry.key));
  for (const entry of fresh.entries)
    if (!ledgerKeys.has(entry.key))
      errors.push(
        `missing-entry: ${entry.key} discovered in frontend but absent from ledger (run --write)`
      );
  for (const entry of ledger.entries)
    if (!fresh.entries.some((candidate) => candidate.key === entry.key))
      errors.push(
        `stale-entry: ${entry.key} not discovered anymore; move to manualEntries with origin/note or remove`
      );

  // node facts must match FRESH discovery — a residual anchor in an old file
  // must not keep a deleted/moved/re-methoded route passing validation
  const freshByKey = new Map(fresh.entries.map((entry) => [entry.key, entry]));
  for (const entry of ledger.entries) {
    if (!entry.node?.locator) continue;
    const freshEntry = freshByKey.get(entry.key);
    if (!freshEntry?.node?.locator) {
      errors.push(
        `node-route-vanished: ${entry.key} locator ${entry.node.locator} no longer matches fresh discovery (route deleted, method changed or unmatched)${entry.status === 'accepted' ? ' — acceptance invalidated, re-verify' : ''}`
      );
    } else if (
      freshEntry.node.locator !== entry.node.locator ||
      freshEntry.node.route !== entry.node.route
    ) {
      errors.push(
        `node-locator-drift: ${entry.key} ${entry.node.locator} (${entry.node.route}) → ${freshEntry.node.locator} (${freshEntry.node.route}); run --write to resync`
      );
    }
  }

  // manual entries cannot be cross-checked by key against fresh discovery, so
  // their implementation claims are checked in FULL route identity: method +
  // canonical path + the very locator of one actually discovered route. A POST
  // registration must not back a DELETE, a string that merely exists in a file
  // must not back an HTTP route, and WS/upgrade paths discoverable only as
  // anchors get their own evidence class (node-anchor) instead.
  for (const manual of ledger.manualEntries ?? []) {
    const locator = manual.node?.locator ?? '';
    const [file] = locator.split(':');
    const kind = manual.implementationKind ?? null;
    if (kind !== null && !IMPLEMENTATION_KINDS.has(kind))
      errors.push(
        `implementation-kind-invalid: ${manual.key} implementationKind "${kind}" is not one of ${KIND_LIST}`
      );
    if (manual.status === 'accepted') {
      if (!kind)
        errors.push(
          `implementation-kind-missing: ${manual.key} accepted manual entry must declare implementationKind ${KIND_LIST}`
        );
      else if (kind === 'deployment' && isNodeSource(file))
        errors.push(
          `implementation-kind-mismatch: ${manual.key} declares deployment but locator is ${file}`
        );
      else if (kind !== 'deployment' && !isNodeSource(file))
        errors.push(
          `implementation-kind-mismatch: ${manual.key} declares ${kind} but locator is ${file || '(none)'}`
        );
    }
    // node-anchor eligibility is decided by an explicit allow-list, never by
    // "not http": only the upgrade protocols we can actually locate as anchors
    // (ws/sse) qualify, each with its own acceptable upgrade methods
    const anchorMethods = ANCHOR_PROTOCOL_METHODS[manual.protocol];
    if (kind === 'node-anchor' && !anchorMethods)
      errors.push(
        `implementation-kind-mismatch: ${manual.key} declares node-anchor for protocol ${JSON.stringify(manual.protocol ?? null)} — anchors back only ws/sse upgrade endpoints with a matching WS/GET method; string anchors never back HTTP routes`
      );
    if (!isNodeSource(file)) continue;
    const identityRoutes = node.routes.filter(
      (route) => routeMethodMatches(route, manual) && paramAwareEqual(route.match, manual.matchPath)
    );
    const routeBacked = identityRoutes.some((route) => `${route.file}:${route.line}` === locator);
    // anchor backing is the upgrade-only evidence class, and only for an
    // explicitly supported upgrade protocol AND method: a path constant (or
    // any literal) in apps/api, at the cited line — string existence is never
    // a registration, and an HTTP method cannot masquerade as an upgrade
    const anchorBacked =
      Boolean(anchorMethods?.has(manual.method)) &&
      node.literalAnchors.some(
        (anchor) =>
          paramAwareEqual(anchor.match, manual.matchPath) &&
          `${anchor.file}:${anchor.line}` === locator
      );
    if (routeBacked) {
      if (kind === 'node-anchor')
        errors.push(
          `implementation-kind-mismatch: ${manual.key} has an actual route registration at ${locator} — declare "node-route", not anchor evidence`
        );
    } else if (anchorBacked) {
      if (kind !== 'node-anchor')
        errors.push(
          `implementation-kind-mismatch: ${manual.key} is backed only by a path anchor at ${locator} — declare "node-anchor" (the WS/upgrade evidence class)`
        );
    } else if (identityRoutes.length) {
      errors.push(
        `manual-implementation-unbacked: ${manual.key} — ${manual.method} ${manual.matchPath} is registered at ${identityRoutes.map((route) => `${route.file}:${route.line}`).join(', ')} but not at the claimed locator ${locator || '(none)'}`
      );
    } else {
      errors.push(
        `manual-implementation-unbacked: ${manual.key} claims node implementation ${locator || '(none)'} but no discovered route registers ${manual.method} ${manual.matchPath} — a sibling method's registration or a surviving string is not this endpoint`
      );
    }
  }

  // acceptance binds to the verified source content (entries AND manual
  // entries): the digest must match the implementation file as it is now —
  // fabricated digests and post-acceptance edits both fail here
  for (const entry of all) {
    if (entry.status !== 'accepted' || !entry.node?.locator) continue;
    const [file] = entry.node.locator.split(':');
    const abs = await resolveRepoFile(root, file);
    if (!abs) continue; // unreadable or outside repo — already flagged above
    const digest = sha256(await readFile(abs, 'utf8'));
    for (const item of entry.evidence ?? [])
      if (item.kind === 'acceptance' && item.sourceDigest && item.sourceDigest !== digest)
        errors.push(
          `acceptance-source-changed: ${entry.key} verified source ${file} digest mismatch — fabricated or changed after acceptance; re-verify (historical evidence retained)`
        );
  }

  // unresolved call sites must not silently accumulate
  for (const site of fresh.review?.unresolvedCallSites ?? [])
    warnings.push(
      `unresolved-call-site: ${site.file}:${site.line} ${site.kind} (${site.group}) — path not statically foldable`
    );

  const summary = summarizeLedger(ledger);
  return { errors, warnings, summary };
}

function staticAnchor(matchPath) {
  const anchor = matchPath.split('{', 1)[0];
  return anchor || matchPath;
}

/** Digest of an implementation file, binding acceptance to verified content. */
export function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// obvious placeholder approvers a shape check can reject without pretending to
// know real identities
const PLACEHOLDER_APPROVERS = new Set([
  'someone',
  'anyone',
  'unknown',
  'nobody',
  'tester',
  'test',
  'tbd',
  'todo',
  'n/a',
  'none'
]);
// a retirement scope must state what it covers (an endpoint/path/surface/
// domain/all — the vocabulary, not the semantics, is checked)
const DECISION_SCOPE_RE = /(endpoint|endpoints|path|surface|domain|all|条目|端点|路径|范围)/i;

// what may back an accepted manual entry's implementation claim, as a strict
// enum — anything else is rejected. node-anchor is the WS/upgrade-only
// evidence class: a path constant discovered as an anchor is never sufficient
// for an HTTP route.
const IMPLEMENTATION_KINDS = new Set(['node-route', 'node-anchor', 'deployment']);
const KIND_LIST = [...IMPLEMENTATION_KINDS].map((kind) => `"${kind}"`).join(' | ');

// Which protocols may cite a path anchor as implementation evidence, and with
// which methods — an explicit allow-list. 'ws' upgrade endpoints appear as
// method WS (manual convention) or GET (the upgrade request); EventSource SSE
// is GET-only. http/beacon/anything else: anchor backing does not exist.
const ANCHOR_PROTOCOL_METHODS = { ws: new Set(['WS', 'GET']), sse: new Set(['GET']) };

/**
 * Does a discovered route's method cover this entry? 'ALL' covers everything;
 * a 'WS' entry is covered by its websocket-upgrade registration, which Fastify
 * registers as GET with {websocket: true}.
 */
function routeMethodMatches(route, entry) {
  if (route.method === 'ALL' || route.method === entry.method) return true;
  return (
    entry.protocol === 'ws' && entry.method === 'WS' && route.websocket && route.method === 'GET'
  );
}

/**
 * `docs/….md`, `docs/….md:42` or `docs/….md#anchor` — a canonical repo-relative
 * path with an optional line or anchor fragment that gets resolved against the
 * file during validation.
 */
function parseDecisionSource(source) {
  const match = /^([\w][\w./-]*)(?::(\d+)|#(.+))?$/.exec(source);
  if (!match) return null;
  return { path: match[1], line: match[2] ? Number(match[2]) : null, anchor: match[3] ?? null };
}

/** Canonical repo-relative POSIX path only: no '/', '\\', '..' or '.' segments. */
function isCanonicalRelPath(rel) {
  return (
    typeof rel === 'string' &&
    rel.length > 0 &&
    !rel.startsWith('/') &&
    !rel.includes('\\') &&
    !rel.split('/').some((segment) => segment === '..' || segment === '.' || segment.length === 0)
  );
}

/**
 * Resolve a ledger reference to an absolute in-repo path, or null. Canonical
 * shape first, then realpath containment — symlinks cannot smuggle reads
 * outside the repository through an evidence check.
 */
async function resolveRepoFile(root, rel) {
  if (!isCanonicalRelPath(rel)) return null;
  try {
    const realRoot = await realpath(root);
    const realAbs = await realpath(join(root, rel));
    if (realAbs !== realRoot && !realAbs.startsWith(realRoot + sep)) return null;
    return realAbs;
  } catch {
    return null;
  }
}

/**
 * Check a referenced in-repo file (optionally for an anchor substring).
 * Returns 'ok' | 'missing-file' | 'missing-anchor' | 'outside-repo'.
 */
async function fileContains(root, rel, anchor) {
  if (!isCanonicalRelPath(rel)) return 'outside-repo';
  let realAbs;
  try {
    const realRoot = await realpath(root);
    realAbs = await realpath(join(root, rel));
    if (realAbs !== realRoot && !realAbs.startsWith(realRoot + sep)) return 'outside-repo';
  } catch {
    return 'missing-file';
  }
  let text;
  try {
    text = await readFile(realAbs, 'utf8');
  } catch {
    return 'missing-file';
  }
  if (anchor === null) return 'ok';
  return text.includes(anchor) ? 'ok' : 'missing-anchor';
}

/**
 * Merge fresh discovery with the previous ledger's manual annotations.
 * Preserved per key: manual statuses + statusReason, gaps (union), notes,
 * reviewOverrides, acceptance evidence; auto flags and fresh facts are
 * recomputed. Keys that vanish from discovery move to pendingDisposition.
 */
export function mergeLedger({
  fresh,
  previous,
  seeds = { statusPatterns: [], manualEntries: [] }
}) {
  // A relocated client can make a formerly manual endpoint discoverable.
  // Promote its annotations into the discovered entry instead of retaining
  // a second manual record with the same identity.
  const previousByKey = new Map(
    [...seeds.manualEntries, ...(previous?.entries ?? []), ...(previous?.manualEntries ?? [])].map(
      (entry) => [entry.key, entry]
    )
  );
  const entries = fresh.entries.map((entry) => {
    const old = previousByKey.get(entry.key);
    const seed = seeds.statusPatterns.find((pattern) => pattern.match(entry));
    // A seed re-opens a gap ONLY when its status actually governs the entry.
    // When a manual status (accepted/explicitly-unsupported/…) is preserved,
    // the cited acceptance already superseded the seed's open gap — unioning
    // the seed gap back in would invalidate that acceptance on every regen
    // (batch 24 had to hand-clear ws-acceptance-pending twice before this).
    const seedGoverns = seed !== undefined && !(old && MANUAL_STATUSES.has(old.status));
    let status = entry.status;
    let statusReason = null;
    if (seedGoverns) {
      status = seed.status;
      statusReason = seed.reason ?? null;
    }
    let gaps = dedupe([...entry.gaps, ...(seedGoverns ? (seed?.gaps ?? []) : [])]);
    let notes = seedGoverns ? (seed?.note ?? null) : null;
    let needsReview = [...entry.needsReview];
    let evidence = [...entry.evidence];
    let reviewOverrides = null;
    let queryTemplate = entry.queryTemplate;
    if (old) {
      if (MANUAL_STATUSES.has(old.status)) {
        status = old.status;
        statusReason = old.statusReason ?? statusReason;
      }
      // A method mismatch is a discovery fact, not a manual annotation. If
      // the matching route was added later, keeping the old generated gap
      // would falsely report a missing implementation forever.
      gaps = dedupe([
        ...gaps,
        ...(old.gaps ?? []).filter(
          (gap) => !/^node registers [A-Z/]+ but frontend uses [A-Z]+$/.test(gap)
        )
      ]);
      notes = old.notes ?? old.note ?? notes;
      reviewOverrides = old.reviewOverrides ?? null;
      evidence = [
        ...entry.evidence,
        ...(old.evidence ?? []).filter((item) => item.kind === 'acceptance')
      ];
      for (const flag of old.needsReview ?? [])
        if (
          !needsReview.includes(flag) &&
          flag !== 'literal-context' &&
          flag !== 'node-method-mismatch'
        )
          needsReview.push(flag);
      queryTemplate = old.queryTemplate ?? queryTemplate;
    }
    // an acceptance binds to the verified implementation: when fresh discovery
    // no longer reproduces the same node locator/route, the acceptance is
    // explicitly invalidated pending re-verification — never silently kept
    if (old?.status === 'accepted') {
      const oldLocator = old.node?.locator ?? null;
      const freshLocator = entry.node?.locator ?? null;
      const oldRoute = old.node?.route ?? null;
      const freshRoute = entry.node?.route ?? null;
      if (oldLocator !== freshLocator || oldRoute !== freshRoute) {
        status = 'implemented-unverified';
        statusReason = `acceptance invalidated: node implementation changed (was ${oldLocator ?? 'none'} ${oldRoute ?? ''}, now ${freshLocator ?? 'none'} ${freshRoute ?? ''}) — re-verification required`;
        needsReview.push('acceptance-stale');
        const stamp = new Date().toISOString().slice(0, 10);
        const invalidation = `acceptance invalidated ${stamp} (node ${oldLocator ?? 'none'} → ${freshLocator ?? 'none'}); historical acceptance evidence retained, re-verify before accepting again`;
        notes = notes ? `${notes} | ${invalidation}` : invalidation;
      }
    }
    if (status === 'accepted' && !evidence.some(hasBusinessEffect)) {
      status = 'partial';
      statusReason =
        'Historical wire/error acceptance does not establish a completed business operation.';
      gaps = dedupe([...gaps, 'business-effect-acceptance-required']);
    }
    return {
      ...entry,
      status,
      statusReason,
      gaps,
      notes,
      needsReview: dedupe(needsReview),
      evidence,
      reviewOverrides,
      unsupportedDecision: old?.unsupportedDecision ?? null,
      queryTemplate,
      ...(old?.origin ? { origin: old.origin, note: old.note } : {})
    };
  });

  const freshKeys = new Set(entries.map((entry) => entry.key));
  const pendingDisposition = (previous?.entries ?? [])
    .filter((entry) => !freshKeys.has(entry.key))
    .map((entry) => ({
      key: entry.key,
      status: entry.status,
      statusReason: entry.statusReason,
      notes: entry.notes,
      reason: 'not discovered anymore; confirm removal or move to manualEntries'
    }));

  let manualEntries = (previous?.manualEntries ?? []).filter((entry) => !freshKeys.has(entry.key));
  for (const seed of seeds.manualEntries) {
    if (!freshKeys.has(seed.key) && !manualEntries.some((entry) => entry.key === seed.key))
      manualEntries = [...manualEntries, seed];
  }

  return {
    ledgerVersion: LEDGER_VERSION,
    updatedAt: new Date().toISOString(),
    source: {
      frontendScan: [
        ...FRONTEND_TREES,
        'packages/plugins/src/modules/**/client',
        'packages/plugins/src/libraries/**/client'
      ],
      nodeScan: NODE_TREE,
      testScan: TEST_TREE,
      legacyBackendSource: {
        referencePath: '../TongminLAIC-AI-Platform',
        note: '旧后端与原前端源码在兄弟仓 TongminLAIC-AI-Platform（backend/、frontend/，本任务只读可用）。本账本的扫描只覆盖前端消费面（src/client 生产代码），尚未做旧服务行为对照：条目是前端声明的契约，不是已验证的旧服务行为。逐端点行为对照与验收由各域任务推进。'
      },
      retainedIdentitySurface: {
        note: 'README.md:62 — “登录配置公告禁用”只反映可用性，不构成退役批准，不得从总目标删去。身份面端点（OAuth 钉钉/飞书/企微 config|authorize|callback、邮箱 OTP、找回/修改密码、组织同步、服务账号等）已在 src/client 基线发现调用点并收录为条目（见 endpoints.ts OAuth/OTP/org sync/service-account 段），状态为待逐端点验收；未收录的旧公告面以 docs/migration/api-inventory.md 人工清单为准，不得以禁用公告改写为 unsupported。'
      },
      baseline: 'docs/compatibility/frontend-baseline.json (transport file digests)'
    },
    entries,
    manualEntries,
    nodeOnlyRoutes: fresh.nodeOnlyRoutes,
    review: fresh.review,
    pendingDisposition: [
      ...(previous?.pendingDisposition ?? []).filter((item) => !freshKeys.has(item.key)),
      ...pendingDisposition
    ].filter((item, index, list) => list.findIndex((other) => other.key === item.key) === index)
  };
}

const dedupe = (list) => [...new Set(list)];
