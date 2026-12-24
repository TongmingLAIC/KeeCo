import { expect } from 'vitest';
import { z } from 'zod';
import { validateJsonSchemaValue } from '@keeco/harness/runtime/tools';
import { nativeToolOutput } from '../../packages/execution-plane/src/harness/tool-parameters.js';

/** A result production returns must pass the declaration the native bridge enforces. */
export function expectDeclared(tool: { readonly outputSchema?: z.ZodType }, result: unknown) {
  const declared = nativeToolOutput(z.toJSONSchema(tool.outputSchema!, { io: 'input' }));
  expect(declared).not.toEqual({});
  const value = JSON.parse(JSON.stringify(result));
  expect(validateJsonSchemaValue(declared, value, 'result')).toEqual([]);
  expect(tool.outputSchema!.safeParse(value).error).toBeUndefined();
}
