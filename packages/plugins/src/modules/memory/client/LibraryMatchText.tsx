export function MatchText({ text, query }: { text: string; query: string }) {
  if (!query) return text;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text
    .split(new RegExp('(' + escaped + ')', 'giu'))
    .map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part));
}
