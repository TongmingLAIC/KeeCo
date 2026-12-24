import {
  forwardRef,
  type ComponentPropsWithoutRef,
  type HTMLAttributes,
  type KeyboardEvent
} from 'react';
import { Link, type LinkProps } from 'react-router-dom';
import { Button, IconButton, type ButtonProps, type IconButtonProps } from '../basic';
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

export const SidebarNavigation = forwardRef<
  HTMLElement,
  ComponentPropsWithoutRef<'nav'> & { compact?: boolean }
>(function SidebarNavigation({ className, compact, ...props }, ref) {
  return (
    <nav
      {...props}
      ref={ref}
      className={[className, compact && 'keeco-sidebar-navigation--compact']
        .filter(Boolean)
        .join(' ')}
    />
  );
});

export function SidebarDirectory({
  className,
  density,
  ...props
}: HTMLAttributes<HTMLDivElement> & { density?: 'touch' | 'compact' | undefined }) {
  return (
    <div
      {...props}
      className={['keeco-sidebar-directory', className].filter(Boolean).join(' ')}
      data-density={density}
    />
  );
}

/** Compact navigation keeps neutral labels distinct from primary form actions. */
export const SidebarLink = forwardRef<
  HTMLAnchorElement,
  LinkProps & {
    kind?: 'entry' | 'mobile' | 'shortcut' | 'create' | 'menu' | 'icon' | 'rail';
    appearance?: 'management';
    nested?: boolean;
    recent?: boolean;
  }
>(function SidebarLink({ kind = 'entry', appearance, nested, recent, className, ...props }, ref) {
  return (
    <Link
      {...props}
      ref={ref}
      className={[
        'keeco-sidebar-link',
        `keeco-sidebar-link--${kind}`,
        appearance && `keeco-sidebar-link--${appearance}`,
        nested && 'keeco-sidebar-link--nested',
        recent && 'keeco-sidebar-link--recent',
        className
      ]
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

export function SidebarSectionButton({
  className,
  inline = false,
  ...props
}: ButtonProps & { inline?: boolean }) {
  return (
    <Button
      {...props}
      inline={inline}
      type="text"
      className={['keeco-sidebar-section', className].filter(Boolean).join(' ')}
    />
  );
}

export function SidebarQuickAction({
  label,
  iconOnly,
  className,
  ...props
}: Pick<IconButtonProps, 'className' | 'icon' | 'label' | 'onClick' | 'disabled' | 'htmlType'> & {
  iconOnly?: boolean;
}) {
  const classes = ['keeco-sidebar-quick-action', className].filter(Boolean).join(' ');
  return iconOnly ? (
    <IconButton
      {...props}
      className={classes}
      label={label}
      shape="circle"
      color="primary"
      variant="filled"
    />
  ) : (
    <Button {...props} className={classes} shape="round" color="primary" variant="filled">
      {label}
    </Button>
  );
}

export function SidebarItemButton({
  className,
  kind,
  nested,
  appearance,
  ...props
}: ButtonProps & {
  kind: 'disclosure' | 'pagination';
  nested?: boolean;
  appearance?: 'management';
}) {
  return (
    <Button
      type="text"
      {...props}
      className={[
        'keeco-sidebar-item-button',
        `keeco-sidebar-item-button--${kind}`,
        appearance && `keeco-button-sidebar-${appearance}`,
        nested && 'keeco-sidebar-item-button--nested',
        className
      ]
        .filter(Boolean)
        .join(' ')}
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
