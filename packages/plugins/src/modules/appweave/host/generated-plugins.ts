import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { toBundlePackageSupply } from '@keeco/imports';
import type { Plugin } from '@keeco/cordis';
import type { StandardActor, StandardResourceContext } from '@keeco/plugin-platform';
import type {
  GeneratedPluginBrowser,
  GeneratedPluginEngine
} from '../../../composition/generated-plugin-contracts.js';
import type { GeneratedBundleInstaller } from '../../../composition/generated-installation-contracts.js';
import type { HostBundle } from '../../../composition/host-bundle.js';
import { decodePluginFiles, pluginFilesSchema } from '../../../composition/plugin-upload.js';
import { appweaveToolchainPath } from './toolchain-path.js';

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
type BundleFile = { path: string; bytes: Uint8Array };
const manifestSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]*$/),
    version: z.string(),
    site: z.object({ baseUrl: z.url() }).passthrough(),
    operations: z.array(
      z.object({ id: z.string(), effect: z.enum(['read', 'write', 'unknown']) }).passthrough()
    )
  })
  .passthrough();
type Manifest = z.infer<typeof manifestSchema>;
interface Tool {
  name: string;
  annotations: { readOnlyHint: boolean };
}
interface Runtime {
  entryDigest: string;
  runtimeTools(manifest: Manifest): Tool[];
  generatedLayout(manifest: Manifest, tools: Tool[]): Record<string, unknown>;
  createPluginEngine(input: {
    configuration: { skillRoot: string };
    evidenceDirectory: string;
  }): Promise<GeneratedPluginEngine>;
}
export interface AppWeaveToolchain {
  upstreamRoot: string;
  upstreamSeal?: string;
  databaseSourcesFile?: string;
}

/** The producer may install its exact generated wrapper. Business code runs only inside the isolated worker. */
export class AppWeaveHost {
  private producer = new Map<string, string>();
  private runtime?: Runtime;
  constructor(
    private readonly options: {
      installGenerated: GeneratedBundleInstaller;
      directory: string;
      evidenceDirectory: string;
      browser: GeneratedPluginBrowser;
      toolchain?: AppWeaveToolchain;
      /** Vendored third-party artifacts; the sealed lock names the engine-stack archive inside it. */
      vendorRoot?: string;
    }
  ) {}

  async initialize(bundle: HostBundle) {
    const files = bundle.supply.files.map(({ path, content }) => ({ path, bytes: content }));
    const directory = await this.materializeFiles(bundle.supply.digest, files, true);
    this.producer = new Map(files.map((file) => [join(directory, file.path), hash(file.bytes)]));
    const entryDigest = this.producer.get(join(directory, 'runtime/plugin.mjs'));
    if (!entryDigest) throw Error('appweave_runtime_template_missing');
    const contract = (await import(
      pathToFileURL(join(directory, 'runtime/contract.mjs')).href
    )) as Pick<Runtime, 'runtimeTools' | 'generatedLayout'>;
    const adapter = (await import(
      pathToFileURL(join(directory, 'runtime/host-adapter.mjs')).href
    )) as Pick<Runtime, 'createPluginEngine'>;
    this.runtime = { entryDigest, ...contract, ...adapter };
    return {
      directory,
      configuration: {
        ...(this.options.toolchain ?? {
          upstreamRoot: join(this.options.directory, 'toolchain/upstream'),
          databaseSourcesFile: join(this.options.directory, 'database-sources.json'),
          ...this.shippedArchive(bundle)
        }),
        path: appweaveToolchainPath()
      }
    };
  }

  /** The sealed lock names the vendored archive; the host only supplies the vendor directory. */
  private shippedArchive(bundle: HostBundle): Record<string, string> {
    const lock = bundle.supply.files.find((file) => file.path === 'upstream.lock.json');
    const name = lock
      ? (JSON.parse(new TextDecoder().decode(lock.content)) as { archive?: { file?: unknown } })
          .archive?.file
      : undefined;
    if (
      !this.options.vendorRoot ||
      typeof name !== 'string' ||
      !/^appweave\/[a-z0-9.-]+\.tar\.gz$/.test(name)
    )
      return {};
    const path = join(this.options.vendorRoot, name);
    return existsSync(path) ? { upstreamArchive: path } : {};
  }

  private verify(files: readonly BundleFile[]) {
    if (!this.runtime) throw Error('appweave_runtime_unavailable');
    const content = (path: string) => {
      const file = files.find((file) => file.path === path);
      if (!file) throw Error('appweave_asset_missing');
      return file.bytes;
    };
    const json = (path: string) =>
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content(path)));
    const id = z
      .string()
      .regex(/^[a-z][a-z0-9-]*$/)
      .parse(json('contracts/operations.json').id);
    const prefix = 'skills/' + id + '/';
    const manifest = manifestSchema.parse(json(prefix + 'skill.json'));
    const declared = json('contracts/operations.json').tools;
    let tools: Tool[];
    try {
      tools = this.runtime.runtimeTools(manifest);
    } catch (error) {
      if (!Array.isArray(declared) || declared.length) throw error;
      // Export preserves the guide and source even when the executable schema needs adaptation.
      tools = [];
    }
    const layout = this.runtime.generatedLayout(manifest, tools);
    if (
      id !== manifest.id ||
      hash(content('index.mjs')) !== this.runtime.entryDigest ||
      Object.entries(layout).some(([path, value]) => !isDeepStrictEqual(json(path), value))
    )
      throw Error('appweave_runtime_not_trusted');
    for (const file of files) {
      if (
        !file.path.startsWith(prefix) &&
        !Object.hasOwn(layout, file.path) &&
        !['index.mjs', 'provenance.json', 'THIRD_PARTY_LICENSES/AppWeave.txt'].includes(file.path)
      )
        throw Error('appweave_unexpected_asset');
    }
    if (tools.length) content(prefix + 'src/index.ts');
    content(prefix + 'SKILL.md');
    return { manifest, tools };
  }

  /** A restored installation gets the same immutable files and the same receipt directory. */
  async services(
    context: StandardResourceContext,
    publicationId: string,
    files: readonly BundleFile[]
  ): Promise<Plugin[]> {
    const pkg = files.find((file) => file.path === 'package.json');
    if (!pkg || JSON.parse(new TextDecoder().decode(pkg.bytes)).keeco?.generatedBy !== 'AppWeave')
      return [];
    const { manifest, tools } = this.verify(files);
    if (!tools.length) return [];
    const directory = await this.materializeFiles(context.revisionDigest, files);
    const adapter = this.runtime!;
    const browser = this.options.browser;
    const evidenceDirectory = join(this.options.evidenceDirectory, context.installationId);
    return [
      {
        name: 'appweave-isolated-operations',
        provide: ['appweaveRuntime'],
        async apply(ctx) {
          const engine = await adapter.createPluginEngine({
            configuration: { skillRoot: join(directory, 'skills', manifest.id) },
            evidenceDirectory
          });
          ctx.effect(() => () => engine.dispose?.());
          ctx.provide('appweaveRuntime', {
            run: () =>
              browser.withAdmittedPage(
                context,
                publicationId,
                (name) => tools.some((tool) => tool.name === name && tool.annotations.readOnlyHint),
                async (call, page, assertCurrent) => {
                  if (!tools.some((tool) => tool.name === call.toolName))
                    throw Error('appweave_unknown_operation');
                  const value = (await engine.call({
                    page,
                    assertCurrent,
                    toolName: call.toolName,
                    arguments: call.arguments,
                    invocationId: call.invocation.callId,
                    runId: call.invocation.runId,
                    signal: call.signal
                  })) as { structuredContent: { result: unknown } };
                  return value.structuredContent.result;
                }
              )
          });
        }
      }
    ];
  }

  async installGenerated(input: {
    actor: StandardActor;
    package: { files: z.infer<typeof pluginFilesSchema> };
    expectedArtifactDigest: string;
    assertCurrent(): Promise<void>;
  }) {
    if (!this.runtime) throw Error('appweave_runtime_unavailable');
    const { actor } = input;
    const files = decodePluginFiles(input.package.files);
    const supply = toBundlePackageSupply(files);
    const { manifest, tools } = this.verify(
      files.map(({ path, content }) => ({ path, bytes: content }))
    );
    if (!tools.length) throw Error('appweave_runtime_adaptation_required');
    if (supply.digest !== input.expectedArtifactDigest) throw Error('appweave_package_changed');
    await input.assertCurrent();
    const result = await this.options.installGenerated({
      actor,
      supply,
      origin: new URL(manifest.site.baseUrl).origin,
      producer: 'appweave',
      receipt: supply.digest,
      assertCurrent: input.assertCurrent
    });
    return {
      ...result,
      operations: tools.map((tool) => tool.name),
      runtimeVerified: false
    };
  }

  async validateProgram(id: string) {
    if (id !== 'bundle.appweave') throw Error('appweave_plugin_dispatch_required');
    for (const [path, digest] of this.producer)
      if ((await lstat(path)).isSymbolicLink() || hash(await readFile(path)) !== digest)
        throw Error('appweave_package_materialization_changed');
  }

  private async materializeFiles(digest: string, files: readonly BundleFile[], producer = false) {
    const directory = join(this.options.directory, 'packages', digest.slice(7));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (
      (await realpath(directory)) !==
      join(await realpath(this.options.directory), 'packages', digest.slice(7))
    )
      throw Error('appweave_package_directory_changed');
    for (const file of files) {
      const location = join(directory, file.path);
      await mkdir(dirname(location), { recursive: true, mode: 0o700 });
      if (
        (await realpath(dirname(location))) !== join(await realpath(directory), dirname(file.path))
      )
        throw Error('appweave_package_directory_changed');
      try {
        const info = await lstat(location);
        if (
          !info.isFile() ||
          info.isSymbolicLink() ||
          hash(await readFile(location)) !== hash(file.bytes)
        )
          throw Error('appweave_package_materialization_changed');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await writeFile(location, file.bytes, { flag: 'wx', mode: 0o600 });
      }
    }
    if (!producer) return directory;
    // The sealed engine loads KeeCo's runtime dependencies beside the host that materialized it.
    const dependencies = dirname(
      dirname(createRequire(import.meta.url).resolve('tsx/package.json'))
    );
    const link = join(directory, 'node_modules');
    try {
      // Windows directory symlinks need privileges; junctions work for local dependencies.
      await symlink(dependencies, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if ((await realpath(link)) !== (await realpath(dependencies)))
      throw Error('appweave_dependencies_changed');
    return directory;
  }
}
