import { z } from 'zod';
import { historyContentDigest } from '@keeco/agent-runtime/portable';
import type { MobileSessionTools } from '../../composition/slots/mobile.host.js';
import { sessionProgressTools } from './progress-tools.js';
import { sessionAttachmentReader } from './attachment-tool.js';
import { toolEvidenceOwner } from './failure-readback.js';
import { boundedEvidenceParameters, evidencePage } from './evidence-page.js';

export function mobileSessionTools({
  permissions,
  runs,
  available,
  internal,
  goalCompletionPreflight,
  readAttachment,
  assertDeviceReadback
}: MobileSessionTools) {
  const tools = sessionProgressTools({ store: runs, goalCompletionPreflight });
  if (readAttachment) {
    const read = readAttachment;
    const schema = sessionAttachmentReader.schema
      .pick({ attachmentId: true, digest: true })
      .extend({
        // Preserve the exact declared arguments until authorization has checked their digest.
        mode: z.literal('structure').optional(),
        target: z
          .strictObject({
            offset: z.number().int().nonnegative().optional(),
            maxCharacters: z.number().int().min(1).max(65536).optional()
          })
          .optional()
      });
    tools.push({
      id: sessionAttachmentReader.id,
      sessionRole: sessionAttachmentReader.sessionRole,
      sideEffect: 'none',
      parallelRead: false,
      display: {
        ...sessionAttachmentReader.display,
        summary: {
          zh: '分段读取本次会话中提供的文本和 Office 文档。',
          en: 'Read text and Office documents supplied in this conversation in sections.'
        }
      },
      description:
        'Read the next text range of an attached text, JSON, DOCX, XLSX or PPTX file. Use its attachmentId, digest=contentDigest and target.offset=nextOffset in UTF-16 units. Follow nextOffset until all requested ranges are covered. Report remaining gaps in sourceCoverage.',
      schema,
      async run(args, run, signal) {
        const request = schema.parse(args);
        // An owner can have unrelated drafts. Only a sealed input in this run can authorize a range.
        if (
          !run.input.sessionContext?.sections.some(
            (section) =>
              section.role === 'input' &&
              section.inputId &&
              section.contentParts?.some(
                (part) =>
                  part.type === 'text' &&
                  part.source?.kind === 'attachment' &&
                  part.source.processing &&
                  part.source.attachmentId === request.attachmentId &&
                  part.source.digest === request.digest
              )
          )
        )
          throw new Error('attachment_not_in_session');
        return read(run, { ...request, mode: 'structure', target: request.target ?? {} }, signal);
      }
    });
  }
  const readTools = new Set(
    [...tools, ...available]
      .filter(
        (tool) =>
          tool.sideEffect === 'none' &&
          toolEvidenceOwner(tool.id) === 'run' &&
          !internal.has(tool.id)
      )
      .map((tool) => tool.id)
  );
  if (readTools.size)
    tools.push({
      id: 'agent.result',
      sideEffect: 'none',
      parallelRead: false,
      description:
        'Read a page of an original read result from this task. Use the callId and expectedDigest from a preview only if details are needed. Follow nextOffset only as needed.',
      schema: z.strictObject({
        callId: z.string().min(1),
        part: z.enum(['result']).default('result'),
        expectedDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        offset: z.number().int().nonnegative().default(0),
        maxCharacters: z.number().int().positive().optional()
      }),
      async run(input, run, signal) {
        signal?.throwIfAborted();
        const evidence = await runs.readToolEvidence(run.id, String(input.callId));
        if (
          !evidence?.arguments ||
          !readTools.has(evidence.tool) ||
          !run.binding?.tools.some((pin) => pin.capability === evidence.tool) ||
          historyContentDigest(evidence.result.content) !== input.expectedDigest
        )
          throw new Error('tool_evidence_changed_or_unavailable');
        const args: unknown = JSON.parse(evidence.arguments.content);
        if (!args || typeof args !== 'object' || Array.isArray(args))
          throw new Error('tool_arguments_unavailable');
        const originalCallId = evidence.callId.replace(/^tool:/u, '');
        if (evidence.tool.startsWith('device.')) {
          if (!assertDeviceReadback) throw new Error('device_tool_authorization_unavailable');
          await assertDeviceReadback(run, evidence.tool, async () => {
            let cursor = 0;
            for (;;) {
              const page = await runs.listEvents(run.id, cursor, 100);
              signal?.throwIfAborted();
              const access = page.events.find(
                (event) =>
                  event.type === 'device.access' &&
                  event.payload.callId === originalCallId &&
                  'device.' + String(event.payload.action) === evidence.tool
              );
              if (access) return access.payload.scope;
              if (page.cursor <= cursor || page.cursor >= page.head) return;
              cursor = page.cursor;
            }
          });
        }
        await permissions.assertCall(
          run,
          evidence.tool,
          args as Record<string, unknown>,
          originalCallId
        );
        signal?.throwIfAborted();
        return evidencePage(
          evidence.result.content,
          boundedEvidenceParameters(input, true),
          undefined,
          {
            callId: evidence.callId,
            tool: evidence.tool,
            part: 'result',
            contentDigest: input.expectedDigest,
            encoding: evidence.result.encoding,
            rangeUnit: 'utf16-code-units'
          }
        );
      }
    });
  return { tools, readTools };
}
