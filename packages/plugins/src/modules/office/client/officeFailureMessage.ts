import { ApiError } from '@keeco/shared/api/errors';

export function officeFailureMessage(reason: unknown, fallback = '文档操作失败') {
  const code =
    reason instanceof ApiError &&
    reason.body &&
    typeof reason.body === 'object' &&
    'code' in reason.body
      ? reason.body.code
      : undefined;
  if (code === 'unsupported_feature') return '文件含有当前不支持编辑的结构';
  if (code === 'document_state_limit')
    return '文档历史与保存回执已达到本地写入容量上限。请更新 KeeCo 后重试';
  if (code === 'identity_conflict')
    return '同一附件已有多份独立编辑文档，所有内容均已保留。请从原文档入口核对后再合并。';
  if (code === 'operation_invalid' || code === 'invalid_request') {
    // The kernel writes deliberate user-facing guidance for a few rejected
    // operations — the text-overflow guard names the object and its line
    // budget. Surface those verbatim; the remaining invalid-request messages
    // are developer-facing English and stay behind the generic retry line.
    const body = reason instanceof ApiError ? reason.body : undefined;
    const bodyMessage =
      body && typeof body === 'object' && 'message' in body
        ? String((body as { message: unknown }).message ?? '')
        : '';
    const message = bodyMessage || (reason instanceof Error ? reason.message : '');
    return /[㐀-鿿]/u.test(message) ? message : '修改内容无法提交，请检查所选内容后重试';
  }
  if (code === 'permission_denied' || code === 'forbidden') return '当前没有操作这份文件的权限';
  if (reason instanceof Error) {
    if (reason.message === 'office_document_changed')
      return '文档已切换或内容已变化，请重新打开这份文档。';
    if (reason.message === 'Missing document identity')
      return '缺少文档标识，无法打开这份文档，请重新选择文件。';
    return reason.message;
  }
  return fallback;
}
