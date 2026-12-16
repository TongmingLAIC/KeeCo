import type { SessionItemView, SessionSummary } from '../session/types';
import { isOlderArtifactVersion } from '../../shared/domain/artifactPayload';

export interface HomeResult {
  session: SessionSummary;
  resourceId: string;
  versionRef: string;
}
export interface HomeThread {
  session: SessionSummary;
  kind: 'decision' | 'result' | 'conversation' | 'empty';
  heading: string;
  excerpt: string;
  pending: number;
  results: HomeResult[];
}

/** Presentation excerpts only. Never infer completion from an assistant's prose. */
export function homeExcerpt(value: unknown): string {
  return typeof value === 'string'
    ? value
        .replace(/```[\s\S]*?```/g, '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/^\s{0,3}[#>*-]+\s*/gm, '')
        .replace(/[*_`]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    : '';
}
export function conciseHomeText(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const sentence = value.match(/^[\s\S]*?[。！？!?](?:\s|$)/)?.[0]?.trim();
  if (sentence && sentence.length <= limit) return sentence;
  let end = Math.max(0, limit - 1);
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return value.slice(0, end).replace(/[，、：；\s]+$/, '') + '…';
}
export function summarizeHomeThread(
  session: SessionSummary,
  items: SessionItemView[],
  stopEpoch: number
): HomeThread {
  const ordered = [...items].sort((a, b) => Number(b.throughCursor) - Number(a.throughCursor));
  const payload = (item: SessionItemView): Record<string, unknown> =>
    item.payload && typeof item.payload === 'object'
      ? (item.payload as Record<string, unknown>)
      : {};
  const questions =
    session.lifecycle === 'open'
      ? ordered.filter((item) => {
          const p = payload(item);
          return (
            item.kind === 'question' &&
            !p.answered &&
            !['resolved', 'answered', 'cancelled', 'canceled', 'expired'].includes(
              String(p.status)
            ) &&
            !(p.blocking === 'run' && typeof p.stopEpoch === 'number' && p.stopEpoch < stopEpoch)
          );
        })
      : [];
  const reply = ordered.find(
    (item) => item.kind === 'agent_message' && homeExcerpt(payload(item).text)
  );
  const request = ordered.find(
    (item) => item.kind === 'user_message' && homeExcerpt(payload(item).text)
  );
  const results = new Map<string, HomeResult>();
  for (const item of ordered) {
    const p = payload(item);
    if (
      item.kind !== 'artifact_version' ||
      typeof p.resourceId !== 'string' ||
      typeof p.versionRef !== 'string'
    )
      continue;
    const prior = results.get(p.resourceId);
    if (!prior || isOlderArtifactVersion(prior.versionRef, p.versionRef))
      results.set(p.resourceId, { session, resourceId: p.resourceId, versionRef: p.versionRef });
  }
  const question = questions[0] ? homeExcerpt(payload(questions[0]).question) : '';
  const kind = questions.length
    ? 'decision'
    : results.size
      ? 'result'
      : request || reply
        ? 'conversation'
        : 'empty';
  // File outcomes are described by their resource metadata in the view. A reply
  // such as "已写好，文件为…（A4，6段…）" is not a homepage headline.
  const title = session.title.trim();
  const requestText = request ? homeExcerpt(payload(request).text) : '';
  return {
    session,
    kind,
    heading:
      kind === 'decision'
        ? conciseHomeText(question || '有个问题需要你确认', 64)
        : kind === 'conversation'
          ? conciseHomeText(
              requestText || (title && title !== '未命名会话' ? title : '上次的讨论'),
              42
            )
          : '',
    excerpt:
      kind === 'conversation' && reply ? conciseHomeText(homeExcerpt(payload(reply).text), 84) : '',
    pending: questions.length,
    results: [...results.values()]
  };
}
export function recentHomeResults(threads: HomeThread[]): HomeResult[] {
  const results = new Map<string, HomeResult>();
  for (const thread of [...threads].sort((a, b) =>
    b.session.updatedAt.localeCompare(a.session.updatedAt)
  )) {
    for (const result of thread.results) {
      const prior = results.get(result.resourceId);
      if (!prior || isOlderArtifactVersion(prior.versionRef, result.versionRef))
        results.set(result.resourceId, result);
    }
  }
  return [...results.values()];
}
export const homeSessionLink = (session: SessionSummary) =>
  `/session/${encodeURIComponent(session.id)}`;
export const homeResultLink = (result: HomeResult) =>
  `${homeSessionLink(result.session)}?${new URLSearchParams({ highlightResource: result.resourceId, highlightVersion: result.versionRef })}`;
