import { expect, it, vi } from 'vitest';
import type { ModelMediaReader, NativeModelCall } from '@keeco/model-gateway';
import { MODEL_ADAPTER_MAX_BYTES } from '@keeco/contracts/model-operation-schema';
import { createModelMediaOperation } from '../media-operations.js';
import { modelToolContributions } from '../tools.js';

it('keeps extension calls on the authorized media tool and separates provider data from owned files', async () => {
  const run = {
    input: { principal: { tenantId: 'scope', subject: { kind: 'user', id: 'member' } } }
  } as never;
  const schema = modelToolContributions(() => null).find(
    (tool) => tool.id === 'model.media'
  )!.schema;
  const request = {
    model: 'model-id',
    protocol: 'model.extension',
    parameters: { describe: true }
  } as const;
  expect(schema.parse(request)).toEqual(request);
  const describe = { operations: { 'model.score': '1.2.0' } };
  const output = { modelContentParts: [{ type: 'image' }], score: 5 };
  const call = vi.fn<NativeModelCall>(async ({ request }) => {
    await request.validateInput?.();
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: Response.json('describe' in request.body ? describe : output).body!
    };
  });
  const validate = vi.fn();
  const write = vi.fn();
  const read = vi.fn<ModelMediaReader>(async () => ({
    kind: 'inline',
    mediaType: 'text/plain',
    data: 'aGVsbG8='
  }));
  const invoke = createModelMediaOperation(call, {} as never, read, write, validate);
  expect(await invoke(run, request)).toEqual(describe);
  const parameters = { operation: 'model.score', version: '1.2.0', input: { text: 'hello' } };
  expect(await invoke(run, { ...request, parameters })).toEqual({ result: output });
  expect(call.mock.calls[1]?.[0]).toMatchObject({
    tenantId: 'scope',
    userId: 'member',
    modelIdentifier: request.model,
    request: { protocol: request.protocol, body: parameters }
  });
  expect(validate).toHaveBeenCalledWith(run, { ...request, parameters });
  const file = {
    field: 'file' as const,
    attachmentId: 'owned',
    mediaType: 'text/plain',
    digest: 'sha256:' + 'a'.repeat(64)
  };
  const attached = { ...request, parameters, files: [file] };
  await expect(invoke(run, { ...request, files: [file] })).rejects.toThrow(
    'invalid_model_extension_attachments'
  );
  await expect(invoke(run, { ...attached, files: [file, file] })).rejects.toThrow(
    'invalid_model_extension_attachment_field'
  );
  await expect(
    invoke(run, { ...attached, parameters: { ...parameters, input: { file: 'collision' } } })
  ).rejects.toThrow('invalid_model_extension_attachment_field');
  await expect(invoke(run, { ...attached, files: [{ ...file, field: 'image' }] })).rejects.toThrow(
    'invalid_model_extension_attachment_type'
  );
  validate.mockRejectedValueOnce(Error('permission_revoked'));
  await expect(invoke(run, attached)).rejects.toThrow('permission_revoked');
  expect(read).not.toHaveBeenCalled();
  read.mockRejectedValueOnce(Error('attachment_forbidden'));
  await expect(invoke(run, attached)).rejects.toThrow('attachment_forbidden');
  read.mockResolvedValueOnce({
    kind: 'inline',
    mediaType: 'text/plain',
    data: 'A'.repeat(MODEL_ADAPTER_MAX_BYTES)
  });
  await expect(invoke(run, attached)).rejects.toThrow('model_extension_attachments_too_large');
  expect(call).toHaveBeenCalledTimes(2);
  read.mockClear();
  expect(await invoke(run, attached)).toEqual({ result: output });
  expect(read).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenCalledWith(
    { tenantId: 'scope', userId: 'member' },
    { ...file, kind: 'attachment' },
    undefined
  );
  expect(call.mock.calls[2]![0].request.body).toEqual({
    ...parameters,
    input: { text: 'hello', file: { mediaType: 'text/plain', data: 'aGVsbG8=' } }
  });
  expect(parameters.input).toEqual({ text: 'hello' });
  read
    .mockResolvedValueOnce({ kind: 'inline', mediaType: 'text/plain', data: 'aGVsbG8=' })
    .mockRejectedValueOnce(Error('model_attachment_version_changed'));
  await expect(invoke(run, attached)).rejects.toThrow('model_attachment_version_changed');
  expect(write).not.toHaveBeenCalled();
});
