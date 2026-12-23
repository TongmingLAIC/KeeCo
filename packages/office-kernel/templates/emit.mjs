/** Writes shipped content templates. Runtime reads these files, not this script. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNodeHost } from '../dist/node-host.js';

import { storeOperatingWorkbook } from './store-operating-workbook.mjs';
import { officialDocument, specialReportWord } from './word-templates.mjs';
import { articleWord, projectWord, PROJECT_TEMPLATE_NAMES } from './project-templates.mjs';
import { designedPresentation } from './designed-presentations.mjs';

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
}
if (!only || only === 'xlsx')
  writeFileSync(join(dir, 'summary.xlsx'), storeOperatingWorkbook(createNodeHost()));

if (!only || only === 'docx' || only === 'project') {
  writeFileSync(join(dir, 'article.docx'), articleWord());
  for (const name of PROJECT_TEMPLATE_NAMES)
    writeFileSync(join(dir, `${name}.docx`), projectWord(name));
}
