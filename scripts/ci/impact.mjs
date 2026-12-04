import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { posix, resolve, sep } from 'node:path';

export const scopes = ['system', 'plugins', 'docs', 'client', 'client-docs'];

export function scopePolicy(scope) {
  assert(scopes.includes(scope), `Unknown CI scope: ${scope}`);
  const system = scope === 'system';
  const client = system || scope === 'client' || scope === 'client-docs';
  const docs = system || scope === 'docs' || scope === 'client-docs';
  return {
    // The system-level client guards (`src/client/*.test.mjs`, run by
    // `npm run test:node -w @keeco/client` inside source-checks) walk
    // `packages/plugins/src/modules/*/client/**`. A plugin-only change can
    // therefore break them, so their job and its prepared build must run for
    // plugin scope too. Unrelated heavy jobs stay narrowed below.
    prepare: true,
    'source-checks': true,
    'client-tests': client,
    'client-builds': client || docs,
    'backend-tests': client,
    'local-sqlite': system,
    'deployment-image': system,
    'external-content-scanner': system
  };
}

export function backendMatrix(scope) {
  if (!scopePolicy(scope)['backend-tests']) return [];
  return [
    ['serial', scope === 'system' ? 6 : 2],
    ['unit', scope === 'system' ? 4 : 2]
  ].flatMap(([project, count]) =>
    Array.from({ length: count }, (_, index) => ({ project, shard: `${index + 1}/${count}` }))
  );
}

export function buildTargets(scope) {
  scopePolicy(scope);
  if (scope === 'plugins') return [];
  if (scope === 'docs') return ['docs'];
  if (scope === 'client') return ['client'];
  return ['client', 'docs'];
}

// UI-only changes still affect browser and cross-layer contracts in tests/.
// Include every direct client reference plus transitive local test helpers and
// fixtures. This deliberately over-selects (including source-reading contracts).
// Shared client code and configuration are NOT eligible for this reduced scope.
export function clientBackendFiles(directory) {
  const sources = globSync(
    ['tests', 'scripts'].flatMap((base) =>
      ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'].map((extension) => `${base}/**/*.${extension}`)
    ),
    { cwd: directory }
  )
    .map((file) => file.split(sep).join('/'))
    .sort();
  const known = new Set(sources);
  const dependencies = new Map();
  const related = new Set();
  for (const file of sources) {
    const source = readFileSync(resolve(directory, file), 'utf8');
    if (
      /src[\\/]client|@keeco\/(?:shared|components|features)|['"]src['"]\s*,\s*['"]client['"]|(?:from\s*|import\s*\(|require\s*\()['"]vite['"]/.test(
        source
      )
    )
      related.add(file);
    const imports = [];
    // Capture relative source references even in readFile/new URL/worker calls.
    for (const match of source.matchAll(
      /['"`]((?:\.\.\/|\.\/|scripts\/|tests\/)[^'"`\s$]+)['"`]/g
    )) {
      const path = posix.normalize(
        match[1].startsWith('.') ? posix.join(posix.dirname(file), match[1]) : match[1]
      );
      const stem = path.replace(/\.(?:[cm]?js|tsx?)$/, '');
      for (const candidate of [
        path,
        ...[
          '.ts',
          '.tsx',
          '.js',
          '.jsx',
          '.mjs',
          '.cjs',
          '/index.ts',
          '/index.tsx',
          '/index.js'
        ].map((s) => stem + s)
      ])
        if (known.has(candidate)) imports.push(candidate);
    }
    dependencies.set(file, imports);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [file, imports] of dependencies) {
      if (!related.has(file) && imports.some((path) => related.has(path))) {
        related.add(file);
        changed = true;
      }
    }
  }
  return sources.filter(
    (file) => file.startsWith('tests/') && file.endsWith('.test.ts') && related.has(file)
  );
}
