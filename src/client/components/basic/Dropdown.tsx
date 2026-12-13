import { Dropdown as AntDropdown, Menu, type DropdownProps } from 'antd';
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

/** A menu anchored to its trigger; below the mobile breakpoint it opens as a bottom sheet. */
function ResponsiveDropdown(props: DropdownProps) {
  const mobile = useMobileForm();
  return mobile ? <SheetDropdown {...props} /> : <AntDropdown {...props} />;
}

export const Dropdown = Object.assign(ResponsiveDropdown, { Button: AntDropdown.Button });
