import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { type BoundTool, type SkillAuthority } from '@keeco/agent-runtime';
import {
  bindingOf,
  claimRun,
  makeAuthority,
  PRINCIPAL,
  SCOPE,
  sha,
  skillView
} from './execution-binding/fixtures.js';

it.each(['mcp', 'bundle'])(
  'restricts an external skill to explicitly selected operations in its own %s installation and rechecks them at dispatch',
  async (mode) => {
    const source = {
      standalone: false,
      installationId: newEntityId(),
      controlVersion: 3,
      packageDigest: sha('package')
    };
    const revisionId = newEntityId(),
      hubRevision = newEntityId();
    const instruction = 'Untrusted skill instructions';
    const base = {
      ...skillView({ entryContentDigest: sha(instruction) }),
      sourceTrust: 'external' as const,
      standardPlugin: true as const
    };
    const skills: SkillAuthority = {
      getRevision: async (_tenantId, id) =>
        id === revisionId
          ? base
          : {
              ...skillView({ entryContentDigest: sha(instruction) }),
              skillId: 'hub-skill',
              sourceTrust: 'hub'
            },
      getInstruction: async (_tenantId, id) => ({
        text: instruction,
        schemaVersion: 'v1',
        sourceTrust: id === revisionId ? 'external' : 'hub',
        entryContentDigest: sha(instruction),
        manifestDigest: base.manifestDigest!
      }),
      assertStandardRevision: async () => source
    };
    const component = 'mcp:server';
    const selection = {
      installationId: source.installationId,
      controlVersion: source.controlVersion,
      versionPolicy: 'pinned' as const,
      operations: [mode === 'mcp' ? component + '#search' : 'search']
    };
    const tool: BoundTool = {
      capability: mode === 'mcp' ? 'plugin.server' : 'plugin.native-' + source.installationId,
      capabilityVersion: '1.0.0',
      sessionPlugin: selection,
      operations: ['search'],
      ...(mode === 'bundle' ? { publicationId: newEntityId() } : {}),
      plugin: {
        installationId: source.installationId,
        installationControlVersion: source.controlVersion,
        packageDigest: source.packageDigest,
        packageKey: 'search',
        packageVersion: '1.0.0',
        ...(mode === 'mcp'
          ? {
              provider: {
                kind: 'package' as const,
                protocol: 'mcp' as const,
                sourceId: source.installationId,
                sourceRevisionId: component,
                sourceRevisionDigest: source.packageDigest,
                providerRevisionId: newEntityId(),
                providerRevisionDigest: sha('approval'),
                definitionRevisionDigest: sha('schema'),
                interfaceSchemaDigest: sha('schema'),
                policyDigest: sha('policy')
              }
            }
          : {})
      }
    };
    let live = tool;
    const fixture = makeAuthority({ deps: () => ({ skills, sessionPlugins: async () => [live] }) });
    function submit(includeHub = false, includeStandard = true) {
      return fixture.authority.resolveForSubmission({
        principal: PRINCIPAL,
        scope: SCOPE,
        agent: null,
        existing: null,
        catalogConsultation: true,
        submission: { idempotencyKey: 'skill-composition', prompt: 'Query' },
        skills: [
          ...(includeStandard ? [{ skillId: base.skillId, revisionId }] : []),
          ...(includeHub ? [{ skillId: 'hub-skill', revisionId: hubRevision }] : [])
        ],
        plugins: [selection]
      });
    }
    expect(bindingOf(await submit(true)).tools).toEqual(mode === 'mcp' ? [tool] : []);
    expect(bindingOf(await submit(true, false)).tools).toEqual(mode === 'mcp' ? [tool] : []);
    live = { ...tool, sessionPlugin: { ...selection, operations: ['other#search'] } };
    expect(bindingOf(await submit(true, false)).tools).toHaveLength(0);
    const { sessionPlugin: _selection, ...implicit } = tool;
    live = implicit;
    expect(bindingOf(await submit()).tools).toHaveLength(0);
    live = { ...tool, plugin: { ...tool.plugin!, installationId: newEntityId() } };
    expect(bindingOf(await submit()).tools).toHaveLength(0);
    live = { ...tool, plugin: { ...tool.plugin!, packageDigest: sha('other-version') } };
    expect(bindingOf(await submit()).tools).toHaveLength(0);
    live = tool;
    const bound = bindingOf(await submit());
    expect(bound.tools).toContainEqual(tool);
    const claim = await claimRun(fixture);
    const dispatch = () =>
      fixture.authority.revalidateForDispatch({
        ...claim,
        run: { ...claim.run, binding: bound },
        command: { ...claim.command, capabilityId: tool.capability }
      });
    expect(await dispatch()).toEqual({ ok: true });
    live =
      mode === 'bundle'
        ? { ...tool, publicationId: newEntityId() }
        : {
            ...tool,
            plugin: {
              ...tool.plugin!,
              provider: { ...tool.plugin!.provider!, policyDigest: sha('new-approval') }
            }
          };
    expect(await dispatch()).toMatchObject({ ok: false, reason: 'plugin_operation_revoked' });
    live = { ...tool, plugin: { ...tool.plugin!, packageDigest: sha('upgraded') } };
    expect(await dispatch()).toMatchObject({ ok: false, reason: 'plugin_operation_revoked' });
  }
);
