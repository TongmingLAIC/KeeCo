import { createHash } from 'node:crypto';
import { pluginClientModuleSchema, type PluginClientModule } from '@keeco/contracts';
import type { ArtifactService } from '@keeco/artifacts';
import {
  StandardPluginError,
  type StandardActor,
  type StandardRevision,
  type StandardControl,
  type StandardResourceContext,
  type StandardResourceOwner,
  type StandardPluginService
} from '@keeco/plugin-platform';
import type { FastifyInstance, FastifyRequest } from 'fastify';

const definition = pluginClientModuleSchema.omit({
  installationId: true,
  generation: true,
  assets: true
});
const digest = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/** The durable installation owns admission; a browser independently reports loaded/failed.
 * Executable content must have a host-recorded approval, separate from installation metadata. */
export class PluginClientAssets implements StandardResourceOwner {
  constructor(
    private readonly options: {
      service(): StandardPluginService;
      artifacts: Pick<ArtifactService, 'openReader'>;
      ownsAlias?(revision: StandardRevision, control: StandardControl): boolean;
      approved(context: StandardResourceContext): Promise<boolean>;
    }
  ) {}

  private async bytes(context: StandardResourceContext, assetId: string): Promise<Buffer> {
    const asset = context.assets.find((value) => value.artifactId === assetId);
    if (!asset || asset.sizeBytes > 8 * 1024 * 1024) throw new Error('client_asset_unavailable');
    const { record, reader } = await this.options.artifacts.openReader(
      context.actor.tenantId,
      assetId
    );
    try {
      if (
        record.status !== 'available' ||
        record.digest !== asset.digest ||
        record.sizeBytes !== asset.sizeBytes
      )
        throw new Error('client_asset_changed');
      const chunks: Buffer[] = [];
      let size = 0;
      for (;;) {
        const result = await reader.next();
        if (result.done) break;
        const chunk = result.value;
        size += chunk.byteLength;
        if (size > asset.sizeBytes) throw new Error('client_asset_changed');
        chunks.push(Buffer.from(chunk));
      }
      const content = Buffer.concat(chunks);
      if (size !== asset.sizeBytes || digest(content) !== asset.digest)
        throw new Error('client_asset_changed');
      return content;
    } finally {
      await reader.close();
    }
  }

  async acquire(context: StandardResourceContext) {
    if (context.component.kind !== 'client-module' || !(await this.options.approved(context)))
      throw new Error('client_code_approval_required');
    const value = definition.parse(context.component.descriptor);
    if (!context.assets.some((asset) => asset.path === value.entry))
      throw new Error('client_entry_missing');
    for (const asset of context.assets) await this.bytes(context, asset.artifactId);
    return { resourceId: context.installationId, acquisitionKey: context.acquisitionKey };
  }

  async release(_context: StandardResourceContext): Promise<void> {
    // No server process is created: the service's durable releasing state closes every asset read.
  }

  private async contexts(actor: StandardActor, installationId?: string) {
    const service = this.options.service();
    const rows = installationId
      ? [await service.inspect(actor, installationId)]
      : await service.listInstallations(actor, 'client-module');
    const contexts: StandardResourceContext[] = [];
    const replacements = new Set<string>();
    for (const { installation, revision, control } of rows) {
      if (
        !['active', 'partially_active'].includes(installation.observedState) ||
        control.phase !== 'idle'
      )
        continue;
      for (const component of revision.components.filter(
        (value) => value.kind === 'client-module'
      )) {
        const acquisition = control.acquisitions.find(
          (value) => value.componentId === component.id && !value.released && value.resourceId
        );
        if (!acquisition || component.descriptor.moduleId !== revision.packageKey) continue;
        try {
          const context = await service.authorizeComponent(
            actor,
            installation.id,
            component.id,
            installation.controlVersion,
            revision.digest
          );
          if (await this.options.approved(context)) {
            contexts.push(context);
            if (!installationId && this.options.ownsAlias?.(revision, control))
              replacements.add(context.installationId);
          }
        } catch (error) {
          // A stale or broken installation can be omitted from discovery only.
          if (
            installationId ||
            !(error instanceof StandardPluginError) ||
            ![
              'cas_conflict',
              'conflict',
              'not_found',
              'asset_unavailable',
              'invalid_package'
            ].includes(error.code)
          )
            throw error;
        }
      }
    }
    return { contexts, replacements };
  }

  private project(context: StandardResourceContext): PluginClientModule {
    const value = definition.parse(context.component.descriptor);
    const generation = `${context.packageId}:${context.controlVersion}`;
    return pluginClientModuleSchema.parse({
      ...value,
      installationId: context.installationId,
      generation,
      assets: context.assets.map((asset) => ({
        path: asset.path,
        url: `/api/v1/plugins/client-assets/${context.installationId}/${encodeURIComponent(generation)}/${asset.artifactId}`,
        integrity: `sha256-${Buffer.from(asset.digest.slice(7), 'hex').toString('base64')}`,
        kind: /\.[cm]?js$/.test(asset.path) ? 'script' : 'resource'
      }))
    });
  }

  async snapshot(actor: StandardActor) {
    const { contexts, replacements } = await this.contexts(actor);
    return { modules: contexts.map((context) => this.project(context)), replacements };
  }

  register(
    app: FastifyInstance,
    resolveActor: (request: FastifyRequest) => Promise<StandardActor | null> | StandardActor | null
  ) {
    app.get<{ Params: { installation: string; generation: string; asset: string } }>(
      '/api/v1/plugins/client-assets/:installation/:generation/:asset',
      async (request, reply) => {
        reply
          .header('cache-control', 'private, no-store')
          .header('x-content-type-options', 'nosniff');
        const actor = await resolveActor(request);
        if (!actor) return reply.code(401).send({ error: { code: 'authentication_required' } });
        try {
          const { contexts } = await this.contexts(actor, request.params.installation);
          const context = contexts.find(
            (entry) =>
              this.project(entry).generation === request.params.generation &&
              entry.assets.some((asset) => asset.artifactId === request.params.asset)
          );
          if (!context)
            return reply.code(404).send({ error: { code: 'client_asset_unavailable' } });
          const asset = context.assets.find((entry) => entry.artifactId === request.params.asset)!;
          const content = await this.bytes(context, asset.artifactId);
          // A disable or trust withdrawal during IO must also close this response.
          const { contexts: current } = await this.contexts(actor, request.params.installation);
          if (!current.some((entry) => entry.acquisitionKey === context.acquisitionKey))
            return reply.code(404).send({ error: { code: 'client_asset_unavailable' } });
          const type = /\.[cm]?js$/.test(asset.path)
            ? 'text/javascript; charset=utf-8'
            : asset.path.endsWith('.css')
              ? 'text/css; charset=utf-8'
              : asset.path.endsWith('.svg')
                ? 'image/svg+xml'
                : asset.path.endsWith('.png')
                  ? 'image/png'
                  : asset.path.endsWith('.woff2')
                    ? 'font/woff2'
                    : 'application/octet-stream';
          return reply
            .type(type)
            .header('content-security-policy', "default-src 'none'; sandbox")
            .send(content);
        } catch {
          return reply.code(404).send({ error: { code: 'client_asset_unavailable' } });
        }
      }
    );
  }
}
