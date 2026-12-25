/** Lossless mapping of one kernel message into the governed transcript. */
import type {
  DriverTranscriptEntry,
  DriverTranscriptToolCall,
  ModelContentPart
} from '@keeco/agent-runtime';
import type { ContentBlock, GenerateOptions } from '@keeco/harness/runtime/types';

/**
 * Content the governed pipeline cannot carry: the block type and role
 * are named in the refusal — never silently converted to empty text.
 */
export class UnsupportedContentError extends Error {
  constructor(
    readonly blockType: string,
    readonly role: string
  ) {
    super(
      `governed model pipeline cannot carry '${blockType}' blocks in ${role} messages; refusing the dispatch rather than dropping content`
    );
    this.name = 'UnsupportedContentError';
  }
}

/** Partial replies that a later request continues, and what the last one used. */
export function interruptedReplies(messages: GenerateOptions['messages']) {
  let previousOutputTokens: number | undefined;
  const interrupted = new Set<string>();
  for (const message of messages) {
    if (message.role === 'assistant' || message.source?.kind === 'user')
      previousOutputTokens = undefined;
    if (message.source?.kind === 'runtime-notice' && message.source.outputRecovery) {
      const recovery = message.source.outputRecovery;
      interrupted.add(recovery.afterMessageId);
      previousOutputTokens = recovery.previousOutputTokens;
    }
  }
  return { interrupted, previousOutputTokens };
}

/** One message as transcript entries. Trusted text joins the instructions instead. */
export function mapMessage(
  message: GenerateOptions['messages'][number],
  options: Pick<GenerateOptions, 'provider' | 'model'>,
  interrupted: ReadonlySet<string>,
  instructions: string[]
): DriverTranscriptEntry[] {
  const role = (message as { role?: unknown }).role;
  const blocks = contentBlocks(message);
  switch (role) {
    case 'system':
    case 'developer':
      // System-prompt and developer text join the trusted instructions;
      // developer tool-change blocks are projection artifacts the runtime
      // should have consumed — reaching the adapter raw is a refusal.
      for (const block of blocks) {
        if (block.type !== 'text') throw new UnsupportedContentError(block.type, role);
        instructions.push(block.text);
      }
      return [];
    case 'user':
      return [{ role: 'user', ...mapContent(blocks, 'user') }];
    case 'assistant': {
      if (message.id && interrupted.has(message.id)) {
        const partial = blocks
          .flatMap((block) => (block.type === 'text' ? [block.text] : []))
          .join('');
        return partial.trim() ? [{ role: 'assistant', content: partial }] : [];
      }
      const reasoning: string[] = [];
      const toolCalls: DriverTranscriptToolCall[] = [];
      for (const block of blocks) {
        if (block.type === 'tool-call')
          toolCalls.push({ id: block.id, name: block.name, arguments: block.arguments });
        else if (block.type === 'text' || block.type === 'image' || block.type === 'file') continue;
        else if (block.type === 'reasoning') {
          // Replay only to the route/model that produced this assistant turn.
          // Protocol adapters decide how this separate field is represented.
          if (
            message.source?.kind === 'model' &&
            message.source.provider === options.provider &&
            message.source.model === options.model
          )
            reasoning.push(block.text);
        } else throw new UnsupportedContentError(block.type, 'assistant');
      }
      return [
        {
          role: 'assistant',
          ...mapContent(
            blocks.filter((block) => block.type !== 'tool-call' && block.type !== 'reasoning'),
            'assistant'
          ),
          ...(toolCalls.length ? { toolCalls } : {}),
          ...(reasoning.length ? { reasoning: reasoning.join('') } : {})
        }
      ];
    }
    case 'tool': {
      const callId =
        (message as { toolCallId?: unknown }).toolCallId ??
        (message as { source?: { callId?: unknown } }).source?.callId;
      return [
        {
          role: 'tool',
          ...mapContent(blocks, 'tool'),
          ...(typeof callId === 'string' ? { toolCallId: callId } : {}),
          ...(message.role === 'tool' && message.isError === true ? { isError: true } : {})
        }
      ];
    }
    default:
      throw new UnsupportedContentError(String(role), '(unknown role)');
  }
}

export function contentBlocks(message: unknown): readonly ContentBlock[] {
  const content = (message as { content?: unknown }).content;
  if (Array.isArray(content)) return content as ContentBlock[];
  return [];
}

/** Keep durable media references; the bound client resolves bytes under the Run principal. */
function mapContent(
  blocks: readonly ContentBlock[],
  role: string
): Pick<DriverTranscriptEntry, 'content' | 'contentParts'> {
  const parts: ModelContentPart[] = [];
  for (const block of blocks) {
    if (block.type === 'text') parts.push({ type: 'text', text: block.text });
    else if (block.type === 'reasoning' && role === 'tool') continue;
    else if (block.type === 'image' || block.type === 'file') {
      if (block.type === 'image' && block.offloaded) {
        parts.push({
          type: 'text',
          text: `Historical image unloaded. To show it, use ![caption](/api/v1/agent-attachments/download?attachmentId=${encodeURIComponent(block.attachment.attachmentId)}). Read the attachment only to inspect its contents.`
        });
        continue;
      }
      const mime = block.attachment.mimeType ?? 'application/octet-stream';
      parts.push({
        type:
          block.type === 'image'
            ? 'image'
            : mime.startsWith('audio/')
              ? 'audio'
              : mime.startsWith('video/')
                ? 'video'
                : 'file',
        source: {
          kind: 'attachment',
          attachmentId: block.attachment.attachmentId,
          mediaType: mime,
          byteSize: block.attachment.byteSize,
          name: block.attachment.name,
          ...(block.attachment.digest ? { digest: block.attachment.digest } : {})
        },
        name: block.attachment.name
      });
    } else throw new UnsupportedContentError(block.type, role);
  }
  return {
    content: parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join(''),
    ...(parts.some((part) => part.type !== 'text') ? { contentParts: parts } : {})
  };
}
