import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { expect } from 'vitest';
import { PEER_RESOURCE_CHUNK_BYTES, readPeerSessionResource } from '@keeco/contracts';

export async function checkPeerSessionFile(
  app: FastifyInstance,
  headers: Record<string, string>,
  sessionId: string,
  peerRead: (
    path: string,
    query: Record<string, string>
  ) => Promise<{ status: number; body: unknown }>
) {
  const bytes = await readFile(
    new URL('../../packages/plugins/src/modules/office/kernel/themes/launch.pptx', import.meta.url)
  );
  const mediaType = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  expect(bytes.length).toBeGreaterThan(PEER_RESOURCE_CHUNK_BYTES);
  const uploaded = await app.inject({
    method: 'POST',
    url: '/api/v1/artifacts',
    headers: {
      ...headers,
      'content-type': 'application/octet-stream',
      'x-artifact-name': 'slides.pptx',
      'x-artifact-media-type': mediaType
    },
    payload: bytes
  });
  expect(uploaded.statusCode, uploaded.body).toBe(201);
  const reference = {
    resourceId: 'artifact:' + uploaded.json().artifactId,
    versionRef: uploaded.json().digest as string
  };
  const base = '/api/v1/sessions/' + sessionId;
  const link = async (audience: 'members' | 'owner') => {
    const response = await app.inject({
      method: 'POST',
      url: base + '/resource-links',
      headers,
      payload: {
        ...reference,
        relation: 'artifact_delivery',
        audience,
        sourceRef: audience + '-file'
      }
    });
    expect(response.statusCode, response.body).toBe(201);
    return response.json().link.linkId as string;
  };
  await link('owner');
  const get = (offset: number) =>
    peerRead(base + '/resource-content', { ...reference, offset: String(offset) });
  const links = () =>
    peerRead(base + '/resource-links', { relation: 'artifact_delivery', activeOnly: 'true' });
  expect((await links()).body).toEqual({ links: [] });
  expect((await get(0)).status).toBe(404);
  const membersLink = await link('members');
  expect((await links()).body).toMatchObject({ links: [{ ...reference, linkId: membersLink }] });
  expect((await peerRead(base + '/resource-description', reference)).body).toMatchObject({
    digest: reference.versionRef,
    contentLength: bytes.length,
    name: 'slides.pptx',
    mediaType
  });
  expect(
    (await peerRead(base + '/resource-description', { ...reference, versionRef: 'v2' })).status
  ).toBe(404);
  const file = await readPeerSessionResource(async (offset) => {
    const response = await get(offset);
    expect(response.status, JSON.stringify(response.body).slice(0, 300)).toBe(200);
    return response.body;
  });
  expect(Buffer.from(file.bytes).equals(bytes)).toBe(true);
  const removed = await app.inject({
    method: 'DELETE',
    url: base + '/resource-links/' + membersLink,
    headers
  });
  expect(removed.statusCode, removed.body).toBe(204);
  expect((await get(PEER_RESOURCE_CHUNK_BYTES)).status).toBe(404);
}
