import { useId, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { LockKeyhole, Plus } from 'lucide-react';
import { Button, ContentState, FilePicker, Modal } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { useAuth } from '@keeco/shared/auth';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { TemplateDocumentExcerpt } from './TemplateDocumentExcerpt';
import { templateOffice, type DraftTemplate } from '@keeco/shared/pluginUI/templateOffice';
import { TemplateLibraryCard } from './TemplateLibraryCard';
import { compareTemplates, templateInfo } from './templateLibrary';
import type { TemplateRow } from './TemplatesSection';
import { useTemplatePreview } from './useTemplatePreview';
import './TemplateLibraryPanel.css';

const formats = [
  { key: 'all', label: '全部格式' },
  { key: 'pptx', label: '演示文稿' },
  { key: 'docx', label: '文字文档' },
  { key: 'xlsx', label: '电子表格' }
] as const;

function printedPages(row: TemplateRow) {
  if (row.origin !== 'builtin' || row.kind !== 'template' || row.manifestStatus !== 'confirmed')
    return [];
  if (!templateOffice) return [];
  const pages = templateOffice.templatePrintPages(row.key, row.digest);
  if (row.format === 'pptx' && row.pages.length && row.pages.length !== pages.length) return [];
  return pages;
}

function PreviewDialog({ row, onClose }: { row: TemplateRow; onClose: () => void }) {
  const [open, setOpen] = useState(true);
  const [failedPrint, setFailedPrint] = useState(false);
  const prints = failedPrint ? [] : printedPages(row);
  const { preview, retry } = useTemplatePreview(prints.length ? null : row);
  const count = prints.length || preview?.pages.length;
  const pages = prints.length
    ? prints.map((src, index) => ({ src, order: index + 1 }))
    : preview?.pages.map(({ order, svg }) => ({
        order,
        src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
      }));
  return (
    <Modal
      open={open}
      overlaySize="wide"
      className="template-library-preview"
      classNames={{ body: 'template-preview-body' }}
      title={
        <div className="template-preview-heading">
          <FileTypeIcon name={row.name} extension={row.format} size={24} />
          <span title={row.name}>{row.name}</span>
          {!!count && <small>{copy('{{v0}} 页', { v0: count })}</small>}
        </div>
      }
      footer={null}
      onCancel={() => setOpen(false)}
      afterClose={onClose}
    >
      {pages?.length ? (
        <div className="template-preview-pages" data-format={row.format}>
          {pages.map(({ src, order }) => (
            <img
              key={order}
              src={src}
              alt={copy('第 {{v0}} 页', { v0: order })}
              loading={order > 2 ? 'lazy' : 'eager'}
              onError={prints.length ? () => setFailedPrint(true) : undefined}
            />
          ))}
        </div>
      ) : !preview ? (
        <ContentState busy title={copy('正在读取预览')} />
      ) : row.format !== 'pptx' && preview.excerpt?.length ? (
        <TemplateDocumentExcerpt format={row.format} rows={preview.excerpt} printPages={[]} />
      ) : (
        <ContentState
          tone={preview.failed ? 'error' : 'neutral'}
          title={copy('此模板页暂不可预览')}
          actions={preview.failed && <Button onClick={retry}>{copy('重试预览')}</Button>}
        />
      )}
    </Modal>
  );
}

function UploadTemplate({
  empty,
  busy,
  onSelect
}: {
  empty: boolean;
  busy: boolean;
  onSelect: () => void;
}) {
  const label = copy(busy ? '正在上传' : '上传模板');
  if (!empty)
    return (
      <Button
        presentation="upload-tile"
        className="template-upload-tile"
        type="text"
        aria-label={label}
        disabled={busy}
        onClick={onSelect}
      >
        <Plus size={28} aria-hidden />
        <span>{label}</span>
        <small>.pptx / .docx / .xlsx</small>
      </Button>
    );
  return (
    <div className="template-upload-empty">
      <div className="template-upload-icons" aria-hidden>
        <FileTypeIcon name="" extension="pptx" size={48} />
        <FileTypeIcon name="" extension="docx" size={48} />
        <FileTypeIcon name="" extension="xlsx" size={48} />
      </div>
      <Button presentation="catalog-primary" type="primary" loading={busy} onClick={onSelect}>
        {label}
      </Button>
      <small>{copy('可选择 .pptx、.docx 或 .xlsx 文件')}</small>
    </div>
  );
}

export function TemplateLibrary({
  rows,
  readOnly,
  busy,
  notice,
  onUpload
}: {
  rows: TemplateRow[];
  readOnly: boolean;
  busy: boolean;
  notice: string;
  onUpload: (file: File) => Promise<TemplateRow['format'] | undefined>;
}) {
  const id = useId();
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [previewId, setPreviewId] = useState<string>();
  const [draft, setDraft] = useState<DraftTemplate>();
  const [error, setError] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const scene = params.get('templateScene');
  const personal = scene === 'personal';
  const available = rows.filter((row) =>
    personal
      ? row.origin === 'personal' && (row.kind === 'template' || row.format === 'pptx')
      : row.origin === 'builtin' &&
        row.kind === 'template' &&
        (!scene || templateInfo(row).scenes.some((value) => value === scene))
  );
  const empty = personal && !available.length;
  const format = formats.find((item) => item.key === params.get('templateFormat'))?.key ?? 'all';
  const visible = available
    .filter((row) => format === 'all' || format === row.format)
    .sort(compareTemplates);
  const preview = visible.find((row) => row.templateId === previewId);

  function changeFormat(next: typeof format) {
    const query = new URLSearchParams(params);
    if (next === 'all') query.delete('templateFormat');
    else query.set('templateFormat', next);
    setParams(query, { replace: true, state: location.state });
  }

  const TemplateDraftDialog = templateOffice?.TemplateDraftDialog;
  function startDraft(row: TemplateRow) {
    if (!templateOffice) return;
    if (!user || !row.revisionId || readOnly) return;
    const template = {
      templateId: row.templateId,
      revisionId: row.revisionId,
      name: row.name,
      format: row.format
    };
    if (
      Array.isArray(location.state?.draftSources) &&
      location.state.draftSources.length &&
      location.state.draftSourceOwner === user.id
    ) {
      setDraft(template);
      return;
    }
    try {
      navigate('/', {
        state: templateOffice.templateSessionState(template, user, templateInfo(row).prompt)
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : copy('操作失败'));
    }
  }

  return (
    <div className="template-library">
      <header className="template-library-head">
        <h1>{copy(personal ? '我的模板' : '模板库')}</h1>
        <div className="template-library-formats">
          {!empty && (
            <ViewTabs
              id={id}
              panelId={id + '-panel'}
              label={copy('模板格式')}
              value={format}
              onChange={changeFormat}
              items={formats.map(({ key, label }) => ({ key, label: copy(label) }))}
            />
          )}
          <span className="template-library-meta" aria-live="polite">
            {personal ? (
              <>
                <LockKeyhole size={16} aria-hidden />
                {copy('仅自己可见')}
              </>
            ) : (
              copy('{{v0}} 个模板', { v0: visible.length })
            )}
          </span>
        </div>
      </header>
      {(error || (personal && notice)) && (
        <StatusNotice tone="error" role="alert">
          {error || notice}
        </StatusNotice>
      )}
      <div
        className="template-library-scroll"
        id={id + '-panel'}
        key={format}
        role={empty ? undefined : 'tabpanel'}
        aria-labelledby={empty ? undefined : id + '-' + format + '-tab'}
      >
        <div className="template-library-grid">
          {personal && !readOnly && (
            <>
              <FilePicker
                ref={fileInput}
                hidden
                disabled={busy}
                accept=".pptx,.docx,.xlsx"
                onChange={async (event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (!file) return;
                  setError('');
                  const created = await onUpload(file);
                  if (created && fileInput.current && format !== 'all' && format !== created)
                    changeFormat('all');
                }}
              />
              <UploadTemplate
                empty={empty}
                busy={busy}
                onSelect={() => fileInput.current?.click()}
              />
            </>
          )}
          {visible.map((row) => (
            <TemplateLibraryCard
              key={row.templateId}
              row={row}
              pages={printedPages(row)}
              onUse={() => startDraft(row)}
              onPreview={() => setPreviewId(row.templateId)}
              disabledReason={
                !templateOffice
                  ? copy('文档编辑功能暂不可用')
                  : readOnly
                    ? copy('只读')
                    : !user
                      ? copy('请重新登录后再使用模板。')
                      : !row.revisionId
                        ? copy('找不到这份模板')
                        : undefined
              }
            />
          ))}
        </div>
        {!visible.length && (!personal || readOnly) && (
          <ContentState layout="fill" title={copy('没有模板')} />
        )}
      </div>
      {preview && (
        <PreviewDialog
          key={preview.revisionId ?? preview.templateId}
          row={preview}
          onClose={() => setPreviewId(undefined)}
        />
      )}
      {TemplateDraftDialog && draft && (
        <TemplateDraftDialog
          template={draft}
          initialFiles={location.state.draftSources}
          initialOwner={location.state.draftSourceOwner}
          onClose={() => setDraft(undefined)}
        />
      )}
    </div>
  );
}
