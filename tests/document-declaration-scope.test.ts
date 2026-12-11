import { expect, it } from 'vitest';
import { documentDeclarationScope } from '../packages/execution-plane/src/document-declaration-scope.js';
import type { PermissionOffer } from '@keeco/execution-plane';

const declared = {
  kind: 'resources' as const,
  contextIds: ['owner'],
  officeTask: {
    version: 2 as const,
    format: 'text' as const,
    title: 'document',
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
    actions: {},
    document: { documentId: 'document', version: 1, digest: 'original' }
  }
} satisfies PermissionOffer['scope'];
const args = {
  operation: 'transact',
  arguments: { documentId: 'document', baseVersion: 1, baseDigest: 'original' }
};
const updated = {
  ...declared,
  officeTask: {
    ...declared.officeTask,
    document: { documentId: 'document', version: 2, digest: 'updated' }
  }
};

it.each(['transact', 'compose', 'undo'])(
  'keeps the sealed %s baseline for the same declared document',
  (operation) => {
    const scope = documentDeclarationScope('office.use', { ...args, operation }, declared, updated);
    expect(scope).toEqual(declared);
    expect(updated.officeTask.document.version).toBe(2);
  }
);

it('retains permission changes and refuses to project a different or unproven baseline', () => {
  const changed = { ...updated, contextIds: ['other-owner'] };
  expect(documentDeclarationScope('office.use', args, declared, changed)).toMatchObject({
    contextIds: ['other-owner']
  });
  for (const input of [
    { operation: 'inspect', arguments: args.arguments },
    { operation: 'transact', arguments: { documentId: 'document' } },
    { ...args, arguments: { ...args.arguments, baseVersion: 0 } },
    { ...args, arguments: { ...args.arguments, baseDigest: 'different' } },
    { ...args, arguments: { ...args.arguments, documentId: 'other' } }
  ])
    expect(documentDeclarationScope('office.use', input, declared, updated)).toEqual(updated);
  expect(documentDeclarationScope('workspace.files.edit', args, declared, updated)).toEqual(
    updated
  );
  const other = {
    ...updated,
    officeTask: {
      ...updated.officeTask,
      document: { ...updated.officeTask.document, documentId: 'other' }
    }
  };
  expect(documentDeclarationScope('office.use', args, declared, other)).toEqual(other);
});

it('uses the original native Office arguments envelope', () => {
  expect(
    documentDeclarationScope('office.transact', { arguments: args.arguments }, declared, updated)
  ).toEqual(declared);
});

it.each(['startgeneration', 'updateoutline', 'generatepage'])(
  'keeps the %s declaration stable without masking task revocation',
  (operation) => {
    const original = {
      ...declared,
      officeTask: { ...declared.officeTask, format: 'pptx' as const }
    };
    const advanced = { ...updated, officeTask: { ...updated.officeTask, format: 'pptx' as const } };
    const input = { arguments: { documentId: 'document' } };
    expect(documentDeclarationScope(`office.${operation}`, input, original, advanced)).toEqual(
      original
    );
    const revoked = {
      ...advanced,
      officeTask: { ...advanced.officeTask, revokedAt: '2026-11-12' }
    };
    expect(documentDeclarationScope(`office.${operation}`, input, original, revoked)).toMatchObject(
      { officeTask: { revokedAt: '2026-11-12' } }
    );
    expect(
      documentDeclarationScope(
        `office.${operation}`,
        { arguments: { documentId: 'other' } },
        original,
        advanced
      )
    ).toEqual(advanced);
    expect(documentDeclarationScope(`office.${operation}`, input, declared, updated)).toEqual(
      updated
    );
  }
);
