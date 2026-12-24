import { parseBrowserUrl } from '@keeco/shared/browserAddress';
import { useState } from 'react';
import {
  Copy,
  ExternalLink,
  Maximize,
  PanelsTopLeft,
  PlugZap,
  RotateCw,
  Square,
  ZoomIn
} from 'lucide-react';
import { Button } from '@keeco/components/basic/Controls';
import { TextInput } from '@keeco/components/basic/TextFields';
import { Menu, Modal, type MenuProps } from '@keeco/components/basic';
import { copyTextToClipboard } from '@keeco/components/basic/copyText';
import { readHostBridge } from '@keeco/shared/host/hostBridge';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { BrowserPageAction, BrowserPageTab } from '@keeco/contracts/interaction';

type PageControls = { disabled: boolean; onAction: (action: BrowserPageAction) => void };

export function browserPageMenuItems({
  address,
  originalSize,
  canChangeSize,
  canReload,
  busy,
  onToggleSize,
  onReload,
  onReconnect,
  onStop,
  onNotice
}: {
  address: string;
  originalSize: boolean;
  canChangeSize: boolean;
  canReload: boolean;
  busy: boolean;
  onToggleSize: () => void;
  onReload: () => void;
  onReconnect: () => void;
  onStop: () => void;
  onNotice: (notice: string) => void;
}): NonNullable<MenuProps['items']> {
  const url = parseBrowserUrl(address);
  const webLink = url?.protocol === 'http:' || url?.protocol === 'https:';
  const desktop = !!readHostBridge();
  return [
    {
      key: 'copy',
      icon: <Copy size={15} />,
      label: interfaceCopy('复制网页地址'),
      disabled: !webLink,
      onClick: async () => {
        const copied = await copyTextToClipboard(address);
        onNotice(interfaceCopy(copied ? '已复制网页地址' : '复制失败，请选择文字复制'));
      }
    },
    {
      key: 'external',
      icon: <ExternalLink size={15} />,
      label: desktop ? interfaceCopy('在系统浏览器中打开') : interfaceCopy('在新标签页中打开'),
      disabled: !webLink || (desktop && url?.origin === window.location.origin),
      onClick: () => window.open(address, '_blank', 'noopener,noreferrer')
    },
    { type: 'divider' },
    {
      key: 'size',
      icon: originalSize ? <Maximize size={15} /> : <ZoomIn size={15} />,
      label: interfaceCopy(originalSize ? '适应窗口' : '按原始大小查看'),
      disabled: !canChangeSize,
      onClick: onToggleSize
    },
    {
      key: 'reload',
      icon: <RotateCw size={15} />,
      label: interfaceCopy('刷新网页'),
      disabled: !canReload,
      onClick: onReload
    },
    {
      key: 'reconnect',
      icon: <PlugZap size={15} />,
      label: interfaceCopy('重新连接画面'),
      disabled: busy,
      onClick: onReconnect
    },
    { type: 'divider' },
    {
      key: 'stop',
      icon: <Square size={15} />,
      label: interfaceCopy('停止浏览器'),
      danger: true,
      onClick: onStop
    }
  ];
}

export function BrowserPageSwitcher({
  tabs,
  disabled,
  onAction
}: PageControls & { tabs: BrowserPageTab[] }) {
  const [open, setOpen] = useState(false);
  if (tabs.length < 2) return null;
  const title = interfaceCopy('切换网页');
  return (
    <>
      <Button
        size="small"
        variant="text"
        aria-label={title}
        title={title}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        icon={<PanelsTopLeft size={15} />}
      >
        {tabs.length}
      </Button>
      {open && (
        <Modal
          open
          title={title}
          overlaySize="picker"
          onCancel={() => setOpen(false)}
          footer={
            <Button type="primary" onClick={() => setOpen(false)}>
              {interfaceCopy('完成')}
            </Button>
          }
        >
          <Menu
            className="keeco-choice-menu browser-page-choices"
            aria-label={title}
            selectable={false}
            items={tabs.map((tab) => ({
              key: tab.targetRef,
              'aria-label': tab.title || tab.url,
              disabled: disabled || !tab.target || tab.active,
              label: (
                <span className="browser-page-choice">
                  <span className="browser-page-menu-title" title={tab.url}>
                    {tab.title || tab.url}
                  </span>
                  {tab.active && <small>{interfaceCopy('当前网页')}</small>}
                </span>
              ),
              onClick: () => {
                if (!tab.target || tab.active || disabled) return;
                setOpen(false);
                onAction({ kind: 'switch_page', target: tab.target });
              }
            }))}
          />
        </Modal>
      )}
    </>
  );
}

export function BrowserNativeDialog({
  tab,
  disabled,
  onAction
}: PageControls & { tab: BrowserPageTab }) {
  const dialog = tab.dialog!;
  const [value, setValue] = useState(dialog.defaultValue);
  const title = interfaceCopy(
    dialog.type === 'beforeunload'
      ? '是否离开此网页？'
      : dialog.type === 'alert'
        ? '网页提示'
        : '网页请求确认'
  );
  const respond = (decision: 'accept' | 'dismiss') => {
    if (!disabled)
      onAction({
        kind: 'respond_dialog',
        target: dialog.target,
        decision,
        ...(decision === 'accept' && dialog.type === 'prompt' ? { promptText: value } : {})
      });
  };
  if (dialog.type === 'beforeunload' && !disabled) {
    return (
      <Modal
        open
        getContainer={false}
        transitionName=""
        maskTransitionName=""
        title={title}
        overlaySize="compact"
        confirmationTone="warning"
        okText={interfaceCopy('离开网页')}
        cancelText={interfaceCopy('留在此页')}
        okButtonProps={{ danger: true }}
        onOk={() => respond('accept')}
        onCancel={() => respond('dismiss')}
      >
        <p className="browser-unload-message">
          {dialog.message || interfaceCopy('离开后，尚未保存的网页内容可能丢失。')}
        </p>
      </Modal>
    );
  }
  return (
    <form
      className="browser-native-dialog"
      data-kind={dialog.type}
      role="alertdialog"
      aria-label={title}
      onKeyDown={(event) => {
        if (
          event.key === 'Escape' &&
          !disabled &&
          !event.altKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey
        ) {
          event.preventDefault();
          respond(dialog.type === 'alert' ? 'accept' : 'dismiss');
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        respond('accept');
      }}
    >
      <div className="browser-dialog-copy">
        <strong>{title}</strong>
        <p>
          {dialog.message ||
            (dialog.type === 'beforeunload' &&
              interfaceCopy('离开后，尚未保存的网页内容可能丢失。'))}
        </p>
        {dialog.type === 'prompt' && (
          <TextInput
            aria-label={interfaceCopy('回复网页')}
            value={value}
            disabled={disabled}
            maxLength={20000}
            onChange={(event) => setValue(event.target.value)}
          />
        )}
      </div>
      <div className="browser-dialog-actions">
        {dialog.type !== 'alert' && (
          <Button size="small" disabled={disabled} onClick={() => respond('dismiss')}>
            {interfaceCopy(dialog.type === 'beforeunload' ? '留在此页' : '取消')}
          </Button>
        )}
        <Button
          size="small"
          htmlType="submit"
          type="primary"
          danger={dialog.type === 'beforeunload'}
          disabled={disabled}
        >
          {interfaceCopy(dialog.type === 'beforeunload' ? '离开网页' : '确定')}
        </Button>
      </div>
    </form>
  );
}
