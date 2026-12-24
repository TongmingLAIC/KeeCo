import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
  rmSync,
  readFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildSymlinkFixture,
  buildTreeCopies,
  checkContextRules,
  checkRuntimeLayout,
  checkSymlinksInRoots,
  checkWorkspaceManifestCoverage,
  evaluateContextWalk,
  isContextDenied,
  parseDockerfile,
  pruneServerPackages,
  runStaticChecks
} from '../scripts/check-container.mjs';

/** Container input, receipt and runtime layout invariants. */

const repoRoot = join(import.meta.dirname, '..');
const dockerfile = (): string => readFileSync(join(repoRoot, 'deploy', 'Dockerfile'), 'utf8');
const dockerignore = (): string => readFileSync(join(repoRoot, '.dockerignore'), 'utf8');

/** Synthetic context with the review's markers: custom config, nested env,
 *  local data, dependency trees, test artifacts — plus every real build input. */
function makeContextFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'keeco-container-fixture-'));
  const write = (rel: string, content = 'marker\n') => {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), content);
  };
  write('package.json', '{"name":"fixture","workspaces":["apps/*","packages/*","src/client"]}\n');
  write('package-lock.json', JSON.stringify({ packages: {} }));
  write('.npmrc');
  write('.prettierrc.json', '{"singleQuote":true}\n');
  write('tsconfig.json');
  write('tsconfig.base.json');
  write('apps/api/package.json');
  write('apps/api/src/index.ts');
  write('packages/contracts/package.json');
  write('packages/contracts/src/index.ts');
  write('packages/future-workspace/package.json'); // a workspace that does not exist yet
  write('src/client/package.json');
  write('src/client/src/main.ts');
  write('vendor/svgr-plugin-svgo-8.1.0-keeco.1/dist/index.js');
  write('migrations/0001_init.sql');
  write('deploy/container.yaml');
  write('public/logo.svg');
  write('scripts/build-model-services.mjs');
  write('scripts/build-plugin-bundles.mjs');
  write('scripts/check-plugin-platforms.mjs');
  write('scripts/reconcile-plugin-releases.mjs');
  write('scripts/plugin-capabilities.mjs');
  write('scripts/lib/ast-imports.mjs');
  // Markers that must never enter the context:
  write('.env'); // root env
  write('config/custom.yaml'); // custom-named operator configuration
  write('config/local.yaml');
  write('src/client/.env'); // nested env
  write('packages/contracts/.env.production');
  write('packages/plugins/releases/consoles/tenant-console/1.0.0/package.keeco-console');
  write('packages/local/console.keeco-console');
  write('.local/cache/cache.bin'); // local data
  write('packages/contracts/uploads/blob.bin'); // upload data
  write('apps/api/node_modules/junk/index.js'); // dependency tree
  write('apps/api/dist/index.js'); // build output
  write('secret.key');
  write('host.pem');
  write('apps/desktop/release/product.dmg');
  write('public/ui/index.html');
  write('scripts/maintenance/operator.mjs');
  write('scripts/lib/unlisted.mjs');
  write('deploy/unlisted/override.yaml');
  write('deploy/compose.yaml'); // orchestration, not an image input
  write('deploy/edge/Caddyfile');
  write('docs/screenshots/x.png'); // test artifacts
  return dir;
}

describe('build context whitelist (.dockerignore)', () => {
  it('includes exactly the build inputs and excludes every marker', () => {
    const dir = makeContextFixture();
    try {
      const { included, excluded } = evaluateContextWalk(dir, dockerignore());
      expect(included.sort()).toEqual(
        [
          '.npmrc',
          '.prettierrc.json',
          'apps/api/package.json',
          'apps/api/src/index.ts',
          'deploy/container.yaml',
          'migrations/0001_init.sql',
          'package-lock.json',
          'package.json',
          'packages/contracts/package.json',
          'packages/contracts/src/index.ts',
          'packages/future-workspace/package.json',
          'public/logo.svg',
          'scripts/build-model-services.mjs',
          'scripts/build-plugin-bundles.mjs',
          'scripts/check-plugin-platforms.mjs',
          'scripts/lib/ast-imports.mjs',
          'scripts/plugin-capabilities.mjs',
          'scripts/reconcile-plugin-releases.mjs',
          'src/client/package.json',
          'src/client/src/main.ts',
          'tsconfig.base.json',
          'tsconfig.json',
          'vendor/svgr-plugin-svgo-8.1.0-keeco.1/dist/index.js'
        ].sort()
      );
      // Directories are pruned as a whole: the walk records the excluded
      // ancestor (e.g. config/, uploads/), not files it never visited.
      for (const marker of [
        'config',
        'config/local.yaml',
        'config/custom.yaml',
        '.env',
        'src/client/.env',
        'packages/contracts/.env.production',
        'packages/plugins/releases/consoles',
        'packages/local/console.keeco-console',
        '.local',
        'packages/contracts/uploads',
        'packages/contracts/uploads/blob.bin',
        'apps/api/node_modules',
        'apps/api/node_modules/junk/index.js',
        'apps/api/dist',
        'apps/api/dist/index.js',
        'secret.key',
        'host.pem',
        'deploy/compose.yaml',
        'deploy/edge',
        'deploy/edge/Caddyfile',
        'docs'
      ]) {
        const excludedEntry = excluded.find(
          (entry) => entry === marker || marker.startsWith(`${entry}/`)
        );
        expect(excludedEntry, marker).toBeTruthy();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('denies operator and local paths under the real repository rules', async () => {
    const { violations } = await checkContextRules(repoRoot);
    expect(violations).toEqual([]);
  });

  it('copies the plugin bundle builder and its formatting policy before the application build', () => {
    const text = dockerfile();
    const build = parseDockerfile(text).find((stage) => stage.name === 'build');
    const instructions = (
      text.split(/(?=^FROM\s)/m).find((stage) => /^FROM\s+\S+\s+AS\s+build$/im.test(stage)) ?? ''
    )
      .split('\n')
      .map((line) => line.trim());
    const buildIndex = instructions.findIndex(
      (line) => /^RUN\s/.test(line) && line.includes('npm run "${KEECO_IMAGE_BUILD}"')
    );
    const defaultBuild = instructions.indexOf('ARG KEECO_IMAGE_BUILD=build');
    expect(defaultBuild).toBeGreaterThanOrEqual(0);
    expect(defaultBuild).toBeLessThan(buildIndex);
    expect(buildIndex).toBeGreaterThanOrEqual(0);
    for (const [source, dest] of [
      ['scripts/build-model-services.mjs', 'scripts/'],
      ['scripts/build-plugin-bundles.mjs', 'scripts/'],
      ['scripts/build-model-services.mjs', 'scripts/'],
      ['scripts/check-plugin-platforms.mjs', 'scripts/'],
      ['scripts/reconcile-plugin-releases.mjs', 'scripts/'],
      ['.prettierrc.json', './']
    ] as const) {
      // Multiple inputs may share a COPY; they must still land at the required
      // build-stage destination before npm starts building the application.
      expect(build?.copies).toContainEqual({
        flags: {},
        sources: expect.arrayContaining([source]),
        dest
      });
      const copyIndex = instructions.findIndex(
        (line) => /^COPY\s/.test(line) && line.split(/\s+/).slice(1, -1).includes(source)
      );
      expect(copyIndex, source).toBeGreaterThanOrEqual(0);
      expect(copyIndex, source).toBeLessThan(buildIndex);
    }
  });

  it('ships every script that a script in the build stage imports', () => {
    const patterns = dockerignore()
      .split('\n')
      .filter((line) => line && !line.startsWith('#'));
    const build = parseDockerfile(dockerfile()).find((stage) => stage.name === 'build');
    const copied = build!.copies.flatMap(({ sources }) => sources);
    for (const file of copied.filter((source) => source.startsWith('scripts/'))) {
      const text = readFileSync(join(repoRoot, file), 'utf8');
      for (const [, specifier] of text.matchAll(/^(?:import|export|\}) .*from '(\.[^']+)'/gm)) {
        const target = posix.join(posix.dirname(file), specifier!);
        if (!target.startsWith('scripts/')) continue;
        expect(copied, file).toContain(target);
        expect(isContextDenied(patterns, target), target).toBe(false);
      }
    }
  });

  it('prunes excluded directories: a file under them is never re-included', () => {
    const patterns = ['*', '!package.json', '!apps', '**/node_modules'];
    expect(isContextDenied(patterns, 'apps/api/node_modules/junk.js')).toBe(true);
    expect(isContextDenied(patterns, 'apps/api/src/index.ts')).toBe(false);
    expect(isContextDenied(patterns, 'package.json')).toBe(false);
    expect(isContextDenied(patterns, 'packages/x/index.js')).toBe(true); // only !apps re-included
  });
});

describe('source release receipt', () => {
  it('is byte-identical after a build and detects changed, extra or missing inputs', () => {
    const dir = makeContextFixture();
    const receipt = join(dir, 'release-manifest.json');
    const script = join(repoRoot, 'scripts', 'release-manifest.mjs');
    const run = (...args: string[]) =>
      execFileSync(process.execPath, [script, ...args], { cwd: dir, stdio: 'pipe' });
    try {
      writeFileSync(join(dir, '.dockerignore'), dockerignore());
      expect(() => run('--verify-source')).toThrow(/No source receipt in this checkout/);
      run();
      const initial = readFileSync(receipt, 'utf8');
      expect(JSON.parse(initial)).not.toHaveProperty('artifacts');
      mkdirSync(join(dir, 'dist'), { recursive: true });
      writeFileSync(join(dir, 'dist', 'bundle.js'), 'built');
      run('--verify-source');
      run();
      expect(readFileSync(receipt, 'utf8')).toBe(initial);

      run('--with-artifacts');
      run('--verify-artifacts');
      expect(() => run('--verify-source')).toThrow();
      writeFileSync(join(dir, 'dist', 'bundle.js'), 'changed');
      expect(() => run('--verify-artifacts')).toThrow();
      run();

      mkdirSync(join(dir, 'apps/desktop/dist'), { recursive: true });
      writeFileSync(join(dir, 'apps/desktop/dist', 'desktop-build.js'), 'desktop');
      run('--with-artifacts');
      expect(JSON.parse(readFileSync(receipt, 'utf8')).artifacts).toContainEqual({
        file: 'apps/desktop/dist/desktop-build.js',
        sha256: expect.any(String)
      });
      const source = JSON.parse(readFileSync(receipt, 'utf8'));
      rmSync(join(dir, 'apps/desktop'), { recursive: true });
      run('--refresh-artifacts');
      const runtime = JSON.parse(readFileSync(receipt, 'utf8'));
      expect(runtime.release).toBe(source.release);
      expect(runtime.sourceDigest).toBe(source.sourceDigest);
      expect(runtime.sourceFiles).toEqual(source.sourceFiles);
      expect(
        runtime.artifacts.some(({ file }: { file: string }) => file.startsWith('apps/desktop/'))
      ).toBe(false);
      run('--verify-artifacts');

      for (const [file, content] of [
        ['apps/api/src/index.ts', 'changed'],
        ['apps/api/src/new-file.ts', 'extra']
      ] as const) {
        writeFileSync(join(dir, file), content);
        expect(() => run('--verify-source')).toThrow();
        if (file.endsWith('index.ts')) writeFileSync(join(dir, file), 'marker\n');
        else rmSync(join(dir, file));
      }
      rmSync(join(dir, 'public', 'logo.svg'));
      expect(() => run('--verify-source')).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('workspace manifest coverage', () => {
  it('covers every real workspace through the generic tree copies', async () => {
    const { violations, manifestPaths, trees } = await checkWorkspaceManifestCoverage(repoRoot);
    expect(trees).toEqual(['apps', 'packages', 'src']);
    expect(buildTreeCopies(dockerfile())).toEqual(['apps', 'packages', 'src']);
    expect(manifestPaths.length).toBeGreaterThanOrEqual(20); // current workspace count
    expect(violations).toEqual([]);
  });

  it('covers a workspace that does not exist yet without editing the Dockerfile', () => {
    // Coverage is by tree, not by list: a directory appearing under packages/
    // enters the context (whitelist allows the tree) and matches npm ci.
    const dir = makeContextFixture();
    try {
      const { included } = evaluateContextWalk(dir, dockerignore());
      expect(included).toContain('packages/future-workspace/package.json');
      expect(buildTreeCopies(dockerfile())).toContain('packages');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('flags a workspace directory without a package.json', async () => {
    const dir = makeContextFixture();
    try {
      // The coverage check reads the Dockerfile from the tree under test.
      mkdirSync(join(dir, 'deploy'), { recursive: true });
      writeFileSync(join(dir, 'deploy', 'Dockerfile'), dockerfile());
      writeFileSync(
        join(dir, 'package-lock.json'),
        JSON.stringify({
          packages: { 'node_modules/broken': { link: true, resolved: 'packages/broken' } }
        })
      );
      mkdirSync(join(dir, 'packages/broken'), { recursive: true }); // no manifest
      const { violations } = await checkWorkspaceManifestCoverage(dir);
      expect(violations.some((violation) => violation.includes('packages/broken'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('runtime stage layout', () => {
  it('passes on the real Dockerfile', () => {
    const { violations } = checkRuntimeLayout(dockerfile());
    expect(violations).toEqual([]);
  });

  it('flags a runtime stage that ships build-only trees or misses assets', () => {
    const tampered = [
      'FROM node:24-bookworm-slim AS build',
      'RUN npm prune --omit=dev',
      'FROM node:24-bookworm-slim AS runtime',
      'COPY --from=build /app/node_modules ./node_modules',
      'COPY --from=build /app/vendor ./vendor',
      'COPY --from=build /app/src ./src'
    ].join('\n');
    const { violations } = checkRuntimeLayout(tampered);
    expect(violations.some((violation) => violation.includes('does not copy dist'))).toBe(true);
    expect(violations.some((violation) => violation.includes('vendor'))).toBe(true);
    expect(
      violations.some((violation) => violation.includes('build-only or sensitive tree: src'))
    ).toBe(true);
    expect(violations.some((violation) => violation.includes('node user'))).toBe(true);
    expect(
      violations.some((violation) => violation.includes('dangling workspace-link cleanup'))
    ).toBe(true);
    // npm keeps the production dependencies of every workspace, the client's included.
    expect(violations).toContain('build stage does not prune node_modules to the server packages');
  });
});

describe('server packages in the final image', () => {
  const lock = {
    '': {},
    'apps/api': { dependencies: { '@keeco/plugins': '0.1.0', fastify: '5.0.0' } },
    'apps/cli': { optionalDependencies: { 'linux-only': '1.0.0' } },
    'node_modules/@keeco/plugins': { link: true, resolved: 'packages/plugins' },
    'packages/plugins': { dependencies: { chokidar: '4.0.0' } },
    'packages/plugins/node_modules/chokidar': {},
    'node_modules/chokidar': { dev: true },
    'node_modules/fastify': { dependencies: { ajv: '8.0.0' } },
    'node_modules/fastify/node_modules/ajv': {},
    'node_modules/linux-only': { optional: true },
    'node_modules/@keeco/client': { link: true, resolved: 'src/client' },
    'src/client': { dependencies: { antd: '6.0.0' } },
    'node_modules/antd': { dependencies: { '@ant-design/icons': '6.0.0' } },
    'node_modules/@ant-design/icons': {}
  };

  it('removes every installed entry the server workspaces do not resolve', () => {
    const dir = mkdtempSync(join(tmpdir(), 'keeco-container-packages-'));
    try {
      writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ packages: lock }));
      const installed = Object.keys(lock).filter(
        (location) =>
          !('link' in lock[location as keyof typeof lock]) && !location.includes('linux')
      );
      for (const location of [
        ...installed,
        'node_modules/@keeco',
        'node_modules/.cache/webpack',
        'node_modules/.bin',
        'src/client/node_modules/vite'
      ])
        mkdirSync(join(dir, location), { recursive: true });
      symlinkSync('../../packages/plugins', join(dir, 'node_modules/@keeco/plugins'));
      symlinkSync('../../src/client', join(dir, 'node_modules/@keeco/client'));

      const { violations, removed } = pruneServerPackages(dir);
      expect(violations).toEqual([]);
      expect(removed.sort()).toEqual([
        'node_modules/.cache',
        'node_modules/@ant-design/icons',
        'node_modules/@keeco/client',
        'node_modules/antd',
        'node_modules/chokidar',
        'src/client/node_modules/vite'
      ]);
      for (const kept of [
        'node_modules/.bin',
        'node_modules/@keeco/plugins',
        'node_modules/fastify/node_modules/ajv',
        'packages/plugins/node_modules/chokidar',
        'src/client'
      ])
        expect(existsSync(join(dir, kept)), kept).toBe(true);
      expect(existsSync(join(dir, 'node_modules/@ant-design'))).toBe(false);

      rmSync(join(dir, 'node_modules/fastify'), { recursive: true });
      expect(pruneServerPackages(dir).violations).toEqual([
        'server package is not installed: node_modules/fastify',
        'server package is not installed: node_modules/fastify/node_modules/ajv'
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names the edge that brings a browser-only package to the server and removes nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'keeco-container-packages-'));
    try {
      const packages = {
        ...lock,
        'packages/plugins': {
          peerDependencies: { antd: '6.0.0' },
          peerDependenciesMeta: { antd: { optional: true } }
        }
      };
      writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ packages }));
      mkdirSync(join(dir, 'node_modules/antd'), { recursive: true });
      expect(pruneServerPackages(dir)).toEqual({
        violations: [
          'server packages include the browser-only node_modules/antd <- packages/plugins <- apps/api'
        ],
        removed: [],
        kept: 0
      });
      expect(existsSync(join(dir, 'node_modules/antd'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('workspace symlinks in the final image', () => {
  it('detects the pruned client link, escapes and dangling links', () => {
    const seeded = buildSymlinkFixture();
    expect(seeded.links.length).toBe(4); // contracts (healthy) + 3 bad
    expect(seeded.violations.length).toBe(3);
    expect(seeded.violations.some((violation) => violation.includes('@keeco/client'))).toBe(true);
    expect(seeded.violations.some((violation) => violation.includes('@keeco/escape'))).toBe(true);
    expect(seeded.violations.some((violation) => violation.includes('@keeco/dangling'))).toBe(true);
    // The healthy workspace link resolves inside the copied roots.
    expect(seeded.violations.some((violation) => violation.includes('@keeco/contracts'))).toBe(
      false
    );
  });

  it('accepts a layout where every link resolves inside the copied roots', () => {
    const dir = mkdtempSync(join(tmpdir(), 'keeco-container-ok-'));
    try {
      mkdirSync(join(dir, 'node_modules/@keeco'), { recursive: true });
      mkdirSync(join(dir, 'packages/contracts'), { recursive: true });
      writeFileSync(join(dir, 'packages/contracts/package.json'), '{}\n');
      symlinkSync('../../packages/contracts', join(dir, 'node_modules/@keeco/contracts'));
      const result = checkSymlinksInRoots(dir, ['node_modules', 'packages']);
      expect(result.violations).toEqual([]);
      expect(result.links).toEqual([join('node_modules/@keeco/contracts')]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('real repository static checks', () => {
  it('passes manifest coverage, context rules and runtime layout', async () => {
    const { violations } = await runStaticChecks(repoRoot);
    expect(violations).toEqual([]);
  });
});
