import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import { shellRunSchema } from '../packages/plugins/src/modules/shell/tools.js';
import { projectFileReadSchema } from '../packages/plugins/src/modules/workspace-files/index.js';

// Use the exported contract, not just the runtime parser: refinements alone
// disappear from the definitions used by the model and pre-dispatch validation.
function exportedValidator(schema: z.ZodObject) {
  const { $schema: _dialect, ...input } = z.toJSONSchema(schema, { io: 'input' });
  return new Ajv({ strict: false, validateFormats: false }).compile(input);
}

describe('project tool parameter contracts', () => {
  const shell = { script: 'printf done' };
  const validateShell = exportedValidator(shellRunSchema);
  it.each([
    ['script', shell, true],
    ['relative cwd', { ...shell, cwd: 'packages/app' }, true],
    ['blank script', { script: ' \n\t' }, false],
    ['NUL in script', { script: 'echo\0test' }, false],
    ['multiline script', { script: '\nprintf done\n' }, true],
    ['root named by the caller', { ...shell, projectId: newEntityId() }, false]
  ])('keeps shell %s identical in JSON Schema and runtime validation', (_name, input, valid) => {
    expect(shellRunSchema.safeParse(input).success).toBe(valid);
    expect(validateShell(input)).toBe(valid);
  });

  const validateRead = exportedValidator(projectFileReadSchema);
  it.each([
    [{ path: 'README.md' }, true],
    [{ path: 'README.md', offset: 0 }, true],
    [{ path: 'README.md', lines: { start: 1, count: 20 } }, true],
    [{ path: 'README.md', offset: 0, lines: { start: 1, count: 20 } }, false]
  ])('keeps file read pagination identical for %j', (input, valid) => {
    expect(projectFileReadSchema.safeParse(input).success).toBe(valid);
    expect(validateRead(input)).toBe(valid);
  });
});
