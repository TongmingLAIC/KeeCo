import { definePlugin, type Call } from '@keeco/kernel-api';
import type { ReleaseContract } from '@keeco/plugin-platform/composition/portable';
import { z } from 'zod';

export const saveNote = 'conformance.note.save';
export const noteTitle = 'conformance.note.title';
/** The last Call the tool received, kept to prove it cannot be used again. */
export const kept: { call?: Call; send?: () => Promise<void> } = {};

/** Written once. No branch names a host. */
export const notePlugin = definePlugin({
  name: 'conformance-note',
  inject: ['tools', 'notifications'],
  apply(ctx) {
    ctx.tools.bind(saveNote, async (input, call) => {
      const { text } = input as { text: string };
      const send = () =>
        ctx.notifications.send(call, {
          key: text,
          title: '已保存笔记',
          body: text,
          open: { label: '查看', route: '/notes' }
        });
      Object.assign(kept, { call, send });
      await send();
      return { text, owner: call.principal.kind, origin: call.origin };
    });
    ctx.tools.bind(noteTitle, async (input) => (input as { text: string }).text.slice(0, 4));
  }
});

const params = z.strictObject({ id: z.string() });
export const noteRoutes = definePlugin({
  name: 'conformance-routes',
  inject: ['routes'],
  apply(ctx) {
    ctx.routes.mount([
      {
        operation: 'conformance.note.read',
        method: 'GET',
        path: '/api/v1/conformance/notes/:id',
        params,
        handler: async (call, input) => ({
          id: (input.params as z.infer<typeof params>).id,
          reader: call.principal.kind
        })
      },
      {
        operation: 'conformance.note.write',
        method: 'POST',
        path: '/api/v1/conformance/notes',
        body: z.strictObject({ text: z.string() }),
        handler: async (call, input) => ({ body: input.body, writer: call.principal.kind })
      }
    ]);
  }
});

const text = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false
};
const tool = (id: string, output: object, effect: 'none' | 'idempotent') => ({
  kind: 'tool',
  id,
  entry: 'note',
  version: '1.0.0',
  title: id,
  description: `Conformance tool ${id}`,
  input: text,
  output,
  effect,
  permissions: []
});
export const noteEntries = [
  { id: 'note', name: 'conformance-note' },
  { id: 'note-routes', name: 'conformance-routes' }
];
export const noteContract: ReleaseContract = {
  entries: noteEntries,
  supply: {
    originalManifest: {},
    components: [
      {
        kind: 'bundle-host',
        descriptor: {
          declaration: {
            specVersion: '1.1',
            displayName: 'Conformance notes',
            summary: 'Conformance notes',
            purpose: 'content',
            capabilities: [
              tool(
                saveNote,
                {
                  type: 'object',
                  properties: {
                    text: { type: 'string' },
                    owner: { type: 'string' },
                    origin: { type: 'string' }
                  },
                  required: ['text', 'owner', 'origin']
                },
                'idempotent'
              ),
              tool(noteTitle, { type: 'string' }, 'none')
            ]
          }
        }
      }
    ]
  } as unknown as ReleaseContract['supply']
};
