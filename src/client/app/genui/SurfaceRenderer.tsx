import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { SessionVersionCompare } from './SessionVersionCompare';
import { localizedAssetField } from '@keeco/contracts';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';

import { useTranslation } from 'react-i18next';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { TextInput, MultilineInput } from '@keeco/components/basic/TextFields';
import { surfaceFormErrors } from '@keeco/contracts';
import './InteractionCards.css';
import IntentSuggestion from './IntentSuggestion';
import { SearchSurface } from '@keeco/plugins/interactions/client';
import { Select as AntSelect } from '@keeco/components/basic';
/**
 * 统一 Session — SurfaceRenderer (US10; contract §8.2/§12.4).
 *
 * Renders ONLY whitelisted surface components. An `unknown` component (or a
 * shape the whitelist grew after this build) degrades to a readable key/value
 * table — never a blank screen, never arbitrary HTML. Actions are the ones
 * the SERVER admitted with short-lived tokens: one token, one idempotent
 * result; a 409 data-revision conflict keeps the user's draft params and
 * surfaces the fresh revision instead of silently resending.
 */

import type { JSX } from 'react';

import { useAuth } from '@keeco/shared/auth';
import { keepUnchangedJson, useIdlePoll } from '@keeco/shared/hooks/useIdlePoll';
import { Loader2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import A2uiSurface from '@keeco/components/advanced/genui/A2uiSurface';
import { actOnSurface, getSurface } from './api';
import SurfaceChart from './SurfaceChart';
import type { SessionSurfaceView } from '../session/types';

interface SurfaceRendererProps {
  surface: SessionSurfaceView;
  /** Refetch hook after an action lands (page refresh from the parent). */
  onApplied?: () => void;
}

function formatValue(value: unknown): string {
  if (value === null) return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Readable degradation for shapes outside this build's whitelist. */
function UnknownComponent({ raw }: { raw: Record<string, unknown> }): JSX.Element {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const entries = Object.entries(raw);
  if (entries.length === 0)
    return <p className="sess-surface-unknown">{interfaceCopy('（无内容）')}</p>;
  return (
    <table className="sess-surface-table" aria-label={interfaceCopy('未识别组件的降级展示')}>
      <tbody>
        {entries.map(([key, value]) => (
          <tr key={key}>
            <th scope="row">{key}</th>
            <td>{formatValue(value)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Draft persistence: typed values survive a refresh or panel switch in
 * session storage, keyed per viewer and surface. Restoring is display-only —
 * nothing is ever re-submitted without an explicit click on an admitted
 * action, and a stored draft grants no authority. */
function readDraft(key: string): Record<string, unknown> {
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return {};
    const saved: unknown = JSON.parse(raw);
    return saved !== null && typeof saved === 'object' && !Array.isArray(saved)
      ? (saved as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeDraft(key: string, draft: Record<string, unknown>): void {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(draft));
  } catch {
    /* Private mode: the in-memory draft still works this visit. */
  }
}

function clearDraft(key: string): void {
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    /* best effort */
  }
}

export default function SurfaceRenderer({ surface, onApplied }: SurfaceRendererProps): JSX.Element {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { user } = useAuth();
  const storageKey = `keeco.session.surface.${user?.tenantId}:${user?.id}:${surface.surfaceId}`;
  // A different viewer or surface owns a different draft and in-flight state.
  return (
    <SurfaceContents
      key={storageKey}
      surface={surface}
      onApplied={onApplied}
      storageKey={storageKey}
    />
  );
}

/** A confirmed action cannot become ready again because an older read arrived. */
export function reconcileSurface(
  current: SessionSurfaceView,
  next: SessionSurfaceView
): SessionSurfaceView {
  if (next.surfaceId !== current.surfaceId || next.dataRevision < current.dataRevision)
    return current;
  const reconciled: SessionSurfaceView = {
    ...next,
    actions: next.actions.map((action) => {
      const prior = current.actions.find((entry) => entry.actionToken === action.actionToken);
      if (prior?.state === 'accepted' || prior?.state === 'rejected') return prior;
      if (prior?.state === 'pending' && (!action.state || action.state === 'ready')) return prior;
      return action;
    })
  };
  return keepUnchangedJson(current, reconciled);
}

function SurfaceContents({
  surface,
  onApplied,
  storageKey
}: SurfaceRendererProps & { storageKey: string }): JSX.Element {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  // Form drafts are UI state — sent only with an admitted action, preserved
  // verbatim across a 409 conflict, and restored read-only after a refresh.
  const [draftParams, setDraftParams] = useState<Record<string, unknown>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [applying, setApplying] = useState<string | null>(null);
  const [notice, setNotice] = useState<string>();
  const [noticeRole, setNoticeRole] = useState<'status' | 'alert'>('alert');
  const { i18n } = useTranslation();
  const [view, setView] = useState<SessionSurfaceView>(surface);
  const viewRef = useRef(view);
  viewRef.current = view;
  const sendLock = useRef(false);
  const activeSurface = useRef<string | null>(surface.surfaceId);
  useEffect(() => {
    activeSurface.current = surface.surfaceId;
    return () => {
      activeSurface.current = null;
    };
  }, [surface.surfaceId]);

  useEffect(() => {
    setView((current) => reconcileSurface(current, surface));
  }, [surface]);

  // Hydrate once per key (auth may resolve after first paint); a draft the
  // user already typed in this visit wins over the stored copy.
  const hydrated = useRef<string | null>(null);
  useEffect(() => {
    if (hydrated.current === storageKey) return;
    hydrated.current = storageKey;
    // Capture synchronously, BEFORE the write-through effect below can
    // persist this render's initial empty draft — whenever React runs the
    // updater, the value it hydrates from is the stored one.
    const stored = readDraft(storageKey);
    setDraftParams((current) => (Object.keys(current).length === 0 ? stored : current));
  }, [storageKey]);
  // Write-through: every keystroke updates the stored copy. An empty draft is
  // kept as {} so it can never race the hydration read above.
  useEffect(() => {
    if (hydrated.current !== storageKey) return;
    writeDraft(storageKey, draftParams);
  }, [storageKey, draftParams]);

  const readLatestSurface = useCallback(async () => {
    const fresh = await getSurface(surface.surfaceId);
    if (activeSurface.current !== surface.surfaceId) return { changed: false, pending: false };
    const previous = viewRef.current;
    const next = reconcileSurface(previous, fresh.surface);
    if (next !== previous) {
      viewRef.current = next;
      setView(next);
    }
    return {
      changed: next !== previous,
      pending: next.actions.some((action) => action.state === 'pending')
    };
  }, [surface.surfaceId]);

  const refreshSurface = useCallback(async () => {
    try {
      await readLatestSurface();
    } catch {
      // Surface gone (session archived): keep the last admitted view.
    }
  }, [readLatestSurface]);

  // Mount/reconnect only reads outcomes. No form action is replayed here.
  useEffect(() => {
    void refreshSurface();
  }, [refreshSurface]);
  const hasPending = view.actions.some((action) => action.state === 'pending');
  useIdlePoll({
    enabled: hasPending,
    immediate: false,
    resetKey: surface.surfaceId,
    intervalMs: 3000,
    idleIntervalsMs: [3000, 6000, 12000],
    maxErrorIntervalMs: 15000,
    poll: async ({ signal }) => {
      const outcome = await readLatestSurface();
      if (signal.aborted || !outcome.pending) return 'stop';
      return outcome.changed ? 'active' : 'idle';
    }
  });

  const apply = useCallback(
    async (actionKey: string, actionToken: string, params?: Record<string, unknown>) => {
      if (sendLock.current) return;
      const submittedParams = params ?? {
        ...Object.fromEntries(
          view.components.flatMap((component) =>
            component.component === 'form'
              ? component.fields.map((field) => [
                  field.key,
                  field.initialValue ?? (field.input === 'multiselect' ? [] : '')
                ])
              : []
          )
        ),
        ...draftParams
      };
      const errors = surfaceFormErrors(view.components, submittedParams, i18n.language);
      setFieldErrors(errors);
      if (Object.keys(errors).length) {
        setNotice('请完成标出的内容后再提交。');
        setNoticeRole('alert');
        return;
      }
      sendLock.current = true;
      setNotice(undefined);
      setNoticeRole('alert');
      setApplying(actionKey);
      try {
        const result = await actOnSurface(surface.surfaceId, {
          actionToken,
          actionKey,
          baseDataRevision: view.dataRevision,
          params: submittedParams
        });
        if (activeSurface.current !== surface.surfaceId) return;
        if (result.outcome === 'accepted' || result.outcome === 'duplicate') {
          setView((current) => ({
            ...current,
            actions: current.actions.map((action) =>
              action.actionToken === actionToken ? { ...action, state: 'accepted' } : action
            )
          }));
          // The effect landed: the stored draft copy is spent. Conflicts and
          // unconfirmed outcomes keep it for the explicit retry.
          if (activeSurface.current === surface.surfaceId) clearDraft(storageKey);
          setNotice('已提交。');
          setNoticeRole('status');
          await refreshSurface();
          if (activeSurface.current === surface.surfaceId) onApplied?.();
          return;
        }
        if (result.outcome === 'conflict') {
          setNotice('界面数据已更新，请基于最新版本重试；你填写的内容已保留。');
          await refreshSurface();
          return;
        }
        setNotice('操作未被受理，请刷新后重试。');
      } catch {
        if (activeSurface.current === surface.surfaceId) {
          setNotice('操作结果尚待确认，填写的内容已保留。');
          await refreshSurface();
        }
      } finally {
        sendLock.current = false;
        if (activeSurface.current === surface.surfaceId) setApplying(null);
      }
    },
    [
      surface.surfaceId,
      storageKey,
      view.dataRevision,
      view.components,
      draftParams,
      refreshSurface,
      onApplied
    ]
  );

  const expired = (iso: string): boolean => Date.parse(iso) <= Date.now();

  // Compatibility is read-only: old A2UI prompts must not revive a second
  // answer workflow. Their original text and settled receipts remain visible.
  if (view.rendererKey === 'companion.prompt' || view.rendererKey === 'genui:user.prompt@1.0.0') {
    const question = view.components.flatMap((component) => {
      if (component.component !== 'a2ui') return [];
      try {
        return component.jsonl.split('\n').flatMap((line) => {
          const message = JSON.parse(line);
          const nodes = message?.updateComponents?.components;
          return Array.isArray(nodes)
            ? nodes.flatMap((node) =>
                node.id === 'question' && node.component === 'Text' && typeof node.text === 'string'
                  ? [node.text]
                  : []
              )
            : [];
        });
      } catch {
        return [];
      }
    })[0];
    const answered = view.actions.some((action) => action.state === 'accepted');
    return (
      <section className="sess-notice" aria-label={interfaceCopy('历史提问')}>
        <span>{answered ? interfaceCopy('已回应') : interfaceCopy('历史提问')}</span>
        {question && <p>{question}</p>}
        {!answered && (
          <p>
            {hasPending
              ? interfaceCopy('此前提交的回答正在确认。')
              : interfaceCopy('这次提问已结束，可以在输入框继续聊。')}
          </p>
        )}
      </section>
    );
  }

  return (
    <section
      className="sess-surface"
      data-renderer={view.rendererKey}
      aria-label={interfaceCopy('动态界面')}
    >
      {view.components.map((component, index) => {
        switch (component.component) {
          case 'intent_suggestion':
            return (
              <IntentSuggestion
                key={component.suggestionId}
                suggestionId={component.suggestionId}
              />
            );
          case 'web_search':
            return <SearchSurface key={index} {...component} />;
          case 'a2ui':
            return (
              <A2uiSurface
                key={index}
                jsonl={component.jsonl}
                presentation={view.rendererKey}
                storageKey={`${storageKey}.a2ui.${index}`}
                onAction={async (name, context) => {
                  const action = view.actions.find((candidate) => candidate.actionKey === name);
                  if (action?.state === 'accepted') {
                    setNotice('这项操作已提交，无需重复提交。');
                    setNoticeRole('status');
                    return;
                  }
                  if (action?.state === 'pending') {
                    setNotice('正在核对这项操作的处理结果，请稍候。');
                    setNoticeRole('status');
                    await refreshSurface();
                    return;
                  }
                  if (!action || action.state === 'rejected' || expired(action.expiresAt)) {
                    setNotice('这项操作当前不可用，请重新生成界面后再试。');
                    setNoticeRole('alert');
                    return;
                  }
                  await apply(action.actionKey, action.actionToken, context);
                }}
              />
            );
          case 'text':
            return (
              <p key={index} className="sess-surface-text">
                {component.text}
              </p>
            );
          case 'metric':
            return (
              <p key={index} className="sess-surface-metric">
                <strong>{component.label}</strong>：{formatValue(component.value)}
                {component.unit ? ` ${component.unit}` : ''}
              </p>
            );
          case 'table':
            return (
              <table key={index} className="sess-surface-table">
                <thead>
                  <tr>
                    {component.columns.map((column) => (
                      <th key={column} scope="col">
                        {column}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {component.rows.map((row, rowIndex) => (
                    <tr key={rowIndex}>
                      {row.map((cell, cellIndex) => (
                        <td key={cellIndex}>{formatValue(cell)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            );
          case 'chart':
            return <SurfaceChart key={index} {...component} />;
          case 'form':
            return (
              <div key={index} className="sess-surface-form">
                {component.fields.map((sourceField) => {
                  const field = {
                    ...sourceField,
                    label: localizedAssetField(sourceField, 'label', i18n.language),
                    help: localizedAssetField(sourceField, 'help', i18n.language),
                    placeholder: localizedAssetField(sourceField, 'placeholder', i18n.language)
                  };
                  const value = draftParams[field.key] ?? field.initialValue;
                  const disabled =
                    Boolean(applying) ||
                    (view.actions.length > 0 &&
                      view.actions.every(
                        (action) =>
                          ['accepted', 'rejected', 'pending'].includes(action.state ?? '') ||
                          expired(action.expiresAt)
                      ));
                  const change = (value: unknown) => {
                    setDraftParams((current) => ({ ...current, [field.key]: value }));
                    setFieldErrors((current) => ({ ...current, [field.key]: '' }));
                  };
                  const Input = field.input === 'textarea' ? MultilineInput : TextInput;
                  const fieldId = `surface-${view.surfaceId}-${index}-${field.key}`;
                  return (
                    <div key={field.key} className="sess-surface-field">
                      <label htmlFor={fieldId}>
                        {field.label}
                        {field.required ? (
                          <span className="sess-surface-required">{interfaceCopy('必填')}</span>
                        ) : null}
                      </label>
                      {field.input === 'select' || field.input === 'multiselect' ? (
                        <AntSelect
                          id={fieldId}
                          aria-label={field.label}
                          aria-required={field.required}
                          aria-invalid={!!fieldErrors[field.key]}
                          aria-describedby={
                            field.help || fieldErrors[field.key] ? `${fieldId}-help` : undefined
                          }
                          mode={field.input === 'multiselect' ? 'multiple' : undefined}
                          placeholder={field.placeholder ?? interfaceCopy('请选择')}
                          disabled={disabled}
                          value={
                            field.input === 'multiselect'
                              ? Array.isArray(value)
                                ? (value as string[])
                                : []
                              : typeof value === 'string' && value
                                ? value
                                : undefined
                          }
                          onChange={change}
                          options={(field.options ?? []).map((option) => ({
                            value: typeof option === 'string' ? option : option.value,
                            label:
                              typeof option === 'string'
                                ? option
                                : localizedAssetField(option, 'label', i18n.language)
                          }))}
                        />
                      ) : (
                        <Input
                          id={fieldId}
                          aria-label={field.label}
                          aria-required={field.required}
                          aria-invalid={!!fieldErrors[field.key]}
                          aria-describedby={
                            field.help || fieldErrors[field.key] ? `${fieldId}-help` : undefined
                          }
                          {...(field.input === 'textarea'
                            ? { autoSize: { minRows: 3, maxRows: 8 } }
                            : { type: field.input === 'number' ? 'number' : 'text' })}
                          placeholder={field.placeholder}
                          disabled={disabled}
                          value={String(value ?? '')}
                          onChange={(event) =>
                            change(
                              field.input === 'number' && event.target.value !== ''
                                ? Number(event.target.value)
                                : event.target.value
                            )
                          }
                        />
                      )}
                      {fieldErrors[field.key] || field.help ? (
                        <StatusNotice
                          as="span"
                          tone={fieldErrors[field.key] ? 'error' : 'info'}
                          id={`${fieldId}-help`}
                          className={
                            fieldErrors[field.key]
                              ? 'sess-surface-field-error'
                              : 'sess-surface-field-hint'
                          }
                        >
                          {fieldErrors[field.key] || field.help}
                        </StatusNotice>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            );
          case 'version_compare':
            return (
              <SessionVersionCompare
                key={JSON.stringify([index, view.sessionId, component])}
                sessionId={view.sessionId}
                comparison={component}
              />
            );
          default:
            // Whitelisted but newer than this build: readable degradation.
            return (
              <UnknownComponent
                key={index}
                raw={(component as { raw: Record<string, unknown> }).raw}
              />
            );
        }
      })}
      {notice ? (
        <StatusNotice
          as="p"
          tone={noticeRole === 'alert' ? 'error' : 'success'}
          className={noticeRole === 'status' ? 'sess-surface-status' : 'sess-notice'}
          role={noticeRole}
        >
          {notice}
        </StatusNotice>
      ) : null}
      {view.actions.length > 0 &&
      !view.components.some((component) => component.component === 'a2ui') ? (
        <div className="sess-surface-actions" role="group" aria-label={interfaceCopy('界面动作')}>
          {view.actions.map((action) => {
            const stale = expired(action.expiresAt);
            const pending = action.state === 'pending';
            const settled = action.state === 'accepted' || action.state === 'rejected';
            return (
              <ControlButton
                key={action.actionToken}
                htmlType="button"
                className="sess-surface-action"
                color="primary"
                disabled={Boolean(applying) || settled || (stale && !pending)}
                title={
                  pending
                    ? interfaceCopy('正在核对原操作，可刷新查看结果')
                    : stale
                      ? interfaceCopy('该动作授权已过期')
                      : undefined
                }
                onClick={() => {
                  if (pending) void refreshSurface();
                  else void apply(action.actionKey, action.actionToken);
                }}
              >
                {applying === action.actionKey ? (
                  <Loader2 size={12} className="sess-spinner" aria-hidden />
                ) : null}
                {action.state === 'accepted'
                  ? interfaceCopy('{{v0}} · 已受理', { v0: action.label })
                  : action.state === 'rejected'
                    ? interfaceCopy('{{v0}} · 未受理', { v0: action.label })
                    : pending
                      ? interfaceCopy('核对操作结果')
                      : action.label}
              </ControlButton>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
