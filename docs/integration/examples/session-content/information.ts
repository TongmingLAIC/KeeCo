import { personalContactFields } from '@keeco/contracts';
import { sessionSurfaceSchema } from '@keeco/contracts/session-resources';
import { z } from 'zod';

const field = z.object({ label: z.string().trim(), value: z.string().trim() });

/** Input for genui.publish. Only pass information visible to the whole audience. */
export function informationCard(input: {
  title: string;
  summary?: string;
  fields: readonly { label: string; value: string }[];
}) {
  const title = z.string().trim().min(1).parse(input.title);
  const summary = z.string().trim().optional().parse(input.summary);
  const fields = z
    .array(field)
    .parse(input.fields)
    .filter(({ label, value }) => label && value);
  const hasDetails = fields.length > 0;
  const heading = { component: 'Text', text: { path: '/title' }, variant: 'h4' };
  const preview = [
    { id: 'title', ...heading },
    ...(summary
      ? [{ id: 'summary', component: 'Text', text: { path: '/summary' }, variant: 'caption' }]
      : [])
  ];
  const components: Record<string, unknown>[] = [
    { id: hasDetails ? 'card' : 'root', component: 'Card', child: hasDetails ? 'row' : 'preview' },
    { id: 'preview', component: 'Column', children: preview.map((item) => item.id) },
    ...preview
  ];
  if (hasDetails) {
    const rows = fields.flatMap((_, i) => [
      {
        id: 'label-' + i,
        component: 'Text',
        text: { path: '/fields/' + i + '/label' },
        variant: 'caption'
      },
      { id: 'value-' + i, component: 'Text', text: { path: '/fields/' + i + '/value' } }
    ]);
    components.push(
      { id: 'root', component: 'Modal', trigger: 'card', content: 'details' },
      {
        id: 'row',
        component: 'Row',
        align: 'center',
        justify: 'spaceBetween',
        children: ['preview', 'hint']
      },
      { id: 'hint', component: 'Text', text: '查看详情', variant: 'caption' },
      {
        id: 'details',
        component: 'Column',
        children: ['heading', 'divider', ...rows.map((row) => row.id)]
      },
      { id: 'heading', ...heading },
      { id: 'divider', component: 'Divider' },
      ...rows
    );
  }

  const surfaceId = 'information';
  const catalogId = 'https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json';
  const value = { title, ...(summary ? { summary } : {}), fields };
  const jsonl = [
    { createSurface: { surfaceId, catalogId } },
    { updateComponents: { surfaceId, components } },
    { updateDataModel: { surfaceId, path: '/', value } }
  ]
    .map((message) => JSON.stringify({ version: 'v0.9', ...message }))
    .join('\n');
  sessionSurfaceSchema.shape.components.parse([{ component: 'a2ui', jsonl }]);
  return { protocol: 'a2ui', version: '0.9.0', data: { jsonl } } as const;
}

/** The modal is part of the published data. Never copy private notes into its model. */
export function contactCard(input: z.input<typeof personalContactFields>) {
  const { name, email, phone } = personalContactFields.parse(input);
  const digits = phone.replace(/\D/g, '');
  return informationCard({
    title: name,
    summary: email || (digits.length > 4 ? '电话尾号 ' + digits.slice(-4) : ''),
    fields: [
      { label: '邮箱', value: email },
      { label: '电话', value: phone }
    ]
  });
}
