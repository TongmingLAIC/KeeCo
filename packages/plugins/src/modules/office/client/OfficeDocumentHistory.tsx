import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { TextInput } from '@keeco/components/basic/TextFields';
import { useEffect, useRef, useState } from 'react';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { type OfficeDocument } from '@keeco/shared/api/types/office';
import { OfficeProposalChanges } from './OfficeProposalChanges';
import './OfficeDocumentHistory.css';
import { officeVersion, savedRevision } from './officeVersions';

interface Props {
  document: OfficeDocument;
  dirty: boolean;
  onClose: () => void;
}
type VersionPair = { before: number; after: number };
type Comparison = {
  key: string;
  before?: OfficeDocument;
  after?: OfficeDocument;
  error?: string;
};

function latestPair(version: number): VersionPair {
  return { before: Math.max(1, version - 1), after: version };
}

async function readRevision(document: OfficeDocument, version: number): Promise<OfficeDocument> {
  const view = await invokeOffice('inspect', {
    documentId: document.documentId,
    targetVersion: version
  });
  if (
    view.documentId !== document.documentId ||
    view.version !== version ||
    !/^[a-f0-9]{64}$/.test(view.digest) ||
    !view.result?.inspect ||
    (document.format && view.format !== document.format)
  ) {
    throw new Error('保存记录内容无法核对，请重新载入文档。');
  }
  return view;
}

/** Reads immutable revisions through the existing owner-scoped Office API.
 * The editor and its drafts remain mounted; a comparison never accepts a
 * historical inspect result into the editable session. */
export function OfficeDocumentHistory(props: Props) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return <OfficeRevisionComparison key={props.document.documentId} {...props} />;
}

function OfficeRevisionComparison({ document, dirty, onClose }: Props) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const version = officeVersion(document);
  const [pair, setPair] = useState(() => latestPair(version));
  const [beforeInput, setBeforeInput] = useState(String(pair.before));
  const [afterInput, setAfterInput] = useState(String(pair.after));
  const [formError, setFormError] = useState('');
  const [retry, setRetry] = useState(0);
  const [comparison, setComparison] = useState<Comparison>();
  const beforeField = useRef<HTMLInputElement>(null);
  const beforeRevision = savedRevision(document, pair.before);
  const afterRevision = savedRevision(document, pair.after);
  const requestKey = `${document.documentId}:${document.format ?? ''}:${beforeRevision}:${afterRevision}:${retry}`;
  const visible = comparison?.key === requestKey ? comparison : undefined;
  const hasHistory = version > 1;
  const initialVersion = pair.before === pair.after && hasHistory ? version : undefined;
  const loading = hasHistory && !visible;

  useEffect(() => beforeField.current?.focus(), []);
  useEffect(() => {
    if (!hasHistory) return;
    if (initialVersion !== undefined) {
      const next = latestPair(initialVersion);
      setPair(next);
      setBeforeInput(String(next.before));
      setAfterInput(String(next.after));
      return;
    }
    let active = true;
    void Promise.all([
      readRevision(document, beforeRevision),
      readRevision(document, afterRevision)
    ])
      .then(([before, after]) => {
        if (active) setComparison({ key: requestKey, before, after });
      })
      .catch(() => {
        if (active)
          setComparison({ key: requestKey, error: '暂时无法读取这两条保存记录，请重试。' });
      });
    return () => {
      active = false;
    };
  }, [
    document.documentId,
    document.format,
    hasHistory,
    pair.before,
    pair.after,
    beforeRevision,
    afterRevision,
    requestKey,
    initialVersion
  ]);

  const compareLatest = () => {
    const next = latestPair(version);
    setBeforeInput(String(next.before));
    setAfterInput(String(next.after));
    setFormError('');
    setPair(next);
    setRetry((value) => value + 1);
  };

  return (
    <section
      className="office-document-history"
      aria-label={interfaceCopy('文档保存记录对比')}
      aria-busy={loading}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <header>
        <div>
          <strong>{interfaceCopy('保存记录对比')}</strong>
          <small>
            {interfaceCopy('当前保存记录 #')}
            {version}
          </small>
        </div>
        <ControlButton htmlType="button" onClick={onClose}>
          {interfaceCopy('收起保存记录对比')}
        </ControlButton>
      </header>
      {hasHistory ? (
        <>
          <form
            className="office-document-history-controls"
            onSubmit={(event) => {
              event.preventDefault();
              const before = Number(beforeInput),
                after = Number(afterInput);
              if (
                !Number.isSafeInteger(before) ||
                !Number.isSafeInteger(after) ||
                before < 1 ||
                after > version ||
                before >= after
              ) {
                setFormError(`请选择 1 到 ${version} 之间的两条保存记录，较早记录应更早。`);
                return;
              }
              setFormError('');
              setPair({ before, after });
              setRetry((value) => value + 1);
            }}
          >
            <label>
              {interfaceCopy('较早记录')}
              <TextInput
                ref={beforeField}
                type="number"
                min={1}
                max={version - 1}
                step={1}
                required
                value={beforeInput}
                onChange={(event) => setBeforeInput(event.target.value)}
              />
            </label>
            <span aria-hidden>→</span>
            <label>
              {interfaceCopy('较晚记录')}
              <TextInput
                type="number"
                min={2}
                max={version}
                step={1}
                required
                value={afterInput}
                onChange={(event) => setAfterInput(event.target.value)}
              />
            </label>
            <ControlButton htmlType="submit" type="primary">
              {interfaceCopy('比较')}
            </ControlButton>
            {pair.after < version ? (
              <ControlButton htmlType="button" variant="outlined" onClick={compareLatest}>
                {interfaceCopy('比较最新两次保存')}
              </ControlButton>
            ) : null}
          </form>
          {formError ? (
            <StatusNotice as="p" tone="error" role="alert">
              {formError}
            </StatusNotice>
          ) : null}
          {dirty ? (
            <p>
              {interfaceCopy(
                '这里比较工作稿的自动保存记录，不代表发布新版本；正在编辑的修改仍保留在文档中。'
              )}
            </p>
          ) : null}
          {loading ? (
            <ContentState
              busy
              title={
                <>
                  {interfaceCopy('正在读取 v')}
                  {pair.before}
                  {interfaceCopy(' 和 v')}
                  {pair.after}…
                </>
              }
            />
          ) : null}
          {visible?.error ? (
            <StatusNotice as="div" tone="error" role="alert">
              <p>{visible.error}</p>
              <ControlButton htmlType="button" onClick={() => setRetry((value) => value + 1)}>
                {interfaceCopy('重试保存记录对比')}
              </ControlButton>
            </StatusNotice>
          ) : null}
          {visible?.before && visible.after ? (
            <div className="office-document-history-content">
              <p>
                {interfaceCopy('保存记录 #')}
                {pair.before} → #{pair.after}
              </p>
              <OfficeProposalChanges
                before={visible.before.result?.inspect}
                after={visible.after.result?.inspect}
                stale={false}
                purpose="version"
              />
            </div>
          ) : null}
        </>
      ) : (
        <p>{interfaceCopy('当前只有一条保存记录。')}</p>
      )}
    </section>
  );
}
