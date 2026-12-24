import { apiCommand } from '@keeco/shared/api/client';
import type { ProjectSessionPage, ProjectSessionQuery } from '@keeco/contracts';

type Pending = {
  query: ProjectSessionQuery;
  resolve: (page: Extract<ProjectSessionPage, { ok: true }>) => void;
  reject: (error: unknown) => void;
};
export class ProjectSessionReadError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}
/** Coalesce one render's expanded project groups without retaining an identity cache. */
export function createProjectSessionReader(
  send: (queries: ProjectSessionQuery[]) => Promise<{ pages: ProjectSessionPage[] }>
) {
  let pending: Pending[] = [];
  let scheduled = false;
  const flush = async () => {
    const work = pending;
    pending = [];
    scheduled = false;
    const chunks: Pending[][] = [];
    for (const item of work) {
      let chunk = chunks.at(-1);
      if (
        !chunk ||
        chunk.length === 32 ||
        chunk.reduce((count, entry) => count + entry.query.projectIds.length, 0) +
          item.query.projectIds.length >
          200
      ) {
        chunk = [];
        chunks.push(chunk);
      }
      chunk.push(item);
    }
    await Promise.all(
      chunks.map(async (chunk) => {
        try {
          const result = await send(chunk.map((item) => item.query));
          if (result.pages.length !== chunk.length)
            throw new Error('项目会话读取结果不完整，请重试。');
          chunk.forEach((item, index) => {
            const page = result.pages[index]!;
            if (page.ok) item.resolve(page);
            else item.reject(new ProjectSessionReadError(page.error.code, page.error.message));
          });
        } catch (error) {
          chunk.forEach((item) => item.reject(error));
        }
      })
    );
  };
  return (query: ProjectSessionQuery) =>
    new Promise<Extract<ProjectSessionPage, { ok: true }>>((resolve, reject) => {
      pending.push({ query, resolve, reject });
      if (!scheduled) {
        scheduled = true;
        setTimeout(() => void flush(), 0);
      }
    });
}
export const readProjectSessionPage = createProjectSessionReader((queries) =>
  apiCommand('/api/v1/projects/session-pages', { queries })
);
