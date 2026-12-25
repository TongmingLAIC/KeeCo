import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FolderPlus, Plus, ScanLine, Search } from 'lucide-react';
import { Button, Dropdown, IconButton } from '@keeco/components/basic';
import { SystemScanDialog } from '@keeco/shared/pluginUI/workspaceConnections';
import { useNativeOverlayBackClaim } from '@keeco/shared/hooks/useNativeBackIntent';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import editIcon from '@keeco/shared/assets/mobile/squarePen.svg';
import { sessionProjects } from '../plugins/sessionProjects';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import { peerHomePath } from '@keeco/shared/menu/homeDevice';

export function MobileHomeActions({
  ready = true,
  deviceId,
  presentation = 'menu'
}: {
  ready?: boolean;
  deviceId?: string | undefined;
  presentation?: 'menu' | 'scan' | 'launch';
}) {
  useInterfaceLanguage();
  const layout = useSharedSessionLayout();
  const catalog = layout?.recentHistory?.home?.catalog;
  const navigate = useNavigate();
  const trigger = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const [menu, setMenu] = useState<'keyboard' | 'pointer'>();
  const open = !!menu;
  const [dialog, setDialog] = useState<'scan' | 'project'>();
  const projects = sessionProjects;
  const projectDisabled =
    !sessionProjects || !!deviceId || !catalog?.available || catalog.loading || !!catalog.error;
  const sessionDisabled = !ready || (!deviceId && !layout?.requestNewSession);
  const close = () => {
    setMenu(undefined);
    setDialog(undefined);
    requestAnimationFrame(() => trigger.current?.focus());
  };
  useNativeOverlayBackClaim(open, close);

  function search() {
    if (deviceId) {
      if (layout?.beforeNavigate?.() !== false) navigate(peerHomePath(deviceId, 'search'));
      return;
    }
    if (presentation === 'menu') trigger.current?.focus();
    window.dispatchEvent(new Event('keeco:open-search'));
  }

  function newSession() {
    if (deviceId) {
      if (ready && layout?.beforeNavigate?.() !== false)
        navigate(peerHomePath(deviceId), { state: { newConversation: true } });
      return;
    }
    layout?.requestNewSession?.();
  }

  return (
    <>
      {presentation === 'scan' ? (
        <IconButton
          ref={trigger}
          htmlType="button"
          shape="circle"
          className="mobile-home-scan"
          label={interfaceCopy('扫一扫')}
          icon={<ScanLine size={22} strokeWidth={1.8} aria-hidden />}
          onClick={() => setDialog('scan')}
        />
      ) : presentation === 'launch' ? (
        <div className="mobile-home-launch">
          <Button
            type="text"
            className="mobile-home-search"
            icon={<Search size={20} strokeWidth={1.8} aria-hidden />}
            onClick={search}
          >
            {interfaceCopy('搜索 KeeCo')}
          </Button>
          <div className="mobile-home-create">
            <Button
              mobileAction="primary"
              disabled={sessionDisabled}
              icon={<Plus size={20} strokeWidth={1.8} aria-hidden />}
              onClick={newSession}
            >
              {interfaceCopy('新会话')}
            </Button>
            <Button
              ref={trigger}
              disabled={projectDisabled}
              title={deviceId ? interfaceCopy('仅在本机可用') : undefined}
              icon={<FolderPlus size={19} strokeWidth={1.8} aria-hidden />}
              onClick={() => setDialog('project')}
            >
              {interfaceCopy('新建项目')}
            </Button>
          </div>
        </div>
      ) : (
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
                disabled: projectDisabled,
                onClick: () => setDialog('project')
              },
              {
                key: 'session',
                label: interfaceCopy('新建会话'),
                icon: <img className="mobile-line-icon" width={20} src={editIcon} alt="" />,
                disabled: sessionDisabled,
                onClick: newSession
              },
              {
                key: 'search',
                label: interfaceCopy('搜索'),
                icon: <Search size={20} aria-hidden />,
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
      )}
      {dialog === 'scan' && <SystemScanDialog open onClose={close} />}
      {dialog === 'project' && projects && (
        <projects.CreateDialog
          open
          onClose={close}
          onCreated={(project) => {
            setDialog(undefined);
            if (layout?.beforeNavigate?.() !== false) navigate(projects.managementHref(project.id));
          }}
        />
      )}
    </>
  );
}
