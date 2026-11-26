import { Button, Dropdown, type MenuProps } from '@keeco/components/basic';
import { ChevronDown, type LucideIcon } from 'lucide-react';
import { officeSheetMenuLayout } from './officeSheetMenus';

export function OfficeSheetMenuButton({
  label,
  icon: Icon,
  items
}: {
  label: string;
  icon?: LucideIcon;
  items: MenuProps['items'];
}) {
  return (
    <Dropdown
      trigger={['click']}
      destroyOnHidden
      menu={{ ...officeSheetMenuLayout, triggerSubMenuAction: 'click', items }}
    >
      <Button
        type="text"
        size="small"
        className={Icon ? undefined : 'office-sheet-split-arrow'}
        aria-label={label}
        title={label}
      >
        {Icon ? <Icon size={14} aria-hidden /> : null}
        <ChevronDown size={12} aria-hidden />
      </Button>
    </Dropdown>
  );
}
