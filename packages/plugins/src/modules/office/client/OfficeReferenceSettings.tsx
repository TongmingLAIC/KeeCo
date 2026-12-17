import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject
} from 'react';
import { validDocumentComparison, type SessionDocumentReference } from '@keeco/contracts';
import type { OfficeSelection } from '@keeco/shared/api/types/office';
import { Button, IconButton, ListItemButton, Select } from '@keeco/components/basic';
import {
  AppearanceRow,
  appearanceSelectProps
} from '@keeco/components/advanced/AppearanceSettings';
import { ArrowLeft, FileText, Files, Settings2, Quote } from 'lucide-react';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useDocumentOperationMode } from '@keeco/shared/systemAppearance/documentOperationMode';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import { sheetCellPosition } from './officeSheetWindow';
import { sheetReferenceRange } from './officeSheetEditing';
import './OfficeReferenceSettings.css';
export { OfficeComparisonTracking } from './OfficeComparisonTracking';
export { comparisonReviewPrompt } from './comparisonTracking';
export { comparisonOwnerKey } from './comparisonFeed';

type ReferenceControls = {
  references: SessionDocumentReference[];
  subjectId?: string;
  disabled?: boolean;
  onFocus: (selection: OfficeSelection) => void;
};
export type ReferencePreview = { id: string; selection: OfficeSelection; preview: true };
const SettingsContext = createContext<ReferenceControls | null>(null);
const RegisterContext = createContext<(controls: ReferenceControls) => () => void>(
  () => () => undefined
);
const PreviewContext = createContext<{
  request?: ReferencePreview;
  show: (selection?: OfficeSelection) => void;
}>({ show: () => undefined });

/** The composer owns the draft; the document badge only presents its references. */
export function OfficeReferenceSettingsProvider({ children }: { children: ReactNode }) {
  const [controls, setControls] = useState<ReferenceControls | null>(null);
  const [request, setRequest] = useState<ReferencePreview>();
  const show = useCallback(
    (selection?: OfficeSelection) =>
      setRequest(
        selection ? { id: createClientCorrelationToken(), selection, preview: true } : undefined
      ),
    []
  );
  const preview = useMemo(() => ({ request, show }), [request, show]);
  const register = useCallback((next: ReferenceControls) => {
    setControls(next);
    return () => {
      setControls((current) => (current === next ? null : current));
      setRequest(undefined);
    };
  }, []);
  return (
    <RegisterContext.Provider value={register}>
      <SettingsContext.Provider value={controls}>
        <PreviewContext.Provider value={preview}>{children}</PreviewContext.Provider>
      </SettingsContext.Provider>
    </RegisterContext.Provider>
  );
}

export function useOfficeReferenceSettings({
  references,
  subjectId,
  disabled,
  onFocus
}: ReferenceControls) {
  const register = useContext(RegisterContext);
  useEffect(
    () => register({ references, subjectId, disabled, onFocus }),
    [register, references, subjectId, disabled, onFocus]
  );
}
export function useOfficeReferencePreview() {
  return useContext(PreviewContext);
}

export function useOfficeDraftControls() {
  return useContext(SettingsContext);
}

export function useOfficeReferenceCount(documentId?: string) {
  const controls = useContext(SettingsContext);
  return (
    controls?.references.filter((entry) => entry.selection.documentId === documentId).length ?? 0
  );
}

export function DocumentOperationSettings({
  subjectId,
  disabled
}: {
  subjectId?: string;
  disabled?: boolean;
}) {
  useInterfaceLanguage();
  const [mode, update] = useDocumentOperationMode(subjectId);
  const comparing = useOfficeDraftControls()?.references.some((entry) => entry.comparisonRole);
  const [failed, setFailed] = useState(false);
  return (
    <div className="office-document-operation-settings keeco-appearance">
      <AppearanceRow
        title={interfaceCopy('文档操作方式')}
        description={
          comparing && mode === 'edit'
            ? interfaceCopy(
                '核对期间基准只读，其他文档最多生成修改建议。退出核对后恢复这里的设置。'
              )
            : mode === 'edit'
              ? interfaceCopy('发送后，AI 可直接修改此范围并保存。')
              : mode === 'analyze'
                ? interfaceCopy('AI 仅分析引用内容，不修改文档。')
                : interfaceCopy('AI 生成修改建议，由你核对后应用。')
        }
      >
        <Select
          aria-label={interfaceCopy('文档操作方式')}
          value={mode}
          disabled={disabled}
          onChange={(value) => setFailed(!update(value))}
          options={[
            { value: 'suggest', label: interfaceCopy('先看建议') },
            { value: 'analyze', label: interfaceCopy('仅分析') },
            { value: 'edit', label: interfaceCopy('直接修改并保存') }
          ]}
          {...appearanceSelectProps}
        />
      </AppearanceRow>
      {failed ? (
        <StatusNotice as="p" tone="error" role="alert">
          {interfaceCopy('设置未保存，请检查本机存储后重试。')}
        </StatusNotice>
      ) : null}
    </div>
  );
}

export function OfficeComparisonSettings({
  references,
  disabled,
  onChange
}: {
  references: SessionDocumentReference[];
  disabled?: boolean;
  onChange: (sourceId?: string) => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const documents = new Map(references.map(({ selection }) => [selection.documentId, selection]));
  const comparing = references.some((entry) => entry.comparisonRole);
  const controls = useOfficeDraftControls();
  const [mode] = useDocumentOperationMode(controls?.subjectId);
  if (documents.size < 2 && !comparing) return null;
  const source = references.find((entry) => entry.comparisonRole === 'source')?.selection;
  const valid = source && validDocumentComparison(references);
  const choose = (sourceId?: string) => {
    setOpen(false);
    onChange(sourceId);
  };
  return (
    <div className="office-comparison">
      <OfficeToolbarPopover
        open={open}
        onOpenChange={setOpen}
        placement="topLeft"
        trigger={(expanded) => (
          <Button type="text" htmlType="button" aria-expanded={expanded} disabled={disabled}>
            <Files size={14} aria-hidden />
            {source ? interfaceCopy('更换基准') : interfaceCopy('跨文档核对')}
          </Button>
        )}
      >
        <section className="office-reference-card" aria-label={interfaceCopy('选择只读基准')}>
          <header>{interfaceCopy('选择只读基准')}</header>
          <p>{interfaceCopy('仅核对本次引用的范围。其他文档最多生成修改建议，不会直接保存。')}</p>
          <ul>
            {[...documents.values()].map((selection) => (
              <li key={selection.documentId}>
                <ListItemButton
                  className="office-reference-list-item"
                  disabled={disabled || documents.size < 2}
                  aria-pressed={source?.documentId === selection.documentId}
                  onClick={() => choose(selection.documentId)}
                >
                  <FileText size={16} aria-hidden />
                  <span>
                    <span>{selection.name}</span>
                    <small>
                      v{selection.version} · {selection.label}
                    </small>
                  </span>
                </ListItemButton>
              </li>
            ))}
          </ul>
        </section>
      </OfficeToolbarPopover>
      {comparing ? (
        <>
          <Button htmlType="button" type="text" disabled={disabled} onClick={() => choose()}>
            {mode === 'edit' ? interfaceCopy('退出核对并恢复直接修改') : interfaceCopy('退出核对')}
          </Button>
          <span role="status">
            {!valid
              ? interfaceCopy('请补齐基准和待核对文档，或退出核对。')
              : interfaceCopy('只读基准 · {{name}}', { name: source.name })}
            {valid
              ? references.some((entry) => entry.intent === 'suggest')
                ? interfaceCopy(' · 其他文档需确认修改')
                : interfaceCopy(' · 全部只读')
              : null}
          </span>
        </>
      ) : null}
    </div>
  );
}

export function OfficeReferenceSettings({ documentId }: { documentId: string }) {
  useInterfaceLanguage();
  const controls = useContext(SettingsContext);
  const { show } = useOfficeReferencePreview();
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState(false);
  const references =
    controls?.references.filter((reference) => reference.selection.documentId === documentId) ?? [];
  const changeOpen = useCallback(
    (value: boolean) => {
      setOpen(value);
      setSettings(false);
      show();
    },
    [show]
  );
  useEffect(() => {
    changeOpen(false);
  }, [documentId, changeOpen]);
  useEffect(() => {
    if (!references.length) changeOpen(false);
  }, [references.length, changeOpen]);
  useEffect(() => () => show(), [show]);
  if (!controls || !references.length) return null;
  return (
    <OfficeToolbarPopover
      open={open}
      onOpenChange={changeOpen}
      placement="topLeft"
      trigger={(expanded) => (
        <Button
          htmlType="button"
          className="office-reference-badge"
          aria-label={interfaceCopy('查看 {{v0}} 处引用', { v0: references.length })}
          aria-expanded={expanded}
        >
          <Quote size={16} aria-hidden />
          <span>{interfaceCopy('引用')}</span>
          <span className="office-reference-count">{references.length}</span>
        </Button>
      )}
    >
      <section className="office-reference-card" aria-label={interfaceCopy('文档引用')}>
        <header>
          {settings ? (
            <IconButton
              label={interfaceCopy('返回引用列表')}
              icon={<ArrowLeft size={16} />}
              onClick={() => setSettings(false)}
            />
          ) : null}
          <span>{settings ? interfaceCopy('文档操作设置') : interfaceCopy('引用列表')}</span>
          {!settings ? (
            <IconButton
              label={interfaceCopy('文档操作设置')}
              icon={<Settings2 size={16} />}
              onClick={() => {
                show();
                setSettings(true);
              }}
            />
          ) : null}
        </header>
        {settings ? (
          <DocumentOperationSettings subjectId={controls.subjectId} disabled={controls.disabled} />
        ) : (
          <ul onMouseLeave={() => show()}>
            {references.map((reference) => (
              <li key={JSON.stringify(reference.selection)}>
                <ListItemButton
                  className="office-reference-list-item"
                  aria-label={`${reference.selection.name} ${reference.selection.label}`}
                  onMouseEnter={() => show(reference.selection)}
                  onFocus={() => show(reference.selection)}
                  onBlur={() => show()}
                  onClick={() => {
                    changeOpen(false);
                    controls.onFocus(reference.selection);
                  }}
                >
                  <FileText size={16} aria-hidden />
                  <span>
                    <span>{reference.selection.name}</span>
                    <small>{reference.selection.label}</small>
                  </span>
                </ListItemButton>
              </li>
            ))}
          </ul>
        )}
      </section>
    </OfficeToolbarPopover>
  );
}

/** Paint a temporary source locator without changing text, DOM selection, or keyboard focus. */
export function useOfficeReferenceHighlight(
  root: RefObject<HTMLElement | null>,
  baseline?: { documentId: string; version: number; digest: string }
) {
  const { request } = useOfficeReferencePreview();
  const latest = useRef(baseline);
  latest.current = baseline;
  useEffect(() => {
    const selection = request?.selection;
    const document = latest.current;
    const element = root.current;
    if (
      !selection ||
      !document ||
      !element ||
      selection.documentId !== document.documentId ||
      selection.version !== document.version ||
      selection.digest !== document.digest
    )
      return;
    let painted: HTMLElement[] = [];
    const clear = () => {
      painted.forEach((node) => node.classList.remove('office-reference-pulse'));
      painted = [];
    };
    const paint = () => {
      const find = (selector: string, key: string, value: string) =>
        [...element.querySelectorAll<HTMLElement>(selector)].find(
          (node) => node.dataset[key] === value
        );
      const surface = selection.sheetId
        ? find('[data-office-sheet]', 'officeSheet', selection.sheetId)
        : selection.slideId
          ? find('[data-office-slide]', 'officeSlide', selection.slideId)
          : selection.page
            ? find('[data-office-page]', 'officePage', String(selection.page))
            : element;
      if (!surface) {
        clear();
        return;
      }
      let targets: HTMLElement[] = [];
      const add = (node: HTMLElement | null | undefined) => {
        if (node) targets.push(node);
      };
      if (
        selection.format === 'pdf' &&
        (selection.region || selection.annotationId || selection.endCharacter)
      ) {
        targets = [
          ...surface.querySelectorAll<HTMLElement>('[data-office-reference-target]')
        ].filter((node) => node.dataset.officeReferenceTarget === request.id);
      } else if (selection.blockId) {
        add(find('[data-office-block]', 'officeBlock', selection.blockId));
      } else if (selection.elementId) {
        add(find('[data-office-element]', 'officeElement', selection.elementId));
      } else if (selection.cell || selection.range) {
        const range = sheetReferenceRange(selection.range ?? selection.cell!);
        if (range)
          targets = [...surface.querySelectorAll<HTMLElement>('[data-focus-cell]')].filter(
            (node) => {
              const position = sheetCellPosition(node.dataset.focusCell ?? '');
              return (
                position &&
                position.row >= range.top &&
                position.row <= range.bottom &&
                position.column >= range.left &&
                position.column <= range.right
              );
            }
          );
      } else {
        add(
          surface.matches('.office-ppt-board, .office-pdf-page-frame')
            ? surface
            : surface.querySelector<HTMLElement>(
                selection.format === 'docx'
                  ? '.office-word-pages'
                  : selection.format === 'pptx'
                    ? '.office-ppt-board'
                    : selection.format === 'pdf'
                      ? '.office-pdf-page-frame'
                      : selection.format === 'xlsx'
                        ? '.office-grid-table'
                        : '.office-source-content:not([hidden])'
              )
        );
        if (
          ['markdown', 'text', 'code'].includes(selection.format) &&
          selection.startCharacter !== undefined
        ) {
          targets = targets.filter(
            (node) =>
              selection.startCharacter! >= Number(node.dataset.officeSourceStart) &&
              (selection.endCharacter ?? selection.startCharacter!) <=
                Number(node.dataset.officeSourceEnd)
          );
        }
      }
      if (
        targets.length === painted.length &&
        targets.every(
          (node, index) =>
            node === painted[index] && node.classList.contains('office-reference-pulse')
        )
      )
        return;
      clear();
      painted = targets;
      painted.forEach((node) => node.classList.add('office-reference-pulse'));
      painted[0]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    };
    paint();
    const observer = new MutationObserver(paint);
    observer.observe(element, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'class',
        'hidden',
        'data-office-sheet',
        'data-office-slide',
        'data-office-page',
        'data-office-reference-target',
        'data-office-source-start',
        'data-office-source-end'
      ]
    });
    return () => {
      observer.disconnect();
      clear();
    };
  }, [request, root, baseline?.documentId, baseline?.version, baseline?.digest]);
}
