import { useRef, useState } from 'react';
import { Plus, ScanLine } from 'lucide-react';
import { Dropdown, IconButton } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { SystemScanDialog } from '@keeco/plugins/connections/client/SystemScanDialog';

export function MobileHomeActions() {
  const [menuOpen, setMenuOpen] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Dropdown
        trigger={['click']}
        autoFocus
        placement="bottomRight"
        open={menuOpen}
        onOpenChange={setMenuOpen}
        menu={{
          items: [
            {
              key: 'scan',
              label: interfaceCopy('扫一扫'),
              icon: <ScanLine size={20} aria-hidden />
            }
          ],
          onKeyDown: (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            event.stopPropagation();
            setMenuOpen(false);
            setScanOpen(true);
          },
          onClick: () => {
            setMenuOpen(false);
            setScanOpen(true);
          }
        }}
      >
        <IconButton
          shape="circle"
          icon={<Plus size={24} aria-hidden />}
          ref={trigger}
          htmlType="button"
          label={interfaceCopy('添加')}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
        />
      </Dropdown>
      {scanOpen && (
        <SystemScanDialog
          open
          startCamera
          onClose={() => {
            setScanOpen(false);
            window.requestAnimationFrame(() => trigger.current?.focus());
          }}
        />
      )}
    </>
  );
}
