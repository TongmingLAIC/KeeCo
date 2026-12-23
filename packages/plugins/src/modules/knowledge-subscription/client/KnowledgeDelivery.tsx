import { useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Ellipsis } from 'lucide-react';
import type { PluginDeliveryDocument } from '@keeco/contracts';
import { Button, IconButton, StatusNotice } from '@keeco/components/basic';
import { PickerPopover, PickerPopoverDialog } from '@keeco/components/basic/PickerPopover';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import { briefCover } from './briefCover';
import { BriefGlyph } from './BriefGlyph';
import type { Delivery } from './deliveredBrief';
import { useKnowledgePlans } from './KnowledgeSubscriptionPlans';
import './KnowledgeDelivery.css';

const plans =
  marketPluginsPath +
  '?plugin=' +
  encodeURIComponent('@keeco/plugins/knowledge-subscription') +
  '&knowledgeView=plans';

function BriefOptions({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const trigger = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const label = copy('更多操作');
  return (
    <PickerPopover
      placement="bottomRight"
      trigger="click"
      open={open}
      onOpenChange={setOpen}
      destroyOnHidden
      afterOpenChange={(visible) => {
        if (visible) panel.current?.querySelector<HTMLElement>('button, a')?.focus();
      }}
      content={
        <PickerPopoverDialog
          id={id}
          aria-label={label}
          onDismiss={() => {
            setOpen(false);
            trigger.current?.focus();
          }}
        >
          <div className="brief-options" ref={panel}>
            {children}
          </div>
        </PickerPopoverDialog>
      }
    >
      <IconButton
        ref={trigger}
        label={label}
        hoverStyle="highlight"
        icon={<Ellipsis size={18} aria-hidden />}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        active={open}
      />
    </PickerPopover>
  );
}

export function KnowledgeDelivery({
  delivery,
  document,
  cover,
  controls,
  downloads,
  citations,
  children
}: {
  delivery: Delivery;
  document: PluginDeliveryDocument;
  cover?: ReactNode;
  controls: ReactNode;
  downloads: ReactNode;
  citations: ReactNode;
  children: ReactNode;
}) {
  const directory = useKnowledgePlans(!!delivery.planId);
  const plan = directory.data?.plans.find((row) => row.id === delivery.planId);
  const masthead = delivery.planId
    ? null
    : /^([^｜|]{1,16}报)\s*[｜|]\s*(.+)$/.exec(document.title);
  const edition = /^\d{4}-\d{2}-\d{2}/.exec(document.date ?? '')?.[0];
  const date = new Date(edition ? edition + 'T00:00:00' : (delivery.time ?? ''));
  const day =
    Number.isFinite(date.getTime()) &&
    date.toLocaleDateString(interfaceLocale(), { month: 'long', day: 'numeric' });
  const single = document.items.length === 1;
  const subject = cover
    ? null
    : [document.title, document.deck, ...document.items.map((item) => item.headline)].join('\n');
  const issue = [document.date, delivery.artifactId].join('\n');
  const print = useMemo(() => subject && briefCover(subject, issue), [subject, issue]);
  return (
    <article className="knowledge-delivery">
      <header
        className="brief-cover"
        data-illustration={print ? true : undefined}
        data-photo={cover ? true : undefined}
      >
        {cover}
        {print && (
          <img
            className="brief-print"
            src={print}
            alt=""
            width={960}
            height={400}
            loading="lazy"
            decoding="async"
            draggable={false}
          />
        )}
        <div className="brief-byline">
          <div className="brief-edition">
            <span className="brief-name" title={copy('KeeCo 内容订阅')}>
              <BriefGlyph name="book-small" />
              {plan ? (
                <Link
                  to={plans + '&knowledgePlan=' + encodeURIComponent(plan.id)}
                  title={copy('查看方案')}
                  state={
                    delivery.archived
                      ? undefined
                      : {
                          knowledgeBrief: {
                            sessionId: delivery.sessionId,
                            planId: plan.id,
                            artifactId: delivery.artifactId
                          }
                        }
                  }
                >
                  {plan.name}
                </Link>
              ) : (
                (masthead?.[1] ?? copy('图文简报'))
              )}
            </span>
            {(day || document.items.length > 0 || document.sources.length > 1) && (
              <span>
                {day && (
                  <time dateTime={edition || delivery.time} title={delivery.time}>
                    {day}
                  </time>
                )}
                {day && document.items.length > 0 && ' · '}
                {document.items.length > 0 && copy('{{v0}} 条', { v0: document.items.length })}
                {(day || document.items.length > 0) && document.sources.length > 1 && ' · '}
                {document.sources.length > 1 &&
                  copy('{{v0}} 篇原文', { v0: document.sources.length })}
              </span>
            )}
          </div>
          <BriefOptions>
            {!single && (
              <div className="brief-layout">
                {copy('版式')}
                {controls}
              </div>
            )}
            {downloads}
            {document.sources.length > 0 && (
              <div className="brief-references">
                <strong>{copy('来源')}</strong>
                {citations}
              </div>
            )}
          </BriefOptions>
        </div>
        <div className="sess-pub-head">
          <h3 className="sess-pub-title" aria-label={masthead ? document.title : undefined}>
            {masthead?.[2] ?? document.title}
          </h3>
          {document.deck && <p className="sess-pub-deck">{document.deck}</p>}
        </div>
      </header>
      {children}
      {delivery.planId && directory.isError && !delivery.archived && (
        <StatusNotice
          tone="warning"
          actions={<Button onClick={() => void directory.refetch()}>{copy('重试')}</Button>}
        >
          {copy('暂时无法读取订阅方案')}
        </StatusNotice>
      )}
    </article>
  );
}
