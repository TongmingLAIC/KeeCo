import {
  OfficeError,
  type DocumentCommand,
  type InsertSlideCommand,
  type ReplaceTextCommand,
  type SetTextBodyCommand
} from './protocol.js';
import { isSlideLayout, themedSlideXml, type SlideLayout } from './templates.js';
import { isOfficeThemeId } from './theme-ids.js';

import { assertOfficeControlBudget } from './resource-budget.js';

/**
 * Map common PPTX tool payloads onto the canonical command fields before
 * validation. Content is kept: an over-long bullets list becomes consecutive
 * slides, and a DOCX-style
 * replacement field becomes replaceText.text. A payload that is not one of
 * these aliases is left unchanged so validation still rejects it.
 */
export function standardizeCommands(
  commands: readonly DocumentCommand[],
  singleSlide = false
): DocumentCommand[] {
  assertOfficeControlBudget(commands);
  const used = new Set<string>();
  const tails = new Map<string, string>();
  const next: DocumentCommand[] = [];
  for (const command of commands) {
    const retargeted = retargetAfter(command, tails);
    const expanded = expand(retargeted, used, singleSlide);
    const origin = clientRefOf(retargeted);
    const tail = clientRefOf(expanded[expanded.length - 1]);
    if (origin && tail && origin !== tail) tails.set(origin, tail);
    for (const item of expanded) {
      const ref = clientRefOf(item);
      if (ref) used.add(ref);
      next.push(item);
    }
  }
  assertOfficeControlBudget(next);
  return next;
}

function expand(
  command: DocumentCommand,
  used: Set<string>,
  singleSlide: boolean
): DocumentCommand[] {
  if (command.type === 'insertSlide')
    return singleSlide ? [command] : splitInsertSlide(command, used);
  if (command.type === 'setTextBody') return [canonicalizeSetTextBody(command)];
  if (command.type === 'replaceText') return [canonicalizeReplaceText(command)];
  return [command];
}

function splitInsertSlide(command: InsertSlideCommand, used: Set<string>): InsertSlideCommand[] {
  if (isOfficeThemeId(command.theme) || command.layout === 'swimlane') return [command];
  if (!canonicalKeys(command, ['clientRef', 'title', 'afterSlideId', 'theme', 'layout', 'bullets']))
    return [command];
  const bullets = command.bullets;
  if (!Array.isArray(bullets) || bullets.some((line) => typeof line !== 'string')) return [command];
  if (!command.clientRef) return [command];
  const layout = slideLayoutOf(command);
  if (!layout) return [command];
  const legacyTheme = isOfficeThemeId(command.theme) ? 'business' : (command.theme ?? 'business');
  const fittingSize = (start: number, title: string | undefined) => {
    // Search verified fitting prefixes without constructing every possible page
    // for a large submission. Every returned candidate is checked by the renderer.
    let low = 1;
    let high = bullets.length - start;
    while (low < high) {
      const count = Math.ceil((low + high) / 2);
      try {
        themedSlideXml(title ?? '', bullets.slice(start, start + count), legacyTheme, layout);
        low = count;
      } catch (error) {
        if (!(error instanceof OfficeError)) throw error;
        high = count - 1;
      }
    }
    return low; // Renderer reports an unplaceable individual item atomically.
  };
  let size = fittingSize(0, command.title);
  if (bullets.length <= size) return [command];
  const pages: InsertSlideCommand[] = [];
  let previous = command.clientRef;
  for (let start = 0; start < bullets.length; start += size) {
    const index = pages.length;
    const title = index === 0 ? command.title : continuationTitle(command.title);
    if (index > 0) size = fittingSize(start, title);
    const clientRef =
      index === 0 ? command.clientRef : continuationRef(command.clientRef, index + 1, used);
    const page: InsertSlideCommand = {
      type: 'insertSlide',
      clientRef,
      layout,
      bullets: bullets.slice(start, start + size)
    };
    if (index === 0) {
      if (command.afterSlideId !== undefined) page.afterSlideId = command.afterSlideId;
    } else page.afterSlideId = previous;
    if (title !== undefined) page.title = title;
    if (command.theme !== undefined) page.theme = command.theme;
    pages.push(page);
    previous = clientRef;
  }
  return pages;
}

function canonicalizeSetTextBody(command: SetTextBodyCommand): DocumentCommand {
  // Empty source text is a required precondition when preserving native styles.
  if (command.stylePolicy === 'preserveRuns') return command;
  const record = command as SetTextBodyCommand & { expectedText?: unknown; text?: unknown };
  if (!canonicalKeys(record, ['elementId', 'paragraphs', 'stylePolicy', 'expectedText', 'text']))
    return command;
  if (record.expectedText !== undefined && record.expectedText !== '') return command;
  const topText = record.text;
  if (Array.isArray(record.paragraphs) && typeof topText === 'string' && topText !== '')
    return command;
  const foldedText =
    !Array.isArray(record.paragraphs) && typeof topText === 'string' ? topText : undefined;
  const droppingExpected = record.expectedText === '';
  const droppingEmptyText = topText === '';
  if (foldedText === undefined && !droppingExpected && !droppingEmptyText) return command;
  const paragraphs =
    foldedText !== undefined ? [{ runs: [{ text: foldedText }] }] : record.paragraphs;
  if (!Array.isArray(paragraphs)) return command;
  const cleaned: SetTextBodyCommand = {
    type: 'setTextBody',
    elementId: record.elementId,
    paragraphs
  };
  if (record.stylePolicy !== undefined) cleaned.stylePolicy = record.stylePolicy;
  if (record.allowOverflow) cleaned.allowOverflow = true;
  return cleaned;
}

function canonicalizeReplaceText(command: ReplaceTextCommand): DocumentCommand {
  const record = command as ReplaceTextCommand & { replacement?: unknown };
  if (!canonicalKeys(record, ['elementId', 'paragraphId', 'expectedText', 'text', 'replacement']))
    return command;
  const text = typeof record.text === 'string' ? record.text : undefined;
  const replacement = typeof record.replacement === 'string' ? record.replacement : undefined;
  if (text !== undefined && replacement !== undefined && text !== replacement) return command;
  const body = text ?? replacement;
  if (replacement !== undefined && text === undefined && typeof body === 'string') {
    const cleaned: ReplaceTextCommand = {
      type: 'replaceText',
      elementId: record.elementId,
      expectedText: record.expectedText,
      text: body
    };
    if (record.paragraphId !== undefined) cleaned.paragraphId = record.paragraphId;
    if (record.allowOverflow) cleaned.allowOverflow = true;
    return cleaned;
  }
  return command;
}

function slideLayoutOf(command: InsertSlideCommand): SlideLayout | undefined {
  if (command.layout !== undefined)
    return isSlideLayout(command.layout) ? command.layout : undefined;
  return command.bullets !== undefined ? 'bullets' : undefined;
}

function continuationTitle(title: string | undefined): string | undefined {
  if (!title) return title;
  return title + '（续）';
}

function continuationRef(base: string, start: number, used: Set<string>): string {
  for (let n = start; n < start + 1000; n += 1) {
    const suffix = `:${n}`;
    let stem = [...base];
    const room = 128 - [...suffix].length;
    if (stem.length > room) stem = stem.slice(0, Math.max(1, room));
    const ref = stem.join('') + suffix;
    if (!used.has(ref)) return ref;
  }
  throw new OfficeError(
    'operationInvalid',
    'insertSlide clientRef values could not stay unique while splitting a long bullets list.'
  );
}

function retargetAfter(command: DocumentCommand, tails: Map<string, string>): DocumentCommand {
  if (!('afterSlideId' in command) || typeof command.afterSlideId !== 'string') return command;
  const tail = tails.get(command.afterSlideId);
  if (!tail || tail === command.afterSlideId) return command;
  return { ...command, afterSlideId: tail };
}

function clientRefOf(command: DocumentCommand | undefined): string | undefined {
  if (!command || !('clientRef' in command) || typeof command.clientRef !== 'string')
    return undefined;
  return command.clientRef;
}

function canonicalKeys(command: object, allowed: readonly string[]): boolean {
  return Object.keys(command).every((key) => key === 'type' || allowed.includes(key));
}
