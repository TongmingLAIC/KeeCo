import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import {
  Alert,
  Button,
  Checkbox,
  ConfirmActionButton,
  Disclosure,
  Empty,
  IconButton,
  Modal,
  SaveButton,
  SearchInput
} from '@keeco/components/basic';
import {
  sessionPluginSelectionKey,
  sessionPluginSelectionSchema,
  type SessionPluginSelection
} from '@keeco/contracts';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { authoringIdentity } from './authoringIdentity';
import { authoringOperationLabel } from '@keeco/shared/authoringOperationLabel';
import { ArrowDown, ArrowUp, Check, Plus, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { apiCommand } from '../../../shared/api/client';
import type { ExecutionPluginCatalogItemView } from '../../../shared/api/types';
import { knowledgeSelectionEditor } from '@keeco/plugins/knowledge-subscription/client';
import { PluginDocumentation } from './PluginDocumentation';
import { EnterpriseResourceMark } from '../../../components/basic/EnterpriseResourceMark';
import { PluginConfigEditor } from '../../../components/advanced/PluginConfigEditor';
import './sessionPluginComposer.css';
import './authoringPlugin.css';

/** One composition editor for every AgentInputComposer entrypoint. */
export function SessionPluginComposer({
  open,
  onClose,
  items,
  selected,
  onChange,
  loading,
  error,
  onReload
}: {
  open: boolean;
  onClose: () => void;
  items: readonly ExecutionPluginCatalogItemView[];
  selected: SessionPluginSelection[];
  onChange: (value: SessionPluginSelection[]) => void;
  loading: boolean;
  error?: string;
  onReload: () => void;
}) {
  useInterfaceLanguage();
  const [draft, setDraft] = useState(selected);
  const [query, setQuery] = useState('');
  const [failure, setFailure] = useState<string>();
  const [checking, setChecking] = useState(false);
  const [configErrors, setConfigErrors] = useState<Record<string, boolean>>({});
  const wasOpen = useRef(false);
  const generation = useRef(0);
  useEffect(() => {
    if (wasOpen.current === open) return;
    wasOpen.current = open;
    generation.current++;
    if (open) {
      setDraft(selected);
      setFailure(undefined);
      setConfigErrors({});
      setChecking(false);
    }
    // Opening takes a draft snapshot; background catalog refreshes never reset edits.
  }, [open, selected]);
  const matches = (item: ExecutionPluginCatalogItemView, value: SessionPluginSelection) => {
    if (item.selection)
      return sessionPluginSelectionKey(item.selection) === sessionPluginSelectionKey(value);
    // Disabled plugins retain their identity and draft selection, but gain no execution permission.
    if ('cordis' in value)
      return (
        item.cordisDocument?.product.sourceNamespace === value.cordis.sourceNamespace &&
        item.cordisDocument.product.packageKey === value.cordis.packageKey
      );
    return item.installationHandle === value.installationId;
  };
  const find = (value: SessionPluginSelection) => items.find((item) => matches(item, value));
  const add = (item: ExecutionPluginCatalogItemView) => {
    if (!item.selectable || !item.selection) return;
    setFailure(undefined);
    const next = [...draft];
    const visiting = new Set<string>();
    const include = (row: ExecutionPluginCatalogItemView) => {
      if (!row.selection) return;
      const key = sessionPluginSelectionKey(row.selection);
      if (visiting.has(key) || next.some((value) => sessionPluginSelectionKey(value) === key))
        return;
      visiting.add(key);
      for (const service of row.composition?.inject ?? []) {
        const providers = items.filter(
          (candidate) => candidate.selectable && candidate.composition?.provide.includes(service)
        );
        if (providers.length === 1) include(providers[0]!);
      }
      next.push(structuredClone(row.selection));
    };
    include(item);
    setDraft(next);
  };
  const move = (index: number, direction: number) => {
    const next = [...draft];
    [next[index], next[index + direction]] = [next[index + direction]!, next[index]!];
    setDraft(next);
  };
  const save = async () => {
    if (Object.values(configErrors).some(Boolean)) return;
    setChecking(true);
    setFailure(undefined);
    const saving = generation.current;
    try {
      await apiCommand('/api/v1/session-plugins/compose', { plugins: draft });
      if (saving !== generation.current) return;
      onChange(draft);
      onClose();
    } catch (cause) {
      if (saving === generation.current)
        setFailure(
          cause instanceof Error ? cause.message : '组合检查失败，请检查配置与依赖后重试。'
        );
    } finally {
      if (saving === generation.current) setChecking(false);
    }
  };
  const search = query.trim().toLocaleLowerCase();
  const visible = items.filter((item) =>
    [item.name, item.summary, authoringIdentity(item.cordisDocument?.product)?.command]
      .filter(Boolean)
      .join(' ')
      .toLocaleLowerCase()
      .includes(search)
  );
  return (
    <Modal
      open={open}
      onCancel={onClose}
      title={interfaceCopy('会话插件组合')}
      overlaySize="wide"
      footer={
        <footer className="keeco-decision-actions">
          <Button className="keeco-decision-cancel" onClick={onClose}>
            {interfaceCopy('取消')}
          </Button>
          <SaveButton
            variant="solid"
            loading={checking}
            disabled={Boolean(error) || loading || Object.values(configErrors).some(Boolean)}
            onClick={() => void save()}
          >
            {interfaceCopy('保存组合')}
          </SaveButton>
        </footer>
      }
      destroyOnHidden
    >
      <p className="session-plugin-composer__hint">
        {interfaceCopy('保存后用于后续任务，进行中的任务继续使用原组合。')}
      </p>
      {error ? (
        <Alert
          type="error"
          title={error}
          action={
            <Button type="text" onClick={onReload}>
              {interfaceCopy('重试')}
            </Button>
          }
        />
      ) : null}
      {failure ? <Alert type="error" title={failure} /> : null}
      <div className="session-plugin-composer">
        <section aria-label={interfaceCopy('插件目录')}>
          <SearchInput
            aria-label={interfaceCopy('搜索插件')}
            placeholder={interfaceCopy('搜索插件')}
            value={query}
            onChange={setQuery}
          />
          <div className="session-plugin-composer__list" aria-busy={loading}>
            {visible.map((item) => {
              const chosen = draft.some((value) => matches(item, value));
              const product = item.cordisDocument?.product;
              const identity = authoringIdentity(product);
              const usage =
                product?.publisherOrigin === 'third-party' ? product.documentation : undefined;
              return (
                <article key={item.installationHandle ?? item.cordisIdentity ?? item.id}>
                  <CapabilityCatalogMark
                    category="plugins"
                    src={item.cordisDocument?.product.icon ?? item.icon}
                    size={32}
                    className="session-plugin-composer__mark"
                  />
                  <div className="session-plugin-composer__row-body">
                    <strong>{item.name}</strong>
                    {identity && (
                      <code className="authoring-plugin-command">{identity.command}</code>
                    )}
                    <p>{item.summary}</p>
                    {item.documentationFiles?.length || usage ? (
                      <Disclosure>
                        <Disclosure.Summary>{interfaceCopy('使用说明')}</Disclosure.Summary>
                        <PluginDocumentation
                          files={item.documentationFiles ?? []}
                          markdown={usage}
                          presentation="reading"
                          documentTitle={item.name}
                        />
                      </Disclosure>
                    ) : null}
                    {!item.selectable ? <small>{item.statusDetail}</small> : null}
                  </div>
                  <EnterpriseResourceMark
                    enterprise={
                      item.enterpriseProvided === true ||
                      item.cordisDocument?.product.distributionSource === 'enterprise'
                    }
                  />
                  {item.defaultForSession && !chosen ? (
                    <small>{interfaceCopy('会话内置')}</small>
                  ) : (
                    <IconButton
                      label={`${chosen ? '已加入' : '加入组合'} ${item.name}`}
                      icon={chosen ? <Check size={18} /> : <Plus size={18} />}
                      disabled={!item.selectable || Boolean(chosen)}
                      onClick={() => add(item)}
                    />
                  )}
                </article>
              );
            })}
            {!error && !loading && !visible.length ? (
              <Empty
                description={
                  items.length ? interfaceCopy('没有匹配的插件') : interfaceCopy('暂无插件')
                }
              />
            ) : null}
          </div>
        </section>
        <section aria-label={interfaceCopy('当前会话组合')}>
          <h3>
            {interfaceCopy('当前组合 · ')}
            {draft.length}
          </h3>
          {!draft.length ? (
            <Empty description={interfaceCopy('从左侧加入插件，组成当前会话的能力')} />
          ) : null}
          <ol className="session-plugin-composer__list">
            {draft.map((value, index) => {
              const item = find(value);
              const identity = authoringIdentity(item?.cordisDocument?.product);
              const key = sessionPluginSelectionKey(value);
              return (
                <li key={key}>
                  <div className="session-plugin-composer__selected">
                    <CapabilityCatalogMark
                      category="plugins"
                      src={item?.cordisDocument?.product.icon ?? item?.icon}
                      size={24}
                      className="session-plugin-composer__mark"
                    />
                    <EnterpriseResourceMark
                      enterprise={
                        item?.enterpriseProvided === true ||
                        item?.cordisDocument?.product.distributionSource === 'enterprise'
                      }
                    />
                    <strong>{item?.name ?? interfaceCopy('不可用插件')}</strong>
                    <span className="session-plugin-composer__actions">
                      <IconButton
                        label={interfaceCopy('上移 {{v0}}', {
                          v0: item?.name ?? interfaceCopy('不可用插件')
                        })}
                        icon={<ArrowUp size={16} />}
                        disabled={index === 0}
                        onClick={() => move(index, -1)}
                      />
                      <IconButton
                        label={interfaceCopy('下移 {{v0}}', {
                          v0: item?.name ?? interfaceCopy('不可用插件')
                        })}
                        icon={<ArrowDown size={16} />}
                        disabled={index === draft.length - 1}
                        onClick={() => move(index, 1)}
                      />
                      <ConfirmActionButton
                        aria-label={interfaceCopy('移除 {{v0}}', {
                          v0: item?.name ?? interfaceCopy('不可用插件')
                        })}
                        icon={<X size={16} />}
                        confirmTitle={`确认移除 ${item?.name ?? '不可用插件'}？`}
                        confirmContent="从当前组合中移除，保存组合后对后续任务生效。"
                        onConfirm={() => {
                          setDraft((prior) =>
                            prior.filter((entry) => sessionPluginSelectionKey(entry) !== key)
                          );
                          setConfigErrors((prior) => ({ ...prior, [key]: false }));
                        }}
                      />
                    </span>
                  </div>
                  {item?.selection?.operations.length ? (
                    <fieldset className="session-plugin-composer__operations">
                      <legend>{interfaceCopy('允许的操作')}</legend>
                      {item.selection.operations.map((operation) => (
                        <Checkbox
                          key={operation}
                          checked={value.operations.includes(operation)}
                          onChange={(event) => {
                            const checked = event.target.checked;
                            setDraft((prior) =>
                              prior.map((entry) =>
                                sessionPluginSelectionKey(entry) === key
                                  ? {
                                      ...entry,
                                      operations: checked
                                        ? [...entry.operations, operation]
                                        : entry.operations.filter((id) => id !== operation)
                                    }
                                  : entry
                              )
                            );
                          }}
                        >
                          {item.abilities?.find((ability) => ability.id === operation)
                            ?.pendingTitle ??
                            (identity &&
                              authoringOperationLabel(
                                operation.replace(/^(agent|skill)_(creator|optimize)_/, '')
                              )) ??
                            operation.slice(operation.lastIndexOf('#') + 1)}
                        </Checkbox>
                      ))}
                    </fieldset>
                  ) : null}
                  {(item?.selectable &&
                    knowledgeSelectionEditor(value, (next) =>
                      setDraft((prior) =>
                        prior.map((entry) =>
                          sessionPluginSelectionKey(entry) === key ? next : entry
                        )
                      )
                    )) ||
                    ('cordis' in value && item?.composition?.configurable ? (
                      <Disclosure>
                        <Disclosure.Summary>{interfaceCopy('会话配置')}</Disclosure.Summary>
                        <PluginConfigEditor
                          name={item.name}
                          schema={item.composition.configSchema}
                          initialValue={value.config ?? item.composition.config ?? {}}
                          onChange={(config) =>
                            setDraft((prior) =>
                              prior.map((entry) =>
                                sessionPluginSelectionKey(entry) === key
                                  ? sessionPluginSelectionSchema.parse({ ...entry, config })
                                  : entry
                              )
                            )
                          }
                          onValidityChange={(valid) =>
                            setConfigErrors((prior) =>
                              prior[key] === !valid ? prior : { ...prior, [key]: !valid }
                            )
                          }
                        />
                      </Disclosure>
                    ) : null)}
                </li>
              );
            })}
          </ol>
        </section>
      </div>
    </Modal>
  );
}
