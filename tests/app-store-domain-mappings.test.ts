import { projectFileNativeTools } from '@keeco/plugins/workspace-files';
import { readHostBundle } from '../packages/plugins/src/composition/host-bundle.js';
import { expect, it } from 'vitest';
import { DATA_APPLICATION_PERMISSIONS } from '../packages/plugins/src/modules/data/application.js';
import {
  applicationDomain,
  applicationPolicyCapability
} from '../packages/execution-plane/src/application-permission-port.js';

it('keeps every data policy on the current host Bundle without retired application releases', async () => {
  const current = await readHostBundle('data');
  for (const capability of DATA_APPLICATION_PERMISSIONS) {
    expect(applicationDomain(capability), capability).toBe('data');
    expect(applicationPolicyCapability(capability)).toBe(capability);
  }
  expect(applicationDomain('data.unknown')).toBeUndefined();
  expect(current.supply.packageKey).toBe('@keeco/plugins/data');
  expect(current.entries).toEqual([{ id: 'keeco-data-chat', name: '@keeco/plugins/data' }]);
  expect(current.supply.components).toContainEqual(
    expect.objectContaining({ kind: 'bundle-host' })
  );
});

it('routes project permissions and directory reads through their own application policies', () => {
  for (const permission of [
    'projects.read',
    'projects.create',
    'projects.manage',
    'projects.files.read',
    'projects.files.write',
    'projects.execute',
    'projects.git'
  ])
    expect(applicationDomain(permission)).toBe('projects');
  expect(applicationDomain('directory.read')).toBe('directory');
  for (const permission of ['directory.create', 'directory.update', 'directory.delete'])
    expect(applicationDomain(permission)).toBeUndefined();
  for (const capability of ['organization.people.search', 'organization.teams.search']) {
    expect(applicationPolicyCapability(capability)).toBe('directory.read');
    expect(applicationDomain(capability)).toBe('directory');
  }
  for (const capability of ['projects.unknown', 'directory.unknown', 'organization.people.delete'])
    expect(applicationDomain(capability)).toBeUndefined();
});

it('maps selected native tools without admitting other application operations', () => {
  expect(applicationPolicyCapability('whiteboard.scopes')).toBe('whiteboard.read');
  expect(applicationPolicyCapability('whiteboard.inspect')).toBe('whiteboard.read');
  expect(applicationPolicyCapability('whiteboard.apply')).toBe('whiteboard.edit');
  expect(applicationPolicyCapability('whiteboard.note')).toBe('whiteboard.notes');
  expect(applicationPolicyCapability('session.attachment.read')).toBe('files.read');
  for (const id of ['whiteboard.revert', 'whiteboard.rename', 'sessions.control', 'file.reveal'])
    expect(applicationDomain(id), id).toBeUndefined();
});

it('maps only the established project tool operations to their application permissions', () => {
  const operations: Record<string, string[]> = {
    read: ['search', 'read', 'materials.list', 'material.read', 'sessions.search'],
    create: ['create'],
    manage: ['update', 'archive', 'restore', 'materials.add', 'materials.remove'],
    'files.read': [
      'files.list',
      'files.read',
      'files.glob',
      'files.search',
      'files.observe',
      'process.review',
      'environment.review',
      'git.status',
      'git.diff',
      'git.log',
      'git.review'
    ],
    'files.write': [
      'files.write',
      'files.edit',
      'files.remove',
      'files.mkdir',
      'files.move',
      'files.copy',
      'files.remove_node'
    ],
    execute: ['process.run', 'environment.prepare'],
    git: [
      'git.commit',
      'git.index_update',
      'git.commit_staged',
      'git.branch_change',
      'git.conflict_resolve',
      'git.operation'
    ]
  };
  for (const [permission, aliases] of Object.entries(operations)) {
    for (const operation of aliases) {
      expect(applicationPolicyCapability(`project.${operation}`)).toBe(`projects.${permission}`);
      expect(applicationDomain(`project.${operation}`)).toBe('projects');
    }
  }
  expect(applicationDomain('workspace.files.unknown')).toBeUndefined();
  expect(applicationDomain('git.cancel')).toBeUndefined();
  expect(applicationPolicyCapability('session.project.assign')).toBe('sessions.manage');
});

it('maps each workspace file operation to its session permission', () => {
  for (const tool of projectFileNativeTools(() => null)) {
    expect(applicationPolicyCapability(tool.id)).toBe(
      tool.sideEffect === 'none' ? 'sessions.files.read' : 'sessions.files.write'
    );
  }
});
