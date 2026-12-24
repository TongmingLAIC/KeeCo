import { requirePersonalAnalysis } from './personal-analysis.js';
import type { BoundTool } from '@keeco/agent-runtime';
import { StandardPluginError, type StandardActor } from '@keeco/plugin-platform';
import type { DataApplicationPermission as DataChatTool } from '@keeco/plugins/composition/libraries/analysis/application';
import { type DataPluginPort } from '@keeco/plugins/composition/libraries/analysis/binding';
import { LocalPluginAuthority } from './local-plugin-authority.js';

export class LocalDataPluginAuthority extends LocalPluginAuthority implements DataPluginPort {
  constructor(options: Omit<ConstructorParameters<typeof LocalPluginAuthority>[0], 'packageKey'>) {
    super({ ...options, packageKey: requirePersonalAnalysis().packageKey });
  }
  async resolveInvocation(actor: StandardActor, tool: BoundTool) {
    if (!tool.plugin) return null;
    const revision = (await this.options.service().inspect(actor, tool.plugin.installationId))
      .revision;
    if (revision.packageKey !== requirePersonalAnalysis().packageKey) return null;
    const current = await this.resolve(actor, tool.plugin.installationId);
    const operation = requirePersonalAnalysis().capabilities.find(
      (item) => item.id === tool.capability && item.version === tool.capabilityVersion
    );
    if (
      !current ||
      !operation ||
      tool.plugin.packageDigest !== current.packageDigest ||
      tool.plugin.installationControlVersion !== current.controlVersion ||
      tool.plugin.packageKey !== current.packageKey ||
      tool.plugin.packageVersion !== `content:${current.packageDigest}` ||
      tool.operations.length !== 0
    )
      throw new StandardPluginError('conflict', 'Data execution binding changed');
    return { plugin: current, operation: operation.id as DataChatTool };
  }
}
