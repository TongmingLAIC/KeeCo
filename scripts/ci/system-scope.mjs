import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { matchesGlob, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pluginTestOwners from './plugin-test-owners.json' with { type: 'json' };

// Tests outside their owner's package are explicit until their migration lands.
// Host integration tests can exercise an installed plugin and remain system tests.
export const productTestPaths = Object.values(pluginTestOwners).flat();
const exactTests = new Set(productTestPaths.filter((path) => !path.includes('*')));
const testGlobs = productTestPaths.filter((path) => path.includes('*'));

// These implementations are also called directly by the API, desktop or mobile host.
const sharedHostRoots = [
  'permissions/',
  'sessions/service/',
  'agents/platform/',
  'credentials/service/',
  'enterprise-link/flow/'
];
export function isPluginPath(path) {
  if (exactTests.has(path) || testGlobs.some((glob) => matchesGlob(path, glob))) return true;
  if (!path.startsWith('packages/plugins/')) return false;
  // Shared build inputs and the permissions used by the host still require system CI.
  if (/(?:^|\/)(?:package(?:-lock)?\.json|tsconfig(?:\.[^/]+)?\.json)$/.test(path)) return false;
  const modulePath = /^packages\/plugins\/src\/(?:builtin|modules)\/(.+)$/.exec(path)?.[1];
  if (modulePath && sharedHostRoots.some((prefix) => modulePath.startsWith(prefix))) return false;
  return /^packages\/plugins\/(?:src\/(?:builtin|modules)\/[^/]+\/|bundles\/[^/]+\/|applications\/[^/]+\/|documentation\/)/.test(
    path
  );
}

export function classifyPaths(paths) {
  const sources = paths.filter((path) => path !== 'release-manifest.json');
  if (!sources.length) return 'system';
  if (sources.every(isPluginPath)) return 'plugins';
  const kinds = new Set(sources.map(pathScope));
  if (kinds.has('system')) return 'system';
  // A product change mixed with host UI may alter their integration contract.
  if (kinds.has('plugins') && kinds.has('client')) return 'system';
  if (kinds.has('client')) return kinds.has('docs') ? 'client-docs' : 'client';
  return 'docs';
}

export function isDocumentationPath(path) {
  return (
    /^(?:README|CONTRIBUTING|SECURITY|CODE_OF_CONDUCT|CHANGELOG)(?:\.[a-z-]+)?\.md$/i.test(path) ||
    /^docs\/.*\.mdx?$/.test(path) ||
    /^src\/documentation\/content\/.*\.mdx?$/.test(path)
  );
}

function pathScope(path) {
  if (path.includes('..') || path.includes('\\') || path.startsWith('/')) return 'system';
  if (isPluginPath(path)) return 'plugins';
  if (isDocumentationPath(path)) return 'docs';
  // Shared API/auth/host code, components reused by docs, entry configuration,
  // dependencies and unknown extensions keep the full gate in this first tier.
  if (/auth|permission|identity|credential|security|api-?key|token/i.test(path)) return 'system';
  if (/(?:^|\/)(?:[^/]*\.config\.[^/]+|tsconfig[^/]*|package[^/]*|\.env[^/]*)$/.test(path))
    return 'system';
  if (/^src\/client\/(?:app|admin)\/.*\.(?:tsx?|jsx?|css|svg|png|jpe?g|webp)$/.test(path))
    return 'client';
  return 'system';
}

export function changedScope(
  eventName,
  event,
  cwd = process.cwd(),
  { fetchMissingBase = false } = {}
) {
  const base = {
    pull_request: event.pull_request?.base?.sha,
    push: event.before,
    merge_group: event.merge_group?.base_sha
  }[eventName];
  if (!/^[a-f0-9]{40}$/.test(base ?? '') || /^0+$/.test(base)) return 'system';
  // A PR must account for its complete branch delta, including after a rerun or
  // when the target branch advances. Pushes compare their exact before/after.
  // Fetch only that commit, with a bounded wait. Never guess a narrower scope.
  try {
    if (fetchMissingBase) {
      try {
        execFileSync('git', ['cat-file', '-e', `${base}^{commit}`], { cwd, stdio: 'ignore' });
      } catch {
        execFileSync(
          'git',
          ['fetch', '--no-tags', '--no-recurse-submodules', '--depth=1', 'origin', base],
          { cwd, stdio: 'ignore', timeout: 60_000 }
        );
      }
    }
    const diff = execFileSync(
      'git',
      ['diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--'],
      {
        cwd,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    return classifyPaths(diff.split('\0').filter(Boolean));
  } catch {
    console.warn('Changed paths unavailable. Selecting system verification.');
    return 'system';
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const scope = changedScope(
    process.env.GITHUB_EVENT_NAME,
    JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')),
    process.cwd(),
    { fetchMissingBase: true }
  );
  console.log(`Verification scope: ${scope}`);
  const { backendMatrix, buildTargets, scopePolicy } = await import('./impact.mjs');
  const policy = scopePolicy(scope);
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    [
      `scope=${scope}`,
      `backend-matrix=${JSON.stringify({ include: backendMatrix(scope) })}`,
      `build-targets=${JSON.stringify(buildTargets(scope))}`,
      ...Object.entries(policy).map(([name, enabled]) => `${name}=${enabled}`)
    ].join('\n') + '\n'
  );
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `CI impact scope: **${scope}**.\n\nRequired jobs: ${
        Object.keys(policy)
          .filter((name) => policy[name])
          .join(', ') || 'source manifest only'
      }.\n`
    );
}
