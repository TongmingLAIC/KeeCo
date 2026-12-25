import { workflowTrust, checkWorkflowBundle } from './workflow.js';
import { mkdir, readFile, writeFile, lstat, realpath } from 'node:fs/promises';
import { join, dirname, delimiter } from 'node:path';
import { userInfo } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { importManifestPackage, toBundlePackageSupply } from '@keeco/imports';
import type { HostBundle } from '@keeco/plugins/composition';
import type { StandardActor } from '@keeco/plugin-platform';
import type { GeneratedBundleInstaller } from '@keeco/plugin-platform/composition/portable';
import { decodePluginFiles, pluginFilesSchema } from '@keeco/plugin-platform/composition';

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const uploadSchema = z.strictObject({ files: pluginFilesSchema });
export interface KleinToolchain {
  workflowRoot: string;
  python?: string;
}

/** Generated code uses the standard Bundle owner. Only the desktop binding is host-local. */
export class KleinPluginHost {
  private trust?: ReturnType<typeof workflowTrust>;
  private producerFiles = new Map<string, string>();
  private layout?: (
    profile: Record<string, unknown>,
    plan: unknown,
    standard: boolean
  ) => Record<string, unknown>;
  constructor(
    private readonly options: {
      installGenerated: GeneratedBundleInstaller;
      directory: string;
      toolchain?: KleinToolchain;
    }
  ) {}
  async initialize(bundle: HostBundle) {
    this.trust = workflowTrust(bundle);
    const files = bundle.supply.files.map((file) => ({ path: file.path, bytes: file.content }));
    const directory = await this.materializeFiles(bundle.supply.digest, files);
    this.producerFiles = new Map(
      files.map((file) => [join(directory, file.path), hash(file.bytes)])
    );
    this.layout = (
      await import(pathToFileURL(join(directory, 'compiler/bundle-layout.mjs')).href)
    ).bundleLayout;
    // A desktop-launched backend may have a minimal PATH even when its own Node has npm.
    const path = [
      dirname(process.execPath),
      process.env.PATH,
      join(userInfo().homedir, '.local', 'bin'),
      ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : [])
    ]
      .filter(Boolean)
      .join(delimiter);
    return {
      directory,
      configuration: {
        cacheDirectory: join(this.options.directory, 'mcpworkflow'),
        ...this.options.toolchain,
        path
      }
    };
  }
  private parse(upload: unknown) {
    const files = decodePluginFiles(uploadSchema.parse(upload).files);
    if (!this.trust || !this.layout) throw Error('klein_host_unavailable');
    const { graph, profile, standard } = checkWorkflowBundle(
      files.map((f) => ({ path: f.path, bytes: f.content })),
      this.trust
    );
    const supply = standard ? importManifestPackage(files).supply : toBundlePackageSupply(files);
    const text = (path: string) => {
      const file = supply.files.find((file) => file.path === path);
      if (!file) throw Error('klein_plugin_asset_missing');
      return Buffer.from(file.content).toString('utf8');
    };
    for (const [path, value] of Object.entries(this.layout(profile, graph.content.plan, standard)))
      if (
        !isDeepStrictEqual(typeof value === 'string' ? text(path) : JSON.parse(text(path)), value)
      )
        throw Error('klein_plugin_layout_changed');
    return { supply, operations: ['run_workflow'] };
  }
  validate(upload: unknown) {
    const { supply } = this.parse(upload);
    return { packageKey: supply.packageKey, artifactDigest: supply.digest };
  }
  async installGenerated(input: {
    actor: StandardActor;
    producerId: string;
    projectId: string;
    compiledPluginId: string;
    package: z.infer<typeof uploadSchema>;
    expectedArtifactDigest: string;
    origin: string | null;
    assertCurrent(): Promise<void>;
  }) {
    const { supply, operations } = this.parse(input.package);
    if (supply.digest !== input.expectedArtifactDigest) throw Error('klein_plugin_changed');
    const origin = input.origin;
    const result = await this.options.installGenerated({
      ...input,
      origin,
      supply,
      producer: 'klein',
      validateExisting(revisions) {
        if (
          revisions.some(
            ({ originalManifest: { keeco } }) =>
              !keeco ||
              typeof keeco !== 'object' ||
              !('generatedBy' in keeco) ||
              keeco.generatedBy !== 'Klein'
          )
        )
          throw Error('Generated plugin name is already in use; choose another packageKey');
      },
      receipt: input.compiledPluginId
    });
    return { ...result, operations, ...(origin ? { websiteOrigin: origin } : {}) };
  }
  async validateProgram(id: string) {
    if (id !== 'bundle.klein') throw Error('klein_plugin_dispatch_required');
    for (const [path, digest] of this.producerFiles)
      if ((await lstat(path)).isSymbolicLink() || hash(await readFile(path)) !== digest)
        throw Error('klein_package_materialization_changed');
  }
  private async materializeFiles(
    digest: string,
    files: readonly { path: string; bytes: Uint8Array }[]
  ) {
    const directory = join(this.options.directory, 'packages', digest.slice(7));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const physicalRoot = await realpath(this.options.directory);
    if ((await realpath(directory)) !== join(physicalRoot, 'packages', digest.slice(7)))
      throw Error('klein_package_directory_changed');
    for (const file of files) {
      const location = join(directory, file.path);
      await mkdir(dirname(location), { recursive: true, mode: 0o700 });
      if (
        (await realpath(dirname(location))) !== join(await realpath(directory), dirname(file.path))
      )
        throw Error('klein_package_directory_changed');
      try {
        const stat = await lstat(location);
        if (
          !stat.isFile() ||
          stat.isSymbolicLink() ||
          hash(await readFile(location)) !== hash(file.bytes)
        )
          throw Error('klein_package_materialization_changed');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await writeFile(location, file.bytes, { flag: 'wx', mode: 0o600 });
      }
    }
    return directory;
  }
}
