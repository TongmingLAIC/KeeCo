import type { Context } from '@keeco/cordis';
import { StandardPluginError } from '@keeco/plugin-platform';
import templateProviders, {
  type TemplateProvider
} from '@keeco/plugins/composition/bindings/template.provider';
import { optionalProvider } from '@keeco/plugins/composition/libraries/provider';
import type { FastifyRequest } from 'fastify';
import { requestPrincipal } from './host.js';
import { OFFICE_HTTP_INSTALLATION } from './office-invoker.js';
import { PluginToolFailure, type PluginToolInvoker } from './plugin-tools.js';

export const templateProvider = optionalProvider<TemplateProvider>(
  templateProviders,
  'template.provider'
);
interface TemplateAccess {
  assertCurrent(): Promise<void>;
  withCommit?(invoke: () => Promise<unknown>): Promise<unknown>;
}

function unavailable() {
  return new PluginToolFailure(
    503,
    'plugin_tool_unavailable',
    undefined,
    '模板库插件已停用或暂不可用。'
  );
}

export function withTemplateLibrary(
  context: Context,
  office: PluginToolInvoker,
  authorize: (request: FastifyRequest) => Promise<TemplateAccess | null>,
  fallback = office
): (request: FastifyRequest) => PluginToolInvoker {
  return (request) => ({
    async invokePluginTool(invocation) {
      const { installationId, toolName, input } = invocation;
      // An older client can still submit a personal upload to the Office tool URL.
      const legacyUpload =
        installationId === OFFICE_HTTP_INSTALLATION &&
        toolName === 'savetemplate' &&
        Object.hasOwn(input, 'attachmentId');
      if (installationId !== templateProvider?.templateLibraryInstallation && !legacyUpload)
        return fallback.invokePluginTool(invocation);
      if (!templateProvider) throw unavailable();
      if (!templateProvider.isTemplateLibraryOperation(toolName))
        throw new PluginToolFailure(404, 'plugin_tool_not_found');
      if (!requestPrincipal(request) || invocation.principal?.kind === 'agent-run')
        throw new PluginToolFailure(403, 'permission_denied');
      const library = templateProvider.activeTemplateLibrary(context);
      if (!library) throw unavailable();
      try {
        const access = await authorize(request);
        if (!access) throw new PluginToolFailure(403, 'permission_denied');
        const assertTemplateAccess = async () => {
          await access.assertCurrent();
          if (!library.available) throw unavailable();
        };
        const invoke = async () => {
          await assertTemplateAccess();
          const result = library.invoke(toolName, input, (operation, args) =>
            office.invokePluginTool({
              ...invocation,
              installationId: OFFICE_HTTP_INSTALLATION,
              toolName: operation,
              input: args,
              assertTemplateAccess
            })
          );
          if (!result) throw new PluginToolFailure(400, 'invalid_request');
          const value = await result;
          await assertTemplateAccess();
          return value;
        };
        return await (access.withCommit ? access.withCommit(invoke) : invoke());
      } catch (error) {
        if (error instanceof StandardPluginError)
          throw new PluginToolFailure(403, 'permission_denied', error);
        throw error;
      }
    }
  });
}
