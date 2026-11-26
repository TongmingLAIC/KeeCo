import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { officeThemeLayoutNames } from './officeThemeLayoutNames';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { Button, Input, Modal, Select } from '@keeco/components/basic';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { createOfficeSlideRenderer } from './OfficeSlideThumbnails';
import { OfficeTemplatePreview } from './OfficeTemplatePreview';
import type { OfficeGeneration, OfficeGenerationPage } from './officeGeneration';
import type { OfficeSession } from './useOfficeSession';
import { officeSlideLayoutLabels } from './OfficePptAdvancedTools';

type PageDraft = Pick<
  OfficeGenerationPage,
  'title' | 'purpose' | 'layout' | 'templateSlideId' | 'templateSheetId'
> & {
  originalIndex?: number;
};
const SHIPPED_SLIDE_LAYOUTS = Object.keys(officeThemeLayoutNames);

export function outlineLayouts(
  available: readonly string[],
  current: string | undefined
): string[] {
  const shipped = SHIPPED_SLIDE_LAYOUTS.filter((name) => available.includes(name));
  const choices = shipped.length > 0 ? shipped : [...SHIPPED_SLIDE_LAYOUTS];
  if (current && !choices.includes(current)) return [current, ...choices];
  return choices;
}

const pageDraft = (page: OfficeGenerationPage, originalIndex: number): PageDraft => ({
  originalIndex,
  title: page.title,
  purpose: page.purpose,
  layout: page.layout,
  templateSlideId: page.templateSlideId,
  templateSheetId: page.templateSheetId
});

export function OfficeOutlineEditor({
  session,
  generation,
  onClose
}: {
  session: OfficeSession;
  generation: OfficeGeneration;
  onClose: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [initial] = useState(generation);
  const templateOutline =
    initial.format === 'pptx' &&
    (initial.designMode === 'preserveTemplate' ||
      (initial.designMode === undefined && initial.pages.some((page) => page.templateSlideId)));
  const [baseline] = useState(() => {
    const document = session.document;
    return document &&
      Number.isSafeInteger(document.version) &&
      document.version > 0 &&
      /^[a-f0-9]{64}$/.test(document.digest)
      ? { baseVersion: document.version, baseDigest: document.digest }
      : undefined;
  });
  const [title, setTitle] = useState(initial.title);
  const [pages, setPages] = useState<PageDraft[]>(initial.pages.map(pageDraft));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const slides = session.document?.result?.inspect?.slides ?? [];
  const sheets = session.document?.result?.inspect?.sheets ?? [];
  const layouts = session.document?.result?.inspect?.layouts ?? session.capabilities?.layouts ?? [];
  const renderSlide = useMemo(
    () => createOfficeSlideRenderer(session.document),
    [session.document]
  );
  const update = (index: number, change: Partial<PageDraft>) =>
    setPages((items) =>
      items.map((item, position) => (position === index ? { ...item, ...change } : item))
    );
  const save = async () => {
    if (
      !title.trim() ||
      !pages.length ||
      pages.some((page) => !page.title.trim() || !page.purpose.trim())
    ) {
      setError('请填写文档主题和每页的主题、内容目标。');
      return;
    }
    setSaving(true);
    setError('');
    const fields = ['title', 'purpose', 'layout', 'templateSlideId', 'templateSheetId'] as const;
    const changes = pages.flatMap((page) => {
      if (page.originalIndex === undefined) return [];
      const before = initial.pages[page.originalIndex];
      const changed = Object.fromEntries(
        fields
          .filter((key) => page[key] !== before[key])
          .map((key) => [
            key,
            key === 'layout' || key === 'templateSheetId' ? (page[key] ?? '') : page[key]
          ])
      );
      return Object.keys(changed).length ? [{ pageIndex: page.originalIndex + 1, ...changed }] : [];
    });
    const outline = {
      ...(title !== initial.title ? { title } : {}),
      pages: changes,
      appendPages: pages
        .filter((page) => page.originalIndex === undefined)
        .map((page) => ({
          title: page.title,
          purpose: page.purpose,
          layout: page.layout,
          templateSlideId: page.templateSlideId,
          templateSheetId: page.templateSheetId
        })),
      removePages: initial.pages.flatMap((_, index) =>
        pages.some((page) => page.originalIndex === index) ? [] : [index + 1]
      )
    };
    if (
      title === initial.title &&
      !changes.length &&
      !outline.appendPages.length &&
      !outline.removePages.length
    ) {
      onClose();
      return;
    }
    const saved = await session.run(
      'updateoutline',
      templateOutline
        ? {
            ...baseline,
            outline: {
              title,
              designMode: 'preserveTemplate',
              pages: pages.map(({ title, purpose, templateSlideId }) => ({
                title,
                purpose,
                templateSlideId
              }))
            }
          }
        : { outline }
    );
    setSaving(false);
    if (saved) onClose();
    else setError('大纲暂未保存，填写的内容已保留，请重试。');
  };
  const move = (index: number, offset: number) => {
    setPages((items) => {
      const next = [...items];
      const other = index + offset;
      // Keep original page addresses while swapping only pending instructions.
      next[index] = { ...items[other], originalIndex: items[index].originalIndex };
      next[other] = { ...items[index], originalIndex: items[other].originalIndex };
      return next;
    });
  };
  return (
    <Modal
      open
      title={interfaceCopy('模板与生成大纲')}
      overlaySize="standard"

      onCancel={onClose}
      onOk={() => void save()}
      okText={interfaceCopy('保存大纲')}
      cancelText={interfaceCopy('取消')}
      confirmLoading={saving}
      cancelButtonProps={{ disabled: saving }}
      closable={!saving}
      keyboard={!saving}
      mask={{ closable: !saving }}
    >
      {generation.templateName ? (
        <p>
          {interfaceCopy('当前模板：')}
          {generation.templateName}
        </p>
      ) : null}
      <label>
        {interfaceCopy('文档主题')}
        <Input
          aria-label={interfaceCopy('大纲文档主题')}
          value={title}
          maxLength={1024}
          disabled={saving}
          onChange={(event) => setTitle(event.target.value)}
        />
      </label>
      <ol className="office-outline-editor">
        {pages.map((page, index) => {
          const completed =
            page.originalIndex !== undefined && page.originalIndex < initial.completedPages;
          const templateExists = slides.some((slide) => slide.slideId === page.templateSlideId);
          return (
            <li key={page.originalIndex ?? `new-${index}`}>
              <header>
                <strong>
                  {index + 1}.{' '}
                  {generation.format === 'xlsx' ? interfaceCopy('工作表') : interfaceCopy('内容页')}
                </strong>
                <span>{completed ? interfaceCopy('已生成') : interfaceCopy('待生成')}</span>
                {!completed ? (
                  <>
                    <Button
                      type="text"
                      aria-label={interfaceCopy('上移大纲第 {{v0}} 页', { v0: index + 1 })}
                      disabled={saving || index <= initial.completedPages}
                      icon={<ArrowUp size={14} />}
                      onClick={() => move(index, -1)}
                    />
                    <Button
                      type="text"
                      aria-label={interfaceCopy('下移大纲第 {{v0}} 页', { v0: index + 1 })}
                      disabled={saving || index === pages.length - 1}
                      icon={<ArrowDown size={14} />}
                      onClick={() => move(index, 1)}
                    />
                    <ConfirmActionButton
                      type="text"
                      aria-label={interfaceCopy('移除大纲第 {{v0}} 页', { v0: index + 1 })}
                      disabled={saving || pages.length === 1}
                      icon={<Trash2 size={14} />}
                      onConfirm={() =>
                        setPages((items) => items.filter((_, position) => position !== index))
                      }
                    />
                  </>
                ) : null}
              </header>
              <label>
                {interfaceCopy('内容主题')}
                <Input
                  aria-label={interfaceCopy('大纲第 {{v0}} 页主题', { v0: index + 1 })}
                  value={page.title}
                  maxLength={generation.format === 'pptx' ? 64 : 1024}
                  disabled={saving || (completed && templateOutline)}
                  onChange={(event) => update(index, { title: event.target.value })}
                />
              </label>
              <label>
                {interfaceCopy('内容目标')}
                <Input.TextArea
                  aria-label={interfaceCopy('大纲第 {{v0}} 页目标', { v0: index + 1 })}
                  value={page.purpose}
                  maxLength={2000}
                  autoSize={{ minRows: 2, maxRows: 5 }}
                  disabled={saving || (completed && templateOutline)}
                  onChange={(event) => update(index, { purpose: event.target.value })}
                />
              </label>
              {generation.format === 'xlsx' ? (
                <label>
                  {interfaceCopy('工作表格式模板')}
                  <Select
                    aria-label={interfaceCopy('大纲第 {{v0}} 页工作表模板', { v0: index + 1 })}
                    value={page.templateSheetId ?? ''}
                    disabled={saving}
                    options={[
                      { value: '', label: interfaceCopy('常规表格') },
                      ...(!sheets.some((sheet) => sheet.sheetId === page.templateSheetId) &&
                      page.templateSheetId
                        ? [
                            {
                              value: page.templateSheetId,
                              label:
                                initial.pages[page.originalIndex ?? -1]?.templateSheetName ||
                                interfaceCopy('已选工作表格式')
                            }
                          ]
                        : []),
                      ...sheets.map((sheet) => ({ value: sheet.sheetId, label: sheet.name }))
                    ]}
                    onChange={(templateSheetId: string) => update(index, { templateSheetId })}
                  />
                  <small>
                    {interfaceCopy(
                      '沿用表头、首个数据行格式、行高和列宽；本页主题、数据与公式按大纲生成。'
                    )}
                  </small>
                </label>
              ) : null}
              {generation.format === 'docx' ? (
                <p className="office-outline-template-note">
                  {interfaceCopy(
                    '沿用当前文档的纸张、页边距和标题/正文样式。正文结构与内容由本页目标决定。'
                  )}
                </p>
              ) : null}
              {generation.designMode === 'newTheme' && layouts.length ? (
                <label>
                  {interfaceCopy('版式')}
                  <Select
                    aria-label={interfaceCopy('大纲第 {{v0}} 页版式', { v0: index + 1 })}
                    value={page.layout}
                    placeholder={interfaceCopy('沿用生成方案')}
                    disabled={saving}
                    options={outlineLayouts(layouts, page.layout).map((value) => ({
                      value,
                      label: officeSlideLayoutLabels[value] ?? value
                    }))}
                    onChange={(layout: string) => update(index, { layout })}
                  />
                </label>
              ) : null}
              {templateOutline || generation.designMode === 'preserveTemplate' ? (
                <label>
                  {interfaceCopy('模板页')}
                  <Select
                    aria-label={interfaceCopy('大纲第 {{v0}} 页模板', { v0: index + 1 })}
                    value={page.templateSlideId}
                    disabled={saving || (completed && templateOutline)}
                    options={[
                      ...(!templateExists && page.templateSlideId
                        ? [
                            {
                              value: page.templateSlideId,
                              label: completed
                                ? interfaceCopy('沿用本页模板')
                                : interfaceCopy('原模板页')
                            }
                          ]
                        : []),
                      ...slides.map((slide, order) => ({
                        value: slide.slideId,
                        label: interfaceCopy('第 {{v0}} 页 · {{v1}}', {
                          v0: order + 1,
                          v1:
                            slide.elements.find((element) => element.text)?.text ||
                            interfaceCopy('模板页')
                        })
                      }))
                    ]}
                    onChange={(templateSlideId: string) => update(index, { templateSlideId })}
                  />
                  {templateExists && page.templateSlideId ? (
                    <OfficeTemplatePreview
                      slideId={page.templateSlideId}
                      renderSlide={renderSlide}
                    />
                  ) : null}
                </label>
              ) : null}
            </li>
          );
        })}
      </ol>
      <Button
        disabled={saving || pages.length >= 30}
        icon={<Plus size={14} />}
        onClick={() =>
          setPages((items) =>
            items.length >= 30
              ? items
              : [
                  ...items,
                  {
                    title: '',
                    purpose: '',
                    ...(templateOutline || generation.designMode === 'preserveTemplate'
                      ? { templateSlideId: slides[0]?.slideId }
                      : {})
                  }
                ]
          )
        }
      >
        {interfaceCopy('增加')}
        {generation.format === 'xlsx' ? interfaceCopy('工作表') : interfaceCopy('内容页')}
      </Button>
      {error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
    </Modal>
  );
}
