let sentences: Intl.Segmenter | undefined;
let locale: string | undefined;

export function pluginSummary(description: string, language: string): string {
  if (!description || typeof Intl.Segmenter !== 'function') return description;
  if (!sentences || locale !== language) {
    sentences = new Intl.Segmenter(language, { granularity: 'sentence' });
    locale = language;
  }
  return sentences.segment(description).containing(0)?.segment.trim() || description;
}
