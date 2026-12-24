import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  feishuWorkSettingsSchema,
  type FeishuPermissionReport,
  type FeishuWorkPreview,
  type FeishuWorkSettings
} from '@keeco/contracts';
import { SettingsRow } from '@keeco/components/advanced';
import {
  Button,
  Checkbox,
  ConfirmActionButton,
  Input,
  Select,
  StatusNotice
} from '@keeco/components/basic';
import { apiGet } from '@keeco/shared/api/client';
import { useSelfExecutionModels } from '@keeco/shared/hooks';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { ManagedPluginSnapshot } from '@keeco/shared/pluginUI/catalogManagement';
import { KeeLoadFailure } from './KeeCard';
import { FindingBody, WorkCoverage } from './FeishuWorkResults';
import { workCommand, workError } from './feishuWorkApi';
import type { WorkProps } from './FeishuWork';
import {
  newSettings,
  readSetup,
  selectedSources,
  setupKeys,
  workAuthorization
} from './FeishuWorkSetup';
import { SourceStatus, SourceSelection, needsWorkAccess } from './FeishuWorkSelection';

const installsPath = '/api/v1/standard-plugins/installations';
const purchaseFields = {
  definitionCode: '采购审批定义编码',
  orderField: '采购单号控件 ID',
  amountField: '含税金额控件 ID',
  spreadsheetToken: '预算表 token',
  range: '预算表范围'
};

type Props = WorkProps & { scope: string; defaultModel?: string | null };
type EditorProps = {
  value: FeishuWorkSettings;
  disabled: boolean;
  set: (patch: Partial<FeishuWorkSettings>) => void;
};

function ChatPicker({ value, disabled, set }: EditorProps) {
  const [input, setInput] = useState('');
  const [names, setNames] = useState<Record<string, string>>({});
  const query = input.trim();
  const isId = /^oc_[\w-]{1,100}$/.test(query);
  const canSearch =
    !!query && (isId || query.length <= 64) && !disabled && value.chatIds.length < 8;
  const search = useMutation({
    gcTime: 0,
    networkMode: 'always',
    mutationFn: (text: string) =>
      workCommand<{ chats: { id: string; name: string }[] }>('/chats', {
        installationId: value.installationId,
        connectionId: value.connectionId,
        query: text
      })
  });
  const run = () => {
    if (!canSearch || search.isPending) return;
    if (!isId) return search.mutate(query);
    if (!value.chatIds.includes(query)) set({ chatIds: [...value.chatIds, query] });
    setInput('');
  };
  return (
    <div className="kee-feishu-body">
      <label>
        {copy('指定群聊（最多 8 个）')}
        <Input
          aria-label={copy('指定群聊')}
          value={input}
          disabled={disabled || value.chatIds.length >= 8}
          maxLength={103}
          placeholder={copy('搜索群名，或输入 oc_ 开头的群 ID')}
          onChange={(e) => setInput(e.target.value)}
          onPressEnter={run}
          suffix={
            <Button
              size="small"
              type="text"
              loading={search.isPending}
              disabled={!canSearch}
              onClick={run}
            >
              {copy(isId ? '添加' : '搜索')}
            </Button>
          }
        />
      </label>
      {!isId && query.length > 64 && (
        <p className="kee-card-state">{copy('群名最多输入 64 个字符。')}</p>
      )}
      {search.variables === query && search.isError && (
        <StatusNotice tone="warning">
          {workError(search.error, copy('无法搜索群聊，请检查群搜索权限或直接输入群 ID。'))}
        </StatusNotice>
      )}
      {search.variables === query && search.data && !search.data.chats.length && (
        <p className="kee-card-state">{copy('没有找到匹配的群聊。')}</p>
      )}
      {search.variables === query &&
        search.data?.chats
          .filter((row) => !value.chatIds.includes(row.id))
          .map((row) => (
            <Checkbox
              key={row.id}
              disabled={disabled || value.chatIds.length >= 8}
              checked={false}
              onChange={() => {
                setNames({ ...names, [row.id]: row.name });
                set({ chatIds: [...value.chatIds, row.id] });
              }}
            >
              {row.name} · {row.id}
            </Checkbox>
          ))}
      {value.chatIds.map((id) => (
        <Checkbox
          key={id}
          disabled={disabled}
          checked
          onChange={() => set({ chatIds: value.chatIds.filter((chat) => chat !== id) })}
        >
          {names[id] ? names[id] + ' · ' : ''}
          {id}
        </Checkbox>
      ))}
    </div>
  );
}

function useApplications(value: FeishuWorkSettings, scope: string, enabled: boolean) {
  const grants = useQuery({
    queryKey: ['kee-feishu-apps', scope, value.installationId, value.connectionId],
    enabled: !!value.purchase && enabled,
    queryFn: ({ signal }) =>
      apiGet<FeishuPermissionReport>(
        installsPath + '/' + encodeURIComponent(value.installationId) + '/feishu-permissions',
        { signal, inheritTenantScope: false, query: { identity: value.connectionId } }
      ),
    gcTime: 0,
    retry: false
  });
  const report =
    grants.isSuccess &&
    grants.data.selectedId === value.connectionId &&
    grants.data.userBinding?.connectionId === value.connectionId
      ? grants.data
      : undefined;
  const owner = report?.identities.find(
    (row) => row.id === value.connectionId && row.kind === 'user'
  );
  const binding = report?.appBinding;
  const app = report?.identities.find(
    (row) =>
      row.kind === 'app' &&
      row.tenantKey &&
      row.tenantKey === owner?.tenantKey &&
      row.clientId === owner.clientId &&
      row.id === binding?.connectionId &&
      binding.appId === report.userBinding?.appId &&
      binding.authMethod === 'client-credentials' &&
      ['tenant:tenant:readonly', 'approval:approval:readonly', 'sheets:spreadsheet:readonly'].every(
        (scope) => binding.grantedScopes.includes(scope)
      )
  );
  return { grants, app };
}

function Purchase({
  value,
  disabled,
  set,
  apps,
  authorization
}: EditorProps & { apps: ReturnType<typeof useApplications>; authorization: string }) {
  const purchase = value.purchase!;
  const { grants, app } = apps;
  if (grants.isError)
    return <KeeLoadFailure title={copy('应用身份读取失败')} retry={grants.refetch} />;
  if (grants.isPending) return <p role="status">{copy('正在核对采购预算的读取权限')}</p>;
  if (!app)
    return (
      <StatusNotice
        tone="warning"
        actions={<Link to={authorization + '&grant=app'}>{copy('去飞书授权采购预审')}</Link>}
      >
        {copy(
          '核对采购预算需要同一飞书应用和组织的审批、表格只读权限。暂时不核对预算，可取消勾选，继续预读审批。'
        )}
      </StatusNotice>
    );
  if (purchase.connectionId !== app.id)
    return (
      <StatusNotice
        tone="warning"
        actions={
          <Button
            disabled={disabled}
            onClick={() => set({ purchase: { ...purchase, connectionId: app.id } })}
          >
            {copy('选择此应用身份')}
          </Button>
        }
      >
        {copy('之前的采购连接已失效，请确认是否使用 {{name}}。', { name: app.label })}
      </StatusNotice>
    );
  return (
    <div className="kee-feishu-body">
      <p className="kee-card-state">
        {copy('采购预算使用 {{name}} 读取。', { name: app.label + ' · ' + app.tenantKey })}
      </p>
      <div className="kee-settings-fields">
        {(Object.keys(purchaseFields) as (keyof typeof purchaseFields)[]).map((key) => (
          <label key={key}>
            {copy(purchaseFields[key])}
            <Input
              disabled={disabled}
              value={purchase[key]}
              maxLength={160}
              autoComplete="off"
              placeholder={key === 'range' ? 'sheetId!A2:D100' : undefined}
              onChange={(event) => set({ purchase: { ...purchase, [key]: event.target.value } })}
            />
          </label>
        ))}
      </div>
      <p className="kee-card-state">
        {copy(
          '单号用文本，金额用人民币含税元。预算表选同一主体、同一期间的连续四列，跳过表头，每个单号一行，最多 1000 行。四列依次填单号、可用预算元、CNY、含税可用未扣本单。'
        )}
      </p>
    </div>
  );
}

function Editor({
  scope,
  defaultModel,
  data,
  send,
  pending,
  paused,
  close
}: Props & { close: () => void }) {
  const models = useSelfExecutionModels({ scopeKey: scope });
  const installs = useQuery({
    queryKey: ['kee-feishu-installs', scope],
    queryFn: ({ signal }) =>
      apiGet<ManagedPluginSnapshot[]>(installsPath, { signal, inheritTenantScope: false }),
    select: (rows) =>
      rows
        .filter(
          (row) =>
            row.revision.packageKey === '@keeco/plugins/feishu' &&
            ['active', 'partially_active'].includes(row.installation.observedState)
        )
        .map((row) => row.installation.id),
    gcTime: 0,
    retry: false
  });
  const [params] = useSearchParams();
  const incoming = readSetup(params);
  const [adopt, setAdopt] = useState(!data.settings);
  const setup = adopt ? incoming : undefined;
  const [draft, setDraft] = useState<FeishuWorkSettings>();
  const [wantsChat, setWantsChat] = useState<boolean>();
  const installationId =
    draft?.installationId ??
    setup?.installationId ??
    data.settings?.installationId ??
    (installs.data?.length === 1 ? installs.data[0]! : '');
  const installed = !!installationId && !!installs.data?.includes(installationId);
  const permissionPath =
    installsPath + '/' + encodeURIComponent(installationId) + '/feishu-permissions';
  const accounts = useQuery({
    queryKey: ['kee-feishu-users', scope, installationId],
    queryFn: ({ signal }) =>
      apiGet<FeishuPermissionReport>(permissionPath, {
        signal,
        query: { view: 'account' },
        inheritTenantScope: false
      }),
    enabled: installed,
    retry: false,
    gcTime: 0
  });
  const users =
    installed && accounts.isSuccess
      ? accounts.data.identities.filter(
          (row) => row.kind === 'user' && row.id !== accounts.data.legacyConnectionId
        )
      : [];
  const connectionId =
    draft?.connectionId ??
    setup?.connectionId ??
    data.settings?.connectionId ??
    (users.length === 1 ? users[0]!.id : '');
  const selected = users.find((row) => row.id === connectionId);
  const initial =
    draft ?? newSettings(setup, data.settings, installationId, connectionId, defaultModel);
  const chat = wantsChat ?? setup?.sources.includes('chat') ?? !!initial.chatIds.length;
  const sources = selectedSources(initial, chat);
  const scoped =
    !!selected && (accounts.data?.selectedId !== connectionId || !accounts.data?.mcpCatalog);
  const details = useQuery({
    queryKey: ['kee-feishu-users', scope, installationId, connectionId],
    queryFn: ({ signal }) =>
      apiGet<FeishuPermissionReport>(permissionPath, {
        signal,
        query: { view: 'account', identity: connectionId },
        inheritTenantScope: false
      }),
    enabled: scoped,
    retry: false,
    gcTime: 0
  });
  const permissions = scoped ? details : accounts;
  const report =
    selected &&
    permissions.isSuccess &&
    permissions.data.selectedId === connectionId &&
    permissions.data.userBinding?.connectionId === connectionId &&
    permissions.data.userBinding.authMethod !== 'client-credentials' &&
    permissions.data.legacyConnectionId !== connectionId &&
    permissions.data.identities.some(
      (row) =>
        row.kind === 'user' &&
        row.id === connectionId &&
        row.clientId === selected.clientId &&
        row.tenantKey === selected.tenantKey
    ) &&
    permissions.data.account?.status === 'active' &&
    selected.status !== 'expired'
      ? permissions.data
      : undefined;
  const missing = report ? sources.filter((source) => needsWorkAccess(report, source)) : [];
  const authorization = workAuthorization(selected?.id, sources, !!initial.purchase);
  const apps = useApplications(initial, scope, !!report && !missing.includes('approval'));
  const value =
    initial.purchase && !initial.purchase.connectionId && apps.app
      ? { ...initial, purchase: { ...initial.purchase, connectionId: apps.app.id } }
      : initial;
  const modelOptions = (models.data ?? []).map((model) => ({
    value: model.modelCatalogId || model.modelId,
    label: [model.displayName || model.modelId, model.providerName].filter(Boolean).join(' · '),
    disabled: !!model.unavailableReason
  }));
  const model = modelOptions.find((option) => option.value === value.modelId && !option.disabled);
  const preview = useMutation({
    gcTime: 0,
    networkMode: 'always',
    mutationFn: (config: FeishuWorkSettings) => workCommand<FeishuWorkPreview>('/preview', config)
  });
  const disabled = pending || preview.isPending;
  const set = (patch: Partial<FeishuWorkSettings>) => {
    preview.reset();
    setDraft({ ...value, ...patch });
  };
  const needsChat = chat && !value.chatIds.length;
  const parsed = feishuWorkSettingsSchema.safeParse(value);
  const valid =
    parsed.success &&
    !!report &&
    !missing.length &&
    !needsChat &&
    !!model &&
    models.isSuccess &&
    !paused &&
    (!value.purchase || apps.app?.id === value.purchase.connectionId);
  const { data: ready, reset } = preview;
  useEffect(() => {
    if (!ready) return;
    const timer = window.setTimeout(reset, 300000);
    return () => window.clearTimeout(timer);
  }, [ready, reset]);
  if (installs.isError)
    return <KeeLoadFailure title={copy('飞书插件状态读取失败')} retry={installs.refetch} />;
  if (!installs.data) return <p role="status">{copy('正在检查飞书插件')}</p>;
  if (!installs.data.length)
    return (
      <StatusNotice tone="warning">
        <Link to={authorization}>{copy('先安装并启用飞书插件')}</Link>
      </StatusNotice>
    );
  return (
    <div className="kee-feishu-body">
      {incoming && data.settings && !adopt && (
        <StatusNotice
          tone="info"
          actions={
            <Button
              disabled={disabled}
              onClick={() => {
                setDraft(undefined);
                setWantsChat(undefined);
                reset();
                setAdopt(true);
              }}
            >
              {copy('采用本次选择')}
            </Button>
          }
        >
          {copy('正在显示已有订阅。采用飞书插件中的选择仅更改草稿，预览并确认后才会更新订阅。')}
        </StatusNotice>
      )}
      <h3>{copy('确认预读范围')}</h3>
      {!installed && (
        <StatusNotice tone="warning">
          {copy(installationId ? '原飞书安装不可用，请重新选择。' : '请先选择飞书插件安装。')}
        </StatusNotice>
      )}
      <div className="kee-settings-fields">
        {(installs.data.length > 1 || !installs.data.includes(installationId)) && (
          <label>
            {copy('飞书插件安装')}
            <Select
              aria-label={copy('飞书插件安装')}
              disabled={disabled}
              value={installed ? installationId : undefined}
              options={installs.data.map((id) => ({ value: id, label: id }))}
              onChange={(installationId) => {
                setWantsChat(false);
                set({
                  installationId,
                  connectionId: '',
                  chatIds: [],
                  purchase: undefined,
                  approvals: false,
                  mail: 'off'
                });
              }}
            />
          </label>
        )}
        <label>
          {copy('飞书个人账号')}
          <Select
            disabled={disabled || !installed}
            aria-label={copy('飞书个人账号')}
            loading={accounts.isFetching}
            placeholder={copy('选择账号')}
            value={selected?.id}
            onChange={(connectionId) => {
              setWantsChat(false);
              set({
                connectionId,
                chatIds: [],
                purchase: undefined,
                approvals: false,
                mail: 'off'
              });
            }}
            options={users.map((row) => ({
              value: row.id,
              label: [row.label, row.tenantKey, row.id.slice(-6)].filter(Boolean).join(' · ')
            }))}
          />
        </label>
        <label>
          {copy('分析模型')}
          <Select
            disabled={disabled}
            aria-label={copy('分析模型')}
            loading={models.isFetching}
            placeholder={copy('选择模型')}
            value={model?.value}
            options={modelOptions}
            onChange={(modelId) => set({ modelId })}
          />
        </label>
      </div>
      {installed && permissions.isError && (
        <KeeLoadFailure title={copy('无法核对账号权限')} retry={permissions.refetch} />
      )}
      {installed && permissions.isPending && <p role="status">{copy('正在核对账号权限')}</p>}
      {installed && permissions.isSuccess && !selected && (
        <StatusNotice tone="warning">
          {copy(
            connectionId
              ? '原飞书账号已不可用，请重新选择或连接。'
              : users.length
                ? '请选择飞书个人账号。'
                : '请先连接飞书个人账号。'
          )}
        </StatusNotice>
      )}
      {selected && permissions.isSuccess && !report && (
        <StatusNotice tone="warning">
          {copy('该账号的授权已过期或无法核实，请先在飞书重新授权。')}
        </StatusNotice>
      )}
      {models.isSuccess && !model && (
        <StatusNotice tone="warning">
          {copy(
            modelOptions.some((option) => !option.disabled)
              ? '请选择可用的分析模型。'
              : '当前没有可用的分析模型，请先配置模型。'
          )}
        </StatusNotice>
      )}
      {models.isError && <KeeLoadFailure title={copy('无法读取模型')} retry={models.refetch} />}
      {report && (
        <SourceStatus
          selected={sources}
          missing={missing}
          authorization={authorization}
          needsChat={needsChat}
        />
      )}
      <div className="kee-card-meta">
        {!missing.length && (
          <Link to={authorization}>
            {copy(report ? '管理飞书连接与只读授权' : '前往飞书连接与授权')}
          </Link>
        )}
        {!model && <Link to="/settings/models">{copy('配置模型')}</Link>}
      </div>
      {report && (
        <>
          <SourceSelection
            selected={sources}
            value={value}
            disabled={disabled}
            set={set}
            setChat={(checked) => {
              setWantsChat(checked);
              set({ chatIds: [] });
            }}
          />
          {chat && !missing.includes('chat') && (
            <ChatPicker key={connectionId} value={value} set={set} disabled={disabled} />
          )}
          {value.purchase && !missing.includes('approval') && (
            <Purchase
              value={value}
              apps={apps}
              set={set}
              disabled={disabled}
              authorization={authorization}
            />
          )}
        </>
      )}
      {report && !!sources.length && !missing.length && (
        <>
          <div className="kee-settings-fields">
            <label>
              {copy('预留办理时间（分钟）')}
              <Input
                type="number"
                min={0}
                max={10080}
                disabled={disabled}
                value={Number.isFinite(value.leadMinutes) ? value.leadMinutes : ''}
                onChange={(e) => set({ leadMinutes: e.target.valueAsNumber })}
              />
            </label>
            <label>
              {copy('晨报时间')}
              <Input
                type="time"
                value={value.briefTime}
                disabled={disabled}
                onChange={(e) => set({ briefTime: e.target.value })}
              />
            </label>
            <label>
              {copy('时区')}
              <Input
                value={value.timezone}
                maxLength={128}
                disabled={disabled}
                onChange={(e) => set({ timezone: e.target.value })}
              />
            </label>
          </div>
          <Checkbox
            disabled={disabled}
            checked={value.notify}
            onChange={(e) => set({ notify: e.target.checked })}
          >
            {copy('有重要变化时提醒我，遵守免打扰设置')}
          </Checkbox>
          <p className="kee-card-state">
            {copy(
              value.chatIds.length || value.approvals
                ? '本机运行时约每 2 分钟检查一次。'
                : '本机运行时约每 5 分钟检查一次。'
            )}
            {!!value.chatIds.length && copy('群聊首次读取近 24 小时。')}
            {value.mail !== 'off' && copy('邮件从收件箱首页开始，按页补读。')}
            {copy('每天最多自动调用模型 24 次。')}
          </p>
          <p className="kee-card-state">
            {copy(
              '预览将读取勾选的飞书资料，并允许所选模型结合这些资料分析。已送交模型的内容无法撤回。启用后，本机运行期间会持续检查，不会代发、代批或标记已读。'
            )}
          </p>
          {!parsed.success && !needsChat && model && (!value.purchase || apps.app) && (
            <p className="kee-card-state">
              {copy(
                value.purchase
                  ? '请填写采购审批字段和预算表范围，单号和金额需使用不同控件。'
                  : '请核对预留办理时间、晨报时间和时区。'
              )}
            </p>
          )}
        </>
      )}
      {paused && <StatusNotice tone="warning">{copy('请先开启 KeeBot 后台运行。')}</StatusNotice>}
      {preview.isError && (
        <StatusNotice role="alert" tone="error">
          {workError(
            preview.error,
            copy('预览未完成，请检查飞书授予的读取范围、模型和网络后重试。')
          )}
        </StatusNotice>
      )}
      {ready && valid && (
        <div className="kee-feishu-preview" role="region" aria-label={copy('只读预览')}>
          <h3>{copy('只读预览')}</h3>
          <WorkCoverage rows={ready.coverage} />
          {ready.findings[0] && (
            <>
              <h3>{ready.findings[0].title}</h3>
              <FindingBody finding={ready.findings[0]} />
            </>
          )}
          {ready.previewId ? (
            <p className="kee-card-state">
              {copy('本次预览 5 分钟内有效。确认启用后将按所选范围重新检查。')}
              {data.settings &&
                copy('更换账号或读取范围会移除原范围的候选，已确认跟进的事项仍在事项页。')}
            </p>
          ) : (
            <StatusNotice tone="warning">
              {copy('尚未核实读取权限，请调整来源后重新预览。')}
            </StatusNotice>
          )}
        </div>
      )}
      <div className="kee-feishu-actions">
        <Button disabled={disabled} onClick={close}>
          {copy('取消')}
        </Button>
        <Button
          type={ready ? 'default' : 'primary'}
          disabled={!valid || pending}
          loading={preview.isPending}
          onClick={() => {
            if (parsed.success) {
              setDraft(parsed.data);
              preview.mutate(parsed.data);
            }
          }}
        >
          {copy(ready ? '重新预览' : '只读预览')}
        </Button>
        {ready?.previewId && valid && (
          <Button
            type="primary"
            loading={pending}
            disabled={preview.isPending}
            onClick={() =>
              send({ action: 'enable', previewId: ready.previewId }, { onSuccess: close })
            }
          >
            {copy('确认启用')}
          </Button>
        )}
      </div>
    </div>
  );
}

export function FeishuWorkSettingsPanel(props: Props) {
  const { data, pending, send, issue, paused } = props;
  const [params, setParams] = useSearchParams();
  const panel = useRef<HTMLDivElement>(null);
  const open = params.get('pane') === 'feishu';
  useEffect(() => {
    if (open) panel.current?.scrollIntoView?.({ block: 'start' });
  }, [open]);
  function toggle() {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (open) {
          next.delete('pane');
          for (const key of setupKeys) next.delete(key);
        } else next.set('pane', 'feishu');
        return next;
      },
      { replace: true }
    );
  }
  return (
    <div ref={panel}>
      <SettingsRow
        label={copy('飞书工作')}
        description={
          data.settings
            ? copy(
                paused ? '后台运行已暂停' : data.enabled ? '已启用，查看覆盖范围与进度' : '已暂停'
              )
            : copy('预读群消息、邮件和审批，提前发现需要核实的问题。')
        }
      >
        <Button disabled={pending} aria-expanded={open} onClick={toggle}>
          {copy(open ? '收起' : data.settings ? '管理' : '设置预读')}
        </Button>
      </SettingsRow>
      {issue}
      {data.error && <StatusNotice tone="warning">{data.error}</StatusNotice>}
      {data.settings && (
        <div className="kee-feishu-actions">
          <Button
            disabled={pending || (!data.enabled && paused)}
            onClick={() => send({ action: data.enabled ? 'pause' : 'resume' })}
          >
            {copy(data.enabled ? '暂停预读' : '恢复预读')}
          </Button>
          <Link to="/kee?view=follow-up">{copy('查看进度')}</Link>
          <ConfirmActionButton
            type="text"
            disabled={pending}
            onConfirm={() => send({ action: 'remove' })}
            confirmTitle={copy('移除飞书工作设置？')}
            confirmContent={copy(
              '停止检查，移除飞书预读配置和候选。已确认跟进的事项仍在事项页，飞书原始资料不变。'
            )}
            confirmLabel={copy('确认移除')}
          >
            {copy('移除')}
          </ConfirmActionButton>
        </div>
      )}
      {open && (
        <Editor
          {...props}
          key={JSON.stringify([data.revision, data.error, paused, params.toString()])}
          close={toggle}
        />
      )}
    </div>
  );
}
