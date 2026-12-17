import { LoadFailure, LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { StateIcon, StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useId, useRef, useState, type ReactNode } from 'react';
import {
  PickerPopover,
  PickerPopoverDialog,
  PickerTrigger
} from '@keeco/components/basic/PickerPopover';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { Button, ListItemButton } from '@keeco/components/basic';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import check from '@keeco/shared/assets/mobile/check.svg';
import next from '@keeco/shared/assets/mobile/chevronRight.svg';
import down from '@keeco/shared/assets/mobile/chevronDown.svg';
import './MobileHomeDevices.css';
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
import { useRemoteSessionGroups, type RemoteSessionGroup } from '../session/useRemoteSessionGroups';

function deviceDescription(item: RemoteSessionGroup, compact: boolean, error: boolean) {
  if (error || item.refreshFailed) return interfaceCopy('状态未更新');
  const status = interfaceCopy(peerDeviceStatus(item));
  if (item.state !== 'available') return status;
  const message = peerSessionStatus(item);
  if (message) return [status, interfaceCopy(message)].join(' · ');
  if (!compact || item.nextCursor) return status;
  return [status, interfaceCopy('已共享 {{count}} 个会话', { count: item.sessions.length })].join(
    ' · '
  );
}

export function MobileHomeDevices({
  selected = '',
  variant = 'home',
  localLabel,
  renderTrigger,
  onSelect
}: {
  selected?: string;
  localLabel?: string | undefined;
  variant?: 'home' | 'header' | 'sidebar' | 'footer';
  renderTrigger?: (label: string) => ReactNode;
  onSelect?: (deviceId: string) => void;
}) {
  useInterfaceLanguage();
  const compact = useMobileForm();
  const dialogId = useId();
  const triggerRef = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const activeOption = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const query = useRemoteSessionGroups(0, selected, !open);
  const [scanning, setScanning] = useState(false);
  const workspace = variant === 'header' || variant === 'footer' || Boolean(renderTrigger);
  if (!query.available && !workspace) return null;
  const device = query.data?.groups.find((item) => item.deviceId === selected);
  const localName = localLabel?.trim() || interfaceCopy('本机');
  const LocalIcon = compact ? Smartphone : Monitor;
  const iconSize = compact ? 22 : 18;
  const closePicker = () => {
    setOpen(false);
    if (!compact) triggerRef.current?.focus();
  };
  const choose = (id: string) => {
    onSelect?.(id);
    closePicker();
  };
  const label = selected ? (device?.label ?? interfaceCopy('所选设备')) : localName;
  const unverified = query.isError || device?.refreshFailed;
  const state = unverified
    ? interfaceCopy('状态未更新')
    : device
      ? interfaceCopy(peerDeviceStatus(device))
      : query.isLoading
        ? interfaceCopy('正在读取')
        : selected
          ? interfaceCopy('未找到')
          : !query.data
            ? interfaceCopy('切换设备')
            : interfaceCopy('{{count}} 台可连接', {
                count:
                  query.data?.groups.filter(
                    (group) => group.state === 'available' && !group.refreshFailed
                  ).length ?? 0
              });
  const trigger = renderTrigger ? (
    <PickerTrigger
      ref={triggerRef}
      emphasis="row"
      className="mobile-device-card-trigger"
      aria-expanded={open}
      onClick={() => setOpen(true)}
    >
      {renderTrigger(label)}
    </PickerTrigger>
  ) : variant === 'footer' ? (
    <PickerTrigger
      ref={triggerRef}
      emphasis="identity"
      inline
      className="mobile-device-footer-trigger"
      aria-expanded={open}
      onClick={() => setOpen(true)}
    >
      {selected ? (
        <Monitor size={21} aria-hidden />
      ) : (
        <span className="mobile-device-local" aria-hidden />
      )}
      <span>
        {label}
        <small>{state}</small>
      </span>
    </PickerTrigger>
  ) : (
    <PickerTrigger
      emphasis={variant === 'header' ? 'pill' : variant === 'home' ? 'label' : 'default'}
      ref={triggerRef}
      htmlType="button"
      className={variant === 'sidebar' ? 'session-device-trigger' : 'mobile-device-trigger'}
      title={selected ? `${label} · ${state}` : undefined}
      aria-label={selected && variant === 'header' ? `${label} · ${state}` : undefined}
      aria-expanded={open}
      aria-controls={open && !compact ? dialogId : undefined}
      onClick={compact ? () => setOpen(true) : undefined}
    >
      {unverified ? (
        <StateIcon tone="warning" />
      ) : variant === 'header' && (!selected || device?.state === 'available') ? (
        <span className="mobile-device-online" aria-hidden />
      ) : variant === 'sidebar' ? (
        selected ? (
          <MonitorSmartphone size={18} aria-hidden />
        ) : (
          <LocalIcon size={18} aria-hidden />
        )
      ) : null}
      <span>
        {variant === 'header' && !selected && hostCapability('mobileRuntime')
          ? interfaceCopy('本机')
          : label}
      </span>
      {selected && variant !== 'header' && device?.state !== 'available' && <small>{state}</small>}
      {variant === 'header' ? (
        <img src={down} alt="" className="mobile-line-icon" />
      ) : (
        <ChevronDown size={14} aria-hidden />
      )}
    </PickerTrigger>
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
  const selection = (current: boolean) =>
    compact ? (
      current ? (
        <span className="mobile-device-current" aria-hidden>
          {interfaceCopy('当前')}
          <img src={check} alt="" />
        </span>
      ) : (
        <img src={next} alt="" />
      )
    ) : (
      current && <Check size={16} aria-hidden />
    );
  const actions = (
    <>
      <Link to="/profile/devices?connect=1" onClick={closePicker}>
        <Plus size={iconSize} aria-hidden />
        {interfaceCopy('连接设备')}
      </Link>
      {(compact || workspace) && (
        <Button
          type={compact ? 'primary' : 'link'}
          mobileAction={compact ? 'primary' : undefined}
          size="large"
          icon={<ScanLine size={iconSize} aria-hidden />}
          onClick={() => {
            setOpen(false);
            setScanning(true);
          }}
        >
          {interfaceCopy('扫一扫')}
        </Button>
      )}
    </>
  );
  const options = (
    <LoadFailureScope summary={interfaceCopy('设备列表读取失败')}>
      {loading}
      {open && error}
      <nav className="mobile-device-picker keeco-picker-options" aria-label={interfaceCopy('设备')}>
        <ListItemButton
          variant={compact ? 'mobile' : 'navigation'}
          ref={!device ? activeOption : undefined}
          aria-pressed={!selected}
          onClick={() => choose('')}
        >
          {compact ? (
            <SpectrumIcon name="mobile" size={37.231} fitArtwork />
          ) : (
            <LocalIcon size={iconSize} aria-hidden />
          )}
          <span>
            {localName}
            {compact && (
              <small aria-hidden>{interfaceCopy(localLabel?.trim() ? '本机' : '当前设备')}</small>
            )}
          </span>
          {selection(!selected)}
        </ListItemButton>
        {query.data?.groups.map((item) => (
          <ListItemButton
            variant={compact ? 'mobile' : 'navigation'}
            key={item.deviceId}
            ref={selected === item.deviceId ? activeOption : undefined}
            aria-pressed={selected === item.deviceId}
            onClick={() => choose(item.deviceId)}
          >
            {compact ? (
              <span className="mobile-device-computer">
                <SpectrumIcon name="desktop" size={30.462} fitArtwork />
              </span>
            ) : (
              <MonitorSmartphone size={iconSize} aria-hidden />
            )}
            <span className="mobile-device-name">
              {item.label}
              <small>{deviceDescription(item, compact, query.isError)}</small>
            </span>
            {selection(selected === item.deviceId)}
          </ListItemButton>
        ))}
        {!compact && actions}
      </nav>
    </LoadFailureScope>
  );
  const Wrapper = variant === 'header' ? 'span' : 'div';
  return (
    <Wrapper
      data-remote-selected={selected ? true : undefined}
      className={
        renderTrigger
          ? 'mobile-device-card'
          : variant === 'sidebar'
            ? 'session-device-picker'
            : variant === 'header'
              ? 'mobile-home-device-heading'
              : variant === 'footer'
                ? 'mobile-device-footer'
                : 'mobile-home-devices'
      }
    >
      {compact ? (
        <>
          {trigger}
          <BottomSheet
            className="mobile-device-sheet keeco-sheet-actions"
            title={interfaceCopy(workspace ? '切换设备' : '设备')}
            open={open}
            onClose={closePicker}
            footerLayout="paired"
            footer={actions}
          >
            {options}
          </BottomSheet>
        </>
      ) : (
        <PickerPopover
          trigger="click"
          placement={variant === 'sidebar' ? 'topLeft' : 'bottomLeft'}
          align={{ offset: [0, variant === 'sidebar' ? -12 : 4] }}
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
      {!workspace && loading}
      {!workspace && !open && (!selected || variant === 'sidebar') && error}
    </Wrapper>
  );
}
