import { createEditSummary } from './collaboration-summary.js';
import { rebaseWordCommands, summarizeWordHumanEdits } from './docx-format.js';
import {
  isSlideObjectEditBatch,
  rebaseSlideCommands,
  summarizeSlideHumanEdits
} from './pptx-collaboration.js';
import {
  isSheetCellEditBatch,
  rebaseSheetCommands,
  summarizeSheetHumanEdits
} from './xlsx-collaboration.js';

export const officeCollaboration = {
  docx: {
    rebase: rebaseWordCommands,
    summarize: summarizeWordHumanEdits,
    // Word resolves persistent paragraph identities in the two revisions, including after undo.
    replaySafe: () => true
  },
  xlsx: {
    rebase: rebaseSheetCommands,
    summarize: summarizeSheetHumanEdits,
    replaySafe: isSheetCellEditBatch
  },
  pptx: {
    rebase: rebaseSlideCommands,
    summarize: summarizeSlideHumanEdits,
    replaySafe: isSlideObjectEditBatch
  }
};

export function isCollaborativeOfficeFormat(
  format: unknown
): format is keyof typeof officeCollaboration {
  return typeof format === 'string' && Object.hasOwn(officeCollaboration, format);
}

export function summarizeOfficeHumanEdits(
  format?: keyof typeof officeCollaboration,
  before?: Uint8Array,
  after?: Uint8Array
) {
  return format ? officeCollaboration[format].summarize(before, after) : createEditSummary();
}
