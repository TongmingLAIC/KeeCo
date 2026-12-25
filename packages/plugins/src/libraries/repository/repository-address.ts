import { lookup } from 'node:dns/promises';
import { resolvePublicAddress } from '@keeco/connections';
import { ProjectError } from '@keeco/session';

/** DNS may outlive cancellation; a late answer must never start Git. */
export async function resolveRepositoryAddress(host: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const resolving = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  return new Promise<string>((resolve, reject) => {
    const abort = () =>
      reject(new ProjectError('project_unavailable', '仓库地址解析已停止或超时，请重试。'));
    resolving.addEventListener('abort', abort, { once: true });
    if (resolving.aborted) abort();
    void resolvePublicAddress(host, (hostname) => lookup(hostname, { all: true, verbatim: true }))
      .then(resolve, reject)
      .finally(() => resolving.removeEventListener('abort', abort));
  });
}
