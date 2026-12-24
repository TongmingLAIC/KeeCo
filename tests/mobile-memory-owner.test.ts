import { mobileTestOwnerOptions } from './helpers/mobile-secrets.js';
import { openComposition, mobileProfile } from '@keeco/plugins/composition/portable';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { contextPolicyPlugin } from '@keeco/harness';
import { createTrustedResultTransfers } from '../apps/mobile/host/trusted-result-transfers.js';
import {
  receiveMobileTransferredResult,
  mobileResultTransferSchema
} from '../packages/contracts/src/mobile-transfer.js';
import { newEntityId } from '@keeco/ids';
import {
  CapabilityPermissions,
  SqliteCapabilityPermissionStorage
} from '@keeco/execution-plane/harness-portable';
import { MobileSqliteDriver } from '../apps/mobile/host/sqlite-driver.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';
import {
  openMobileLocalIdentity,
  mobileLocalOwnerMetadata
} from '../apps/mobile/host/local-identity.js';
import { openTrustedSessionStores } from '../apps/mobile/host/trusted-session-entries.js';
import { openTrustedMemory } from '../packages/plugins/src/modules/memory/mobile-entries.js';
import { runtimeHost } from '../apps/mobile/host/trusted-runtime.js';
import { createPortableRuntimeAsyncContext } from '@keeco/harness/platform-portable';
import type { TrustedLocalOwnerView } from '../apps/mobile/host/trusted-entries.js';

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');
it('uses the shared SQLite document owner, current identity and private-session boundary on mobile entries', async () => {
  const driver = MobileSqliteDriver.open(
    new NodeSqliteBinding(':memory:', new DatabaseSync(':memory:'))
  );
  const context = new Context();
  let composition = openComposition(context, mobileProfile);
  const policyFiber = context.plugin(contextPolicyPlugin);
  await policyFiber;
  let memory: Awaited<ReturnType<typeof openTrustedMemory>> | undefined;
  try {
    const identity = await openMobileLocalIdentity(driver, {
      ...mobileTestOwnerOptions('mobile-memory-owner'),
      sessionTtlMs: 60000,
      rememberMeTtlMs: 60000,
      crypto: { sha256Hex, randomUrlSafeToken: () => randomBytes(32).toString('base64url') }
    });
    const boot = await identity.bootstrap(
      mobileLocalOwnerMetadata({ userAgent: 'isolated-memory-test' })
    );
    let current = true;
    const resolveCurrent = async (): Promise<TrustedLocalOwnerView | null> => {
      if (!current) return null;
      const principal = await identity.resolve(boot.token);
      if (!principal) return null;
      const owner = principal.owner;
      return {
        ...(await identity.view(owner)),
        scope: { tenantId: owner.tenantId, userId: owner.userId, status: 'active' }
      };
    };
    const account = (await resolveCurrent())!;
    const stores = await openTrustedSessionStores(
      driver,
      { sha256Hex, now: Date.now },
      async (tenantId, userId) => {
        const actor = await resolveCurrent();
        return actor?.scope?.tenantId === tenantId && actor.scope.userId === userId
          ? actor.ownerId
          : null;
      }
    );
    const permissions = new CapabilityPermissions(
      await SqliteCapabilityPermissionStorage.open(driver, stores.runs)
    );
    const options = {
      composition,
      driver,
      stores,
      resolveCurrent,
      createAsyncContext: createPortableRuntimeAsyncContext,
      permissions: () => permissions,
      calls: () => undefined,
      selection: () => context.contextPolicy
    };
    memory = await openTrustedMemory(runtimeHost(options));
    expect(composition.snapshot().find((row) => row.runtime?.key === 'keeco.memory')?.active).toBe(
      true
    );
    const call = (name: string, payload: unknown) => memory!.entries.get(name)!(payload);
    const scope = { kind: 'personal' as const, id: account.ownerId };
    expect(await call('memory.scopes', {})).toMatchObject({
      scopes: [expect.objectContaining(scope)]
    });
    const write = {
      scope,
      commandId: 'isolated-first',
      memory: { text: '我周四下午固定复盘，不能安排新的会议。' },
      enabled: true,
      private: true
    };
    const saved = await call('memory.document.save', write);
    expect(saved).toMatchObject({ revision: 1, replayed: false });
    // The previous Node owner used SHA-256 over this exact UTF-8 JSON. Existing
    // command receipts must remain replayable across the portable adapter.
    const priorDigest = sha256Hex(
      JSON.stringify([
        false,
        {
          scope,
          title: '个人记忆',
          body: write.memory.text,
          enabled: true,
          private: true
        }
      ])
    );
    expect(
      (
        await driver.query('SELECT digest FROM memory_commands WHERE command_id=?', [
          write.commandId
        ])
      ).rows[0]?.digest
    ).toBe(priorDigest);
    await options.composition.dispose();
    expect(memory.core.closed).toBe(true);
    expect(composition.snapshot().find((row) => row.runtime?.key === 'keeco.memory')?.active).toBe(
      false
    );
    expect(await call('memory.document.get', scope)).toMatchObject({ ok: false, status: 503 });
    composition = openComposition(context, mobileProfile);
    options.composition = composition;
    memory = await openTrustedMemory(runtimeHost(options));
    expect(await call('memory.document.save', write)).toMatchObject({
      revision: 1,
      replayed: true
    });
    expect(await call('memory.document.get', scope)).toMatchObject({
      memory: write.memory,
      private: true
    });
    const preview = await call('memory.recall.preview', {
      query: '周四会议如何安排',
      scopes: [scope]
    });
    expect(preview).toMatchObject({
      records: [expect.objectContaining({ scope, text: write.memory.text, private: true })]
    });
    expect(
      await call('memory.recall.preview', {
        query: '查询',
        scopes: [{ ...scope, id: newEntityId() }]
      })
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      await call('memory.recall.preview', {
        query: '查询',
        scopes: [scope],
        accountId: newEntityId()
      })
    ).toMatchObject({ ok: false, status: 400, code: 'memory_invalid' });
    const sessionId = newEntityId();
    await stores.sessions.createSession({
      tenantId: account.scope!.tenantId,
      sessionId,
      workspaceId: 'personal',
      ownerType: 'human',
      ownerId: account.scope!.userId,
      title: 'memory owner test',
      now: new Date()
    });
    const request = {
      sessionId,
      tenantId: account.scope!.tenantId,
      userId: account.scope!.userId
    };
    expect((await memory.provider.readMaterials(request)).materials[0]?.text).toBe(
      write.memory.text
    );
    expect(
      (await memory.provider.readMaterials({ ...request, delegated: true })).materials
    ).toEqual([]);
    await stores.sessions.addMembership({
      tenantId: request.tenantId,
      sessionId,
      principalType: 'human',
      principalId: newEntityId(),
      role: 'viewer',
      historyGrant: true,
      now: new Date()
    });
    expect((await memory.provider.readMaterials(request)).materials).toEqual([]);
    expect(await call('memory.document.get', { ...scope, id: newEntityId() })).toMatchObject({
      ok: false,
      status: 403
    });
    const documentTransfer = await memory.authorizeResultTransfer('memory.document.get', scope);
    const historyTransfer = await memory.authorizeResultTransfer('memory.document.history', scope);
    expect(await memory.authorizeResultTransfer('memory.document.save', write)).toBeNull();
    await documentTransfer!();
    current = false;
    await expect(documentTransfer!()).rejects.toMatchObject({ code: 'memory_denied' });
    expect(await call('memory.document.get', scope)).toMatchObject({ ok: false, status: 401 });
    current = true;
    expect(
      await call('memory.document.forget', {
        scope: { kind: 'project', id: newEntityId() },
        commandId: 'project-forget'
      })
    ).toMatchObject({ ok: false, status: 400, code: 'memory_invalid' });
    await call('memory.document.forget', { scope, commandId: 'isolated-forget' });
    await expect(documentTransfer!()).rejects.toMatchObject({ code: 'memory_conflict' });
    await expect(historyTransfer!()).rejects.toMatchObject({ code: 'memory_conflict' });
    expect(await call('memory.document.get', scope)).toMatchObject({ memory: { text: '' } });
    const history = (await call('memory.document.history', scope)) as {
      history: Array<{ erased: boolean; memory: { text: string } }>;
    };
    expect(history.history).toHaveLength(2);
    expect(history.history.every((entry) => entry.erased && entry.memory.text === '')).toBe(true);
    expect(await call('memory.scopes', { accountId: newEntityId() })).toMatchObject({
      status: 400,
      code: 'memory_invalid'
    });
    const largeText = '忆'.repeat(1_000_000);
    await call('memory.document.save', {
      scope,
      commandId: 'large-formal-document',
      memory: { text: largeText },
      enabled: true,
      private: true
    });
    const historyIndex = await call('memory.document.history', {
      ...scope,
      view: 'index',
      limit: 1
    });
    expect(historyIndex).toMatchObject({
      items: [{ revision: 3, erased: false }],
      nextBeforeRevision: 3
    });
    expect(JSON.stringify(historyIndex)).not.toContain('忆');
    expect(
      await call('memory.document.history', {
        ...scope,
        view: 'index',
        beforeRevision: 3,
        limit: 1
      })
    ).toMatchObject({ items: [{ revision: 2, erased: true }], nextBeforeRevision: 2 });
    expect(
      await call('memory.document.history', { ...scope, view: 'version', revision: 3 })
    ).toMatchObject({ version: { revision: 3, memory: { text: largeText } } });
    expect(
      await call('memory.document.history', { ...scope, view: 'version', revision: 100 })
    ).toMatchObject({ ok: false, status: 404, code: 'memory_history_version_missing' });
    const versionGuard = await memory.authorizeResultTransfer('memory.document.history', {
      ...scope,
      view: 'version',
      revision: 3
    });
    await versionGuard!();
    let authorityReads = 0;
    const transfers = createTrustedResultTransfers({
      authorize: async (entry, payload) => {
        const guard = await memory!.authorizeResultTransfer(entry, payload);
        return guard
          ? async () => {
              authorityReads++;
              await guard();
            }
          : null;
      }
    });
    try {
      await transfers.transport.begin('memory.document.get', scope, 'large-formal-read');
      const result = await call('memory.document.get', scope);
      const descriptor = mobileResultTransferSchema.parse(
        await transfers.transport.prepare('large-formal-read', result)
      );
      expect(descriptor.byteLength).toBeGreaterThan(3_000_000);
      const restored = await receiveMobileTransferredResult(descriptor, {
        expectedEntry: 'memory.document.get',
        read: (payload) => transfers.entries.get('result.read')!(payload),
        release: (payload) => transfers.entries.get('result.release')!(payload)
      });
      expect(restored).toMatchObject({ memory: { text: largeText }, private: true, revision: 3 });
      expect(authorityReads).toBeGreaterThan(45);
      expect(transfers.usage()).toEqual({ active: 0, bytes: 0, pending: 0 });
      const versionRequest = { ...scope, view: 'version', revision: 3 };
      await transfers.transport.begin(
        'memory.document.history',
        versionRequest,
        'large-history-read'
      );
      const versionDescriptor = mobileResultTransferSchema.parse(
        await transfers.transport.prepare(
          'large-history-read',
          await call('memory.document.history', versionRequest)
        )
      );
      expect(versionDescriptor.byteLength).toBeGreaterThan(3_000_000);
      await call('memory.document.forget', { scope, commandId: 'forget-history-cached-version' });
      await expect(
        transfers.entries.get('result.read')!({
          transferId: versionDescriptor.transferId,
          sourceCallId: versionDescriptor.sourceCallId,
          offset: 0
        })
      ).rejects.toMatchObject({ code: 'memory_conflict' });
      expect(transfers.usage()).toEqual({ active: 0, bytes: 0, pending: 0 });
    } finally {
      transfers.dispose();
    }
    await expect(versionGuard!()).rejects.toMatchObject({ code: 'memory_conflict' });
    expect(
      await call('memory.document.history', { ...scope, view: 'version', revision: 3 })
    ).toMatchObject({ version: { revision: 3, erased: true, memory: { text: '' } } });
  } finally {
    await composition.dispose();
    await memory?.dispose();
    await policyFiber.dispose();
    await driver.close();
  }
});
