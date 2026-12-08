import {
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  rmSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { glob } from 'node:fs/promises';

/**
 * D01 static container-delivery checks. Plain .mjs so it can run
 * directly with `node scripts/check-container.mjs` — it is NOT wired into the
 * root package scripts. These checks encode the delivery invariants over the
 * repository text and synthetic fixtures:
 *
 * - the Dockerfile copies workspace manifests glob-generically (a new
 *   workspace is covered without editing the file) and every workspace
 *   declared by the root manifest has a package.json on disk;
 * - the build context is a whitelist: operator configuration, nested .env
 *   files, local data, dependency trees and test artifacts are excluded while
 *   every build input is included;
 * - the runtime stage ships the actual runtime assets (dist, migrations,
 *   deploy/container.yaml, node_modules/apps/packages for workspace links)
 *   and never build-only trees (src, vendor, tests, docs, config, public);
 * - workspace symlinks shipped in the final image resolve inside the copied
 *   roots — dangling or escaping links are flagged (mirrors the in-container
 *   verification performed during the live build);
 * - the image keeps only the packages its server entry points resolve, and
 *   none of them belongs to the browser client.
 *
 * Static checks are necessary evidence, never a substitute for building and
 * running the image.
 */

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

// ---- dockerignore matching (documented subset of Docker semantics) -------

/** Last-match-wins verdict for one path against the pattern list. */
function lastVerdict(patterns, relPath) {
  let verdict = 'allow'; // Docker default: a path no pattern matches is included.
  for (const raw of patterns) {
    const negated = raw.startsWith('!');
    const pattern = negated ? raw.slice(1) : raw;
    if (!pattern) continue;
    if (patternMatches(pattern, relPath)) verdict = negated ? 'allow' : 'deny';
  }
  return verdict;
}

function patternMatches(pattern, relPath) {
  if (!pattern.includes('*')) {
    if (pattern === relPath) return true;
    // A pattern without a slash matches any single path segment at any depth.
    if (!pattern.includes('/')) return relPath.split('/').includes(pattern);
    return false;
  }
  if (pattern.startsWith('**/')) {
    const rest = globToRegExp(pattern.slice(3));
    const parts = relPath.split('/');
    for (let start = 0; start < parts.length; start++) {
      if (rest.test(parts.slice(start).join('/'))) return true;
    }
    return false;
  }
  return globToRegExp(pattern).test(relPath);
}

function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i++;
        if (glob[i + 1] === '/') i++;
      } else {
        out += '[^/]*';
      }
    } else {
      out += char.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}

/**
 * True when the context walk would EXCLUDE relPath. Mirrors Docker's
 * semantics for the subset used here: negation (leading !), last match wins,
 * single-star within one segment, double-star any-depth suffix, and directory
 * pruning — a file under an excluded directory never enters the context even
 * when a later pattern would match the file itself.
 */
export function isContextDenied(patterns, relPath) {
  const parts = relPath.split('/');
  for (let depth = 1; depth < parts.length; depth++) {
    if (lastVerdict(patterns, parts.slice(0, depth).join('/')) === 'deny') return true;
  }
  return lastVerdict(patterns, relPath) === 'deny';
}

/** Walks a directory tree honoring the ignore rules the way Docker prunes. */
export function evaluateContextWalk(rootDir, ignoreText) {
  const patterns = ignoreText
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  const included = [];
  const excluded = [];
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (lastVerdict(patterns, relPath) === 'deny') {
        excluded.push(relPath);
        continue; // pruned subtree, exactly like the context builder
      }
      if (entry.isDirectory()) walk(join(dir, entry.name), relPath);
      else included.push(relPath);
    }
  };
  walk(rootDir, '');
  return { included, excluded };
}

// ---- Dockerfile parsing ---------------------------------------------------

/** Parses stages and COPY/RUN instructions; enough structure for the checks. */
export function parseDockerfile(text) {
  const stages = [];
  let current = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    const from = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?$/i.exec(line);
    if (from) {
      current = { from: from[1], name: from[2] ?? null, copies: [], runs: [] };
      stages.push(current);
      continue;
    }
    if (!current) continue;
    const copy = /^COPY\s+(.+)$/i.exec(line);
    if (copy) {
      const tokens = copy[1].split(/\s+/);
      const flags = {};
      const sources = [];
      for (const token of tokens) {
        if (token.startsWith('--')) {
          const [key, value = 'true'] = token.slice(2).split('=');
          flags[key] = value;
        } else {
          sources.push(token);
        }
      }
      const dest = sources.pop();
      current.copies.push({ flags, sources, dest });
      continue;
    }
    const run = /^RUN\s+(.+)$/i.exec(line);
    if (run) current.runs.push(run[1]);
  }
  return stages;
}

export function findStage(stages, name) {
  return stages.find((stage) => stage.name === name) ?? null;
}

/** The tree copies that bring workspace manifests into the build stage.
 *  Generic by construction: any new workspace under these trees is covered
 *  without editing the Dockerfile. */
export function buildTreeCopies(text) {
  const build = findStage(parseDockerfile(text), 'build');
  const trees = [];
  for (const copy of build?.copies ?? []) {
    if (copy.flags.parents || copy.flags.from) continue;
    const source = copy.sources[0];
    const dest = copy.dest?.replace(/\/$/, '');
    if (dest === source && ['apps', 'packages', 'src'].includes(source)) trees.push(source);
  }
  return trees;
}

// ---- checks ---------------------------------------------------------------

/** Every workspace of the root manifest exists on disk and lies inside a tree
 *  the Dockerfile copies generically; directories without a manifest are
 *  named. */
export async function checkWorkspaceManifestCoverage(repo) {
  const violations = [];
  const root = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
  const workspaces = root.workspaces ?? [];
  const lock = JSON.parse(readFileSync(join(repo, 'package-lock.json'), 'utf8'));
  const dirs = new Set();
  for (const pattern of workspaces) {
    for await (const manifest of glob(`${pattern}/package.json`, { cwd: repo })) {
      dirs.add(dirname(manifest));
    }
  }
  // npm ignores other source files and directories matched by a workspace glob.
  // A workspace recorded in the lockfile must still have its manifest on disk.
  for (const entry of Object.values(lock.packages ?? {})) {
    if (entry.link && typeof entry.resolved === 'string') dirs.add(entry.resolved);
  }
  const manifestPaths = [];
  for (const dir of dirs) {
    const manifest = `${dir}/package.json`;
    if (!existsSync(join(repo, manifest))) {
      violations.push(`workspace directory has no package.json: ${dir}`);
    } else {
      manifestPaths.push(manifest);
    }
  }
  const text = readFileSync(join(repo, 'deploy', 'Dockerfile'), 'utf8');
  const trees = buildTreeCopies(text);
  if (trees.length === 0)
    violations.push('Dockerfile copies no workspace trees (apps/packages/src)');
  for (const manifest of manifestPaths) {
    const tree = manifest.split('/')[0];
    if (!trees.includes(tree))
      violations.push(`workspace manifest not covered by a copied tree: ${manifest}`);
  }
  // A hardcoded per-workspace manifest COPY would rot on the next workspace.
  const build = findStage(parseDockerfile(text), 'build');
  for (const copy of build?.copies ?? []) {
    for (const source of copy.sources) {
      if (/^(apps|packages)\/[^/]+\/package\.json$/.test(source))
        violations.push(`hardcoded workspace manifest copy: ${source}`);
    }
    if (copy.dest === '.' && copy.sources.includes('.'))
      violations.push('build stage uses COPY . . — required build inputs must be explicit');
  }
  return { violations, manifestPaths, trees };
}

const CONTEXT_DENY_REQUIRED = [
  'config/local.yaml',
  '.env',
  '**/.env',
  '**/*.local.yaml',
  '**/node_modules',
  '.local',
  '**/uploads'
];

/** Real-repo sanity: the ignore file denies operator/local paths while the
 *  fixture walk (see tests) proves the whitelist semantics end to end. */
export async function checkContextRules(repo) {
  const violations = [];
  const ignoreText = readFileSync(join(repo, '.dockerignore'), 'utf8');
  const patterns = ignoreText
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  for (const candidate of CONTEXT_DENY_REQUIRED) {
    if (!isContextDenied(patterns, candidate))
      violations.push(`.dockerignore does not exclude ${candidate}`);
  }
  // Build inputs must stay includable under the whitelist.
  const allowedProbe = [
    'package.json',
    '.prettierrc.json',
    'scripts/build-plugin-bundles.mjs',
    'scripts/reconcile-plugin-releases.mjs',
    'vendor/svgr-plugin-svgo-8.1.0-keeco.1/dist/index.js',
    'migrations/0001_init.sql',
    'deploy/container.yaml'
  ];
  for (const probe of allowedProbe) {
    if (isContextDenied(patterns, probe))
      violations.push(`.dockerignore excludes build input ${probe}`);
  }
  return { violations };
}

const RUNTIME_REQUIRED_SOURCES = [
  'node_modules',
  'apps',
  'packages',
  'dist',
  'migrations',
  'migrations-sqlite',
  'deploy/container.yaml',
  'release-manifest.json',
  'package.json',
  'package-lock.json'
];
const RUNTIME_FORBIDDEN_PREFIXES = [
  'vendor',
  'src',
  'tests',
  'docs',
  'config',
  'public',
  '.local',
  'scripts'
];

export function checkRuntimeLayout(text) {
  const violations = [];
  const stages = parseDockerfile(text);
  // Instruction-level checks must not trip over documentation comments.
  const code = text
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  const runtime = findStage(stages, 'runtime');
  if (!runtime) return { violations: ['no "runtime" stage in Dockerfile'] };
  const sources = runtime.copies.flatMap((copy) => copy.sources);
  for (const required of RUNTIME_REQUIRED_SOURCES) {
    const hit = sources.some((source) => normalizeAppPath(source) === required);
    if (!hit) violations.push(`runtime stage does not copy ${required}`);
  }
  for (const source of sources) {
    const normalized = normalizeAppPath(source);
    if (
      RUNTIME_FORBIDDEN_PREFIXES.some(
        (prefix) => normalized.startsWith(`${prefix}/`) || normalized === prefix
      )
    )
      violations.push(`runtime stage copies build-only or sensitive tree: ${normalized}`);
    if (/local\.yaml$/.test(normalized))
      violations.push(`runtime stage copies local.yaml: ${normalized}`);
  }
  if (!/^USER\s+node$/m.test(code)) violations.push('image does not run as the node user');
  if (!/^EXPOSE\s+4310$/m.test(code))
    violations.push('image does not declare the single port 4310');
  if (/npm run setup/m.test(code))
    violations.push('build bakes a generated config/local.yaml via npm run setup');
  // The prune stage must clean links that would dangle outside the copied
  // roots (e.g. node_modules/@keeco/client -> ../../src/client).
  const build = findStage(stages, 'build');
  if (!build?.runs.some((run) => run.includes('node scripts/check-container.mjs --prune-packages')))
    violations.push('build stage does not prune node_modules to the server packages');
  if (!build?.runs.some((run) => run.includes('node scripts/check-container.mjs --prune-links')))
    violations.push('build stage lacks the dangling workspace-link cleanup');
  return { violations };
}

function normalizeAppPath(source) {
  return source
    .replace(/^\//, '')
    .replace(/^app\//, '')
    .replace(/^\/app\//, '');
}

/**
 * Walks the copied roots of a layout that mirrors the final image and flags
 * every symlink that dangles or escapes the roots. This is the fixture-level
 * twin of the in-container symlink verification.
 */
export function checkSymlinksInRoots(rootDir, roots) {
  const violations = [];
  const links = [];
  rootDir = realpathSync(rootDir);
  const invalidLinks = [];
  const resolvedRoots = roots.map((root) => resolve(rootDir, root));
  const insideRoots = (target) =>
    resolvedRoots.some((root) => target === root || target.startsWith(root + sep));
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        links.push(relative(rootDir, full));
        const target = resolve(dirname(full), readlinkSync(full));
        if (!insideRoots(target) || !existsSync(target) || !insideRoots(realpathSync(target))) {
          invalidLinks.push(full);
          violations.push(
            `workspace link does not resolve inside the copied roots: ${relative(rootDir, full)} -> ${target}`
          );
        }
      } else if (entry.isDirectory()) {
        walk(full);
      }
    }
  };
  for (const root of roots) {
    const rootPath = resolve(rootDir, root);
    if (existsSync(rootPath) && statSync(rootPath).isDirectory()) walk(rootPath);
  }
  return { violations, links, invalidLinks };
}

/** Workspaces whose entry points the image runs: the API server and the CLI. */
const SERVER_WORKSPACES = ['apps/api', 'apps/cli'];
/** Roots of the browser client's dependency tree. */
const BROWSER_ONLY =
  /^(react-dom|antd|monaco-editor|mermaid|echarts|shiki|lucide-react|@excalidraw\/excalidraw|@(flowgram\.ai|ant-design)\/.+)$/;

const lockPackages = (root) =>
  JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages ?? {};
const packageName = (location) => location.slice(location.lastIndexOf('node_modules/') + 13);

/**
 * Lock locations the server workspaces resolve, each mapped to the location
 * that reached it. These are the edges a production install scoped to those
 * workspaces follows: an optional peer the lock resolves is one of them.
 */
export function serverPackageClosure(packages) {
  const reachedFrom = new Map(SERVER_WORKSPACES.map((workspace) => [workspace, null]));
  const queue = [...reachedFrom.keys()];
  for (let location = queue.shift(); location !== undefined; location = queue.shift()) {
    const entry = packages[location];
    if (!entry) throw new Error(`Lockfile has no entry for ${location}`);
    const parts = location.split('/');
    const names = [entry.dependencies, entry.optionalDependencies, entry.peerDependencies].flatMap(
      (edges) => Object.keys(edges ?? {})
    );
    for (const name of names) {
      const installed = [...parts.keys(), parts.length]
        .map((up) => [...parts.slice(0, parts.length - up), 'node_modules', name].join('/'))
        .find((candidate) => packages[candidate]);
      if (!installed) continue;
      // A workspace link ships with the workspace it points at.
      const targets = packages[installed].link
        ? [installed, packages[installed].resolved]
        : [installed];
      for (const target of targets) {
        if (reachedFrom.has(target)) continue;
        reachedFrom.set(target, location);
        queue.push(target);
      }
    }
  }
  return reachedFrom;
}

/** Names the edge that pulls a browser-only package into the server closure. */
export function checkServerPackages(packages) {
  const closure = serverPackageClosure(packages);
  const browserOnly = (location) =>
    location.includes('node_modules/') && BROWSER_ONLY.test(packageName(location));
  const violations = [];
  for (const [location, from] of closure) {
    if (!browserOnly(location) || browserOnly(from ?? '')) continue;
    const path = [location];
    for (let step = from; step; step = closure.get(step)) path.push(step);
    violations.push(`server packages include the browser-only ${path.join(' <- ')}`);
  }
  return { violations, closure };
}

/**
 * Removes every node_modules entry outside the server closure, in the root
 * node_modules and in each workspace's own. Nothing is removed while the
 * closure itself is in violation.
 */
export function pruneServerPackages(root) {
  const packages = lockPackages(root);
  const { violations, closure } = checkServerPackages(packages);
  const removed = [];
  if (violations.length > 0) return { violations, removed, kept: 0 };
  const visit = (modules) => {
    const dir = join(root, modules);
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      // Other dot entries are tool caches and npm's record of the tree as it was.
      if (entry === '.bin') continue;
      const names = entry.startsWith('@')
        ? readdirSync(join(dir, entry)).map((name) => `${entry}/${name}`)
        : [entry];
      for (const name of names) {
        const location = `${modules}/${name}`;
        if (!closure.has(location)) {
          rmSync(join(root, location), { recursive: true, force: true });
          removed.push(location);
        } else if (!packages[location].link) {
          visit(`${location}/node_modules`);
        }
      }
      if (entry.startsWith('@') && readdirSync(join(dir, entry)).length === 0)
        rmSync(join(dir, entry), { recursive: true });
    }
  };
  for (const location of Object.keys(packages)) {
    if (!location.includes('node_modules/')) visit(join(location, 'node_modules'));
  }
  let kept = 0;
  for (const location of closure.keys()) {
    if (existsSync(join(root, location))) kept++;
    // Only a platform-specific optional package may be absent from an install.
    else if (!packages[location].optional)
      violations.push(`server package is not installed: ${location}`);
  }
  return { violations, removed, kept };
}

/** Orchestrates every real-repo check; used by the CLI and the tests. */
export async function runStaticChecks(repo = repoRoot) {
  const violations = [];
  const coverage = await checkWorkspaceManifestCoverage(repo);
  violations.push(...coverage.violations);
  const context = await checkContextRules(repo);
  violations.push(...context.violations);
  const layout = checkRuntimeLayout(readFileSync(join(repo, 'deploy', 'Dockerfile'), 'utf8'));
  violations.push(...layout.violations);
  violations.push(...checkServerPackages(lockPackages(repo)).violations);
  return { violations, coverage };
}

/** Seeds three bad links (client-workspace escape, outside-root escape,
 *  dangling) plus one healthy link; the detector must flag exactly the three.
 *  Mirrors the real hazard: node_modules/@keeco/client -> ../../src/client
 *  would dangle in the runtime stage because src/ is not shipped. */
export function buildSymlinkFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'keeco-container-check-'));
  const write = (rel, content) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  };
  write('package.json', '{"name":"fixture"}\n');
  write('packages/contracts/package.json', '{"name":"@keeco/contracts"}\n');
  write('packages/contracts/dist/index.js', 'export {};\n');
  write('src/client/package.json', '{"name":"@keeco/client"}\n');
  mkdirSync(join(dir, 'node_modules/@keeco'), { recursive: true });
  symlinkSync('../../packages/contracts', join(dir, 'node_modules/@keeco/contracts'));
  // The runtime stage does not copy src/: this link would dangle in-image.
  symlinkSync('../../src/client', join(dir, 'node_modules/@keeco/client'));
  // A link pointing outside every copied root.
  symlinkSync('../../etc', join(dir, 'node_modules/@keeco/escape'));
  // A plain dangling link.
  symlinkSync('./no-such-package', join(dir, 'node_modules/@keeco/dangling'));
  const roots = ['node_modules', 'packages', 'dist', 'apps', 'migrations', 'deploy'];
  const result = checkSymlinksInRoots(dir, roots);
  rmSync(dir, { recursive: true, force: true });
  return result;
}

// ---- CLI ------------------------------------------------------------------

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain && process.argv[2] === '--prune-links') {
  // Removing one link may expose another dangling link in the same tree.
  for (;;) {
    const { invalidLinks } = checkSymlinksInRoots(repoRoot, RUNTIME_REQUIRED_SOURCES);
    if (invalidLinks.length === 0) break;
    for (const link of invalidLinks) rmSync(link);
  }
} else if (isMain && process.argv[2] === '--prune-packages') {
  // The build context never carries .git; a checkout keeps its development install.
  if (existsSync(join(repoRoot, '.git')))
    throw new Error('--prune-packages removes installed packages: image build only');
  const { violations, removed, kept } = pruneServerPackages(repoRoot);
  if (violations.length > 0) {
    for (const violation of violations) console.error(violation);
    process.exit(1);
  }
  console.log(`server packages: kept ${kept}, removed ${removed.length}`);
} else if (isMain) {
  const { violations, coverage } = await runStaticChecks(repoRoot);
  const seeded = buildSymlinkFixture();
  const detectorOk =
    seeded.violations.length === 3 &&
    seeded.links.length === 4 && // the healthy contracts link is kept
    seeded.violations.every((violation) => violation.includes('does not resolve'));
  if (violations.length === 0 && detectorOk) {
    console.log('container delivery static checks passed');
    console.log(`  workspace manifests covered: ${coverage.manifestPaths.length}`);
    console.log(`  copied workspace trees: ${coverage.trees.join(' ')}`);
    console.log('  symlink detector self-test: 3 seeded violations detected, healthy link kept');
    console.log('  note: static checks only — the image itself must still be built and run');
  } else {
    console.error('container delivery static checks failed:');
    for (const violation of violations) console.error(`  - ${violation}`);
    if (!detectorOk)
      console.error(
        `  - symlink detector self-test failed (found ${seeded.violations.length}/3 seeded violations)`
      );
    process.exit(1);
  }
}
