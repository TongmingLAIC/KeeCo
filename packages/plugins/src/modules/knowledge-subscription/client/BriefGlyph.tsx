type GlyphName =
  | 'address'
  | 'ai-source'
  | 'back'
  | 'book-brand'
  | 'book-small'
  | 'book-summary'
  | 'book'
  | 'check'
  | 'chevron'
  | 'clock'
  | 'close'
  | 'code'
  | 'collect'
  | 'compose'
  | 'delivered'
  | 'done'
  | 'download'
  | 'edit-plan'
  | 'edit'
  | 'external'
  | 'find'
  | 'format'
  | 'globe-source'
  | 'globe'
  | 'history'
  | 'layers-source'
  | 'link'
  | 'manage'
  | 'more'
  | 'open'
  | 'personal'
  | 'pick'
  | 'private'
  | 'return'
  | 'schedule'
  | 'session'
  | 'source'
  | 'sources'
  | 'sparkles'
  | 'time'
  | 'trusted'
  | 'verify'
  | 'web-source'
  | 'write';

export function BriefGlyph({ name }: { name: GlyphName }) {
  return (
    <img
      alt=""
      className="brief-glyph"
      src={new URL(`./briefing/${name}.svg`, import.meta.url).href}
    />
  );
}
