import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { Check, ChevronRight, Circle, FileCheck2, Layers, LoaderCircle } from 'lucide-react';
import { useState } from 'react';
import {
  officeLatestGenerationPage,
  type OfficeGeneration,
  type OfficeGenerationPage
} from './officeGeneration';
import { officeSlideLayoutLabels } from './OfficePptAdvancedTools';
import './OfficeGenerationProgress.css';

export function OfficeGenerationProgress({
  generation,
  pageIndex,
  running = false,
  failed = false,
  compact = false,
  onEditOutline,
  onRestore,
  onOpenPage
}: {
  generation: OfficeGeneration;
  pageIndex?: number;
  running?: boolean;
  failed?: boolean;
  compact?: boolean;
  onEditOutline?: () => void;
  onRestore?: ((version: number) => Promise<unknown>) | undefined;
  onOpenPage?: (page: OfficeGenerationPage, index: number) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [expanded, setExpanded] = useState(false);
  const unit = generation.format === 'xlsx' ? '工作表' : '页';
  const genericUnit = generation.format === 'xlsx' ? '工作表' : '页面';
  const pages = generation.pages.map((page, index) => ({ page, index }));
  const currentIndex = pageIndex
    ? pageIndex - 1
    : (officeLatestGenerationPage(generation)?.index ?? 0);
  return (
    <section
      className={`office-generation${compact ? ' is-compact' : ''}`}
      aria-label={interfaceCopy('逐页生成过程')}
      data-format={generation.format}
    >
      <header>
        <Layers size={16} aria-hidden />
        <strong title={generation.title}>{generation.title}</strong>
        <span>
          {generation.completedPages} / {generation.pages.length} {unit}
        </span>
        {onEditOutline ? (
          <ControlButton
            htmlType="button"
            className="office-generation-edit"
            onClick={onEditOutline}
          >
            {interfaceCopy('编辑大纲')}
          </ControlButton>
        ) : null}
        {onRestore && generation.baseVersion && generation.status !== 'completed' ? (
          <ConfirmActionButton
            size="small"
            confirmTitle={interfaceCopy('撤回到生成前？')}
            confirmContent={interfaceCopy(
              '整份文档将恢复到第 {{v0}} 版，生成开始后的手动修改也会一并撤回。',
              { v0: generation.baseVersion }
            )}
            confirmLabel={interfaceCopy('撤回')}
            onConfirm={() => onRestore(generation.baseVersion!)}
          >
            {interfaceCopy('撤回到生成前')}
          </ConfirmActionButton>
        ) : null}
        {compact ? (
          <ControlButton
            htmlType="button"
            className="office-generation-toggle"
            aria-label={expanded ? interfaceCopy('收起逐页进度') : interfaceCopy('展开逐页进度')}
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            <ChevronRight size={14} />
          </ControlButton>
        ) : null}
      </header>
      <p className="office-generation-purpose">
        {interfaceCopy('大纲 · ')}
        {generation.pages.length} {unit}
        {generation.templateName
          ? interfaceCopy(' · 模板：{{v0}}', { v0: generation.templateName })
          : ''}
      </p>
      <div
        className="office-generation-meter"
        role="progressbar"
        aria-label={interfaceCopy('已保存的页面')}
        aria-valuemin={0}
        aria-valuemax={Math.max(1, generation.pages.length)}
        aria-valuenow={generation.completedPages}
      >
        <span
          style={{
            width: `${(generation.completedPages / Math.max(1, generation.pages.length)) * 100}%`
          }}
        />
      </div>
      {!pages.length ? (
        <StatusNotice as="p" tone="neutral" className="office-generation-purpose">
          {interfaceCopy('大纲中暂无内容页，可编辑大纲后继续生成。')}
        </StatusNotice>
      ) : null}
      {running ? (
        <p className="office-generation-purpose" role="status">
          <LoaderCircle size={12} className="is-spinning" aria-hidden />{' '}
          {pageIndex && pages[pageIndex - 1]
            ? interfaceCopy('正在生成第 {{v0}} {{v1}}：{{v2}}', {
                v0: pageIndex,
                v1: unit,
                v2: pages[pageIndex - 1].page.title
              })
            : interfaceCopy('正在生成{{v0}}…', { v0: genericUnit })}
        </p>
      ) : null}
      {failed ? (
        <StatusNotice as="p" tone="success" className="office-generation-purpose" role="status">
          {interfaceCopy('本次生成未完成，已保存内容保留，可以重新生成。')}
        </StatusNotice>
      ) : null}
      <ol className="office-generation-pages" hidden={compact && !expanded}>
        {pages.map(({ page, index }) => {
          const active = running && pageIndex !== undefined && index === pageIndex - 1;
          const interrupted = failed && pageIndex !== undefined && index === pageIndex - 1;
          return (
            <li
              key={`${generation.id}:${index}`}
              data-state={active ? 'running' : interrupted ? 'failed' : page.status}
            >
              <Disclosure open={(!compact && index === currentIndex) || active || interrupted}>
                <Disclosure.Summary
                  aria-label={interfaceCopy('第 {{v0}} {{v1}}：{{v2}}', {
                    v0: index + 1,
                    v1: unit,
                    v2: page.title
                  })}
                >
                  <span className="office-generation-page-number" aria-hidden>
                    {String(index + 1).padStart(2, '0')}
                  </span>
                  <span className="office-generation-page-title">
                    <span className="office-generation-page-heading">{page.title}</span>
                    <small className="office-generation-page-purpose">{page.purpose}</small>
                    {page.templateSheetName || page.templatePage || page.layout ? (
                      <span className="office-generation-page-meta">
                        {page.templateSheetName ? (
                          <small>
                            {interfaceCopy('工作表模板：')}
                            {page.templateSheetName}
                          </small>
                        ) : null}
                        {page.templatePage ? (
                          <small>
                            {interfaceCopy('模板第 ')}
                            {page.templatePage}
                            {interfaceCopy(' 页')}
                          </small>
                        ) : null}
                        {page.layout ? (
                          <small>
                            {interfaceCopy('版式：')}
                            {officeSlideLayoutLabels[page.layout] ?? page.layout}
                          </small>
                        ) : null}
                      </span>
                    ) : null}
                  </span>
                  <small className="office-generation-page-status">
                    {page.status === 'completed' ? (
                      <Check size={12} aria-hidden />
                    ) : active ? (
                      <LoaderCircle size={12} className="is-spinning" aria-hidden />
                    ) : null}
                    {page.status === 'completed'
                      ? interfaceCopy('已保存')
                      : active
                        ? interfaceCopy('正在生成')
                        : interrupted
                          ? interfaceCopy('生成未完成')
                          : interfaceCopy('待生成')}
                  </small>
                  <ChevronRight size={13} className="office-generation-chevron" aria-hidden />
                </Disclosure.Summary>
                {page.steps?.length ? (
                  <ol
                    className="office-generation-steps"
                    aria-label={interfaceCopy('第 {{v0}} {{v1}}的详细过程', {
                      v0: index + 1,
                      v1: unit
                    })}
                  >
                    {page.steps
                      .filter((step) => step.key !== 'validation')
                      .map((step) => (
                        <li key={step.key}>
                          {step.completed ? (
                            <Check size={12} aria-hidden />
                          ) : (
                            <Circle size={12} aria-hidden />
                          )}
                          <div>
                            <strong>
                              {step.key === 'commit' ? interfaceCopy('更新当前文档') : step.label}
                            </strong>
                            <p>
                              {step.key === 'commit'
                                ? interfaceCopy('本页已保存，可继续编辑')
                                : step.detail}
                            </p>
                          </div>
                        </li>
                      ))}
                  </ol>
                ) : null}
                {interrupted ? (
                  <StatusNotice
                    as="p"
                    tone="neutral"
                    className="office-generation-page-error"
                    role="status"
                  >
                    {interfaceCopy('本页尚未完成，已经保存的页面仍然保留；调整本页后可继续生成。')}
                  </StatusNotice>
                ) : null}
                {page.status === 'completed' && onOpenPage ? (
                  <ControlButton
                    htmlType="button"
                    className="office-generation-open"
                    onClick={() => onOpenPage(page, index)}
                  >
                    <FileCheck2 size={14} />
                    {interfaceCopy('打开第 ')}
                    {index + 1} {unit}
                  </ControlButton>
                ) : null}
              </Disclosure>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
