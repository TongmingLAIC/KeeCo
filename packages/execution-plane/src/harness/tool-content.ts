import { nativeToolReceiptLocator } from '@keeco/agent-runtime';
import type { ToolResultMessage } from '@keeco/harness/runtime/types';

/** Only the bridge's separate, call-specific locator is metadata. Preserve all other blocks. */
export function nativeResultText(message: ToolResultMessage): string | undefined {
  const [body, locator] = message.content;
  if (body?.type !== 'text') return;
  if (message.content.length === 1) return body.text;
  if (
    message.content.length === 2 &&
    locator?.type === 'text' &&
    locator.text === nativeToolReceiptLocator(message.toolCallId)
  )
    return body.text;
}
