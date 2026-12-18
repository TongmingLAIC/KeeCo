import { openOfficeBytes, type BytesFormat, type PageRequest } from './officeBytesReader';
let read: ReturnType<typeof openOfficeBytes> | undefined;
self.onmessage = ({
  data
}: MessageEvent<PageRequest & { format?: BytesFormat; bytes?: Uint8Array }>) => {
  try {
    if (data.bytes && data.format) read = openOfficeBytes(data.format, data.bytes, data.overview);
    if (!read) throw new Error('文档尚未打开');
    self.postMessage({ result: read(data) });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : '文件预览失败' });
  }
};
