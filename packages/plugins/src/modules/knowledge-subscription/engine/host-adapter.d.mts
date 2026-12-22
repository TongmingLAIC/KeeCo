interface Brief {
  report: {
    title: string;
    items: { title: string; text: string; sources?: string[] }[];
  };
  articles: { id: string; url: string }[];
}

export function briefDocument(
  brief: Brief,
  chosen?: string
):
  | {
      kind: 'brief';
      title: string;
      date?: string;
      deck?: string;
      layout: 'paper' | 'cards';
      items: {
        headline: string;
        body: string;
        sources: string[];
        image?: { artifactId: string; credit?: string };
      }[];
      sources: {
        id: string;
        url: string;
        title?: string;
        publisher?: string;
        publishedAt?: string;
      }[];
    }
  | undefined;

export function deliverBrief(
  host: { call(operation: 'artifacts.deliver', input: Record<string, unknown>): Promise<unknown> },
  result: Brief & { markdown: { id: string }; evidence: { id: string } },
  chosen?: string
): Promise<unknown>;
