import type { ReactNode } from 'react';
import { Drawer } from '../basic/Overlays';
import { useSwipeDownToClose } from './useSwipeDownToClose';
import './BottomSheet.css';

export type BottomSheetProps = {
  open: boolean;
  onClose: () => void;
  /** Names the dialog; shown as its heading unless `titleHidden`. */
  title: string;
  titleHidden?: boolean;
  children: ReactNode;
  footer?: ReactNode;
  footerLayout?: 'paired';
  className?: string | undefined;
  destroyOnHidden?: boolean;
};

/** The mobile form of menus, filters, "more" lists and short forms. */
export function BottomSheet({
  open,
  onClose,
  title,
  titleHidden = false,
  children,
  footer,
  footerLayout,
  className,
  destroyOnHidden = true
}: BottomSheetProps) {
  const swipe = useSwipeDownToClose(onClose, '.ant-drawer-content-wrapper', '.ant-drawer-body');
  return (
    <Drawer
      open={open}
      onClose={onClose}
      placement="bottom"
      fitContent
      title={titleHidden ? undefined : title}
      aria-label={titleHidden ? title : undefined}
      closable={!titleHidden}
      footer={footer}
      classNames={{
        footer:
          footerLayout === 'paired' ? 'keeco-sheet-paired-footer' : 'keeco-bottom-sheet-footer'
      }}
      destroyOnHidden={destroyOnHidden}
      rootClassName={['keeco-bottom-sheet', className].filter(Boolean).join(' ')}
      drawerRender={(node) => (
        <div className="keeco-bottom-sheet-surface" {...swipe}>
          <span className="keeco-bottom-sheet-grabber" aria-hidden />
          {node}
        </div>
      )}
    >
      {children}
    </Drawer>
  );
}
