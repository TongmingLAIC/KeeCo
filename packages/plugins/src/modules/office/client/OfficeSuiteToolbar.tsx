import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Select as AntSelect, Button as TextButton } from '@keeco/components/basic';
import { CircleAlert, CloudCheck, CloudOff, CloudUpload, Redo2, Undo2, ZoomIn } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import type { OfficeSession } from './useOfficeSession';

export function OfficeSuiteToolbar({
  session,
  zoom,
  onZoom,
  fitWidth = false,
  onFitWidth,
  zoomable = true,
  presentation = false,
  compact = false,
  section = 'all',
  children
}: {
  session: OfficeSession;
  zoom: number;
  onZoom: (zoom: number) => void;
  fitWidth?: boolean;
  onFitWidth?: () => void;
  zoomable?: boolean;
  presentation?: boolean;
  compact?: boolean;
  section?: 'all' | 'status' | 'history' | 'view';
  children?: ReactNode;
}) {
  useInterfaceLanguage();
  const [autoSave, setAutoSave] = useState(true);
  const locked = Boolean(
    session.busy ||
    session.conflict ||
    session.uncertain ||
    session.awaitingRefresh ||
    session.sourceRebasePending
  );
  useEffect(() => {
    if (
      !['all', 'status'].includes(section) ||
      !autoSave ||
      !session.dirty ||
      session.recovered ||
      locked ||
      session.error
    )
      return;
    let timer: number;
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const input = document.activeElement;
        // A paused spreadsheet edit may contain an incomplete formula or IME input.
        // Keep the recovery draft, but wait for Enter/Tab/blur before autosaving it.
        if (
          session.document?.format === 'xlsx' &&
          input instanceof HTMLElement &&
          input.matches('input, textarea') &&
          input.closest('.office-grid-editor') &&
          (input.closest('[data-editing="true"]') || input.closest('.office-formula-bar'))
        )
          return;
        void session.save();
      }, 1200);
    };
    schedule();
    document.addEventListener('focusout', schedule);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('focusout', schedule);
    };
  }, [
    section,
    autoSave,
    session.staged,
    session.dirty,
    session.recovered,
    locked,
    session.error,
    session.document?.format
  ]);
  const saveStatus = session.uncertain
    ? interfaceCopy('待确认保存结果')
    : session.conflict
      ? interfaceCopy('存在冲突，草稿已保留')
      : session.awaitingRefresh
        ? interfaceCopy('已保存，正在刷新')
        : session.error
          ? interfaceCopy('文档操作失败，草稿已保留')
          : session.sourceRebasePending
            ? interfaceCopy('正在同步本地修改…')
            : session.busy === 'transact'
              ? interfaceCopy('正在保存…')
              : session.dirty
                ? autoSave && !session.recovered
                  ? interfaceCopy('等待保存…')
                  : interfaceCopy('有未保存的更改')
                : interfaceCopy('已保存');
  return (
    <div
      className={`office-suite-toolbar${presentation ? ' is-presentation' : ''}`}
      aria-label={interfaceCopy('办公文档快捷工具')}
      role="group"
      data-section={section}
    >
      {section === 'all' || section === 'history' ? (
        <>
          <TextButton
            autoInsertSpace={false}
            htmlType="button"
            aria-label={interfaceCopy('撤销')}
            size="small"
            icon={<Undo2 size={15} />}
            title={interfaceCopy('撤销 · Ctrl/⌘ Z')}
            disabled={locked || !session.canUndo}
            onClick={() => void session.undo()}
            type="text"
          />
          <TextButton
            autoInsertSpace={false}
            htmlType="button"
            aria-label={interfaceCopy('重做')}
            size="small"
            icon={<Redo2 size={15} />}
            title={interfaceCopy('重做 · Ctrl/⌘ Shift Z')}
            disabled={locked || !session.canRedo}
            onClick={() => void session.redo()}
            type="text"
          />
        </>
      ) : null}
      {!compact && (section === 'all' || section === 'status') ? (
        <TextButton
          autoInsertSpace={false}
          htmlType="button"
          className={`office-save-indicator${session.dirty || session.busy ? ' is-pending' : ''}${session.error ? ' is-error' : ''}`}
          danger={Boolean(session.error)}
          color={
            session.error
              ? 'danger'
              : session.dirty || session.busy
                ? 'primary'
                : autoSave
                  ? 'green'
                  : 'default'
          }
          role="checkbox"
          aria-label={interfaceCopy('自动保存')}
          aria-checked={autoSave}
          title={interfaceCopy('{{v0}} · 自动保存{{v1}}，点击{{v2}}', {
            v0: saveStatus,
            v1: autoSave ? interfaceCopy('已开启') : interfaceCopy('已关闭'),
            v2: autoSave ? interfaceCopy('关闭') : interfaceCopy('开启')
          })}
          onClick={() => setAutoSave((value) => !value)}
          type="text"
        >
          {session.error ? (
            <CircleAlert size={15} aria-hidden />
          ) : !autoSave ? (
            <CloudOff size={15} aria-hidden />
          ) : session.dirty || session.busy ? (
            <CloudUpload size={15} aria-hidden />
          ) : (
            <CloudCheck size={15} aria-hidden />
          )}
        </TextButton>
      ) : null}
      {section === 'all' || section === 'status' ? (
        <StatusNotice
          as="span"
          tone="info"
          className="office-save-status"
          role="status"
          aria-live="polite"
        >
          {saveStatus}
        </StatusNotice>
      ) : null}
      {!compact ? children : null}
      {zoomable && !compact && (section === 'all' || section === 'view') ? (
        <label
          className="office-zoom-control"
          title={interfaceCopy('文档缩放 · {{v0}}', {
            v0: fitWidth ? interfaceCopy('适应宽度') : `${zoom}%`
          })}
        >
          <ZoomIn size={15} aria-hidden />
          <AntSelect
            aria-label={interfaceCopy('文档缩放')}
            size="small"
            variant="borderless"
            value={String(fitWidth ? 'fit' : zoom)}
            onChange={(selectedValue) => {
              if (selectedValue === 'fit') onFitWidth?.();
              else onZoom(Number(selectedValue));
            }}
            options={[
              ...[
                onFitWidth ? { value: 'fit', label: <>{interfaceCopy('适应宽度')}</> } : null
              ].filter((option) => option !== null),
              ...[60, 75, 90, 100, 110, 125, 150].map((value) => ({
                value: String(value),
                label: (
                  <>{presentation && value === 100 ? interfaceCopy('适应页面') : `${value}%`}</>
                )
              }))
            ]}
          />
        </label>
      ) : null}
    </div>
  );
}
