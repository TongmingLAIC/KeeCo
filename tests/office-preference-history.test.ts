import { expect, it, vi } from 'vitest';
import { officePreferenceHistoryProof } from '@keeco/plugins/office/host/preference-history';
import { evidenceFixture } from './fixtures/session-evidence.js';
import type { RunToolEvidence } from '@keeco/agent-runtime';
import { officeEvidenceAuthorizer } from '@keeco/execution-plane';

async function fixture() {
  const f = await evidenceFixture();
  const value = { themeId: null, brandId: null };
  const entry = {
    ...f.evidence,
    arguments: JSON.stringify({ operation: 'getdefaults', arguments: {} }),
    content: JSON.stringify({
      outcome: 'succeeded',
      result: { isError: false, value, content: [{ type: 'text', text: JSON.stringify(value) }] }
    })
  };
  const origin = { ...f.run, id: entry.runId };
  const receipt = {
    callId: entry.callId,
    tool: entry.tool,
    arguments: { encoding: 'recorded-json', content: entry.arguments },
    result: { encoding: 'stored-json', content: JSON.stringify(value) }
  } as RunToolEvidence;
  const history = {
    getHistorySource: vi.fn(async () => origin),
    readToolEvidence: vi.fn(async () => receipt)
  };
  const authorize = vi.fn<Parameters<typeof officePreferenceHistoryProof>[3]>(async () => []);
  return { ...f, entry, origin, receipt, history, authorize };
}
it('retains an authenticated default choice across a theme-selection turn without granting document access', async () => {
  const f = await fixture();
  const proof = await officePreferenceHistoryProof(f.run, f.entry, f.history, f.authorize);
  expect(proof).toBeTypeOf('function');
  await proof!();
  expect(f.authorize).toHaveBeenCalledWith(expect.objectContaining({ runId: 'current' }));
  expect(f.authorize).toHaveBeenCalledWith(expect.objectContaining({ runId: 'previous' }));
});

it('retains a default choice when the current turn carries a document selection', async () => {
  const f = await fixture();
  f.authorize.mockImplementation(async ({ runId }) =>
    runId === 'current'
      ? [{ documentId: 'document', version: 2, digest: 'a'.repeat(64), format: 'docx' }]
      : []
  );
  const proof = await officePreferenceHistoryProof(f.run, f.entry, f.history, f.authorize);
  await proof!();
  f.history.getHistorySource.mockResolvedValue(f.run);
  const readRevisionMetadata = vi.fn();
  const check = officeEvidenceAuthorizer(
    null,
    { readRevisionMetadata },
    f.authorize,
    undefined,
    f.history
  );
  const current = { ...f.entry, runId: f.run.id };
  const receipt = { ...f.evidence, runId: f.run.id };
  expect(await check(f.run, [receipt, current])).toEqual(['unsupported', true]);
  expect(readRevisionMetadata).not.toHaveBeenCalled();
});

it.each([
  { tool: 'office.use', args: {} },
  { tool: 'office.use', args: { format: 'docx' } },
  { tool: 'office.capabilities', args: {} },
  { tool: 'office.capabilities', args: { format: 'docx' } }
])(
  'retains authenticated capability discovery across turns and service upgrades: %j',
  async ({ tool, args }) => {
    const f = await fixture();
    // The previous service returned a PPTX-oriented aggregate; newer versions
    // need not reproduce its exact schema for this historical fact to be valid.
    const value = { handler: 'keeco.office.v1', format: 'pptx', themes: {}, commands: ['old'] };
    const entry = {
      ...f.entry,
      tool,
      arguments: JSON.stringify({
        ...(tool === 'office.use' ? { operation: 'capabilities' } : {}),
        arguments: args
      }),
      content: JSON.stringify({
        outcome: 'succeeded',
        result: { isError: false, value, content: [{ type: 'text', text: JSON.stringify(value) }] }
      })
    };
    const receipt = {
      ...f.receipt,
      tool,
      arguments: { encoding: 'recorded-json', content: entry.arguments },
      result: { encoding: 'stored-json', content: JSON.stringify(value) }
    } as RunToolEvidence;
    f.history.readToolEvidence.mockResolvedValue(receipt);
    const readRevisionMetadata = vi.fn();
    const authorize = officeEvidenceAuthorizer(
      null,
      { readRevisionMetadata },
      f.authorize,
      undefined,
      f.history
    );
    expect(await authorize(f.run, [entry])).toEqual([true]);
    expect(readRevisionMetadata).not.toHaveBeenCalled();
    const proof = await officePreferenceHistoryProof(f.run, entry, f.history, f.authorize);
    expect(proof).toBeTypeOf('function');
    await proof!();
    f.history.readToolEvidence.mockResolvedValue({
      ...receipt,
      result: { encoding: 'stored-json', content: '{}' }
    });
    await expect(proof!()).rejects.toThrow('receipt_changed');
    f.history.readToolEvidence.mockResolvedValue(receipt);
    f.authorize.mockResolvedValue(null);
    await expect(proof!()).rejects.toThrow('source_denied');
    f.authorize.mockResolvedValue([]);
    f.history.getHistorySource.mockResolvedValue({ ...f.origin, tenantId: 'other' });
    await expect(proof!()).rejects.toThrow('source_denied');
  }
);
it('rejects a changed owner or receipt and rechecks revoked access at disclosure', async () => {
  const f = await fixture();
  const proof = await officePreferenceHistoryProof(f.run, f.entry, f.history, f.authorize);
  f.history.readToolEvidence.mockResolvedValue({
    ...f.receipt,
    result: { encoding: 'stored-json', content: '{}' }
  });
  await expect(proof!()).rejects.toThrow('receipt_changed');
  f.history.readToolEvidence.mockResolvedValue(f.receipt);
  f.authorize.mockResolvedValue(null);
  await expect(proof!()).rejects.toThrow('source_denied');
  f.authorize.mockResolvedValue([]);
  f.history.getHistorySource.mockResolvedValue({ ...f.origin, tenantId: 'other' });
  await expect(proof!()).rejects.toThrow('source_denied');
});
it('does not treat a template list or arbitrary document payload as a preference receipt', async () => {
  const f = await fixture();
  expect(
    await officePreferenceHistoryProof(
      f.run,
      { ...f.entry, arguments: JSON.stringify({ operation: 'listtemplates', arguments: {} }) },
      f.history,
      f.authorize
    )
  ).toBeNull();
  expect(
    await officePreferenceHistoryProof(
      f.run,
      {
        ...f.entry,
        content: JSON.stringify({
          outcome: 'succeeded',
          result: { themeId: null, brandId: null, document: 'private' }
        })
      },
      f.history,
      f.authorize
    )
  ).toBeNull();
});

it('revalidates catalog rows through their current owner and rejects revocation', async () => {
  const f = await fixture();
  const historical = {
    templateId: 'template',
    revisionId: 'original',
    digest: 'hash',
    origin: 'builtin',
    kind: 'theme',
    layouts: ['old layout']
  };
  const value = { templates: [historical] };
  const args = JSON.stringify({ operation: 'listthemes', arguments: { format: 'pptx' } });
  const entry = {
    ...f.entry,
    arguments: args,
    content: JSON.stringify({ outcome: 'succeeded', result: value })
  };
  f.history.readToolEvidence.mockResolvedValue({
    ...f.receipt,
    arguments: { encoding: 'recorded-json', content: args },
    result: { encoding: 'stored-json', content: JSON.stringify(value) }
  });
  const catalog = vi.fn(
    async (
      _actor: unknown,
      _op: string,
      _args: unknown,
      revisions?: ReadonlyMap<string, string>
    ) => ({
      templates: [
        {
          ...historical,
          revisionId: revisions?.get('template') ?? 'latest',
          layouts: ['updated layout']
        }
      ]
    })
  );
  const proof = await officePreferenceHistoryProof(f.run, entry, f.history, f.authorize, catalog);
  await proof!();
  expect(catalog.mock.calls[0]?.[3]?.get('template')).toBe('original');
  catalog.mockResolvedValue({ templates: [{ ...historical, digest: 'different' }] });
  await expect(proof!()).rejects.toThrow('office_catalog_history_source_changed');
  catalog.mockResolvedValue({ templates: [] });
  await expect(proof!()).rejects.toThrow('office_catalog_history_source_changed');
});

it('keeps a theme-choice preview only while its original receipt, attachment and catalog access remain valid', async () => {
  const f = await fixture();
  const value = {
    format: 'pptx',
    theme: 'briefing',
    title: 'Quarter',
    preview: {
      attachmentId: 'image',
      mediaType: 'image/svg+xml',
      sizeBytes: 42,
      digest: 'a'.repeat(64)
    }
  };
  const args = JSON.stringify({
    operation: 'render',
    arguments: { theme: 'briefing', title: 'Quarter' }
  });
  const entry = {
    ...f.entry,
    arguments: args,
    content: JSON.stringify({ outcome: 'succeeded', result: value })
  };
  f.history.readToolEvidence.mockResolvedValue({
    ...f.receipt,
    arguments: { encoding: 'recorded-json', content: args },
    result: { encoding: 'stored-json', content: JSON.stringify(value) }
  });
  const metadata = vi.fn(async () => ({
    id: 'image',
    name: 'preview.svg',
    mediaType: 'image/svg+xml',
    sizeBytes: 42,
    digest: 'sha256:' + 'a'.repeat(64)
  }));
  const catalog = vi.fn(async () => ({ templates: [] }));
  const proof = await officePreferenceHistoryProof(
    f.run,
    entry,
    f.history,
    f.authorize,
    catalog,
    metadata
  );
  await proof!();
  metadata.mockResolvedValue({ ...(await metadata()), digest: 'sha256:' + 'b'.repeat(64) });
  await expect(proof!()).rejects.toThrow('attachment_changed');
});
