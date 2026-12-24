import { catalogDiscoveryTools } from '@keeco/contracts';
import { modelOperationIds } from './model-routing/tool-contract.js';
import { sessionToolNamespaces } from './sessions/tool-namespace.js';
import { meetingTools } from './meeting/tool-contract.js';
import { desktopFileToolIds, localPathSearchId } from './system-shared/desktop-file-copy.js';

export type BuiltinMigrationStatus = 'migrated' | 'pending';

export interface BuiltinModuleDeclaration {
  /** Module identifier used to look up its operations and public entrypoint. */
  readonly module: string;
  /** Public entrypoint (`@keeco/plugins/<module>`). */
  readonly entrypoint: string;
  /** Operations this module contributes to the current baseline. */
  readonly operationCount: number;
  readonly status: BuiltinMigrationStatus;
  /** Current owner of the implementation (module path or historical source). */
  readonly owner: string;
  /** Module-owned capability ids; absent until the module owns its catalogue. */
  readonly capabilities?: readonly string[];
}

export const builtinModuleDeclarations = [
  {
    module: 'authoring',
    entrypoint: '@keeco/plugins/authoring',
    operationCount: 5,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/authoring',
    capabilities: [
      'creation.catalog',
      'creation.read',
      'creation.import',
      'creation.generate',
      'creation.edit'
    ]
  },
  {
    module: 'files',
    entrypoint: '@keeco/files',
    operationCount: 3,
    status: 'migrated',
    owner: 'packages/files',
    capabilities: ['files.list', 'files.read', 'files.manage']
  },
  {
    module: 'knowledge',
    entrypoint: '@keeco/plugins/knowledge',
    operationCount: 3,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/knowledge',
    capabilities: ['knowledge.search', 'knowledge.bases.search', 'knowledge.sources.read']
  },
  {
    module: 'directory',
    entrypoint: '@keeco/plugins/directory',
    operationCount: 2,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/directory',
    capabilities: ['organization.people.search', 'organization.teams.search']
  },
  {
    module: 'sessions',
    entrypoint: '@keeco/plugins/sessions',
    operationCount: sessionToolNamespaces.sessions.length + 8 + catalogDiscoveryTools.length,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/sessions',
    capabilities: [
      'tools.load',
      ...catalogDiscoveryTools,
      'catalog.consult',
      'catalog.result',
      'agent.plan',
      'agent.executePlan',
      'agent.finish',
      'agent.result',
      'intent.suggest',
      ...sessionToolNamespaces.sessions
    ]
  },
  {
    module: 'meeting',
    entrypoint: '@keeco/plugins/meeting',
    operationCount: 3,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/meeting',
    capabilities: Object.values(meetingTools)
  },
  {
    module: 'model-routing',
    entrypoint: '@keeco/plugins/model-routing',
    operationCount: 2,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/model-routing',
    capabilities: Object.values(modelOperationIds)
  },
  {
    module: 'interactions',
    entrypoint: '@keeco/plugins/interactions',
    operationCount: 3,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/interactions',
    capabilities: [...sessionToolNamespaces.interactions, 'genui.catalog', 'genui.publish']
  },
  {
    module: 'session-management',
    entrypoint: '@keeco/plugins/session-management',
    operationCount: 10,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/session-management',
    capabilities: sessionToolNamespaces['session-management']
  },
  {
    module: 'projects',
    entrypoint: '@keeco/plugins/projects',
    operationCount: 10,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/projects',
    capabilities: [
      'project.search',
      'project.read',
      'project.create',
      'project.update',
      'project.archive',
      'project.restore',
      'project.materials.list',
      'project.materials.add',
      'project.materials.remove',
      'project.sessions.search'
    ]
  },
  {
    module: 'office',
    entrypoint: '@keeco/plugins/documents',
    operationCount: 31,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/office',
    capabilities: [
      'office.capabilities',
      'office.compose',
      'office.confirm',
      'office.create',
      'office.export',
      'office.generatepage',
      'office.inspect',
      'office.listproposals',
      'office.open',
      'office.propose',
      'office.reject',
      'office.render',
      'office.startgeneration',
      'office.transact',
      'office.undo',
      'office.redo',
      'office.updateoutline',
      'office.listtemplates',
      'office.listthemes',
      'office.savetemplate',
      'office.confirmtemplate',
      'office.revoketemplate',
      'office.listbrands',
      'office.savebrand',
      'office.confirmbrand',
      'office.revokebrand',
      'office.applybrand',
      'office.getdefaults',
      'office.setdefaults',
      'office.previewtemplate',
      'office.use'
    ]
  },
  {
    module: 'workspace-files',
    entrypoint: '@keeco/plugins/workspace-files',
    operationCount: 13,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/workspace-files',
    capabilities: [
      'workspace.files.list',
      'workspace.files.read',
      'workspace.files.glob',
      'workspace.files.search',
      'workspace.files.definition',
      'workspace.files.write',
      'workspace.files.edit',
      'workspace.files.remove',
      'workspace.files.observe',
      'workspace.files.mkdir',
      'workspace.files.move',
      'workspace.files.copy',
      'workspace.files.remove_node'
    ]
  },
  {
    module: 'desktop-files',
    entrypoint: '@keeco/plugins/system-shared/desktop-files',
    operationCount: 1 + desktopFileToolIds.length,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/system-shared/desktop-files.ts',
    capabilities: [localPathSearchId, ...desktopFileToolIds]
  },
  {
    module: 'project-files',
    entrypoint: '@keeco/plugins/project-files',
    operationCount: 20,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/project-files',
    capabilities: [
      'project.process.run',
      'project.process.review',
      'project.environment.review',
      'project.environment.prepare',
      'device.files.devices',
      'device.files.grants',
      'device.files.list',
      'device.material.receive',
      'device.material.status',
      'device.material.resume',
      'device.material.abort',
      'device.sync.grants',
      'device.sync.pull',
      'device.sync.read',
      'device.sync.content',
      'device.sync.import',
      'device.handoff.grants',
      'device.handoff.receive',
      'device.handoff.status',
      'device.handoff.abort'
    ]
  },
  {
    module: 'git',
    entrypoint: '@keeco/plugins/git',
    operationCount: 10,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/git',
    capabilities: [
      'git.status',
      'git.diff',
      'git.log',
      'git.commit',
      'git.review',
      'git.index_update',
      'git.commit_staged',
      'git.branch_change',
      'git.conflict_resolve',
      'git.operation'
    ]
  },
  {
    module: 'shell',
    entrypoint: '@keeco/plugins/shell',
    operationCount: 3,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/shell',
    capabilities: ['shell.run', 'shell.wait', 'shell.stop']
  },
  {
    module: 'workflows',
    entrypoint: '@keeco/plugins/workflows',
    operationCount: 9,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/workflows',
    capabilities: [
      'workflow-authoring.list',
      'workflow-authoring.read',
      'workflow-authoring.create',
      'workflow-authoring.update_draft',
      'workflow-authoring.validate',
      'workflow-authoring.catalog',
      'workflow-authoring.snapshot',
      'workflow-authoring.patch',
      'workflow-authoring.check'
    ]
  },
  {
    module: 'skills',
    entrypoint: '@keeco/plugins/skills',
    operationCount: 31,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/skills',
    capabilities: [
      'skill.read',
      'skill.list_installed',
      'skill-hub.search',
      'skill-hub.request_install',
      'skills-admin.list_skills',
      'skills-admin.get_skill',
      'skills-admin.create_skill',
      'skills-admin.update_skill',
      'skills-admin.get_skill_draft',
      'skills-admin.save_skill_draft',
      'skills-admin.get_skill_revision',
      'skills-admin.create_evaluation_suite',
      'skills-admin.get_evaluation_suite',
      'skills-admin.create_candidate',
      'skills-admin.evaluate_candidate',
      'skills-admin.optimize_skill',
      'skills-admin.get_optimization_report',
      'skills-admin.get_candidate',
      'skills-admin.list_evaluation_reports',
      'skills-admin.request_skill_upgrade',
      'skill_creator_catalog',
      'skill_creator_create',
      'skill_creator_read',
      'skill_creator_record_requirements',
      'skill_creator_revise',
      'skill_creator_test',
      'skill_creator_prepare_publication',
      'skill_optimize_catalog',
      'skill_optimize_read',
      'skill_optimize_record_requirements',
      'skill_optimize_configure'
    ]
  },
  {
    module: 'agents',
    entrypoint: '@keeco/plugins/agents',
    operationCount: 16,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/agents',
    capabilities: [
      'agent-authoring.list',
      'agent-authoring.read',
      'agent-authoring.create',
      'agent-authoring.update_draft',
      'agent-authoring.validate',
      'agent_creator_catalog',
      'agent_creator_create',
      'agent_creator_read',
      'agent_creator_record_requirements',
      'agent_creator_revise',
      'agent_creator_test',
      'agent_creator_prepare_publication',
      'agent_optimize_catalog',
      'agent_optimize_read',
      'agent_optimize_record_requirements',
      'agent_optimize_configure'
    ]
  },
  {
    module: 'browser',
    entrypoint: '@keeco/plugins/browser',
    operationCount: 10,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/browser',
    capabilities: [
      'browser.open',
      'browser.tabs',
      'browser.observe',
      'browser.act',
      'browser.wait',
      'browser.read',
      'browser.files',
      'browser.upload',
      'browser.diagnostics',
      'browser.close'
    ]
  },
  {
    module: 'computer',
    entrypoint: '@keeco/plugins/computer-use',
    operationCount: 4,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/computer',
    capabilities: ['computer.open', 'computer.observe', 'computer.act', 'computer.close']
  },
  {
    module: 'research',
    entrypoint: '@keeco/plugins/research',
    operationCount: 2,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/research',
    capabilities: ['research.fetch', 'report.html']
  },
  {
    module: 'websearch',
    entrypoint: '@keeco/plugins/websearch',
    operationCount: 2,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/websearch',
    capabilities: ['web.search', 'web.fetch']
  },
  {
    module: 'memory',
    entrypoint: '@keeco/plugins/memory',
    operationCount: 2,
    status: 'migrated',
    owner: 'packages/plugins/src/modules/memory',
    capabilities: ['memory.read', 'memory.write']
  },
  {
    module: 'automation',
    entrypoint: '@keeco/plugins/automation',
    operationCount: 10,
    status: 'migrated',
    owner: 'packages/automation',
    capabilities: [
      'automation.catalog',
      'automation.list',
      'automation.create',
      'automation.guide',
      'automation.get',
      'automation.update',
      'automation.pause',
      'automation.resume',
      'automation.delete',
      'automation.runs'
    ]
  }
] as const satisfies readonly BuiltinModuleDeclaration[];

const capabilityOwners = new Map<string, string>(
  builtinModuleDeclarations.flatMap((entry) =>
    (entry.capabilities ?? []).map((id) => [id, entry.module] as const)
  )
);

export function builtinCapabilityOwner(id: string): string | undefined {
  return capabilityOwners.get(id);
}
