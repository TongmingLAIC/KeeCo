import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { Badge, Tooltip } from '@keeco/components/basic';
import { SidebarLink, SidebarRailButton } from '@keeco/components/advanced/SidebarNavigation';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import { useCommunityMarketPrefetch } from '../plugins/catalog/communityContributions';
import { workspaceRailTooltipProps } from './workspaceRailTooltip';
import { useWorkspaceMainTabs } from './WorkspaceMainTabs';

import type { LinkProps } from 'react-router-dom';

/**
 * The unified workspace opens the session window's market main tab, bringing
 * the session surface forward first when another application is active;
 * standalone hosts keep the direct catalog link. Categories live inside the
 * capability workspace, never in a hover flyout.
 */
export function WorkspaceCapabilityMenu({
  active,
  expanded = false,
  updateCount = 0,
  to = marketPluginsPath,
  state,
  onOpenSession
}: {
  active: boolean;
  /** The expanded sidebar itemizes the entry: icon plus label row. */
  expanded?: boolean;
  updateCount?: number;
  to?: LinkProps['to'];
  state?: LinkProps['state'];
  /** Brings the session window forward; the host supplies its activation authority. */
  onOpenSession?: () => void;
}) {
  useInterfaceLanguage();
  const mainTabs = useWorkspaceMainTabs();
  const prefetchMarket = useCommunityMarketPrefetch();
  // Hover/focus warms the community catalog before the click, so the first
  // paint of the market tab does not wait on the hub chain.
  const warm = { onPointerEnter: prefetchMarket, onFocus: prefetchMarket };
  const label = interfaceCopy('能力市场');
  const updatesLabel = updateCount
    ? interfaceCopy('{{count}} 个插件可更新', { count: updateCount })
    : undefined;
  const icon = (
    <Badge count={updateCount} size="small" title={false}>
      <NavigationIcon name="capabilities" active={active} />
    </Badge>
  );
  if (mainTabs) {
    // The expanded sidebar itemizes every entry as an icon-left + label row;
    // the rail keeps the stacked icon button.
    const button = expanded ? (
      <button
        type="button"
        className="workspace-sidebar-entry workspace-sidebar-entry-button"
        aria-current={active ? 'page' : undefined}
        {...warm}
        onClick={() => {
          mainTabs.openMarket();
          onOpenSession?.();
        }}
      >
        {icon}
        <span>{label}</span>
      </button>
    ) : (
      <SidebarRailButton
        aria-label={label}
        aria-current={active ? 'page' : undefined}
        {...warm}
        onClick={() => {
          mainTabs.openMarket();
          onOpenSession?.();
        }}
      >
        {icon}
      </SidebarRailButton>
    );
    return expanded ? (
      button
    ) : (
      <Tooltip
        {...workspaceRailTooltipProps}
        title={updatesLabel ? `${label} · ${updatesLabel}` : label}
      >
        {button}
      </Tooltip>
    );
  }
  return (
    <Tooltip
      {...workspaceRailTooltipProps}
      title={updatesLabel ? `${label} · ${updatesLabel}` : label}
    >
      <SidebarLink
        kind="rail"
        to={to}
        state={state}
        aria-label={label}
        aria-current={active ? 'page' : undefined}
        {...warm}
      >
        {icon}
      </SidebarLink>
    </Tooltip>
  );
}
