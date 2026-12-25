import { useCallback, useEffect, useRef, useState } from 'react';
import type { SystemRecordAccess, SystemRecordDomain } from '@keeco/contracts';
import { Button, ContentState, FormActions, Modal, StatusNotice } from '@keeco/components/basic';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { SurfaceProps } from '@keeco/shared/pluginUI/index';
import { systemRecordsPlugins } from '../identity';

const statuses: Record<SystemRecordAccess, string> = {
  granted: '系统已允许 KeeCo 使用{{name}}。',
  'not-determined': '系统还没有允许 KeeCo 使用{{name}}。点击“允许访问”后，请在系统弹窗里确认。',
  denied:
    '系统拒绝了 KeeCo 使用{{name}}。请在“系统设置 → 隐私与安全性 → {{name}}”里打开 KeeCo 的开关。',
  restricted: '这台电脑的管理设置不允许应用使用{{name}}。',
  unavailable: '这台电脑不提供直接读写{{name}}的方式。KeeCo 会把填好的内容交给系统应用，由你保存。'
};
const names: Record<SystemRecordDomain, string> = {
  calendar: '日历',
  reminders: '提醒事项',
  contacts: '通讯录'
};

export default function SystemAccess({ pluginPackage }: SurfaceProps) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const plugin = Object.values(systemRecordsPlugins).find(
    ({ packageKey }) => packageKey === pluginPackage
  );
  return plugin ? (
    <>
      <Button aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {copy('系统权限')}
      </Button>
      {open && <AccessDialog domain={plugin.domain} close={() => setOpen(false)} />}
    </>
  ) : null;
}

function AccessDialog({ domain, close }: { domain: SystemRecordDomain; close(): void }) {
  const [access, setAccess] = useState<SystemRecordAccess>();
  const [pending, setPending] = useState<'check' | 'ask'>();
  const [failed, setFailed] = useState(false);
  const current = useRef<{ controller: AbortController; ask: boolean } | undefined>(undefined);
  const name = copy(names[domain]);

  const run = useCallback(
    async (ask: boolean) => {
      current.current?.controller.abort();
      const controller = new AbortController();
      const { signal } = controller;
      current.current = { controller, ask };
      setPending(ask ? 'ask' : 'check');
      setFailed(false);
      const path = `/api/v1/system-records/${domain}/access`;
      const options = { signal, inheritTenantScope: false };
      try {
        const reply = await (ask
          ? apiCommand<{ access: SystemRecordAccess }>(path, undefined, options)
          : apiGet<{ access: SystemRecordAccess }>(path, options));
        if (!signal.aborted) setAccess(reply.access);
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        if (!signal.aborted) {
          current.current = undefined;
          setPending(undefined);
        }
      }
    },
    [domain]
  );

  useEffect(() => {
    // The person may return from the system settings. The system's own prompt also takes the focus.
    const check = () => {
      if (!current.current?.ask) void run(false);
    };
    check();
    window.addEventListener('focus', check);
    return () => {
      current.current?.controller.abort();
      window.removeEventListener('focus', check);
    };
  }, [run]);

  return (
    <Modal title={copy('系统权限')} open overlaySize="form" footer={null} onCancel={close}>
      {failed && (
        <StatusNotice tone="error">{copy('无法读取系统权限，请检查插件后重试。')}</StatusNotice>
      )}
      {!failed && !access && (
        <ContentState layout="section" busy title={copy('正在读取系统权限…')} />
      )}
      {!failed && access && (
        <StatusNotice role="status">{copy(statuses[access], { name })}</StatusNotice>
      )}
      <FormActions>
        <Button disabled={!!pending} onClick={() => void run(false)}>
          {copy('重新检查')}
        </Button>
        {access === 'not-determined' && (
          <Button
            type="primary"
            disabled={!!pending}
            loading={pending === 'ask'}
            onClick={() => void run(true)}
          >
            {copy('允许访问')}
          </Button>
        )}
      </FormActions>
    </Modal>
  );
}
