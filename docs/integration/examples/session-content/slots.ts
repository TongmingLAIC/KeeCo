import { pluginDeliveryDocumentSchema } from '@keeco/contracts';
import {
  sessionA2uiCatalogId,
  sessionChartApi,
  sessionChartDataSchema
} from '@keeco/contracts/session-a2ui';
import { sessionSurfaceSchema, type SurfaceComponent } from '@keeco/contracts/session-resources';
import { z } from 'zod';

export type DataSlot = Extract<
  SurfaceComponent,
  { component: 'text' | 'metric' | 'table' | 'chart' }
>;

/** Input for session.surface.publish. A plugin supplies display data, never action tokens. */
export function surface(components: DataSlot[]) {
  const blocks = sessionSurfaceSchema.shape.components.min(1).parse(components);
  for (const block of blocks) {
    switch (block.component) {
      case 'text':
      case 'metric':
        break;
      case 'chart':
        if (block.chartKind === 'pie' && block.series.some((s) => s.points.some((p) => p.y < 0)))
          throw new Error('饼图不能使用负值，请改用条形图或表格。');
        break;
      case 'table':
        if (block.rows.some((row) => row.length !== block.columns.length))
          throw new Error('每行的单元格数量必须与列数一致。');
        break;
      default:
        throw new Error('仅接受文字、指标、表格和图表。');
    }
  }
  return { rendererKey: 'genui.v1', components: blocks };
}

type CategoryChart = {
  title: string;
  type: 'bar' | 'line' | 'pie' | 'doughnut';
  rows: { label: string; value: number }[];
};

/** Input for genui.publish. The chart and its data table read the same /rows binding. */
export function categoryChart({ title, type, rows }: CategoryChart) {
  const data = sessionChartDataSchema.parse(rows);
  if (type === 'pie' || type === 'doughnut') {
    if (data.some((row) => row.value < 0) || (data.length && !data.some((row) => row.value > 0)))
      throw new Error('占比图要求数值非负且总和大于零。');
  }
  const chart = sessionChartApi.schema.parse({ title, type, chartData: { path: '/rows' } });
  const surfaceId = 'comparison';
  const messages = [
    { createSurface: { surfaceId, catalogId: sessionA2uiCatalogId } },
    { updateComponents: { surfaceId, components: [{ id: 'root', component: 'Chart', ...chart }] } },
    { updateDataModel: { surfaceId, path: '/', value: { rows: data } } }
  ];
  const jsonl = messages
    .map((message) => JSON.stringify({ version: 'v0.9', ...message }))
    .join('\n');
  sessionSurfaceSchema.shape.components.parse([{ component: 'a2ui', jsonl }]);
  return { protocol: 'a2ui', version: '0.9.0', data: { jsonl } };
}

const ref = z.strictObject({ artifactId: z.uuidv7(), posterId: z.uuidv7().optional() });
const deliverySchema = ref.extend({
  title: z.string().trim().min(1).max(200),
  attachments: z.array(ref).max(8).optional(),
  document: pluginDeliveryDocumentSchema.optional(),
  evidenceId: z.uuidv7().optional(),
  partial: z.boolean().default(false)
});

/** Input for artifacts.deliver. Only the host can verify publication ownership and MIME types. */
export function delivery(input: z.input<typeof deliverySchema>) {
  const result = deliverySchema.parse(input);
  const ids = (result.attachments ?? []).map((file) => file.artifactId);
  if (new Set([result.artifactId, ...ids]).size !== ids.length + 1)
    throw new Error('主件与附件不能重复。');
  if (result.document?.items.some((item) => item.image && !ids.includes(item.image.artifactId)))
    throw new Error('正文插图必须随本次交付附上。');
  return result;
}
