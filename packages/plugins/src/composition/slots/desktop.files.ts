import type { RunRecord } from '@keeco/agent-runtime';
import type { DesktopFileDelivery, PluginDeclaration } from '@keeco/contracts';
import type { BuiltinToolContribution } from '../../modules/types.js';

export interface DesktopToolDisplay {
  provider: { zh: string; en: string };
  operation: string;
}

export interface DesktopFiles {
  profile(declaration: Extract<PluginDeclaration, { specVersion: '1.1' }>): {
    owned: readonly DesktopFileDelivery['action'][];
    tools: ReadonlyMap<string, DesktopToolDisplay>;
    search?: DesktopToolDisplay | undefined;
  };
  action(id: string): DesktopFileDelivery['action'] | 'inspect' | undefined;
  workspaceSession(run: RunRecord): boolean;
  tools(
    invoke: (
      id: string,
      ...args: Parameters<BuiltinToolContribution['run']>
    ) => ReturnType<BuiltinToolContribution['run']>
  ): BuiltinToolContribution[];
}
