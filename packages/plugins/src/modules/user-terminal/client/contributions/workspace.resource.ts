import { TerminalSquare } from 'lucide-react';
import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceResourceContribution } from '@keeco/shared/pluginUI/workspaceResource';
import { TerminalLauncher } from '../TerminalLauncher';
import { terminalResourcePolicy } from '../terminalApi';

export default {
  value: {
    ...terminalResourcePolicy,
    Icon: TerminalSquare,
    Launcher: TerminalLauncher,
    load: () => import('../TerminalPanel')
  }
} satisfies Contribution<WorkspaceResourceContribution>;
