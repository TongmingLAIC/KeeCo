import { useState, type ReactNode } from 'react';
import { ArrowUpRight, LayoutGrid, Newspaper } from 'lucide-react';
import {
  pluginDeliveryDocumentKinds,
  pluginDeliveryDocumentSchema,
  pluginDeliveryLayouts,
  type PluginDeliveryDocument,
  type PluginDeliveryItem,
  type PluginDeliveryLayout,
  type PluginDeliverySource
} from '@keeco/contracts';
import { Button, Disclosure, IconButton } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  AttachmentDownload,
  SessionImage,
  attachmentDownloadUrl,
  type DeliveryMedia
} from './SessionMedia';
import { KnowledgeDelivery } from '@keeco/plugins/knowledge-subscription/client';
import './deliveryDocument.css';

export interface LocalDelivery {
  sessionId: string;
  time?: string | undefined;
  archived: boolean;
}

const layoutNames: Record<PluginDeliveryLayout, string> = {
  paper: '报纸版式',
  cards: '卡片版式'
};
const layoutIcons: Record<PluginDeliveryLayout, ReactNode> = {
  paper: <Newspaper size={18} aria-hidden="true" />,
  cards: <LayoutGrid size={18} aria-hidden="true" />
};
/** A person's layout choice outlives the document that suggested otherwise. */
const PREFERENCE = 'tlaic.app.deliveryLayout';
/** Bodies past this length start folded in the cards layout. */
const FOLDED_RUNES = 160;

/** Only a document the host can lay out replaces the Markdown copy. */
export function deliveryPublication(value: unknown): PluginDeliveryDocument | null {
  if (!value || typeof value !== 'object') return null;
  const parsed = pluginDeliveryDocumentSchema.safeParse(value);
  return parsed.success &&
    (pluginDeliveryDocumentKinds as readonly string[]).includes(parsed.data.kind)
    ? parsed.data
    : null;
}

function rememberedLayout(): PluginDeliveryLayout | null {
  try {
    const value = localStorage.getItem(PREFERENCE);
    return pluginDeliveryLayouts.find((layout) => layout === value) ?? null;
  } catch {
    return null;
  }
}

/** Calendar day of a timestamp in its own zone; anything undated stays unmentioned. */
const calendarDate = (value: string | undefined) => /^\d{4}-\d{2}-\d{2}/.exec(value ?? '')?.[0];

const paragraphs = (body: string) =>
  body
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/\s*\n\s*/g, ' ').trim())
    .filter(Boolean);

const story = (body: string) =>
  paragraphs(body).map((paragraph, at) => <p key={at}>{paragraph}</p>);

/** A long body starts folded; its headline and sources stay visible above and below it. */
function FoldedBody({ text, children }: { text: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const foldable = [...text].length > FOLDED_RUNES;
  return (
    <>
      <div className="sess-pub-body" data-folded={foldable && !open ? true : undefined}>
        {children}
      </div>
      {foldable && (
        <Button
          type="link"
          inline
          className="sess-pub-unfold"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? copy('收起') : copy('展开全文')}
        </Button>
      )}
    </>
  );
}

function Citation({ source }: { source: PluginDeliverySource }) {
  const meta = [source.publisher, calendarDate(source.publishedAt)].filter(Boolean).join(' · ');
  return (
    <li>
      <a className="sess-pub-citation" href={source.url} target="_blank" rel="noopener noreferrer">
        <span className="sess-pub-citation-key">{source.id}</span>
        <span className="sess-pub-citation-text">
          {meta && <span className="sess-pub-citation-meta">{meta}</span>}
          <span className="sess-pub-citation-title">{source.title || source.url}</span>
        </span>
        <ArrowUpRight size={16} aria-hidden="true" />
      </a>
    </li>
  );
}

/** A delivered document as a publication: masthead, stories and cited originals, in a selectable layout. */
export function DeliveryDocument({
  document,
  title,
  brief,
  media
}: {
  document: PluginDeliveryDocument;
  title: string;
  media?: DeliveryMedia;
  brief?: LocalDelivery & {
    planId?: string | undefined;
    artifactId: string;
    installationId: string;
  };
}) {
  const [choice, setChoice] = useState<PluginDeliveryLayout | null>(rememberedLayout);
  const suggested = pluginDeliveryLayouts.find((layout) => layout === document.layout);
  const layout = choice ?? suggested ?? 'paper';
  const sources = new Map(document.sources.map((source) => [source.id, source]));
  const cited = (item: PluginDeliveryItem) =>
    [...new Set(item.sources)].flatMap((id) => sources.get(id) ?? []);
  const meta = [
    calendarDate(document.date),
    document.items.length > 1 ? `${document.items.length} ${copy('条')}` : '',
    document.sources.length ? `${document.sources.length} ${copy('个来源')}` : ''
  ]
    .filter(Boolean)
    .join(' · ');
  const copyFile = media?.mediaType === 'text/markdown' && media.fileName ? media : undefined;
  const choose = (next: PluginDeliveryLayout) => {
    setChoice(next);
    try {
      localStorage.setItem(PREFERENCE, next);
    } catch {
      // Without storage the choice still holds for this reading.
    }
  };
  const controls = (
    <div className="sess-pub-layouts" role="group" aria-label={copy('版式')}>
      {pluginDeliveryLayouts.map((option) => (
        <IconButton
          key={option}
          type="text"
          label={copy(layoutNames[option])}
          icon={layoutIcons[option]}
          active={layout === option}
          aria-pressed={layout === option}
          onClick={() => choose(option)}
        />
      ))}
    </div>
  );
  const body = (
    <ol className="sess-pub-items">
      {document.items.map((item, index) => {
        const citations = cited(item);
        const image = item.image && (
          <SessionImage
            src={attachmentDownloadUrl(item.image.artifactId)}
            caption={
              item.image.credit ? copy('配图：{{v0}}', { v0: item.image.credit }) : copy('来源配图')
            }
          />
        );
        return (
          <li key={index} className="sess-pub-item">
            <div className="sess-pub-item-head">
              {document.items.length > 1 && (
                <span className="sess-pub-number" aria-hidden="true">
                  {String(index + 1).padStart(2, '0')}
                  {layout === 'cards' && (
                    <small>/{String(document.items.length).padStart(2, '0')}</small>
                  )}
                </span>
              )}
              <div className="sess-pub-item-titles">
                {item.tag && <span className="sess-pub-tag">{item.tag}</span>}
                <h4 className="sess-pub-headline">{item.headline}</h4>
                {item.deck && <p className="sess-pub-item-deck">{item.deck}</p>}
              </div>
              {brief &&
                layout === 'paper' &&
                citations.map((source) => (
                  <a
                    key={source.id}
                    href={source.url}
                    title={source.title || source.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="brief-origin"
                  >
                    {source.publisher || source.title || source.id}
                    <ArrowUpRight size={14} aria-hidden />
                  </a>
                ))}
            </div>
            {brief && layout === 'paper' && image ? (
              <Disclosure className="brief-photo">
                <Disclosure.Summary>{copy('查看配图')}</Disclosure.Summary>
                {image}
              </Disclosure>
            ) : (
              image
            )}
            {layout === 'cards' ? (
              <FoldedBody text={item.body}>{story(item.body)}</FoldedBody>
            ) : (
              <div className="sess-pub-body">{story(item.body)}</div>
            )}
            {(!brief || layout === 'cards') && citations.length > 0 && (
              <div className="sess-pub-citations">
                <span className="sess-pub-citations-label">{copy('来源')}</span>
                <ul className="sess-pub-citation-list">
                  {citations.map((source) => (
                    <Citation key={source.id} source={source} />
                  ))}
                </ul>
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
  if (brief)
    return (
      <section
        className="sess-message-bubble sess-delivery sess-pub"
        data-layout={layout}
        aria-label={title}
        data-subscription
      >
        <KnowledgeDelivery
          delivery={brief}
          document={document}
          controls={controls}
          downloads={
            copyFile && (
              <AttachmentDownload id={copyFile.artifactId} name={copyFile.fileName}>
                {copy('下载简报')}
              </AttachmentDownload>
            )
          }
          citations={
            <>
              <ul className="sess-pub-citation-list">
                {document.sources.map((source) => (
                  <Citation key={source.id} source={source} />
                ))}
              </ul>
              {media?.evidenceId && (
                <AttachmentDownload id={media.evidenceId}>{copy('来源证据')}</AttachmentDownload>
              )}
            </>
          }
        >
          {body}
        </KnowledgeDelivery>
      </section>
    );
  return (
    <section
      className="sess-message-bubble sess-delivery sess-pub"
      data-layout={layout}
      aria-label={title}
    >
      <header className="sess-pub-masthead">
        <div className="sess-pub-masthead-text">
          {media?.name && <span className="sess-pub-brand">{media.name}</span>}
          {meta && <span className="sess-pub-meta">{meta}</span>}
        </div>
        {controls}
      </header>
      <div className="sess-pub-head">
        <h3 className="sess-pub-title">{document.title}</h3>
        {document.deck && <p className="sess-pub-deck">{document.deck}</p>}
      </div>
      {body}
      {(copyFile || media?.evidenceId) && (
        <footer className="sess-pub-footer">
          {copyFile && (
            <AttachmentDownload id={copyFile.artifactId} name={copyFile.fileName}>
              {copy('下载简报')}
            </AttachmentDownload>
          )}
          {media?.evidenceId && (
            <AttachmentDownload id={media.evidenceId}>{copy('来源证据')}</AttachmentDownload>
          )}
        </footer>
      )}
    </section>
  );
}
