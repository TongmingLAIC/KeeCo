import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { setHostPluginEnabled, hostPluginBinding } from './helpers/host-plugin.js';

it('retains original document proposals across application revocation, host restart and human review', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-document-review-'));
  const key = randomBytes(32);
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_review'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  const options = {
    admissionRuns: true,
    userTerminalHome: join(root, 'home'),
    hostKey: {
      id: 'isolated',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let host = await startPersonalLocal(config, options);
  try {
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_review=${boot.token}`
    };
    const invoke = (operation: string, input: object, idempotencyKey: string) =>
      host.app.inject({
        method: 'POST',
        url: `/api/v1/plugins/deployment:keeco.office.office/tools/${operation}`,
        headers: { ...headers, 'idempotency-key': idempotencyKey },
        payload: { input }
      });
    const ready = await hostPluginBinding(host, 'documents');
    const setEnabled = (enabled: boolean) =>
      setHostPluginEnabled(host, ready.installationId, enabled);
    const created = await invoke('create', { title: 'review.ts', format: 'code' }, 'create');
    expect(created.statusCode, created.body).toBe(200);
    const document = created.json();
    const input = {
      documentId: document.documentId,
      commands: [
        {
          type: 'patchSourceRange',
          startCharacter: 0,
          endCharacter: 1,
          expectedText: '\n',
          replacement: 'const value = 42;\n'
        }
      ]
    };
    await setEnabled(false);
    const denied = await invoke('propose', input, 'proposal');
    expect(denied.statusCode, denied.body).toBe(503);
    await setEnabled(true);
    const proposed = await invoke('propose', input, 'proposal');
    expect(proposed.statusCode, proposed.body).toBe(200);
    const proposal = proposed.json().result;
    expect(proposal.status).toBe('pending');
    const review = {
      documentId: document.documentId,
      proposalId: proposal.proposalId,
      proposalDigest: proposal.proposalDigest
    };
    await setEnabled(false);
    await host.close();
    host = await startPersonalLocal(config, options);
    for (const operation of ['confirm', 'reject'])
      expect((await invoke(operation, review, operation)).statusCode).toBe(503);
    await setEnabled(true);
    const pending = await invoke('listproposals', { documentId: document.documentId }, 'pending');
    expect(pending.statusCode, pending.body).toBe(200);
    expect(pending.json().proposals).toContainEqual(
      expect.objectContaining({
        proposalId: proposal.proposalId,
        proposalDigest: proposal.proposalDigest,
        status: 'pending'
      })
    );
    const before = await invoke('inspect', { documentId: document.documentId }, 'before');
    expect(before.statusCode, before.body).toBe(200);
    expect(before.json()).toMatchObject({
      documentId: document.documentId,
      version: document.version,
      digest: document.digest
    });
    await setEnabled(false);
    expect((await invoke('confirm', review, 'confirm')).statusCode).toBe(503);
    expect(
      (await invoke('listproposals', { documentId: document.documentId }, 'list')).statusCode
    ).toBe(503);
    await setEnabled(true);
    const confirmed = await invoke('confirm', review, 'confirm');
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(confirmed.json()).toMatchObject({
      documentId: document.documentId,
      version: document.version + 1,
      result: expect.objectContaining({ status: 'committed' })
    });
    expect((await invoke('confirm', review, 'confirm')).json()).toEqual(confirmed.json());
    const inspected = await invoke('inspect', { documentId: document.documentId }, 'after');
    expect(inspected.json().result.text).toBe('const value = 42;\n');
    const second = await invoke(
      'propose',
      {
        documentId: document.documentId,
        commands: [
          {
            type: 'patchSourceRange',
            startCharacter: 0,
            endCharacter: 'const value = 42;\n'.length,
            expectedText: 'const value = 42;\n',
            replacement: 'const value = 43;\n'
          }
        ]
      },
      'second-proposal'
    );
    expect(second.statusCode, second.body).toBe(200);
    const secondReview = {
      documentId: document.documentId,
      proposalId: second.json().result.proposalId,
      proposalDigest: second.json().result.proposalDigest
    };
    const rejected = await invoke('reject', secondReview, 'reject-second');
    expect(rejected.statusCode, rejected.body).toBe(200);
    expect(rejected.json().result.status).toBe('rejected');
    await host.close();
    host = await startPersonalLocal(config, options);
    const retained = await invoke('inspect', { documentId: document.documentId }, 'retained');
    expect(retained.json()).toMatchObject({
      documentId: document.documentId,
      version: confirmed.json().version,
      digest: confirmed.json().digest
    });
    expect(retained.json().result.text).toBe('const value = 42;\n');
    const retainedProposals = await invoke(
      'listproposals',
      { documentId: document.documentId },
      'retained-proposals'
    );
    expect(retainedProposals.statusCode, retainedProposals.body).toBe(200);
    expect(retainedProposals.json().proposals).toContainEqual(
      expect.objectContaining({
        proposalId: secondReview.proposalId,
        proposalDigest: secondReview.proposalDigest,
        status: 'rejected'
      })
    );
    expect((await invoke('confirm', secondReview, 'rejected-confirm')).statusCode).toBe(409);
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
});
