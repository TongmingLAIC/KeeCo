import { useEffect, useId, useRef, useState, type MouseEvent } from 'react';
import { useLocation } from 'react-router-dom';
import { PickerPopover, Tooltip } from '@keeco/components/basic';
import {
  SidebarLink,
  SidebarRailButton,
  moveSidebarMenuFocus,
  sidebarMenuItems
} from '@keeco/components/advanced/SidebarNavigation';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useWorkspacePluginEntries } from '../plugins/useWorkspacePluginEntries';
import { workspaceRailTooltipProps } from './workspaceRailTooltip';
import './WorkspacePluginSlot.css';

function PluginIcon({ src }: { src?: string }) {
  return (
    <CapabilityCatalogMark
      category="plugins"
      src={src}
      size={24}
      className="workspace-plugin-icon"
    />
  );
}

export function WorkspacePluginSlot({ beforeNavigate }: { beforeNavigate?: () => boolean }) {
  useInterfaceLanguage();
  const entries = useWorkspacePluginEntries();
  const location = useLocation();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [focusAt, setFocusAt] = useState<0 | -1>();
  const open = focusAt !== undefined;
  useEffect(() => setFocusAt(undefined), [location, entries.length]);
  useEffect(() => {
    if (focusAt === undefined) return;
    const timer = window.setTimeout(() => {
      if (menu.current) sidebarMenuItems(menu.current).at(focusAt)?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [focusAt]);

  function navigate(event: MouseEvent<HTMLAnchorElement>) {
    if (
      event.button === 0 &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey &&
      beforeNavigate?.() === false
    ) {
      event.preventDefault();
      return;
    }
    setFocusAt(undefined);
  }

  if (!entries.length) return null;
  if (entries.length === 1) {
    const [entry] = entries;
    return (
      <Tooltip {...workspaceRailTooltipProps} title={entry.label}>
        <SidebarLink kind="rail" to={entry.href} aria-label={entry.label} onClick={navigate}>
          <PluginIcon src={entry.icon} />
        </SidebarLink>
      </Tooltip>
    );
  }
  const label = interfaceCopy('插件快捷入口');
  return (
    <PickerPopover
      open={open}
      onOpenChange={(next) => setFocusAt(next ? 0 : undefined)}
      trigger="click"
      placement="rightBottom"
      align={{ offset: [10, -1] }}
      destroyOnHidden
      fresh
      content={
        <div
          id={id}
          ref={menu}
          role="menu"
          aria-label={label}
          className="keeco-sidebar-popup-menu keeco-sidebar-popup-menu--highlight workspace-plugin-menu"
          onKeyDown={(event) => {
            if (event.key === 'Escape' || event.key === 'Tab') {
              if (event.key === 'Escape') event.preventDefault();
              event.stopPropagation();
              setFocusAt(undefined);
              trigger.current?.focus();
            } else if (event.key === 'Home' || event.key === 'End') {
              event.preventDefault();
              sidebarMenuItems(event.currentTarget)
                .at(event.key === 'Home' ? 0 : -1)
                ?.focus();
            } else if (event.key === ' ' && event.target instanceof HTMLAnchorElement) {
              event.preventDefault();
              event.target.click();
            } else moveSidebarMenuFocus(event);
          }}
        >
          {entries.map((entry) => (
            <SidebarLink
              key={entry.key}
              kind="menu"
              role="menuitem"
              tabIndex={-1}
              to={entry.href}
              onClick={navigate}
            >
              <PluginIcon src={entry.icon} />
              <span className="workspace-plugin-label">{entry.label}</span>
            </SidebarLink>
          ))}
        </div>
      }
    >
      <Tooltip {...workspaceRailTooltipProps} title={open ? undefined : label}>
        <SidebarRailButton
          ref={trigger}
          aria-label={label}
          aria-haspopup="menu"
          aria-controls={open ? id : undefined}
          aria-expanded={open}
          onKeyDown={(event) => {
            if (['ArrowRight', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
              event.preventDefault();
              setFocusAt(event.key === 'ArrowUp' ? -1 : 0);
            }
          }}
        >
          <NavigationIcon name="plugins" active={open} />
        </SidebarRailButton>
      </Tooltip>
    </PickerPopover>
  );
}
