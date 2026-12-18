import { useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { FolderPlus, Plus, ScanLine, Search, X } from 'lucide-react';
import { Dropdown, IconButton } from '@keeco/components/basic';
import { SystemScanDialog } from '@keeco/plugins/connections/client/SystemScanDialog';
import { projectManagementHref } from '@keeco/plugins/projects/client/projectApi';
import { useNativeOverlayBackClaim } from '@keeco/shared/hooks/useNativeBackIntent';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import editIcon from '@keeco/shared/assets/mobile/squarePen.svg';
import { CreateProjectDialog } from '../session/ProjectControls';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import { peerDirectoryView } from './isDesktopHome';

export function MobileHomeActions({ ready = true }: { ready?: boolean }) {
  useInterfaceLanguage();
  const layout = useSharedSessionLayout();
  const catalog = layout?.recentHistory?.home?.catalog;
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const remote = !!params.get('homeDevice');
  const directory = remote && peerDirectoryView(params);
  const trigger = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const [menu, setMenu] = useState<'keyboard' | 'pointer'>();
  const open = !!menu;
  const [dialog, setDialog] = useState<'scan' | 'project'>();
  const close = () => {
    setMenu(undefined);
    setDialog(undefined);
    requestAnimationFrame(() => trigger.current?.focus());
  };
  useNativeOverlayBackClaim(open, close);

  function search() {
    if (!remote) {
      trigger.current?.focus();
      window.dispatchEvent(new Event('keeco:open-search'));
      return;
    }
    if (layout?.beforeNavigate?.() === false) return;
    const next = new URLSearchParams(params);
    next.delete('homeProject');
    if (directory) next.delete('homeView');
    else next.set('homeView', 'search');
    setParams(next, { replace: Boolean(directory) });
  }

  return (
    <>
      <Dropdown
        mobilePresentation="anchored"
        trigger={['click']}
        placement="bottomRight"
        autoFocus={menu === 'keyboard'}
        destroyOnHidden
        open={open}
        onOpenChange={(next) => {
          if (!next) setMenu(undefined);
          else setMenu(trigger.current?.matches(':focus-visible') ? 'keyboard' : 'pointer');
        }}
        classNames={{
          root: 'mobile-home-actions',
          item: 'mobile-home-action',
          itemIcon: 'mobile-home-action-icon'
        }}
        menu={{
          className: 'mobile-home-action-list',
          onKeyDown: (event) => {
            // Enter must not also activate the focused button in the newly opened dialog.
            if (event.key === 'Enter') event.preventDefault();
          },
          items: [
            {
              key: 'scan',
              label: interfaceCopy('扫一扫'),
              icon: <ScanLine size={20} strokeWidth={1.8} aria-hidden />,
              onClick: () => setDialog('scan')
            },
            {
              key: 'project',
              label: interfaceCopy('新建项目'),
              icon: <FolderPlus size={20} strokeWidth={1.8} aria-hidden />,
              disabled: remote || !catalog?.available || catalog.loading || !!catalog.error,
              onClick: () => setDialog('project')
            },
            {
              key: 'session',
              label: interfaceCopy('新建会话'),
              icon: <img className="mobile-line-icon" width={20} src={editIcon} alt="" />,
              disabled: remote || !ready || !layout?.requestNewSession,
              onClick: () => layout?.requestNewSession?.()
            },
            {
              key: 'search',
              label: interfaceCopy(directory ? '全部会话' : '搜索'),
              icon: directory ? (
                <X size={20} aria-hidden />
              ) : (
                <Search size={20} strokeWidth={1.8} aria-hidden />
              ),
              onClick: search
            }
          ]
        }}
      >
        <IconButton
          ref={trigger}
          htmlType="button"
          shape="circle"
          surface="soft"
          active={open}
          label={interfaceCopy('添加')}
          aria-haspopup="menu"
          aria-expanded={open}
          icon={<Plus size={24} aria-hidden />}
        />
      </Dropdown>
      {dialog === 'scan' && <SystemScanDialog open onClose={close} />}
      {dialog === 'project' && (
        <CreateProjectDialog
          open
          onClose={close}
          onCreated={(project) => {
            setDialog(undefined);
            if (layout?.beforeNavigate?.() !== false) navigate(projectManagementHref(project.id));
          }}
        />
      )}
    </>
  );
}
