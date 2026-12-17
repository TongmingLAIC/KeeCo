import { interfaceCopy } from '../interfaceCopy';

export type FileAccessFailure = 'denied' | 'missing';

export function fileAccessFailure(error: unknown): FileAccessFailure | undefined {
  if (!error || typeof error !== 'object' || !('status' in error)) return;
  const status = Number(error.status);
  if (status === 401 || status === 403) return 'denied';
  if (status === 404) return 'missing';
}

export function fileReadFailure(error: unknown) {
  const access = fileAccessFailure(error);
  const status =
    error && typeof error === 'object' && 'status' in error ? Number(error.status) : undefined;
  const message =
    access === 'denied'
      ? interfaceCopy('暂无查看权限')
      : access === 'missing'
        ? interfaceCopy('此文件已移除')
        : status === 0 || (status !== undefined && status >= 500) || !(error instanceof Error)
          ? interfaceCopy('文件暂时无法读取')
          : error.message;
  return { message, access };
}
