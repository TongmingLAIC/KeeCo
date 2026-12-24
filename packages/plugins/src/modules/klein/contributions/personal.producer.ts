import { z } from 'zod';
import type { PersonalProducer } from '../../../composition/slots/personal.producer.js';
import { pluginFilesSchema } from '../../../composition/plugin-upload.js';
import { createKleinPlugin } from '../index.js';
import { KleinPluginHost, type KleinToolchain } from '../host/generated-plugins.js';
import { kleinTools } from '../host/tools.js';
import { kleinProjection } from '../projection.js';

declare module '../../../composition/slots/personal.producer.js' {
  interface PersonalProducerOptions {
    readonly kleinToolchain?: KleinToolchain;
  }
}

export default {
  order: 20,
  value: {
    name: 'klein',
    guides: ['skills/web-app-workflow/SKILL.md'],
    requiresProjectDirectory: true,
    projection: kleinProjection,
    createPlugin: createKleinPlugin,
    create({ directory, installGenerated, option }) {
      const toolchain = option('kleinToolchain');
      const host = new KleinPluginHost({
        directory,
        installGenerated,
        ...(toolchain ? { toolchain } : {})
      });
      return {
        host,
        tools: kleinTools,
        projectSource: true,
        validate: (value) => host.validate(value),
        async install(value, { input, owner, source, withOrigin }) {
          if (!source) throw new Error('app_host_package_authoring_unavailable');
          const command = z
            .strictObject({
              package: z.strictObject({ files: pluginFilesSchema }),
              compiledPluginId: z.uuidv7(),
              projectId: z.string(),
              resourceId: z.string().optional(),
              expectedArtifactDigest: z.string()
            })
            .parse(value);
          if (command.compiledPluginId !== input.arguments.compiledPluginId)
            throw Error('klein_receipt_changed');
          if (command.resourceId !== input.arguments.resourceId)
            throw new Error('app_engine_resource_changed');
          await source({ projectId: command.projectId });
          const install = (origin: string | null, check: () => Promise<void>) =>
            host.installGenerated({
              ...command,
              producerId: input.installationId,
              origin,
              actor: { tenantId: owner.tenantId, subjectKind: 'user', subjectId: owner.userId },
              assertCurrent: async () => {
                await check();
                await source({ projectId: command.projectId });
              }
            });
          return !command.resourceId && input.arguments.bindCurrentWebsite !== true
            ? install(null, input.assertCurrent)
            : withOrigin(install);
        }
      };
    }
  } satisfies PersonalProducer
};
