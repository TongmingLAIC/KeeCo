import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { HomeShortcut } from '@keeco/shared/pluginUI/homeShortcut';
import icon from '../../icon.svg';
import { linkeeMemConnection } from '../../public';
import { useLinkeeMemWorkspaceStatus } from '../marketRoute';
import { pluginMemoryScopeHref } from '../sections';

export default {
  order: 3,
  value: {
    packageKey: linkeeMemConnection.serverName,
    icon,
    recommended: true,
    acceptsMentions: false,
    workspace: {
      entry: 'workspace',
      scopeHref: () => pluginMemoryScopeHref(),
      useStatus: useLinkeeMemWorkspaceStatus
    }
  } satisfies HomeShortcut
} satisfies Contribution<HomeShortcut>;
