/** Writes shipped content templates. Runtime reads these files, not this script. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { officialDocument } from './word-templates.mjs';
import { articleWord, FORM_NAMES, specialReportWord, wordForm } from './word-forms.mjs';
import { designedPresentation } from './designed-presentations.mjs';
import { WORKBOOKS } from './workbooks.mjs';

const dir = dirname(fileURLToPath(import.meta.url));
mkdirSync(dir, { recursive: true });
const only = process.argv[2];
if (!only || only === 'pptx') {
  for (const kind of ['weekly', 'pitch', 'special-report'])
    writeFileSync(join(dir, `${kind}.pptx`), designedPresentation(kind));
}
if (!only || only === 'docx') {
  for (const kind of ['notice', 'request', 'report']) {
    writeFileSync(join(dir, `${kind}.docx`), officialDocument(kind));
  }
  writeFileSync(join(dir, 'special-report.docx'), specialReportWord());
  writeFileSync(join(dir, 'article.docx'), articleWord());
  for (const name of FORM_NAMES) writeFileSync(join(dir, `${name}.docx`), wordForm(name));
}
if (!only || only === 'xlsx')
  for (const [name, workbook] of Object.entries(WORKBOOKS))
    writeFileSync(join(dir, `${name}.xlsx`), workbook());
