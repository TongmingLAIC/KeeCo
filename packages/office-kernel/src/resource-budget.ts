import { OfficeError } from './protocol.js';

/** One control submission, measured in UTF-8 bytes, independent of page count. */
export const MAX_OFFICE_CONTROL_BYTES = 1_000_000;

export function assertOfficeControlBudget(value: unknown): void {
  const bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
  if (bytes > MAX_OFFICE_CONTROL_BYTES)
    throw new OfficeError(
      'operationInvalid',
      `本次提交为 ${bytes} 字节，超过处理预算 ${MAX_OFFICE_CONTROL_BYTES} 字节；请按当前文档版本分批提交。这不是文档页数或工作表数量上限，文档未保存。`
    );
}
