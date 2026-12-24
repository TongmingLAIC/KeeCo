import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Info } from 'lucide-react';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { EnterpriseDetailBack, EnterpriseDetailHeader } from './EnterpriseDetailHeader';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { DetailSection, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { useContext, useLayoutEffect, useRef, useState } from 'react';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { App, Button, Disclosure, Modal, Select, Tag } from '@keeco/components/basic';
import { ApiError } from '@keeco/shared/api/errors';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import {
  pluginGovernanceApi,
  type GovernanceDetail,
  type PluginGovernanceChange,
  type TextPluginFields
} from '@keeco/shared/api/runtimePlugins';
const statusColors: Record<string, string> = {
  已加载: 'success',
  已停用: 'default',
  启用中: 'processing',
  停用中: 'processing',
  停止未确认: 'warning',
  加载失败: 'error',
  未确认加载: 'warning'
};
export function PluginStatusTag({ status }: { status: string }) {
  const tone = statusColors[status] ?? 'default';
  return (
    <Tag className="tenant-list-badge" data-tone={tone} color={tone} variant="filled">
      {status}
    </Tag>
  );
}

const caseNames = { preserve: '保持原样', lower: '转为小写', upper: '转为大写' };
const activityText: Record<string, Record<string, string>> = {
  configure: {
    applied: '配置生效',
    pending: '配置已保存',
    'restart-required': '配置已保存，等待重启',
    failed: '配置保存失败',
    rejected: '配置已拒绝'
  },
  enable: {
    applied: '启用完成',
    pending: '启用请求已接受',
    failed: '启用失败',
    rejected: '启用已拒绝'
  },
  disable: {
    applied: '停用完成',
    pending: '停用请求已接受',
    failed: '停用失败',
    rejected: '停用已拒绝'
  },
  upgrade: {
    applied: '升级完成',
    pending: '升级请求已接受',
    failed: '升级失败',
    rejected: '升级已拒绝'
  },
  recover: { applied: '恢复完成', pending: '恢复请求已接受', failed: '恢复失败' }
};
function activity(kind: string, result: string | null) {
  if (!result) return '处理中';
  return activityText[kind]?.[result] ?? '操作结果未确认';
}
function stamp(value: string, clockOnly = false) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (part: number) => String(part).padStart(2, '0');
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return clockOnly ? clock : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
}
function Values({ value, columns = 2 }: { value: TextPluginFields | null; columns?: 1 | 2 }) {
  if (!value)
    return (
      <StatusNotice as="p" tone="neutral">
        暂无可展示的配置值
      </StatusNotice>
    );
  return (
    <FieldGrid
      columns={columns}
      items={[
        { label: '字符规范化', value: value.form },
        { label: '大小写', value: caseNames[value.casing] }
      ]}
    />
  );
}
export function PluginGovernanceDetail({
  data,
  tenantId,
  refresh,
  onBack,
  stale,
  refreshing,
  deny
}: {
  data: GovernanceDetail;
  tenantId: string;
  refresh: () => Promise<unknown>;
  onBack: () => void;
  stale: boolean;
  refreshing: boolean;
  deny: () => void;
}) {
  const { message } = App.useApp();
  const { entry, configuration, history } = data;
  const tenantName = useContext(ManagementToolbarContext)?.name;
  const [view, setView] = useState<'detail' | 'edit' | 'compare'>('detail');
  const detail = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const main = detail.current?.closest('main');
    if (main) main.scrollTop = 0;
    detail.current?.focus({ preventScroll: true });
  }, [view]);
  const [draft, setDraft] = useState<{ values: TextPluginFields; revision: number }>();
  const [confirm, setConfirm] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = Boolean(configuration?.savedAt && !configuration.matchesEffective);
  const blocked = busy || stale || !entry.manageable;
  async function change(command: PluginGovernanceChange, revision: number) {
    if (blocked) return;
    setBusy(true);
    setError('');
    try {
      await pluginGovernanceApi.change(
        tenantId,
        entry.key,
        revision,
        command,
        createClientIdempotencyKey('plugin-governance')
      );
      setConfirm(undefined);
      void message.success(
        command.action === 'enable'
          ? '已提交启用请求'
          : command.action === 'disable'
            ? '已提交停用请求'
            : '配置已保存'
      );
      if (command.action === 'configure') {
        setDraft(undefined);
        setView('compare');
      }
      await refresh();
    } catch (e) {
      if (e instanceof ApiError && [401, 403, 404].includes(e.status)) {
        deny();
        return;
      }
      setError(
        e instanceof ApiError && e.status === 409
          ? '插件状态已变化或操作未完成，请刷新并核对当前值。'
          : '操作结果未确认，请刷新状态。'
      );
    } finally {
      setBusy(false);
    }
  }
  const canEdit = entry.manageable && configuration?.desired && entry.controlVersion !== null;
  const builtin = !entry.enterprise && !entry.manageable && !configuration;
  const lastConfig = history.find(
    (h) =>
      h.kind === 'configure' && ['applied', 'pending', 'restart-required'].includes(h.result ?? '')
  );
  const stateAction =
    entry.manageable && entry.controlVersion !== null ? (
      entry.status === '已加载' ? (
        <Button danger disabled={blocked} onClick={() => setConfirm(entry.controlVersion!)}>
          停用插件
        </Button>
      ) : ['已停用', '加载失败', '未确认加载'].includes(entry.status) ? (
        <Button
          type="primary"
          loading={busy}
          disabled={blocked}
          onClick={() => void change({ action: 'enable' }, entry.controlVersion!)}
        >
          启用插件
        </Button>
      ) : null
    ) : null;
  const heading = (
    <EnterpriseDetailHeader
      icon={<CapabilityCatalogMark category="plugins" src={entry.icon} size={22} />}
      title={entry.name}
      description={[entry.publisher, entry.source].filter(Boolean).join(' · ')}
      meta={
        <>
          <PluginStatusTag status={entry.status} />
          {!entry.manageable && (
            <Tag bordered={false} color="default">
              只读
            </Tag>
          )}
        </>
      }
    />
  );
  const navigation = (
    <div className="enterprise-detail-actions">
      <EnterpriseDetailBack onBack={onBack} disabled={busy}>
        返回插件列表
      </EnterpriseDetailBack>
      <Button loading={refreshing} disabled={busy} onClick={() => void refresh()}>
        刷新
      </Button>
      {view === 'detail' && stateAction}
    </div>
  );
  return (
    <div
      className="governance-page keeco-plugin-detail"
      aria-busy={busy}
      ref={detail}
      tabIndex={-1}
    >
      {stale && (
        <StatusNotice as="div" tone="error" role="alert">
          插件状态刷新失败，以下内容可能不是最新状态。
          <Button type="link" loading={refreshing} onClick={() => void refresh()}>
            重试
          </Button>
        </StatusNotice>
      )}
      {error && view !== 'edit' && (
        <StatusNotice as="div" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      <div className="enterprise-detail-grid">
        {view === 'detail' ? (
          <PagePanel className="keeco-plugin-body">
            {heading}
            <div className="enterprise-detail-facts">
              <FieldGrid
                columns={1}
                items={[
                  { label: '管理方式', value: entry.permission },
                  { label: '当前版本', value: entry.version },
                  builtin
                    ? {
                        label: '提供能力',
                        value:
                          entry.operations.join('、') ||
                          entry.capabilities.join('、') ||
                          '未声明独立操作'
                      }
                    : {
                        label: '安装范围',
                        value: entry.enterprise ? '当前企业安装' : '当前服务提供'
                      },
                  builtin
                    ? { label: '配置', value: '随产品提供' }
                    : {
                        label: '当前企业可做的操作',
                        value: !entry.manageable
                          ? `只能查看（${entry.permission}）`
                          : entry.controlVersion === null
                            ? '控制版本未返回，请刷新后重试'
                            : canEdit
                              ? '启用、停用、调整配置'
                              : '启用、停用'
                      },
                  builtin &&
                    history.length <= 1 && {
                      label: '最近操作',
                      value: history[0]
                        ? stamp(history[0].at) +
                          ' · ' +
                          activity(history[0].kind, history[0].result) +
                          ' · ' +
                          history[0].actor
                        : '暂无可见操作记录'
                    }
                ]}
              />
            </div>
            {!builtin && (
              <DetailSection
                title={
                  configuration?.effective && entry.status === '已停用' ? '上次生效配置' : '配置'
                }
                extra={
                  <>
                    {pending && (
                      <Button type="link" onClick={() => setView('compare')}>
                        已保存，待生效
                      </Button>
                    )}
                    {canEdit && (
                      <Button
                        disabled={blocked}
                        onClick={() => {
                          setDraft({
                            values: configuration!.desired!,
                            revision: entry.controlVersion!
                          });
                          setError('');
                          setView('edit');
                        }}
                      >
                        编辑配置
                      </Button>
                    )}
                  </>
                }
              >
                {configuration ? (
                  <Values value={configuration.effective} />
                ) : (
                  <p className="keeco-plugin-muted">
                    {!entry.enterprise
                      ? '内置插件由当前服务管理，没有企业可调整的配置项。'
                      : !entry.manageable
                        ? '当前身份只能查看此插件的运行状态。'
                        : entry.textConfiguration
                          ? '暂未读取到配置，请刷新后重试。'
                          : '此插件没有可调整的配置项，只能查看状态并启用或停用。'}
                  </p>
                )}
              </DetailSection>
            )}
            <Disclosure className="keeco-plugin-more">
              <Disclosure.Summary>能力与资源</Disclosure.Summary>
              <FieldGrid
                items={[
                  {
                    label: '提供操作',
                    value: entry.textConfiguration
                      ? 'text.normalize · 规范化 Unicode、空白与大小写'
                      : entry.operations.join('、') || '未声明独立操作'
                  },
                  {
                    label: '资源权限',
                    value: entry.textConfiguration
                      ? '无需访问外部资源'
                      : entry.capabilities.length
                        ? entry.capabilities.join('、') + ' · 使用时校验原授权'
                        : '使用资源时校验原授权'
                  },
                  { label: '依赖服务', value: entry.dependencies.join('、') || '未提供依赖明细' },
                  {
                    label: '选用范围',
                    value: entry.operations.length
                      ? '仅在已选用本插件的会话中提供操作；资源访问仍校验原授权。'
                      : entry.enterprise
                        ? '当前企业安装。资源访问仍校验原授权。'
                        : '当前服务的内置插件，由宿主管理。'
                  }
                ]}
              />
            </Disclosure>
            {(!builtin || history.length > 1) && (
              <DetailSection title="最近操作">
                {history.length ? (
                  <FieldGrid
                    columns={1}
                    items={history.map((h, i) => ({
                      key: String(i),
                      label: stamp(h.at),
                      value: `${activity(h.kind, h.result)} · ${h.actor}`
                    }))}
                  />
                ) : (
                  <p className="keeco-plugin-muted">暂无可见操作记录</p>
                )}
              </DetailSection>
            )}
            <Disclosure className="keeco-plugin-more">
              <Disclosure.Summary>技术详情</Disclosure.Summary>
              <FieldGrid
                items={[
                  {
                    label: '当前观测',
                    wide: true,
                    value: `${
                      entry.status === '已加载' && entry.operations.length
                        ? '插件已加载，操作已注册'
                        : entry.note
                          ? `${entry.situation}，${entry.note}`
                          : entry.situation
                    } · ${stamp(data.observedAt, true)}`
                  },
                  { label: '插件标识', value: entry.identifier, copy: true },
                  { label: '运行条目', value: entry.entryId, copy: true }
                ]}
              />
            </Disclosure>
            {navigation}
          </PagePanel>
        ) : view === 'edit' && draft && canEdit ? (
          <PagePanel>
            {heading}
            <h2 className="keeco-plugin-section-title">编辑配置</h2>
            <form
              className="keeco-plugin-form enterprise-detail-facts"
              onSubmit={(e) => {
                e.preventDefault();
                void change({ action: 'configure', values: draft.values }, draft.revision);
              }}
            >
              <div className="keeco-plugin-edit">
                <label>
                  字符规范化
                  <Select
                    aria-label="字符规范化"
                    value={draft.values.form}
                    options={['NFC', 'NFKC'].map((value) => ({ value, label: value }))}
                    onChange={(form) => setDraft({ ...draft, values: { ...draft.values, form } })}
                  />
                </label>
                <label>
                  大小写
                  <Select
                    aria-label="大小写"
                    value={draft.values.casing}
                    options={Object.entries(caseNames).map(([value, label]) => ({ value, label }))}
                    onChange={(casing) =>
                      setDraft({ ...draft, values: { ...draft.values, casing } })
                    }
                  />
                </label>
              </div>
              <h3>当前生效值</h3>
              <Values columns={1} value={configuration?.effective ?? null} />
              {draft.revision !== entry.controlVersion && (
                <StatusNotice as="p" tone="error" role="alert">
                  配置版本已变化。核对当前值后可按最新版本提交。{' '}
                  <Button
                    type="link"
                    onClick={() => setDraft({ ...draft, revision: entry.controlVersion! })}
                  >
                    使用当前版本
                  </Button>
                </StatusNotice>
              )}
              {error && (
                <StatusNotice as="p" tone="error" role="alert">
                  {error}
                </StatusNotice>
              )}
              <div className="keeco-plugin-form-actions">
                <Button
                  color="primary"
                  variant="filled"
                  disabled={busy}
                  onClick={() => {
                    setDraft(undefined);
                    setView('detail');
                  }}
                >
                  取消
                </Button>
                <Button
                  type="primary"
                  htmlType="submit"
                  loading={busy}
                  disabled={blocked || draft.revision !== entry.controlVersion}
                >
                  保存配置
                </Button>
              </div>
            </form>
          </PagePanel>
        ) : (
          <PagePanel>
            {heading}
            <div className="keeco-plugin-compare-head">
              <h2 className="keeco-plugin-section-title">配置对照</h2>
              <Button loading={refreshing} onClick={() => void refresh()}>
                刷新状态
              </Button>
              <Button type="text" onClick={() => setView(draft && canEdit ? 'edit' : 'detail')}>
                {draft && canEdit ? '返回编辑' : '返回详情'}
              </Button>
            </div>
            <StatusNotice
              as="div"
              tone={
                entry.status === '已停用' || pending
                  ? 'warning'
                  : configuration?.matchesEffective && entry.status === '已加载'
                    ? 'success'
                    : 'neutral'
              }
              className="keeco-plugin-notice"
              role="status"
            >
              <strong>
                {entry.status === '已停用'
                  ? '插件已停用'
                  : pending
                    ? '配置已保存，尚未生效'
                    : configuration?.matchesEffective && entry.status === '已加载'
                      ? '配置已生效'
                      : '当前配置状态'}
              </strong>
              <p>
                {entry.status === '已停用'
                  ? '当前服务没有运行此配置。'
                  : pending
                    ? configuration?.pendingReason === 'restart'
                      ? '当前仍使用原配置。需要重启后才会使用已保存的配置。'
                      : configuration?.pendingReason === 'calls'
                        ? '当前仍使用原配置。正在等待已有调用结束，生效结果尚未确认。'
                        : '当前仍使用原配置。生效结果尚未确认。'
                    : configuration?.matchesEffective && entry.status === '已加载'
                      ? '当前服务正在使用已保存的配置。'
                      : entry.situation}
              </p>
            </StatusNotice>
            <div className="keeco-plugin-compare">
              <section>
                <h3>{entry.status === '已加载' ? '当前生效' : '上次生效'}</h3>
                <Values columns={1} value={configuration?.effective ?? null} />
              </section>
              <section>
                <h3>{draft && canEdit ? '本次编辑（未保存）' : '已保存'}</h3>
                <Values
                  columns={1}
                  value={draft && canEdit ? draft.values : (configuration?.desired ?? null)}
                />
              </section>
            </div>
            <FieldGrid
              items={[
                {
                  label: '提交记录',
                  value: lastConfig
                    ? stamp(lastConfig.at) + ' · ' + lastConfig.actor
                    : configuration?.savedAt
                      ? stamp(configuration.savedAt)
                      : '暂无配置提交记录'
                },
                entry.status === '已加载' &&
                  configuration?.matchesEffective &&
                  configuration.effectiveAt && {
                    label: '生效时间',
                    value: stamp(configuration.effectiveAt)
                  }
              ]}
            />
          </PagePanel>
        )}
        <PagePanel
          title="相关信息"
          className="enterprise-detail-facts"
          extra={<Info size={16} aria-hidden />}
        >
          <FieldGrid
            columns={1}
            items={[
              { label: '来源', value: entry.source },
              !builtin && { label: '发布方', value: entry.publisher },
              tenantName && { label: '当前企业', value: tenantName },
              { label: '运行状态', value: <PluginStatusTag status={entry.status} /> }
            ]}
          />
          {view === 'edit' && (
            <div className="keeco-plugin-related-actions">
              <Button disabled={busy} onClick={() => setView('compare')}>
                配置对照
              </Button>
              {stateAction}
            </div>
          )}
          {view !== 'detail' && navigation}
        </PagePanel>
      </div>
      <Modal
        open={confirm !== undefined}
        title="停用插件"
        className="keeco-plugin-disable"
        centered
        confirmationTone="danger"
        overlaySize="compact"
        okText="确认停用"
        cancelText="取消"
        confirmLoading={busy}
        okButtonProps={{ danger: true, disabled: blocked || confirm !== entry.controlVersion }}
        onCancel={() => !busy && setConfirm(undefined)}
        onOk={() => confirm !== undefined && void change({ action: 'disable' }, confirm)}
      >
        <p className="keeco-plugin-disable-notice">
          停用当前企业的安装后，插件不再接受新调用。配置与历史记录保留。
        </p>
        <FieldGrid
          columns={1}
          items={[
            { label: '插件', value: entry.name },
            tenantName && { label: '企业', value: tenantName }
          ]}
        />
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
      </Modal>
    </div>
  );
}
