import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SafeWebTransport } from '@keeco/websearch';
import { startSystemProxyHost } from './fixtures/system-proxy.js';
import {
  createLocalCodeSandbox,
  createNpmDependencySnapshot,
  createNpmDependencyRuntime,
  type NpmDependencyArchive
} from '@keeco/execution-plane';
import { projectWorkspaceLabel } from '../packages/execution-plane/src/project-sandbox.js';
import { createLocalSnapshotSandbox } from '../packages/execution-plane/src/local-snapshot-sandbox.js';

const exec = promisify(execFile);
describe.runIf(process.env.KEECO_TEST_PROJECT_RUNTIME === '1')(
  'npm dependencies in the isolated project runtime',
  () => {
    let root: string, directory: string;
    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-npm-sandbox-')));
      directory = join(root, 'source');
      await mkdir(directory);
    });
    afterEach(async () => {
      await createLocalCodeSandbox().recover(directory);
      await rm(root, { recursive: true, force: true });
    });
    const json = (value: unknown) => Buffer.from(JSON.stringify(value));
    async function archive(
      name: string,
      files: Record<string, string>
    ): Promise<NpmDependencyArchive> {
      const pack = join(root, name),
        target = join(pack, 'package');
      await mkdir(target, { recursive: true });
      for (const [name, value] of Object.entries(files)) await writeFile(join(target, name), value);
      const output = join(root, `${name}.tgz`);
      await exec('tar', ['-czf', output, '-C', pack, 'package']);
      const bytes = await readFile(output);
      return { bytes, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` };
    }
    async function fixture(options: { mismatch?: boolean; nested?: boolean } = {}) {
      const archiveB = await archive('b', {
        'package.json': JSON.stringify({
          name: 'keeco-test-b',
          version: '1.0.0',
          main: 'index.js',
          scripts: {
            postinstall:
              "node -e \"require('fs').writeFileSync('/workspace/dependency-script-ran','yes')\""
          }
        }),
        'index.js': 'module.exports = n => n * 2;'
      });
      const archiveA = await archive('a', {
        'package.json': JSON.stringify({
          name: '@keeco-test/a',
          version: '1.0.0',
          main: 'index.js',
          dependencies: { 'keeco-test-b': '1.0.0' }
        }),
        'index.js': 'module.exports = n => require("keeco-test-b")(n) + 1;'
      });
      const projectRoot = options.nested ? 'apps/app' : '';
      const target = join(directory, projectRoot);
      await mkdir(join(target, 'packages/lib'), { recursive: true });
      const manifest = {
        name: 'sample',
        version: '1.0.0',
        workspaces: ['packages/*'],
        dependencies: { '@keeco-test/a': options.mismatch ? '2.0.0' : '1.0.0' },
        scripts: { postinstall: "node -e \"require('fs').writeFileSync('root-script-ran','yes')\"" }
      };
      const lock = {
        lockfileVersion: 3,
        packages: {
          '': { ...manifest, dependencies: { '@keeco-test/a': '1.0.0' } },
          'packages/lib': { name: '@keeco-test/lib', version: '1.0.0' },
          'node_modules/@keeco-test/lib': { resolved: 'packages/lib', link: true },
          'node_modules/@keeco-test/a': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/@keeco-test/a/-/a-1.0.0.tgz',
            integrity: archiveA.integrity,
            dependencies: { 'keeco-test-b': '1.0.0' }
          },
          'node_modules/keeco-test-b': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/keeco-test-b/-/keeco-test-b-1.0.0.tgz',
            integrity: archiveB.integrity,
            hasInstallScript: true
          }
        }
      };
      const packageJson = json(manifest),
        lockfile = json(lock);
      await writeFile(join(target, 'package.json'), packageJson);
      await writeFile(join(target, 'package-lock.json'), lockfile);
      await writeFile(
        join(target, 'packages/lib/package.json'),
        json({ name: '@keeco-test/lib', version: '1.0.0', main: 'index.js' })
      );
      await writeFile(join(target, 'packages/lib/index.js'), 'module.exports = 9;');
      return createNpmDependencySnapshot({
        root: projectRoot,
        packageJson,
        lockfile,
        archives: [archiveA, archiveB]
      });
    }
    const ids = async () =>
      (
        await exec('docker', ['ps', '-aq', '--filter', `label=${projectWorkspaceLabel(directory)}`])
      ).stdout.trim();
    const run = async (
      dependencies: ReturnType<typeof createNpmDependencySnapshot>,
      command: string[],
      timeoutMs = 30000
    ) =>
      createLocalCodeSandbox(undefined, dependencies).run({
        directory,
        cwd: dependencies.root,
        command,
        timeoutMs,
        signal: new AbortController().signal
      });

    it('installs scoped, transitive and workspace packages offline while suppressing lifecycle scripts and host writes', async () => {
      const dependencies = await fixture({ nested: true });
      const result = await run(dependencies, [
        'node',
        '-e',
        `const assert=require('node:assert/strict'),fs=require('node:fs');assert.equal(require('@keeco-test/a')(3),7);assert.equal(require('@keeco-test/lib'),9);assert.equal(fs.existsSync('/workspace/dependency-script-ran'),false);assert.equal(fs.existsSync('root-script-ran'),false);fs.writeFileSync('generated','ok');console.log('DEPENDENCIES_OK');`
      ]);
      expect(result, result.stderr.text).toMatchObject({
        exitCode: 0,
        dependencySnapshot: {
          digest: dependencies.digest,
          policy: 'npm-ci-offline-ignore-scripts-v1'
        }
      });
      expect(result.stdout.text).toContain('DEPENDENCIES_OK');
      await expect(access(join(directory, dependencies.root, 'node_modules'))).rejects.toThrow();
      await expect(access(join(directory, dependencies.root, 'generated'))).rejects.toThrow();
      expect(await ids()).toBe('');
    }, 45000);

    it('does not execute a command when npm rejects manifest/lock consistency', async () => {
      const result = await run(await fixture({ mismatch: true }), [
        'node',
        '-e',
        'console.log("COMMAND_EXECUTED")'
      ]);
      expect(result.exitCode, result.stderr.text).toBe(125);
      expect(result.stdout.text).not.toContain('COMMAND_EXECUTED');
      expect(result.stderr.text).toContain('依赖准备失败');
      expect(result.stderr.text).toMatch(/ENOTCACHED|EUSAGE/);
      expect(await ids()).toBe('');
    }, 45000);

    it('rejects stale manifests, altered package bytes and overriding shrinkwrap', async () => {
      const dependencies = await fixture();
      await writeFile(join(directory, 'package.json'), '{}');
      await expect(run(dependencies, ['node', '--version'])).rejects.toThrow(
        'npm_dependency_source_changed'
      );
      const current = await fixtureForReuse(dependencies);
      await writeFile(join(directory, 'npm-shrinkwrap.json'), '{}');
      const result = await run(current, ['node', '-e', 'console.log("COMMAND_EXECUTED")']);
      expect(result.exitCode).toBe(125);
      expect(result.stdout.text).not.toContain('COMMAND_EXECUTED');
      expect(result.stderr.text).toContain('shrinkwrap');
      const altered = {
        ...current,
        archives: current.archives.map((a, i) =>
          i === 0 ? { ...a, bytes: Buffer.from('changed') } : a
        )
      };
      await expect(run(altered, ['node', '--version'])).rejects.toThrow(
        'npm_dependency_integrity_mismatch'
      );
    }, 45000);

    it('rechecks archive integrity and source bindings inside the container before running any command', async () => {
      const valid = await fixture();
      const invalid = [
        { ...valid, packageDigest: '0'.repeat(64) },
        {
          ...valid,
          archives: valid.archives.map((archive, index) =>
            index === 0 ? { ...archive, bytes: Buffer.from('corrupted in transit') } : archive
          )
        }
      ];
      for (const dependencies of invalid) {
        const signal = new AbortController().signal;
        const sandbox = await createLocalSnapshotSandbox({
          directory,
          cwd: '',
          argv: ['node', '-e', 'console.log("COMMAND_EXECUTED")'],
          env: {},
          image: 'keeco-project-runtime:local',
          timeoutMs: 10000,
          signal,
          dependencies
        });
        try {
          let transfer: Promise<void> | undefined;
          const result = await new Promise<{
            code: number | string | null | undefined;
            stdout: string;
            stderr: string;
          }>((resolve) => {
            const child = execFile(
              sandbox.argv[0]!,
              sandbox.argv.slice(1),
              { timeout: 15000 },
              (error, stdout, stderr) => resolve({ code: error?.code, stdout, stderr })
            );
            transfer = sandbox.transfer(child.stdin!, signal).catch(() => {});
          });
          await transfer;
          expect(result.code, result.stderr).toBe(125);
          expect(result.stdout).not.toContain('COMMAND_EXECUTED');
          expect(result.stderr).toMatch(/依赖来源已变化|依赖完整性不匹配/);
        } finally {
          await sandbox.dispose();
        }
      }
      expect(await ids()).toBe('');
    }, 45000);

    it.runIf(process.env.KEECO_TEST_NPM_REGISTRY === '1')(
      'compiles a real TypeScript project from a verified public archive in a networkless container',
      async () => {
        // Explicit opt-in integration fixture, not the production dependency downloader.
        const metadataResponse = await fetch('https://registry.npmjs.org/typescript/5.9.3', {
          redirect: 'error',
          signal: AbortSignal.timeout(30000)
        });
        expect(metadataResponse.ok).toBe(true);
        const metadata = (await metadataResponse.json()) as {
          name: string;
          version: string;
          dist: { tarball: string; integrity: string };
        };
        expect(metadata.name).toBe('typescript');
        expect(metadata.version).toBe('5.9.3');
        const url = 'https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz';
        expect(metadata.dist.tarball).toBe(url);
        const packageJson = json({
          name: 'typescript-project',
          version: '1.0.0',
          devDependencies: { typescript: '5.9.3' },
          scripts: {
            build: 'tsc --strict --target ES2022 --module commonjs --outDir dist src/index.ts',
            test: 'node --test test/index.cjs'
          }
        });
        const lockfile = json({
          name: 'typescript-project',
          version: '1.0.0',
          lockfileVersion: 3,
          packages: {
            '': {
              name: 'typescript-project',
              version: '1.0.0',
              devDependencies: { typescript: '5.9.3' }
            },
            'node_modules/typescript': {
              version: '5.9.3',
              resolved: url,
              integrity: metadata.dist.integrity,
              dev: true,
              bin: { tsc: 'bin/tsc', tsserver: 'bin/tsserver' }
            }
          }
        });
        await mkdir(join(directory, 'src'));
        await mkdir(join(directory, 'test'));
        await writeFile(join(directory, 'package.json'), packageJson);
        await writeFile(join(directory, 'package-lock.json'), lockfile);
        await writeFile(
          join(directory, 'src/index.ts'),
          'export function clamp(value: number, low: number, high: number): number { return "incorrect"; }'
        );
        const test = `const {test}=require('node:test'),assert=require('node:assert/strict'),{clamp}=require('../dist/index.js');test('clamps inclusive boundaries',()=>{for(const [value,expected] of [[-9,-2],[-2,-2],[0,0],[3,3],[8,3]])assert.equal(clamp(value,-2,3),expected);});`;
        await writeFile(join(directory, 'test/index.cjs'), test);
        const proxyUrl = process.env.KEECO_TEST_NPM_PROXY;
        const systemHost =
          process.env.KEECO_TEST_SYSTEM_PROXY === '1' ? await startSystemProxyHost() : undefined;
        const runtime = createNpmDependencyRuntime(
          systemHost
            ? new SafeWebTransport({
                systemProxy: async (url) =>
                  (await systemHost.provider.resolveSystemProxy(url)).proxyUrl
              })
            : proxyUrl
              ? new SafeWebTransport({ proxyMode: 'proxy', proxyUrl })
              : undefined
        );
        const dependencies = await (async () => {
          try {
            const plan = runtime.inspect({ packageJson, lockfile });
            const archives = await runtime.download({
              tenantId: 'isolated-npm-acceptance',
              plan,
              signal: AbortSignal.timeout(60000),
              validate: async () => {}
            });
            expect(archives[0]!.bytes.length).toBeLessThan(8 * 1024 * 1024);
            return runtime.bind({ packageJson, lockfile, archives });
          } finally {
            await runtime.close();
            await systemHost?.close();
          }
        })();
        const failed = await run(dependencies, ['sh', '-c', 'npm run build && npm test'], 60000);
        expect(failed.exitCode, failed.stderr.text).not.toBe(0);
        expect(failed.stdout.text).toContain('TS2322');
        await writeFile(
          join(directory, 'src/index.ts'),
          'export function clamp(value: number, low: number, high: number): number { return Math.min(high, Math.max(low, value)); }'
        );
        const passed = await run(dependencies, ['sh', '-c', 'npm run build && npm test'], 60000);
        expect(passed, passed.stderr.text).toMatchObject({
          exitCode: 0,
          canceled: false,
          timedOut: false
        });
        expect(passed.stdout.text).toContain('clamps inclusive boundaries');
        expect(await readFile(join(directory, 'test/index.cjs'), 'utf8')).toBe(test);
        await expect(access(join(directory, 'dist'))).rejects.toThrow();
        await expect(access(join(directory, 'node_modules'))).rejects.toThrow();
        expect(await ids()).toBe('');
      },
      180000
    );

    async function fixtureForReuse(dependencies: ReturnType<typeof createNpmDependencySnapshot>) {
      // Construct a new manifest binding, keeping the original locked artifacts.
      const packageJson = json({
        name: 'sample',
        dependencies: { '@keeco-test/a': '1.0.0' },
        workspaces: ['packages/*']
      });
      await writeFile(join(directory, 'package.json'), packageJson);
      return createNpmDependencySnapshot({
        packageJson,
        lockfile: await readFile(join(directory, 'package-lock.json')),
        archives: dependencies.archives
      });
    }
  }
);
