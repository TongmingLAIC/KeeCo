/** The example content of each shipped template, by file name. */
import { articleWord, specialReportWord, wordForm } from '../word-forms.mjs';
import { officialDocument } from '../word-templates.mjs';
import { WORKBOOKS } from '../workbooks.mjs';
import { businessReview } from './business-review.mjs';
import { proposal } from './proposal.mjs';
import { weekly } from './weekly.mjs';
import { wordSamples } from './word.mjs';
import { workbookSamples } from './workbooks.mjs';

/** Slot contents for each page of a presentation. */
export const deckExamples = {
  'weekly.pptx': weekly,
  'pitch.pptx': proposal,
  'special-report.pptx': businessReview
};

/** The filled document, from the builder that writes the blank one. */
export function wordExample(name) {
  const kind = name.replace(/\.docx$/, '');
  const sample = wordSamples[kind];
  if (!sample) throw new Error(`${name} has no example content`);
  if (kind === 'article') return articleWord(sample);
  if (kind === 'special-report') return specialReportWord(sample);
  if (kind.startsWith('project-')) return wordForm(kind, sample);
  return officialDocument(kind, sample);
}

export function workbookExample(name) {
  const kind = name.replace(/\.xlsx$/, '');
  const sample = workbookSamples[kind];
  if (!sample) throw new Error(`${name} has no example content`);
  return WORKBOOKS[kind](sample);
}
