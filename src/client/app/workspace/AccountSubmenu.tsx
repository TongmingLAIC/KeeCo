import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { Popover } from '@keeco/components/basic';
import {
  SidebarMenuButton,
  moveSidebarMenuFocus,
  sidebarMenuItems
} from '@keeco/components/advanced/SidebarNavigation';
import { useMobileForm } from '../../shared/hooks/useMobileForm';

export function AccountSubmenu({
  label,
  icon,
  detail,
  open,
  onOpenChange,
  onActivate,
  children
}: {
  label: string;
  icon: ReactNode;
  detail?: string;
  open: boolean;
  onActivate?: () => void;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const compact = useMobileForm();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const enterWithKeyboard = useRef(false);
  function focusPanel(node: HTMLElement) {
    (sidebarMenuItems(node)[0] ?? node).focus();
    enterWithKeyboard.current = false;
  }
  function back(event: KeyboardEvent<HTMLElement>) {
    event.preventDefault();
    event.stopPropagation();
    trigger.current?.focus();
    onOpenChange(false);
  }
  const button = (
    <SidebarMenuButton
      ref={trigger}
      role="menuitem"
      aria-haspopup="menu"
      aria-expanded={open}
      aria-controls={open ? id : undefined}
      onClick={onActivate ?? (() => onOpenChange(compact ? !open : true))}
      onKeyDown={(event) => {
        if (['ArrowRight', 'Enter', ' '].includes(event.key)) {
          event.preventDefault();
          event.stopPropagation();
          if (onActivate && event.key !== 'ArrowRight') {
            onActivate();
            return;
          }
          enterWithKeyboard.current = true;
          onOpenChange(true);
          if (open && panel.current) focusPanel(panel.current);
        } else if (open && (event.key === 'Escape' || event.key === 'ArrowLeft')) {
          back(event);
        }
      }}
    >
      {icon}
      <span>{label}</span>
      {detail && <small aria-hidden>{detail}</small>}
      <ChevronRight className="workspace-submenu-chevron" size={16} aria-hidden />
    </SidebarMenuButton>
  );
  const content = (
    <div
      id={id}
      ref={(node) => {
        panel.current = node;
        if (node && enterWithKeyboard.current) focusPanel(node);
      }}
      className="workspace-account-submenu"
      role="menu"
      aria-label={label}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === 'Escape' || event.key === 'ArrowLeft') back(event);
        else moveSidebarMenuFocus(event);
      }}
    >
      {open && children}
    </div>
  );
  return (
    <div
      className="workspace-submenu-branch"
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
          onOpenChange(false);
      }}
    >
      {compact ? (
        <>
          {button}
          {open && content}
        </>
      ) : (
        <Popover
          open={open}
          onOpenChange={onOpenChange}
          trigger="hover"
          placement="rightTop"
          align={{ offset: [6, 0], overflow: { adjustX: true, adjustY: true, shiftY: true } }}
          mouseLeaveDelay={0.18}
          arrow={false}
          fresh
          destroyOnHidden
          getPopupContainer={(node) => node.parentElement!}
          content={content}
        >
          {button}
        </Popover>
      )}
    </div>
  );
}
