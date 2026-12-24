import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId, isEntityId } from '@keeco/ids';
import type { ApplicationInvocation } from '@keeco/contracts';
import {
  PersonalContacts,
  personalContactTools,
  type ContactAdmission
} from '@keeco/plugins/directory';
import { executionValueDigest, type RunRecord } from '@keeco/agent-runtime';
import { registerPersonalContactRoutes } from '../packages/plugins/src/modules/directory/host/routes.js';

it('keeps personal contacts without enterprise membership, protects ownership, and recovers after restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-personal-contacts-'));
  let db = await SqliteDatabase.open(join(root, 'contacts.sqlite'));
  const ownerId = newEntityId();
  const otherId = newEntityId();
  const invocation: ApplicationInvocation = {
    kind: 'human',
    principal: {
      kind: 'local-owner',
      ownerId,
      deviceId: newEntityId(),
      scope: { userId: ownerId, tenantId: newEntityId() },
      proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date().toISOString() }
    }
  };
  let revoked = false;
  const seen: string[] = [];
  const admission: ContactAdmission = async (_invocation, _ownerId, capability, action) => {
    seen.push(capability);
    if (revoked)
      throw Object.assign(new Error('revoked'), {
        statusCode: 403,
        applicationPublicMessage: '访问已撤销。'
      });
    return action();
  };
  const app = Fastify();
  let actor: string | undefined = ownerId;
  let service = await PersonalContacts.sqlite(db, admission);
  registerPersonalContactRoutes(app, {
    service,
    resolve: async () => (actor ? { ownerId: actor, invocation } : null)
  });
  try {
    const create = (payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: '/api/v1/personal-contacts', payload });
    const body = {
      name: '林一',
      email: 'lin@example.com',
      phone: '+86 10000',
      notes: '项目联系人',
      commandKey: 'create-one'
    };
    const first = await create(body);
    expect(first.statusCode).toBe(200);
    const contact = first.json().contact;
    expect(isEntityId(contact.id)).toBe(true);
    expect(contact).not.toHaveProperty('accountId');
    expect((await create(body)).json().contact.id).toBe(contact.id);
    expect((await create({ ...body, name: '另一个人' })).statusCode).toBe(409);
    expect((await create({ ...body, ownerId: otherId })).statusCode).toBe(400);
    expect((await app.inject('/api/v1/personal-contacts?query=林')).json().contacts).toHaveLength(
      1
    );
    const change = {
      name: '林二',
      email: body.email,
      phone: body.phone,
      notes: body.notes,
      expectedRevision: 1
    };
    const update = () =>
      app.inject({
        method: 'POST',
        url: `/api/v1/personal-contacts/${contact.id}`,
        payload: change
      });
    expect((await update()).json().contact.revision).toBe(2);
    expect((await update()).statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/personal-contacts/${contact.id}`,
          payload: { ...change, name: '旧更改' }
        })
      ).statusCode
    ).toBe(409);
    actor = otherId;
    expect((await app.inject('/api/v1/personal-contacts')).json().contacts).toEqual([]);
    expect((await update()).statusCode).toBe(404);
    actor = ownerId;
    revoked = true;
    expect((await app.inject('/api/v1/personal-contacts')).statusCode).toBe(403);
    expect((await create({ ...body, commandKey: 'denied' })).statusCode).toBe(403);
    revoked = false;
    expect((await app.inject('/api/v1/personal-contacts')).json().contacts[0].name).toBe('林二');
    expect(seen).toEqual(
      expect.arrayContaining(['directory.read', 'directory.create', 'directory.update'])
    );
    await app.close();
    service.dispose();
    await db.close();
    db = await SqliteDatabase.open(join(root, 'contacts.sqlite'));
    service = await PersonalContacts.sqlite(db, admission);
    const access = service.forInvocation(invocation);
    expect((await access.list(ownerId, {})).contacts[0]).toMatchObject({
      id: contact.id,
      name: '林二',
      revision: 2
    });
    await expect(access.remove(ownerId, contact.id, { expectedRevision: 1 })).rejects.toMatchObject(
      { statusCode: 409 }
    );
    await access.remove(ownerId, contact.id, { expectedRevision: 2 });
    expect((await access.list(ownerId, {})).contacts).toEqual([]);
    await expect(access.create(ownerId, body)).rejects.toMatchObject({ statusCode: 409 });
    expect(seen).toContain('directory.delete');
    service.dispose();
    await expect(access.list(ownerId, {})).rejects.toThrow('directory_host_unavailable');
  } finally {
    await app.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('requires native dispatch evidence and refuses contacts after final read revocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-contacts-native-'));
  const db = await SqliteDatabase.open(join(root, 'contacts.sqlite'));
  const ownerId = newEntityId();
  const runId = newEntityId();
  const run = { id: runId } as RunRecord;
  let checks = 0;
  const service = await PersonalContacts.sqlite(
    db,
    async (_invocation, _ownerId, _capability, action) => action()
  );
  try {
    const tools = personalContactTools(
      () => service,
      async (_run, capability, input) => {
        checks += 1;
        if (checks > 1) throw new Error('directory_revoked');
        return {
          ownerId,
          invocation: {
            kind: 'agent',
            principal: {
              kind: 'agent-run',
              runId,
              delegationId: newEntityId(),
              scope: { tenantId: 'local', userId: ownerId },
              initiator: {
                kind: 'account',
                accountId: ownerId,
                scope: { tenantId: 'local', userId: ownerId },
                proof: { kind: 'session', sessionId: newEntityId() }
              }
            },
            context: {
              capabilityId: capability,
              callId: 'tool:read-one',
              argumentsDigest: executionValueDigest(input)
            },
            withCommitGuard: (action) => action()
          }
        };
      }
    );
    const read = tools.find((tool) => tool.id === 'directory.read')!;
    await expect(read.run({}, run, undefined, { callId: 'read-one' })).rejects.toThrow(
      'application_native_dispatch_required'
    );
    expect(checks).toBe(0);
    await expect(
      read.run({}, run, undefined, {
        callId: 'read-one',
        native: {
          kind: 'native-tool',
          runId,
          runtimeSessionId: newEntityId(),
          writerFence: 'test-fence',
          callId: 'tool:read-one',
          attemptId: newEntityId(),
          generation: 1,
          bindingDigest: 'test-binding'
        }
      })
    ).rejects.toThrow('directory_revoked');
    expect(checks).toBe(2);
  } finally {
    service.dispose();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses a queued contact mutation after its owning host is disposed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-contacts-lifetime-'));
  const db = await SqliteDatabase.open(join(root, 'contacts.sqlite'));
  const ownerId = newEntityId();
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const service = await PersonalContacts.sqlite(
    db,
    async (_invocation, _ownerId, _capability, action) => {
      entered();
      await gate;
      return action();
    }
  );
  const invocation: ApplicationInvocation = {
    kind: 'human',
    principal: {
      kind: 'account',
      accountId: ownerId,
      scope: { tenantId: 'local', userId: ownerId },
      proof: { kind: 'session', sessionId: newEntityId() }
    }
  };
  try {
    const pending = service
      .forInvocation(invocation)
      .create(ownerId, { name: '不能保存', commandKey: 'disposed' });
    await waiting;
    service.dispose();
    release();
    await expect(pending).rejects.toThrow('directory_host_unavailable');
    expect((await db.query('SELECT * FROM personal_contacts')).rows).toHaveLength(0);
  } finally {
    release();
    service.dispose();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
