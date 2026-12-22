import { pluginDialogSlots } from '@keeco/components/advanced/market/PluginWorkspaceDialog';
import { useState, type ReactNode } from 'react';
import { Button, Input, ListItemButton, Modal, StatusNotice } from '@keeco/components/basic';
import { InvitationInputActions } from '../../connections/client/InvitationInputActions';
import { CONNECTION_CODE_LIMIT } from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import building from './assets/Building.svg';
import next from './assets/Next.svg';
import clipboard from './assets/Clipboard.svg';
import closeIcon from './assets/Close.svg';
import info from './assets/Info.svg';

type Option = { key: string; icon: ReactNode; label: string; onClick(): void };

export function StarmapAddDialog({
  close,
  preview,
  error,
  options
}: {
  close(): void;
  preview(value: string): void;
  error: string;
  options: (Option | null)[];
}) {
  const [code, setCode] = useState('');
  const [failure, setFailure] = useState('');
  const enterprise = options.find((item) => item?.key === 'enterprise');
  const update = (value: string) => {
    setCode(value);
    setFailure('');
  };
  return (
    <Modal
      classNames={pluginDialogSlots}
      open
      title={copy('添加连接')}
      rootClassName="starmap-add-dialog"
      closeIcon={<img src={closeIcon} alt="" />}
      onCancel={close}
      footer={
        <>
          <Button onClick={close}>{copy('取消')}</Button>
          <Button type="primary" disabled={!code.trim()} onClick={() => preview(code.trim())}>
            {copy('预览邀请')}
          </Button>
        </>
      }
    >
      <div className="starmap-add">
        <p>{copy('选择要连接的对象，或使用另一台设备发来的邀请。')}</p>
        <div className="starmap-add-options">
          {enterprise && (
            <ListItemButton variant="row" onClick={enterprise.onClick}>
              <span>
                <img alt="" src={building} />
              </span>
              <span>
                <strong>{enterprise.label}</strong>
                {copy('登录并核对企业成员身份')}
              </span>
              <img alt="" src={next} />
            </ListItemButton>
          )}
          {options.map(
            (item) =>
              item &&
              item !== enterprise && (
                <Button type="text" key={item.key} icon={item.icon} onClick={item.onClick}>
                  {item.label}
                </Button>
              )
          )}
        </div>
        <div className="starmap-add-code">
          <label htmlFor="starmap-invite">{copy('使用连接码')}</label>
          <Input
            id="starmap-invite"
            type="password"
            autoComplete="off"
            placeholder={copy('粘贴二维码内容或邀请链接')}
            value={code}
            maxLength={CONNECTION_CODE_LIMIT}
            onChange={(e) => update(e.target.value)}
            onPressEnter={() => {
              if (code.trim()) preview(code.trim());
            }}
            suffix={
              <InvitationInputActions
                compactClipboardIcon={<img alt="" src={clipboard} />}
                onError={setFailure}
                onCode={update}
                disabled={false}
                allowOtherCodes
              />
            }
          />
        </div>
        {(failure || error) && <StatusNotice tone="error">{failure || copy(error)}</StatusNotice>}
        <div className="starmap-add-info">
          <img alt="" src={info} />
          {copy('也可以在另一台设备上扫描邀请二维码。')}
        </div>
      </div>
    </Modal>
  );
}
