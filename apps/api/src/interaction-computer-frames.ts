import { newEntityId } from '@keeco/ids';
import type { ComputerDriver } from '@keeco/plugins/composition/libraries/computer-integration';
import type { InteractionStore, OwnedAttachmentPort } from '@keeco/interaction-runtime';
import type { FrameHub } from '@keeco/interaction-view';

/** Bounded capture-only previews. No AX refresh, input, or background agent run. */
export function startComputerFrames(input: {
  store: InteractionStore;
  provider: ComputerDriver;
  attachments: OwnedAttachmentPort;
  hub: FrameHub;
  authorize: (subjectId: string, resourceId: string) => Promise<boolean>;
  onError: () => void;
}): () => Promise<void> {
  const frames = new Map<
    string,
    { owner: string; ids: string[]; revision: number; runId: string }
  >();
  let stopped = false;
  let pending: Promise<void> | null = null;
  const capture = async () => {
    for (const resourceId of input.provider.activeResourceIds()) {
      if (stopped) break;
      if (input.hub.viewerCount(resourceId) === 0) continue;
      const resource = await input.store.getResource(resourceId);
      if (
        !resource ||
        !['ready', 'active'].includes(resource.status) ||
        !(await input.authorize(resource.ownerSubjectId, resourceId))
      )
        continue;
      const lease = (await input.store.listResourceLeases(resourceId)).find(
        (entry) => entry.status === 'active' && Date.parse(entry.deadlineAt) > Date.now()
      );
      const activation = await input.store.currentActivation(resourceId);
      if (!lease || !activation) continue;
      const binding = {
        resourceId,
        activationId: activation.id,
        generation: Number(activation.generation),
        nodeId: resource.nodeId,
        providerId: resource.launchSpec.providerId,
        providerVersion: resource.launchSpec.providerVersion
      };
      const retained = frames.get(resourceId) ?? {
        owner: resource.ownerSubjectId,
        ids: [],
        revision: 0,
        runId: newEntityId()
      };
      frames.set(resourceId, retained);
      const image = await input.provider.captureLive(binding, {
        invocationId: newEntityId(),
        operationId: newEntityId(),
        subjectId: resource.ownerSubjectId,
        runId: retained.runId,
        binding,
        leaseId: lease.id,
        fence: Number(lease.fence),
        argsDigest: '0'.repeat(64),
        policyRevision: 'live-preview',
        grantRef: `lease:${lease.id}`,
        deadline: lease.deadlineAt
      });
      if (!image) continue;
      // The attachment store deduplicates identical pixels. Repeated frames
      // must not evict/delete an attachment still referenced by the live ring.
      if (!image.pixels) {
        const prior = retained.ids.indexOf(image.attachmentRef);
        if (prior >= 0) retained.ids.splice(prior, 1);
        retained.ids.push(image.attachmentRef);
      }
      frames.set(resourceId, retained);
      const current = await input.store.getResource(resourceId);
      const currentActivation = await input.store.currentActivation(resourceId);
      if (
        !stopped &&
        input.hub.viewerCount(resourceId) > 0 &&
        current &&
        ['ready', 'active'].includes(current.status) &&
        Number(current.fence) === Number(lease.fence) &&
        currentActivation?.id === activation.id &&
        Date.parse(lease.deadlineAt) > Date.now() &&
        (await input.authorize(resource.ownerSubjectId, resourceId))
      )
        input.hub.ingest(
          resourceId,
          {
            revision: ++retained.revision,
            frameRef: image.frameRef,
            mimeType: image.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png',
            byteSize: image.byteSize,
            dataRef: image.attachmentRef,
            transform: image.transform,
            capturedAt: new Date().toISOString()
          },
          image.pixels
        );
      for (const attachmentId of retained.ids.splice(0, Math.max(0, retained.ids.length - 16)))
        await input.attachments.remove?.({ attachmentId, ownerSubjectId: retained.owner });
    }
    for (const [resourceId, retained] of frames) {
      if (input.provider.activeResourceIds().includes(resourceId)) continue;
      for (const attachmentId of retained.ids)
        await input.attachments.remove?.({ attachmentId, ownerSubjectId: retained.owner });
      if (input.provider.nativePreview) input.hub.ring(resourceId)?.clear();
      frames.delete(resourceId);
    }
  };
  const timer = setInterval(
    () => {
      if (pending || stopped) return;
      pending = capture()
        .catch(input.onError)
        .finally(() => {
          pending = null;
        });
    },
    input.provider.nativePreview ? 125 : 1000
  );
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await pending;
    for (const [resourceId, retained] of frames) {
      if (input.provider.nativePreview) input.hub.ring(resourceId)?.clear();
      for (const attachmentId of retained.ids)
        await input.attachments.remove?.({ attachmentId, ownerSubjectId: retained.owner });
    }
    frames.clear();
  };
}
