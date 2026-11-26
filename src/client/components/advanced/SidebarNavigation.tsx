import { forwardRef, type HTMLAttributes, type KeyboardEvent } from 'react';
import { Link, type LinkProps } from 'react-router-dom';
import { Button, type ButtonProps } from '../basic';
import './SidebarNavigation.css';

export function sidebarMenuItems(menu: HTMLElement) {
  return [
    ...menu.querySelectorAll<HTMLElement>(
      '[role="menuitem"]:not(:disabled):not([aria-disabled="true"])'
    )
  ].filter((item) => item.closest('[role="menu"]') === menu);
}

export function moveSidebarMenuFocus(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  event.stopPropagation();
  const items = sidebarMenuItems(event.currentTarget);
  if (!items.length) return;
  const index = items.indexOf(document.activeElement as HTMLElement);
  const next = event.key === 'ArrowDown' ? index + 1 : (index < 0 ? 0 : index) - 1;
  items.at((next + items.length) % items.length)?.focus();
}

/** Compact navigation keeps neutral labels distinct from primary form actions. */
export const SidebarLink = forwardRef<
  HTMLAnchorElement,
  LinkProps & {
    kind?: 'entry' | 'project' | 'shortcut' | 'create' | 'menu' | 'icon' | 'rail';
  }
>(function SidebarLink({ kind = 'entry', className, ...props }, ref) {
  return (
    <Link
      {...props}
      ref={ref}
      className={['keeco-sidebar-link', `keeco-sidebar-link--${kind}`, className]
        .filter(Boolean)
        .join(' ')}
    />
  );
});

export const SidebarIconButton = forwardRef<
  HTMLButtonElement | HTMLAnchorElement,
  ButtonProps & { reveal?: boolean }
>(function SidebarIconButton({ reveal, className, ...props }, ref) {
  return (
    <Button
      {...props}
      ref={ref}
      type="text"
      className={['keeco-sidebar-icon', reveal && 'keeco-sidebar-reveal', className]
        .filter(Boolean)
        .join(' ')}
    />
  );
});

export const SidebarRailButton = forwardRef<HTMLButtonElement | HTMLAnchorElement, ButtonProps>(
  function SidebarRailButton({ className, ...props }, ref) {
    return (
      <Button
        {...props}
        ref={ref}
        type="text"
        className={['keeco-sidebar-rail-button', className].filter(Boolean).join(' ')}
      />
    );
  }
);

export function SidebarSectionButton({ className, ...props }: ButtonProps) {
  return (
    <Button
      {...props}
      type="text"
      className={['keeco-sidebar-section', className].filter(Boolean).join(' ')}
    />
  );
}

export const SidebarRow = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(
  function SidebarRow({ className, ...props }, ref) {
    return (
      <div
        {...props}
        ref={ref}
        className={['keeco-sidebar-row', className].filter(Boolean).join(' ')}
      />
    );
  }
);

/** Account-menu commands share the same geometry as sidebar menu links. */
export const SidebarMenuButton = forwardRef<HTMLButtonElement | HTMLAnchorElement, ButtonProps>(
  function SidebarMenuButton({ className, ...props }, ref) {
    return (
      <Button
        {...props}
        ref={ref}
        type="text"
        className={['keeco-sidebar-menu-button', className].filter(Boolean).join(' ')}
      />
    );
  }
);
