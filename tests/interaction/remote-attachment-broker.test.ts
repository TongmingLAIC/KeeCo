import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  BrokerStaging,
  BrokerResultSink,
  NodeCapabilitiesCache,
  PairingAuthority,
  NodeBrokerClient
} from '@keeco/interaction-node';
import { RemoteAttachmentBridge } from '@keeco/browser-use';
import {
  registerInteractionNodeBrokerRoute,
  INTERACTION_NODE_BROKER_PREFIX
} from '../../apps/api/src/interaction-node-broker.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
async function stack() {
  const authority = new PairingAuthority(),
    staging = new BrokerStaging();
  const subjectId = newEntityId(),
    nodeId = newEntityId(),
    runId = newEntityId();
  const binding = {
    resourceId: newEntityId(),
    activationId: newEntityId(),
    generation: 1,
    nodeId,
    providerId: 'playwright',
    providerVersion: '1.64.0'
  };
  const issued = await authority.issuePairing({
    accountId: subjectId,
    deviceId: newEntityId(),
    kinds: ['browser'],
    providers: ['playwright'],
    authorityDomain: 'attachment.test',
    ttlMs: 60_000,
    now: Date.now()
  });
  const paired = await authority.consumePairing({ code: issued.code, nodeId, now: Date.now() });
  if (paired.status !== 'issued') throw Error('pairing failed');
  const bytes = Buffer.from('remote attachment 中文 bytes');
  const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const attachmentId = newEntityId();
  const state = {
    allowed: true,
    revokeDuringRead: false,
    revokeDuringWrite: false,
    reads: 0,
    writes: 0
  };
  const app = Fastify();
  registerInteractionNodeBrokerRoute(app, {
    authority,
    staging,
    results: new BrokerResultSink(),
    capabilities: new NodeCapabilitiesCache(),
    authorizeResourceUse: async (input) =>
      input.subjectId === subjectId && input.resourceId === binding.resourceId && state.allowed
        ? { allowed: true }
        : { refused: { code: 'authorization_revoked' } },
    attachments: {
      open: async () => {
        state.reads++;
        if (state.revokeDuringRead) state.allowed = false;
        return { bytes, digest, mimeType: 'text/plain' };
      },
      write: async (input) => {
        state.writes++;
        expect(Buffer.from(input.bytes)).toEqual(bytes);
        if (state.revokeDuringWrite) state.allowed = false;
        return { attachmentId };
      }
    }
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  cleanup.push(() => app.close());
  const address = app.server.address();
  if (!address || typeof address === 'string') throw Error('address');
  const broker = new NodeBrokerClient({
    baseUrl: `http://127.0.0.1:${address.port}${INTERACTION_NODE_BROKER_PREFIX}`,
    nodeId,
    secret: paired.credential.secret
  });
  const bridge = new RemoteAttachmentBridge(broker);
  function stage(op: 'upload' | 'files', options: { expired?: boolean; wrongNode?: boolean } = {}) {
    const invocationId = newEntityId();
    const tee = {
      invocationId,
      operationId: newEntityId(),
      subjectId,
      runId,
      binding,
      leaseId: newEntityId(),
      fence: 1,
      argsDigest: 'a'.repeat(64),
      policyRevision: 'test',
      deadline: new Date(Date.now() + (options.expired ? -1000 : 30000)).toISOString(),
      grantRef: 'test:grant'
    };
    staging.stage({
      invocationId,
      argsDigest: 'a'.repeat(64),
      nodeId: options.wrongNode ? newEntityId() : nodeId,
      args: {
        op,
        binding,
        tee,
        ...(op === 'upload'
          ? { input: { attachmentId, targetRef: 'el:1', observationRevision: 1 } }
          : {})
      }
    });
    return invocationId;
  }
  const write = {
    ownerSubjectId: subjectId,
    runId,
    bytes,
    digest,
    byteSize: bytes.length,
    mimeType: 'text/plain'
  };
  return { stage, bridge, broker, state, subjectId, attachmentId, bytes, write };
}

describe('real HTTP authenticated remote attachment byte bridge', () => {
  it('round trips exact bytes with authoritative references and invocation scope', async () => {
    const s = await stack();
    expect(await s.bridge.withInvocation(s.stage('files'), () => s.bridge.write(s.write))).toEqual({
      attachmentId: s.attachmentId
    });
    const read = await s.bridge.withInvocation(s.stage('upload'), () =>
      s.bridge.open({ attachmentId: s.attachmentId, asSubjectId: s.subjectId })
    );
    expect('bytes' in read && Buffer.from(read.bytes)).toEqual(s.bytes);
    await expect(
      s.bridge.open({ attachmentId: s.attachmentId, asSubjectId: s.subjectId })
    ).rejects.toThrow('附件访问需要已准入的调用。');
  });
  it('refuses foreign owners, attachment substitution, wrong nodes, expired calls and altered digests', async () => {
    const s = await stack(),
      upload = s.stage('upload');
    for (const input of [
      { attachmentId: newEntityId(), asSubjectId: s.subjectId },
      { attachmentId: s.attachmentId, asSubjectId: newEntityId() }
    ])
      await expect(s.bridge.withInvocation(upload, () => s.bridge.open(input))).rejects.toThrow(
        '远程附件传输被拒绝。'
      );
    for (const options of [{ wrongNode: true }, { expired: true }])
      await expect(
        s.bridge.withInvocation(s.stage('files', options), () => s.bridge.write(s.write))
      ).rejects.toThrow('远程附件传输被拒绝。');
    for (const input of [
      { ...s.write, ownerSubjectId: newEntityId() },
      { ...s.write, runId: newEntityId() },
      { ...s.write, digest: 'sha256:' + '0'.repeat(64) }
    ])
      await expect(
        s.bridge.withInvocation(s.stage('files'), () => s.bridge.write(input))
      ).rejects.toThrow('远程附件传输被拒绝。');
    expect(s.state.reads).toBe(0);
    expect(s.state.writes).toBe(0);
  });
  it('withholds bytes and references when revoked during storage I/O', async () => {
    const s = await stack();
    s.state.revokeDuringRead = true;
    await expect(
      s.bridge.withInvocation(s.stage('upload'), () =>
        s.bridge.open({ attachmentId: s.attachmentId, asSubjectId: s.subjectId })
      )
    ).rejects.toThrow('远程附件传输被拒绝。');
    s.state.allowed = true;
    s.state.revokeDuringWrite = true;
    await expect(
      s.bridge.withInvocation(s.stage('files'), () => s.bridge.write(s.write))
    ).rejects.toThrow('远程附件传输被拒绝。');
    expect(s.state.reads).toBe(1);
    expect(s.state.writes).toBe(1);
  });
});
