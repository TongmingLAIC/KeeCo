import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { bindingOf, echoCapability, makeAuthority, submit, PRINCIPAL, SCOPE } from './fixtures.js';

it('defers optional component authorization until the selected capability is used', async () => {
  const pin = {
    installationId: newEntityId(),
    packageId: newEntityId(),
    packageKey: '@keeco/probe',
    packageDigest: `sha256:${'1'.repeat(64)}`,
    controlVersion: 2,
    componentId: 'host',
    resourceId: newEntityId()
  };
  let live = true;
  const resolve = vi.fn(async () => pin);
  const revalidate = vi.fn(async () => {
    if (!live) throw new Error('revoked');
  });
  const context = vi.fn(
    async () =>
      new Map([
        ['test.echo', pin],
        ['test.other', pin]
      ])
  );
  const fixture = makeAuthority({
    deps: () => ({
      components: {
        context,
        resolve,
        revalidate,
        async withCommitGuard(_principal, tools, task) {
          for (const _tool of tools) await revalidate();
          return task();
        }
      }
    })
  });
  for (const id of ['test.echo', 'test.other', 'tools.load'])
    fixture.target.register({ ...echoCapability, id });
  const binding = bindingOf(
    await fixture.authority.resolveForSubmission({
      submission: {
        idempotencyKey: 'lazy-components',
        prompt: 'hello',
        tools: ['test.echo', 'test.other', 'tools.load']
      },
      principal: PRINCIPAL,
      scope: SCOPE,
      agent: null,
      existing: null,
      onDemandPluginContext: true
    })
  );
  expect(binding.onDemandPluginContext).toBe(true);
  expect(context).toHaveBeenCalledOnce();
  expect(resolve).not.toHaveBeenCalled();
  await fixture.authority.withBindingCommitGuard(binding, async () => undefined, {
    newAdmission: true
  });
  expect(revalidate).not.toHaveBeenCalled();
  await fixture.authority.withBindingCommitGuard(binding, async () => undefined, {
    newAdmission: false,
    capabilityId: 'test.echo'
  });
  expect(revalidate).toHaveBeenCalledTimes(1);
  live = false;
  await expect(
    fixture.authority.withBindingCommitGuard(binding, async () => undefined, {
      newAdmission: false,
      capabilityId: 'test.echo'
    })
  ).rejects.toThrow('revoked');
  // Revoking an unused optional component cannot prevent a general message.
  await fixture.authority.withBindingCommitGuard(binding, async () => undefined, {
    newAdmission: true
  });
  expect(revalidate).toHaveBeenCalledTimes(2);
});

it('pins a host contribution and refuses old or missing resources before executing work', async () => {
  let live = true;
  let pin = {
    installationId: newEntityId(),
    packageId: newEntityId(),
    packageKey: '@keeco/probe',
    packageDigest: `sha256:${'1'.repeat(64)}`,
    controlVersion: 2,
    componentId: 'host',
    resourceId: newEntityId()
  };
  let entered = 0;
  const fixture = makeAuthority({
    deps: () => ({
      components: {
        async resolve(_principal, tool) {
          return tool.capability === 'test.echo' ? (live ? pin : null) : undefined;
        },
        async revalidate(_principal, tool) {
          if (!live || JSON.stringify(tool.component) !== JSON.stringify(pin))
            throw new Error('stale component');
        },
        async withCommitGuard(principal, tools, task) {
          for (const tool of tools) await this.revalidate(principal, tool);
          return task();
        }
      }
    })
  });
  fixture.target.register(echoCapability);
  const request = {
    submission: { idempotencyKey: 'component-binding', prompt: 'read', tools: ['test.echo'] }
  };
  const binding = bindingOf(await submit(fixture, request));
  expect(binding.tools[0]!.component).toEqual(pin);
  await fixture.authority.withBindingCommitGuard(binding, async () => {
    entered++;
  });
  expect(entered).toBe(1);
  live = false;
  expect(bindingOf(await submit(fixture, request)).tools).toEqual([]);
  await expect(
    fixture.authority.withBindingCommitGuard(binding, async () => {
      entered++;
    })
  ).rejects.toThrow('stale component');
  live = true;
  pin = { ...pin, resourceId: newEntityId(), controlVersion: 4 };
  await expect(
    fixture.authority.withBindingCommitGuard(binding, async () => {
      entered++;
    })
  ).rejects.toThrow('stale component');
  const next = bindingOf(await submit(fixture, request));
  expect(next.tools[0]!.component).toEqual(pin);
  await fixture.authority.withBindingCommitGuard(next, async () => {
    entered++;
  });
  expect(entered).toBe(2);
  const withoutOwner = makeAuthority();
  await expect(
    withoutOwner.authority.withBindingCommitGuard(next, async () => {
      entered++;
    })
  ).rejects.toThrow('plugin_component_owner_unavailable');
  expect(entered).toBe(2);
});
