import {
  cloneElement,
  forwardRef,
  isValidElement,
  type ComponentRef,
  type ReactNode,
  type Ref
} from 'react';
import { Dropdown as AntDropdown, Menu, type DropdownProps } from 'antd';
import { CloseButton } from './Controls';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useMobileForm } from '../mobile/useMobileForm';
import { SheetPopup } from './SheetPopup';
import './Dropdown.css';

function SheetDropdown({
  children,
  menu,
  popupRender,
  open,
  onOpenChange,
  disabled,
  trigger = ['hover'],
  destroyOnHidden,
  rootClassName,
  classNames
}: DropdownProps) {
  const popupClass = typeof classNames === 'object' ? classNames.root : undefined;
  return (
    <SheetPopup
      haspopup={menu ? 'menu' : 'dialog'}
      open={open}
      onOpenChange={onOpenChange && ((next, source) => onOpenChange(next, { source }))}
      disabled={disabled}
      trigger={trigger}
      className={['keeco-dropdown-sheet', rootClassName, popupClass].filter(Boolean).join(' ')}
      destroyOnHidden={destroyOnHidden}
      content={(close) => {
        const node = menu && (
          <Menu
            {...menu}
            mode="inline"
            selectable={menu.selectable ?? false}
            onClick={(info) => {
              menu.onClick?.(info);
              if (!(menu.selectable && menu.multiple)) close();
            }}
          />
        );
        return popupRender ? popupRender(node) : node;
      }}
    >
      {children}
    </SheetPopup>
  );
}

type ActionHeader = { title: string; context: string; onClose: () => void };
type MenuHandle = ComponentRef<typeof Menu>;

// Ant forwards keyboard focus to the popup root. Keep the menu as that focus target.
const ActionMenu = forwardRef<
  MenuHandle,
  {
    header: ActionHeader;
    menu: ReactNode;
    render?: DropdownProps['popupRender'];
  }
>(function ActionMenu({ header, menu, render }, ref) {
  const content = isValidElement<{ ref: Ref<MenuHandle> }>(menu)
    ? cloneElement(menu, { ref })
    : menu;
  return (
    <div className="keeco-action-menu">
      <header>
        <strong>{header.title}</strong>
        <CloseButton label={interfaceCopy('关闭')} onClick={header.onClose} />
      </header>
      <p title={header.context}>{header.context}</p>
      {render ? render(content) : content}
    </div>
  );
});

/** A menu anchored to its trigger; below the mobile breakpoint it opens as a bottom sheet. */
function ResponsiveDropdown({
  actionHeader,
  mobilePresentation,
  ...props
}: DropdownProps & {
  actionHeader?: ActionHeader;
  mobilePresentation?: 'sheet' | 'anchored';
}) {
  const mobile = useMobileForm();
  if (mobile && mobilePresentation !== 'anchored') return <SheetDropdown {...props} />;
  if (!actionHeader) return <AntDropdown {...props} />;
  return (
    <AntDropdown
      {...props}
      popupRender={(menu) => (
        <ActionMenu header={actionHeader} menu={menu} render={props.popupRender} />
      )}
    />
  );
}

export const Dropdown = Object.assign(ResponsiveDropdown, { Button: AntDropdown.Button });
