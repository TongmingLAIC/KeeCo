import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Copy, KeyRound, Plus, Search } from 'lucide-react';
import {
  App,
  Button,
  IconButton,
  Input,
  Modal,
  Select,
  Alert,
  copyDeferredTextToClipboard,
  copyTextToClipboard
} from '@keeco/components/basic';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import type {
  CreateGatewayAPIKeyRequest,
  GatewayAPIKeyView,
  GatewayKeyModel
} from '@keeco/shared/api';
import { formatFullDateTime } from '@keeco/shared/domain';
import { interfaceCopy as t, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import './GatewayKeys.css';

type Entry = GatewayAPIKeyView;
type Model = GatewayKeyModel;

export function ModelGrantPicker({
  models,
  selected,
  onChange
}: {
  models: Model[];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const [filter, setFilter] = useState('');
  const visible = models.filter((m) =>
    [m.name, m.provider, m.modelId]
      .join(' ')
      .toLocaleLowerCase()
      .includes(filter.trim().toLocaleLowerCase())
  );
  return (
    <fieldset className="key-grant-picker">
      <legend>
        {t('授权模型')} · {t('已选')} {selected.length}
      </legend>
      <Input
        allowClear
        aria-label={t('搜索模型或供应商')}
        placeholder={t('搜索模型或供应商')}
        prefix={<Search size={16} />}
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      {selected.length >= 128 && <small>{t('最多选择 128 个模型')}</small>}
      <div className="key-grant-options">
        {visible.map((m) => {
          const checked = selected.includes(m.id);
          return (
            <label key={m.id} className={checked ? 'is-selected' : ''}>
              <input
                type="checkbox"
                checked={checked}
                disabled={!checked && selected.length >= 128}
                onChange={() =>
                  onChange(checked ? selected.filter((id) => id !== m.id) : [...selected, m.id])
                }
              />
              <span title={[m.name, m.provider, m.modelId].join(' · ')}>
                <span>{m.name}</span>
                <small>{m.provider}</small>
                {m.name !== m.modelId && <small className="key-grant-id">{m.modelId}</small>}
              </span>
            </label>
          );
        })}
        {!visible.length && (
          <StatusNotice tone="neutral">
            {filter ? t('没有匹配的模型') : t('暂无可授权模型，请检查模型权限。')}
          </StatusNotice>
        )}
      </div>
    </fieldset>
  );
}

function GatewayValue({ value }: { value: string }) {
  const [expanded, setExpanded] = useState(false);
  // Keep the adjacent copy target still when it receives focus.
  return (
    <code tabIndex={0} title={value} data-expanded={expanded} onFocus={() => setExpanded(true)}>
      {value}
    </code>
  );
}

function KeyTime({ value, fallback }: { value?: string | null; fallback: string }) {
  if (!value) return <span>{fallback}</span>;
  const full = formatFullDateTime(value);
  return (
    <time dateTime={value} title={full}>
      {full.replace(/:\d\d$/, '')}
    </time>
  );
}

export function GatewayKeys({
  models,
  entries,
  header,
  renderTransfer,
  create,
  copy,
  rotate,
  revoke,
  service = false,
  disabled = false
}: {
  models: Model[];
  entries: Entry[];
  header?: (action: ReactNode) => ReactNode;
  renderTransfer?: (entry: Entry, compact: boolean) => ReactNode;
  create: (input: CreateGatewayAPIKeyRequest) => Promise<Entry>;
  copy: (id: string) => Promise<{ token: string }>;
  rotate: (id: string) => Promise<Entry>;
  revoke: (id: string) => Promise<unknown>;
  service?: boolean;
  disabled?: boolean;
}) {
  useInterfaceLanguage();
  const { message } = App.useApp();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [days, setDays] = useState(90);
  const submitting = useRef(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [details, setDetails] = useState<Entry | null>(null);
  const [copying, setCopying] = useState('');
  const pendingCopy = useRef<AbortController | null>(null);
  useEffect(() => () => pendingCopy.current?.abort(), []);
  const baseUrl = window.location.origin + '/api/llm/v1';
  const byId = new Map(models.map((m) => [m.id, m]));
  const selectedModels = selected.flatMap((id) => byId.get(id)?.modelId ?? []);
  const duplicateModel = new Set(selectedModels).size !== selectedModels.length;
  const canCreate =
    !disabled &&
    !!name.trim() &&
    selected.length > 0 &&
    selectedModels.length === selected.length &&
    !duplicateModel;
  const unavailable = t('模型已不可用');
  const isExpired = (entry: Entry) =>
    [entry.expiresAt, entry.rotationDueAt].some((v) => v && Date.parse(v) <= Date.now());
  const canCopy = (entry: Entry) =>
    !disabled && entry.status === 'active' && entry.recoverable === true && !isExpired(entry);
  function status(entry: Entry) {
    if (disabled) return [t('已停用'), 'off'];
    if (isExpired(entry)) return [t('已过期'), 'off'];
    if (!entry.recoverable) return [t('需重新创建'), 'warning'];
    if (!entry.modelScope.some((id) => byId.has(id))) return [t('无可用模型'), 'warning'];
    if (entry.rotationDueAt) return [t('轮换中'), 'warning'];
    if (entry.modelScope.some((id) => !byId.has(id))) return [t('部分可用'), 'warning'];
    return [t('有效'), 'active'];
  }

  async function copyKey(id: string, signal: AbortSignal) {
    // Start writing during the click, without storing plaintext in state or the query cache.
    const content = copy(id).then(({ token }) => {
      if (!token?.trim()) throw new Error();
      return token;
    });
    const writing = copyDeferredTextToClipboard(content, signal);
    const token = await content;
    if (await writing) return true;
    signal.throwIfAborted();
    return copyTextToClipboard(token);
  }
  async function copyValue(value: string | Entry) {
    if (pendingCopy.current) return;
    const controller = new AbortController();
    pendingCopy.current = controller;
    const isKey = typeof value !== 'string';
    if (isKey) setCopying(value.id);
    try {
      const copied = isKey
        ? await copyKey(value.id, controller.signal)
        : await copyTextToClipboard(value);
      if (!copied) throw new Error();
      void message.success(isKey ? t('API Key 已复制') : t('已复制'));
    } catch {
      if (!controller.signal.aborted)
        void message.error(t('复制失败，请检查密钥状态和浏览器剪贴板权限。'));
    } finally {
      pendingCopy.current = null;
      setCopying('');
    }
  }
  async function submit() {
    if (submitting.current || !canCreate) return;
    submitting.current = true;
    setCreating(true);
    setError('');
    try {
      const entry = await create({
        name: name.trim(),
        modelScope: selected,
        expiresAt: days ? new Date(Date.now() + days * 86400000).toISOString() : null
      });
      setAdding(false);
      setDetails(entry);
    } catch (err) {
      setError((err as Error).message || t('API Key 创建失败'));
    } finally {
      submitting.current = false;
      setCreating(false);
    }
  }
  async function revokeKey(id: string) {
    await revoke(id);
    void message.success(t('密钥已撤销'));
  }
  async function rotateKey(id: string) {
    setDetails(await rotate(id));
    void message.success(t('已轮换，请复制新密钥'));
  }
  const copyButton = (entry: Entry) => (
    <IconButton
      label={t('复制密钥') + ' ' + entry.name}
      title={t('复制密钥')}
      hoverStyle="highlight"
      icon={<Copy size={15} aria-hidden />}
      loading={copying === entry.id}
      disabled={!canCopy(entry)}
      onClick={() => void copyValue(entry)}
    />
  );
  const field = (label: string, value: string, entry?: Entry) => (
    <div className="gateway-key-field">
      <span>{label}</span>
      <div className="gateway-key-inline">
        <GatewayValue value={value} />
        {entry ? (
          copyButton(entry)
        ) : (
          <IconButton
            label={t('复制') + ' ' + label}
            hoverStyle="highlight"
            icon={<Copy size={15} aria-hidden />}
            onClick={() => void copyValue(value)}
          />
        )}
      </div>
    </div>
  );
  const open = (
    <Button
      type="primary"
      disabled={disabled}
      icon={<Plus size={16} />}
      onClick={() => {
        setName('');
        setDays(90);
        setSelected([]);
        setError('');
        setAdding(true);
      }}
    >
      {t('新建 API Key')}
    </Button>
  );
  return (
    <>
      {header?.(open)}
      <div className="gateway-keys">
        <div className="gateway-key-inline gateway-key-url">
          <span>Base URL</span>
          <GatewayValue value={baseUrl} />
          <IconButton
            label={t('复制网关地址')}
            hoverStyle="highlight"
            icon={<Copy size={15} aria-hidden />}
            onClick={() => void copyValue(baseUrl)}
          />
        </div>
        <div className="gateway-key-heading">
          <h2>
            {service ? t('服务账号密钥') : t('我的密钥')}
            <span className="gateway-key-count">{entries.length}</span>
          </h2>
          {!header && open}
        </div>
        {!entries.length ? (
          <StatusNotice tone="neutral">
            <strong>{t('暂无 API Key')}</strong> {t('创建密钥后，可在这里复制并查看接入信息。')}
          </StatusNotice>
        ) : (
          <div>
            <div aria-hidden className="gateway-key-row gateway-key-labels">
              <span>{t('名称与密钥')}</span>
              <span>
                {t('授权模型')}
                <span className="gateway-key-paired-label"> / {t('最近使用')}</span>
              </span>
              <span>
                {t('状态')}
                <span className="gateway-key-paired-label"> / {t('有效期')}</span>
              </span>
              <span className="gateway-key-time-label">{t('最近使用')}</span>
              <span className="gateway-key-time-label">{t('有效期')}</span>
              <span>{t('操作')}</span>
            </div>
            <ul className="gateway-key-list">
              {entries.map((entry) => {
                const until = [entry.rotationDueAt, entry.expiresAt]
                  .filter((v): v is string => !!v)
                  .sort()[0];
                const allowed = entry.modelScope
                  .map((id) => byId.get(id)?.name)
                  .filter((v): v is string => !!v);
                const [state, tone] = status(entry);
                return (
                  <li key={entry.id} className="gateway-key-row">
                    <div className="gateway-key-name">
                      <span className="gateway-key-icon">
                        <KeyRound size={17} />
                      </span>
                      <div>
                        <strong title={entry.name}>{entry.name}</strong>
                        <div className="gateway-key-preview">
                          <code>{entry.tokenPreview}</code>
                          {canCopy(entry) && copyButton(entry)}
                          {!service && canCopy(entry) && renderTransfer?.(entry, true)}
                        </div>
                      </div>
                    </div>
                    <span className="gateway-key-status" data-tone={tone}>
                      {state}
                    </span>
                    <div className="gateway-key-model">
                      <span className="gateway-key-meta-label">{t('授权模型')}</span>
                      <span className="gateway-key-model-set" title={allowed.join(' / ')}>
                        <span>{allowed[0] ?? unavailable}</span>
                        {allowed.length > 1 && (
                          <span className="gateway-key-count">+{allowed.length - 1}</span>
                        )}
                      </span>
                    </div>
                    <div className="gateway-key-used">
                      <span className="gateway-key-meta-label">{t('最近使用')}</span>
                      <KeyTime value={entry.lastUsedAt} fallback={t('尚未使用')} />
                    </div>
                    <div className="gateway-key-expiry">
                      <span className="gateway-key-meta-label">{t('有效期')}</span>
                      <KeyTime value={until} fallback={t('长期有效')} />
                    </div>
                    <div className="gateway-key-actions">
                      <Button
                        type="link"
                        aria-label={t('接入信息') + ' ' + entry.name}
                        onClick={() => setDetails(entry)}
                      >
                        {t('接入信息')}
                      </Button>
                      <ConfirmActionButton
                        type="text"
                        aria-label={t('撤销') + ' ' + entry.name}
                        danger
                        confirmTitle={t('撤销 API Key')}
                        confirmLabel={t('确认撤销')}
                        confirmContent={
                          <>
                            <span className="gateway-key-confirm-name">{entry.name}</span>
                            {t('撤销后，使用此密钥的调用将立即失效。')}
                          </>
                        }
                        onConfirm={() => revokeKey(entry.id)}
                      >
                        {t('撤销')}
                      </ConfirmActionButton>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
      {adding && (
        <Modal
          open
          overlaySize="prompt"
          title={t('新建 API Key')}
          cancelText={t('取消')}
          okText={t('创建密钥')}
          confirmLoading={creating}
          okButtonProps={{ disabled: !canCreate }}
          onCancel={() => {
            if (!creating) setAdding(false);
          }}
          onOk={() => void submit()}
        >
          <div className="gateway-key-form">
            {error && <Alert title={error} type="error" />}
            <label>
              {t('名称')}
              <Input
                aria-label={t('名称')}
                autoComplete="off"
                maxLength={128}
                placeholder={t('例如，知识库索引')}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <ModelGrantPicker models={models} selected={selected} onChange={setSelected} />
            {duplicateModel && (
              <Alert type="error" title={t('模型调用标识重复，请将这些模型分配给不同的密钥。')} />
            )}
            <label>
              {t('有效期')}
              <Select
                aria-label={t('有效期')}
                value={days}
                onChange={setDays}
                options={[30, 90, 180, 365, 0].map((value) => ({
                  value,
                  label: value ? value + ' ' + t('天') : t('长期有效')
                }))}
              />
            </label>
          </div>
        </Modal>
      )}
      {details && (
        <Modal
          open
          overlaySize="prompt"
          title={t('接入信息')}
          onCancel={() => setDetails(null)}
          footer={
            <div className="gateway-key-footer">
              {canCopy(details) && !details.rotationDueAt && (
                <ConfirmActionButton
                  type="text"
                  danger={false}
                  confirmTitle={t('轮换密钥')}
                  confirmContent={
                    service
                      ? t('新密钥立即生效，原密钥最多保留 24 小时。')
                      : t('原密钥将立即失效。轮换后请更新客户端。')
                  }
                  confirmLabel={t('确认轮换')}
                  onConfirm={() => rotateKey(details.id)}
                >
                  {t('轮换密钥')}
                </ConfirmActionButton>
              )}
              {!service && canCopy(details) && renderTransfer?.(details, false)}
              <Button type="primary" onClick={() => setDetails(null)}>
                {t('完成')}
              </Button>
            </div>
          }
        >
          <div className="gateway-key-form">
            <div className="gateway-key-identity">
              <h3>{details.name}</h3>
              <span className="gateway-key-status" data-tone={status(details)[1]}>
                {status(details)[0]}
              </span>
            </div>
            {field('Base URL', baseUrl)}
            {field('API Key', details.tokenPreview, details)}
            {details.modelScope.map((id) => {
              const model = byId.get(id);
              return (
                <div key={id}>
                  {model ? (
                    field(t('模型调用标识') + ' · ' + model.provider, model.modelId)
                  ) : (
                    <small>
                      {unavailable} · {id}
                    </small>
                  )}
                </div>
              );
            })}
            <small>
              {canCopy(details)
                ? t('可重复复制密钥。请仅保存在受信任的客户端中。')
                : t('当前密钥不可复制，请检查有效期和账号状态。')}
            </small>
          </div>
        </Modal>
      )}
    </>
  );
}
