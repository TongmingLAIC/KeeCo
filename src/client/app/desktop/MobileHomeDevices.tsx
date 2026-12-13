import { LoadFailure, LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { StateIcon, StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useId, useRef, useState } from 'react';
import { PickerPopover, PickerPopoverDialog } from '@keeco/components/basic/PickerPopover';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { Button, Drawer, ListItemButton } from '@keeco/components/basic';
import { SystemScanDialog } from '@keeco/plugins/connections/client/SystemScanDialog';
import {
  Check,
  ChevronDown,
  Monitor,
  MonitorSmartphone,
  Plus,
  ScanLine,
  Smartphone
} from 'lucide-react';
import {
  peerDeviceStatus,
  peerSessionStatus
} from '@keeco/plugins/connections/client/peerSessionPresentation';
import { Link } from 'react-router-dom';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useRemoteSessionGroups } from '../session/useRemoteSessionGroups';

export function MobileHomeDevices({
  selected = '',
  variant = 'home',
  localLabel,
  onSelect
}: {
  selected?: string;
  localLabel?: string | undefined;
  variant?: 'home' | 'header' | 'sidebar';
  onSelect?: (deviceId: string) => void;
}) {
  useInterfaceLanguage();
  const query = useRemoteSessionGroups();
  const compact = useMobileForm();
  const dialogId = useId();
  const triggerRef = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const activeOption = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [scanning, setScanning] = useState(false);
  if (!query.enabled && variant !== 'header') return null;
  const device = query.data?.groups.find((item) => item.deviceId === selected);
  const localName = localLabel?.trim() || interfaceCopy('本机');
  const LocalIcon = compact ? Smartphone : Monitor;
  const closePicker = () => {
    setOpen(false);
    if (!compact) triggerRef.current?.focus();
  };
  const choose = (id: string) => {
    onSelect?.(id);
    closePicker();
  };
  const trigger = (
    <Button
      type="text"
      ref={triggerRef}
      htmlType="button"
      className={variant === 'sidebar' ? 'session-device-trigger' : 'mobile-device-trigger'}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls={open && !compact ? dialogId : undefined}
      onClick={compact ? () => setOpen(true) : undefined}
    >
      {query.isError ? (
        <StateIcon tone="warning" />
      ) : variant === 'sidebar' ? (
        selected ? (
          <MonitorSmartphone size={18} aria-hidden />
        ) : (
          <LocalIcon size={18} aria-hidden />
        )
      ) : null}
      <span>{selected ? (device?.label ?? interfaceCopy('所选设备')) : localName}</span>
      {selected && device?.state !== 'available' && (
        <small>
          {interfaceCopy(
            query.isError
              ? '状态未更新'
              : device
                ? peerDeviceStatus(device)
                : query.isLoading
                  ? '正在读取'
                  : '未找到'
          )}
        </small>
      )}
      <ChevronDown size={14} aria-hidden />
    </Button>
  );
  const loading = query.isLoading && (
    <StatusNotice as="span" tone="loading" role="status">
      {interfaceCopy('读取设备…')}
    </StatusNotice>
  );
  const error = query.isError && (
    <LoadFailure
      title={interfaceCopy(selected && !open ? '设备会话读取失败' : '设备列表读取失败')}
      onRetry={query.refetchDirectory}
      isFetching={query.isDirectoryFetching}
    />
  );
  const options = (
    <LoadFailureScope summary={interfaceCopy('设备列表读取失败')}>
      {loading}
      {open && error}
      <nav className="mobile-device-picker" aria-label={interfaceCopy('设备')}>
        <ListItemButton
          variant={compact ? 'card' : 'navigation'}
          ref={!device ? activeOption : undefined}
          aria-pressed={!selected}
          onClick={() => choose('')}
        >
          <LocalIcon size={22} aria-hidden />
          <span>{localName}</span>
          {!selected && <Check size={18} aria-hidden />}
        </ListItemButton>
        {query.data?.groups.map((item) => (
          <ListItemButton
            variant={compact ? 'card' : 'navigation'}
            key={item.deviceId}
            ref={selected === item.deviceId ? activeOption : undefined}
            aria-pressed={selected === item.deviceId}
            onClick={() => choose(item.deviceId)}
          >
            <MonitorSmartphone size={22} aria-hidden />
            <span>
              {item.label}
              <small>{interfaceCopy(query.isError ? '状态未更新' : peerDeviceStatus(item))}</small>
              {item.state === 'available' && !item.sessions.length && (
                <small>{interfaceCopy(peerSessionStatus(item)!)}</small>
              )}
            </span>
            {selected === item.deviceId && <Check size={18} aria-hidden />}
          </ListItemButton>
        ))}
        {variant === 'header' && (
          <ListItemButton
            variant="card"
            onClick={() => {
              setOpen(false);
              setScanning(true);
            }}
          >
            <ScanLine size={22} aria-hidden />
            <span>{interfaceCopy('扫一扫')}</span>
          </ListItemButton>
        )}
        <Link to="/profile/devices?connect=1" onClick={() => setOpen(false)}>
          <Plus size={22} aria-hidden />
          {interfaceCopy('连接设备')}
        </Link>
      </nav>
    </LoadFailureScope>
  );
  const Wrapper = variant === 'header' ? 'span' : 'div';
  return (
    <Wrapper
      className={
        variant === 'sidebar'
          ? 'session-device-picker'
          : variant === 'header'
            ? 'mobile-home-device-heading'
            : 'mobile-home-devices'
      }
    >
      {compact ? (
        <>
          {trigger}
          <Drawer
            placement="bottom"
            fitContent
            title={interfaceCopy('设备')}
            open={open}
            onClose={closePicker}
          >
            {options}
          </Drawer>
        </>
      ) : (
        <PickerPopover
          trigger="click"
          placement={variant === 'sidebar' ? 'topLeft' : 'bottomLeft'}
          open={open}
          onOpenChange={setOpen}
          afterOpenChange={(visible) => {
            if (visible && document.activeElement === triggerRef.current)
              activeOption.current?.focus();
          }}
          destroyOnHidden
          content={
            <PickerPopoverDialog
              id={dialogId}
              className="session-device-popover"
              aria-label={interfaceCopy('设备')}
              onDismiss={closePicker}
            >
              {options}
            </PickerPopoverDialog>
          }
        >
          {trigger}
        </PickerPopover>
      )}
      {scanning && (
        <SystemScanDialog
          open
          startCamera
          onClose={() => {
            setScanning(false);
            requestAnimationFrame(() => triggerRef.current?.focus());
          }}
        />
      )}
      {variant !== 'header' && loading}
      {variant !== 'header' && !open && (!selected || variant === 'sidebar') && error}
    </Wrapper>
  );
}
