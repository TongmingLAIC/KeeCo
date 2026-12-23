import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { Badge, Tooltip } from '@keeco/components/basic';
import { SidebarLink } from '@keeco/components/advanced/SidebarNavigation';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import { capabilitiesRoute } from '../session/preloadSessionRoute';
import { workspaceRailTooltipProps } from './workspaceRailTooltip';

import type { LinkProps } from 'react-router-dom';

/** Categories live inside the capability workspace, never in a hover flyout. */
export function WorkspaceCapabilityMenu({
  active,
  updateCount = 0,
  to = marketPluginsPath,
  state,
  onOpen
}: {
  active: boolean;
  updateCount?: number;
  to?: LinkProps['to'];
  state?: LinkProps['state'];
  onOpen?: () => void;
}) {
  useInterfaceLanguage();
  const label = interfaceCopy('能力');
  const updatesLabel = updateCount
    ? interfaceCopy('{{count}} 个插件可更新', { count: updateCount })
    : undefined;
  return (
    <Tooltip
      {...workspaceRailTooltipProps}
      title={updatesLabel ? `${label} · ${updatesLabel}` : label}
    >
      <SidebarLink
        kind="rail"
        to={to}
        state={state}
        onPointerEnter={capabilitiesRoute.loader}
        onFocus={capabilitiesRoute.loader}
        onClick={(event) => {
          if (!active && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey)
            onOpen?.();
        }}
        aria-label={label}
        aria-current={active ? 'page' : undefined}
      >
        <Badge count={updateCount} size="small" title={false}>
          <NavigationIcon name="capabilities" active={active} />
        </Badge>
      </SidebarLink>
    </Tooltip>
  );
}
