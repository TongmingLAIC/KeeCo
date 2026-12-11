import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { Badge, Tooltip } from '@keeco/components/basic';
import { SidebarLink, SidebarRailButton } from '@keeco/components/advanced/SidebarNavigation';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import { workspaceRailTooltipProps } from './workspaceRailTooltip';
import { useToolPanel } from './ToolPanel';

import type { LinkProps } from 'react-router-dom';

/**
 * The unified workspace opens the dock panel's market tab in place; standalone
 * hosts keep the direct catalog link. Categories live inside the capability
 * workspace, never in a hover flyout.
 */
export function WorkspaceCapabilityMenu({
  active,
  updateCount = 0,
  to = marketPluginsPath,
  state
}: {
  active: boolean;
  updateCount?: number;
  to?: LinkProps['to'];
  state?: LinkProps['state'];
}) {
  useInterfaceLanguage();
  const panel = useToolPanel();
  const label = interfaceCopy('能力市场');
  const updatesLabel = updateCount
    ? interfaceCopy('{{count}} 个插件可更新', { count: updateCount })
    : undefined;
  const icon = (
    <Badge count={updateCount} size="small" title={false}>
      <NavigationIcon name="capabilities" active={active} />
    </Badge>
  );
  if (panel)
    return (
      <Tooltip {...workspaceRailTooltipProps} title={updatesLabel ? `${label} · ${updatesLabel}` : label}>
        <SidebarRailButton aria-label={label} onClick={() => panel.openMarket()}>
          {icon}
        </SidebarRailButton>
      </Tooltip>
    );
  return (
    <Tooltip {...workspaceRailTooltipProps} title={updatesLabel ? `${label} · ${updatesLabel}` : label}>
      <SidebarLink
        kind="rail"
        to={to}
        state={state}
        aria-label={label}
        aria-current={active ? 'page' : undefined}
      >
        {icon}
      </SidebarLink>
    </Tooltip>
  );
}
