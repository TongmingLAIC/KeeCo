import { z } from 'zod';
import { memoryEntryChangeSchema } from '@keeco/contracts';
export const memoryWriteToolSchema = z
  .strictObject({
    intent: z
      .enum(['explicit', 'preference'])
      .describe('explicit saves something the user stated; preference saves a standing preference.')
      .default('explicit'),
    scope: z
      .enum(['global', 'team', 'personal', 'project', 'agent'])
      .describe(
        'Destination memory scope; write destinations are listed in keeco.memory-write-policy.'
      )
      .default('personal'),
    scopeId: z
      .string()
      .describe('Identifies the scope when the policy lists several; otherwise omit.')
      .optional(),
    text: z
      .string()
      .max(1_000_000)
      .describe('The Markdown memory to save. Required unless forget is true.')
      .optional(),
    forget: z
      .boolean()
      .describe(
        'Remove the memory of the selected scope instead of saving; requires intent=explicit.'
      )
      .default(false),
    entry: memoryEntryChangeSchema
      .describe(
        'Create, correct, or revoke one personal memory entry. For corrections and revocations use the current id and revision from memory.read.'
      )
      .optional()
  })
  .superRefine((value, ctx) => {
    // Mirrors the memory port's refusals (memory_text_required,
    // explicit_forget_required) so an invalid write fails with a readable field
    // violation before dispatch.
    if (value.entry) {
      if (value.scope !== 'personal' || value.text !== undefined || value.forget)
        ctx.addIssue({
          code: 'custom',
          path: ['entry'],
          message: '条目操作需要 personal 范围，且不能同时提供文档 text 或文档 forget 标志。'
        });
      if (value.entry.operation === 'revoke' && value.intent !== 'explicit')
        ctx.addIssue({
          code: 'custom',
          path: ['intent'],
          message: '撤销记忆条目需要 intent=explicit。'
        });
      return;
    }
    if (value.text === undefined && value.forget !== true)
      ctx.addIssue({
        code: 'custom',
        path: ['text'],
        message: '请提供记忆文本，或设置 forget=true 以删除匹配的记忆。'
      });
    if (value.forget === true && value.intent === 'preference')
      ctx.addIssue({
        code: 'custom',
        path: ['intent'],
        message: '遗忘需要 intent=explicit。'
      });
  });
