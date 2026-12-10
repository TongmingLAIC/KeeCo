import { LoadFailure, LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { StateIcon, StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useId, useRef, useState } from 'react';
import { PickerPopover, PickerPopoverDialog } from '@keeco/components/basic/PickerPopover';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { Button, Drawer, ListItemButton } from '@keeco/components/basic';
import { Check, ChevronDown, Monitor, MonitorSmartphone, Plus, Smartphone } from 'lucide-react';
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
  onSelect
}: {
  selected?: string;
  variant?: 'home' | 'sidebar';
  onSelect?: (deviceId: string) => void;
}) {
  useInterfaceLanguage();
  const query = useRemoteSessionGroups();
  const compact = useMobileForm();
  const dialogId = useId();
  const triggerRef = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const activeOption = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  if (!query.enabled) return null;
  const device = query.data?.groups.find((item) => item.deviceId === selected);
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
      type={variant === 'sidebar' ? 'text' : undefined}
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
      ) : selected ? (
        <MonitorSmartphone size={18} aria-hidden />
      ) : (
        <LocalIcon size={18} aria-hidden />
      )}
      <span>{selected ? (device?.label ?? interfaceCopy('所选设备')) : interfaceCopy('本机')}</span>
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
      <ChevronDown size={16} aria-hidden />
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
    <>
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
          <span>{interfaceCopy('本机')}</span>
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
        <Link to="/profile/devices?connect=1" onClick={() => setOpen(false)}>
          <Plus size={22} aria-hidden />
          {interfaceCopy('连接设备')}
        </Link>
      </nav>
    </>
  );
  return (
    <div className={variant === 'sidebar' ? 'session-device-picker' : 'mobile-home-devices'}>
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
              <LoadFailureScope>{options}</LoadFailureScope>
            </PickerPopoverDialog>
          }
        >
          {trigger}
        </PickerPopover>
      )}
      {loading}
      {!open && (!selected || variant === 'sidebar') && error}
    </div>
  );
}
