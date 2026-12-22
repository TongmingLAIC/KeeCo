import { expect, it } from 'vitest';
import {
  codingApprovalAllowed,
  codingDocumentApprovalAllowed
} from '../scripts/acceptance/coding-operation-approvals.js';

const scope = { mutablePaths: ['ranges.mjs'], testCommand: ['node', '--test', 'ranges.test.mjs'] };
const documentWrite = {
  operation: 'transact',
  arguments: {
    documentId: 'created-document',
    baseVersion: 1,
    baseDigest: 'saved-digest',
    commands: [
      {
        type: 'patchSourceRange',
        startCharacter: 0,
        endCharacter: 1,
        expectedText: '\n',
        replacement: 'requirements\n'
      }
    ]
  }
};
it('confirms text writes only to the document created by this isolated turn', () => {
  expect(codingDocumentApprovalAllowed('office.use', documentWrite, 'created-document')).toBe(true);
  expect(codingDocumentApprovalAllowed('office.use', documentWrite, undefined)).toBe(false);
  expect(codingDocumentApprovalAllowed('office.use', documentWrite, 'another-document')).toBe(
    false
  );
  expect(
    codingDocumentApprovalAllowed(
      'office.use',
      { ...documentWrite, operation: 'export' },
      'created-document'
    )
  ).toBe(false);
  expect(
    codingDocumentApprovalAllowed(
      'office.use',
      {
        ...documentWrite,
        arguments: {
          ...documentWrite.arguments,
          commands: [{ type: 'importFile', path: '/private/file' }]
        }
      },
      'created-document'
    )
  ).toBe(false);
});
it('confirms the specified test command and only the mutable project path', () => {
  expect(
    codingApprovalAllowed(
      'project.process.run',
      {
        command: scope.testCommand,
        verifyBehavior: 'Merge overlapping ranges'
      },
      scope
    )
  ).toBe(true);
  expect(
    codingApprovalAllowed(
      'project.process.run',
      {
        command: ['node', '--test', 'ranges.test.mjs'],
        timeoutMs: 10000
      },
      scope
    )
  ).toBe(true);
  expect(
    codingApprovalAllowed(
      'workspace.files.edit',
      {
        path: 'ranges.mjs',
        expectedVersion: 1,
        oldString: 'before',
        newString: 'after'
      },
      scope
    )
  ).toBe(true);
});

it('limits the optional runtime probe to the bare Node version check', () => {
  const allowed = { ...scope, allowNodeVersion: true };
  const probe = { command: ['node', '--version'] };
  expect(codingApprovalAllowed('project.process.run', probe, allowed)).toBe(true);
  expect(codingApprovalAllowed('project.process.run', probe, scope)).toBe(false);
  expect(
    codingApprovalAllowed('project.process.run', { ...probe, verifyBehavior: 'verified' }, allowed)
  ).toBe(false);
  expect(
    codingApprovalAllowed(
      'project.process.run',
      { command: [...probe.command, '-e', '0'] },
      allowed
    )
  ).toBe(false);
});

it.each([
  [
    'project.process.run',
    { command: ['node', '-e', 'process.exit(0)'], verifyBehavior: 'Check ranges' }
  ],
  ['project.process.run', { command: ['sh', '-c', 'node --test ranges.test.mjs'] }],
  ['project.process.run', { command: ['git', 'commit', '-am', 'change'] }],
  ['project.process.run', { command: ['node', '--test', 'ranges.test.mjs'], cwd: '../other' }],
  [
    'project.process.run',
    { command: ['node', '--test', 'ranges.test.mjs'], env: { NODE_OPTIONS: '--import=other' } }
  ],
  [
    'workspace.files.edit',
    { path: 'ranges.test.mjs', expectedVersion: 1, oldString: 'before', newString: 'after' }
  ],
  [
    'workspace.files.edit',
    { path: '../ranges.mjs', expectedVersion: 1, oldString: 'before', newString: 'after' }
  ],
  ['workspace.files.remove', { path: 'ranges.mjs', expectedVersion: 1 }],
  ['office.use', { operation: 'create', arguments: { title: 'arbitrary' } }],
  ['project.environment.prepare', { expectedDigest: 'arbitrary' }]
])('leaves operations outside the scenario pending: %s %j', (capability, input) => {
  expect(codingApprovalAllowed(capability as string, input, scope)).toBe(false);
});
