import { z } from 'zod';

export const sessionAttachmentReadSchema = z.strictObject({
  attachmentId: z.string().min(1),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  mode: z.enum(['structure', 'pages']).default('structure'),
  target: z.record(z.string(), z.unknown()).optional(),
  fromPage: z.number().int().min(1).optional(),
  count: z.number().int().min(1).max(4).optional()
});
export const sessionAttachmentReader = {
  id: 'session.attachment.read',
  schema: sessionAttachmentReadSchema,
  sessionRole: 'attachmentReader',
  display: {
    provider: { zh: '会话与任务协作', en: 'Sessions and tasks' },
    operation: { zh: '读取会话附件', en: 'Read a conversation attachment' },
    summary: {
      zh: '读取你提供的附件内容，包括文档结构和 PDF 页面。',
      en: 'Read attached documents and PDF pages.'
    }
  },
  webDomains: ['documents', 'sessions']
} as const;
