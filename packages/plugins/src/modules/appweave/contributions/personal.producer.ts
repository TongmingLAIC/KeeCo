import { z } from 'zod';
import type { PersonalProducer } from '../../../composition/slots/personal.producer.js';
import { pluginFilesSchema } from '../../../composition/plugin-upload.js';
import { createAppWeavePlugin } from '../index.js';
import { AppWeaveHost, type AppWeaveToolchain } from '../host/generated-plugins.js';
import { appweaveTools } from '../host/tools.js';

declare module '../../../composition/slots/personal.producer.js' {
  interface PersonalProducerOptions {
    readonly appweaveToolchain?: AppWeaveToolchain;
  }
}

export default {
  order: 30,
  value: {
    name: 'appweave',
    guides: ['guides/appweave.md'],
    createPlugin: createAppWeavePlugin,
    create({ installGenerated, directory, evidenceDirectory, browser, vendorRoot, option }) {
      const toolchain = option('appweaveToolchain');
      const host = new AppWeaveHost({
        directory,
        installGenerated,
        evidenceDirectory,
        browser,
        vendorRoot,
        ...(toolchain ? { toolchain } : {})
      });
      return {
        host,
        tools: appweaveTools,
        services: (context, id, files) => host.services(context, id, files),
        async install(value, { input, owner }) {
          const command = z
            .strictObject({
              package: z.strictObject({ files: pluginFilesSchema }),
              expectedArtifactDigest: z.string()
            })
            .parse(value);
          return host.installGenerated({
            ...command,
            actor: { tenantId: owner.tenantId, subjectKind: 'user', subjectId: owner.userId },
            assertCurrent: input.assertCurrent
          });
        }
      };
    }
  } satisfies PersonalProducer
};
