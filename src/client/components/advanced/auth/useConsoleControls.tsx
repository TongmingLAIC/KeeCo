import { useContext, useEffect, useRef, useState } from 'react';
import { Button, ConfirmActionButton, StatusNotice } from '@keeco/components/basic';
import { apiRequest } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import { withRequestDeadline } from '@keeco/shared/api/requestDeadline';
import type { ConsoleInstallation } from '@keeco/shared/auth/useManagementScopes';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ScopedCatalogContext } from '@keeco/shared/pluginUI/scopedCatalog';

const session = '/api/v1/auth/management-session';
type Operation = 'install' | 'upgrade' | 'uninstall';
type Result = { item: ConsoleInstallation; operation: Operation; digest: string; error?: string };

function changeError(error: unknown, name: string) {
  if (error instanceof ApiError) {
    if (error.status === 409)
      return copy('「{{v0}}」的安装状态或可用版本已变化，请核对后重试。', { v0: name });
    if (error.status === 401 || error.status === 403)
      return copy('无法验证「{{v0}}」的管理权限，请刷新授权后重试。', { v0: name });
  }
  return copy('无法确认「{{v0}}」的操作结果，请核对安装状态后重试。', { v0: name });
}

function impact(operation: Operation, item: ConsoleInstallation) {
  if (operation === 'uninstall')
    return copy(
      item.tenantId
        ? '卸载后，所有成员都将无法打开此空间的控制台。空间数据会保留。'
        : '卸载后，此 Web 部署的所有管理员都将无法打开平台管理。平台数据会保留。'
    );
  if (operation === 'upgrade')
    return copy(
      item.tenantId
        ? '仅升级此空间。当前管理会话将失效，请先保存未提交的更改。'
        : '所有平台管理员都将使用新版本。当前管理会话将失效，请先保存未提交的更改。'
    );
  if (!item.tenantId) return copy('安装到当前 Web 站点。只有获得平台管理权限的账号可以打开。');
  return copy(
    item.kind === 'personal'
      ? '仅安装到你的个人空间，不影响团队和企业。'
      : '仅安装到此空间。成员仍按现有权限使用控制台，其他空间不受影响。'
  );
}

export function useConsoleControls(packageKey: string) {
  useInterfaceLanguage();
  const catalog = useContext(ScopedCatalogContext);
  const offer = catalog?.web
    ? catalog.offers.find((item) => item.packageKey === packageKey)
    : undefined;
  const [pending, setPending] = useState<string>();
  const [result, setResult] = useState<Result>();
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function change(item: ConsoleInstallation, operation: Operation) {
    const { tenantId, revision, name } = item;
    const installed = operation !== 'uninstall';
    if (
      request.current ||
      !offer ||
      (installed && !offer.digest) ||
      (offer.installationScope === 'deployment') !== (tenantId === '')
    )
      return;
    const controller = new AbortController();
    request.current = controller;
    setPending(tenantId);
    setResult(undefined);
    const outcome = { item, operation, digest: offer.digest };
    try {
      await withRequestDeadline(controller.signal, 30_000, async (signal) => {
        const options = { method: 'POST' as const, inheritTenantScope: false, signal };
        const { active } = await apiRequest<{ active: { tenantId: string } }>(session, {
          ...options,
          body: { tenantId, purpose: 'console-installation' }
        });
        signal.throwIfAborted();
        if (active?.tenantId !== tenantId) throw new Error('management_scope_mismatch');
        await apiRequest(`${session}/${offer.key}`, {
          ...options,
          body: {
            tenantId,
            installed,
            expectedRevision: revision,
            ...(installed && { digest: offer.digest })
          }
        });
      });
      setResult(outcome);
    } catch (error) {
      setResult({ ...outcome, error: changeError(error, name) });
    } finally {
      request.current = null;
      setPending(undefined);
      catalog?.grants.reload();
    }
  }

  function feedback() {
    if (!result || !catalog) return null;
    const { item, operation, error, digest } = result;
    const current = catalog.grants.consoleInstallations.find(
      (row) => row.tenantId === item.tenantId
    );
    if (error)
      return (
        <StatusNotice
          tone="error"
          actions={
            <Button
              onClick={() => {
                setResult(undefined);
                catalog.grants.reload();
              }}
            >
              {copy('刷新状态')}
            </Button>
          }
        >
          {error}
        </StatusNotice>
      );
    if (current?.revision === item.revision)
      return (
        <StatusNotice tone="loading" role="status">
          {copy('正在核对安装状态')}
        </StatusNotice>
      );
    if (
      !current ||
      current.revision !== item.revision + 1 ||
      current.unavailable ||
      current.installed !== (operation !== 'uninstall') ||
      (current.installed && current.digest && current.digest !== digest)
    )
      return null;
    const label =
      operation === 'uninstall'
        ? '已从「{{v0}}」卸载，业务数据已保留。'
        : operation === 'upgrade'
          ? '「{{v0}}」已升级到 {{v1}}，请重新打开控制台。'
          : '「{{v0}}」已安装完成，可直接打开。';
    return (
      <StatusNotice tone="success" role="status">
        {copy(label, { v0: item.name, v1: current.version ?? offer?.version })}
      </StatusNotice>
    );
  }
  return {
    offer,
    feedback: feedback(),
    control(item?: ConsoleInstallation) {
      if (!item || !offer) return null;
      const operation = item.installed ? 'upgrade' : 'install';
      const upgrading = operation === 'upgrade';
      const target = item.tenantId ? item.name : window.location.host;
      return (
        <>
          {offer.digest && (!item.installed || item.upgradeAvailable) && (
            <ConfirmActionButton
              key={JSON.stringify([offer.digest, item.revision])}
              danger={false}
              type={upgrading && !item.unavailable ? 'default' : 'primary'}
              disabled={pending !== undefined}
              confirmTitle={copy(
                upgrading ? '升级「{{v0}}」的控制台插件？' : '为「{{v0}}」安装控制台插件？',
                { v0: target }
              )}
              confirmContent={
                <>
                  <p>
                    {copy('版本')} {upgrading && item.version ? item.version + ' → ' : ''}
                    {offer.version}
                  </p>
                  <p>{impact(operation, item)}</p>
                </>
              }
              confirmLabel={copy(upgrading ? '确认升级' : '确认安装')}
              onConfirm={() => change(item, operation)}
            >
              {upgrading ? copy('升级到 {{v0}}', { v0: offer.version }) : copy('安装')}
            </ConfirmActionButton>
          )}
          {item.installed && (
            <ConfirmActionButton
              key={'uninstall-' + item.revision}
              type="text"
              disabled={pending !== undefined}
              confirmTitle={copy('卸载「{{v0}}」的控制台插件？', { v0: target })}
              confirmContent={impact('uninstall', item)}
              confirmLabel={copy('卸载')}
              onConfirm={() => change(item, 'uninstall')}
            >
              {copy('卸载')}
            </ConfirmActionButton>
          )}
        </>
      );
    }
  };
}
