/** What a delivered document calls itself: its structured title, else the first heading of its copy. */
export function deliveredDocumentHeadline(
  document:
    | {
        readonly title: string;
        readonly deck?: string | undefined;
        readonly date?: string | undefined;
      }
    | undefined,
  text: string
): string {
  if (document)
    return [document.date, document.title + (document.deck ? `：${document.deck}` : '')]
      .filter(Boolean)
      .join(' ');
  return (
    /^#{1,6}\s+(.+?)\s*$/m
      .exec(text)?.[1]
      ?.replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/\\([\\#*_[\]~|])/g, '$1')
      .trim() ?? ''
  );
}
