const MAX_SEARCH_TITLE = 8192;

/** Search result titles stay inside the limit without splitting an emoji. */
export function boundedSearchTitle(title: string): string {
  if (title.length <= MAX_SEARCH_TITLE) return title;
  let end = MAX_SEARCH_TITLE;
  const code = title.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return title.slice(0, end);
}
