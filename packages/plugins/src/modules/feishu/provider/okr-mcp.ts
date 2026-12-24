import { z } from 'zod';
import { localTool } from './catalog-request.js';

const id = z.string().regex(/^[1-9]\d{0,18}$/);
const query = z.strictObject({
  user_id_type: z.literal('open_id').optional(),
  department_id_type: z.enum(['department_id', 'open_department_id']).optional()
});
const params = query.optional();
const title = z.string().regex(/\S/).describe('目标或关键结果的纯文本标题，替换整段内容。');
// JSON Schema's floating-point multipleOf rejects valid fractions such as 0.3.
const fraction = (digits: number) =>
  z
    .number()
    .min(0)
    .max(1)
    .refine((v) => Number(v.toFixed(digits)) === v);
const fields = {
  deadline: z
    .string()
    .regex(/^(0|\d{13})$/)
    .optional()
    .describe('截止时间，Unix 毫秒时间戳。'),
  score: fraction(1).optional().describe('仅在明确要求评分时填写，最多一位小数，不代表进度。'),
  apply_to_draft: z.boolean().optional().describe('仅操作草稿时设为 true。')
};
const category = { category_id: id.optional() };
const grant = {
  service: 'okr',
  risk: 'write' as const,
  scopes: [['okr:okr.content:writeonly']]
};
const objective = z.strictObject({ objective_id: id });
const keyResult = z.strictObject({ key_result_id: id });
const owner = z.object({ owner_type: z.literal('user'), user_id: z.string().min(1).optional() });
const readParams = query.extend({ prefer_draft: z.boolean().optional() }).optional();
const readGrant = {
  service: 'okr',
  method: 'GET',
  risk: 'read' as const,
  scopes: [['okr:okr.content:readonly']]
};

function lookup(
  kind: 'objective' | 'key_result',
  target: string,
  params: z.output<typeof readParams>
) {
  const entry = z.looseObject({
    id: z.literal(target),
    owner,
    is_draft: params?.prefer_draft ? z.boolean().optional() : z.literal(false).optional(),
    ...(kind === 'objective' ? { cycle_id: id } : { objective_id: id })
  });
  return {
    method: 'GET' as const,
    path: 'okr/v2/' + kind + 's/' + target,
    ...(params ? { params } : {}),
    read: (raw: unknown) => z.object({ [kind]: entry }).parse(raw)
  };
}

const readObjective = localTool(
  {
    ...readGrant,
    name: 'okr.objectives.get',
    title: '查看目标',
    path: '/open-apis/okr/v2/objectives/{objective_id}'
  },
  '按目标 ID 查询，核对所属用户、用户周期、草稿状态与内容。prefer_draft 优先读取草稿，仍需检查 is_draft。',
  z.strictObject({ path: objective, params: readParams }),
  ({ path, params }) => lookup('objective', path.objective_id, params)
);

const readKeyResult = localTool(
  {
    ...readGrant,
    name: 'okr.key_results.get',
    title: '查看关键结果',
    path: '/open-apis/okr/v2/key_results/{key_result_id}'
  },
  '按关键结果 ID 查询，核对所属目标与草稿状态。评分不代表完成度，量化进度请另用 okr.key_result.indicators.list。',
  z.strictObject({ path: keyResult, params: readParams }),
  ({ path, params }) => lookup('key_result', path.key_result_id, params)
);

function content(text: string) {
  return {
    blocks: [
      {
        block_element_type: 'paragraph',
        paragraph: { elements: [{ paragraph_element_type: 'textRun', text_run: { text } }] }
      }
    ]
  };
}

const createObjective = localTool(
  {
    ...grant,
    name: 'okr.cycle.objectives.create',
    title: '创建周期内的目标',
    method: 'POST',
    path: '/open-apis/okr/v2/cycles/{cycle_id}/objectives'
  },
  '确认所属人和用户周期再创建目标。返回 objective_id，核对内容请另用 okr.objectives.get。',
  z.strictObject({
    path: z.strictObject({ cycle_id: id }),
    params,
    data: z.strictObject({
      title,
      ...fields,
      ...category,
      weight: fraction(3).optional().describe('目标权重，最多三位小数。')
    })
  }),
  ({ path, params, data: { title, ...data } }) => ({
    method: 'POST',
    path: 'okr/v2/cycles/' + path.cycle_id + '/objectives',
    ...(params ? { params } : {}),
    data: { ...data, content: content(title) },
    read: (raw) => z.object({ objective_id: id }).parse(raw)
  })
);

const createKeyResult = localTool(
  {
    ...grant,
    name: 'okr.objective.key_results.create',
    title: '创建目标的关键结果',
    method: 'POST',
    path: '/open-apis/okr/v2/objectives/{objective_id}/key_results'
  },
  '在已确认的目标下新增一项关键结果。返回 key_result_id，核对内容请另用 okr.key_results.get。',
  z.strictObject({ path: objective, params, data: z.strictObject({ title, ...fields }) }),
  ({ path, params, data: { title, ...data } }) => ({
    method: 'POST',
    path: 'okr/v2/objectives/' + path.objective_id + '/key_results',
    ...(params ? { params } : {}),
    data: { ...data, content: content(title) },
    read: (raw) => z.object({ key_result_id: id }).parse(raw)
  })
);

const changes = z.strictObject({ title: title.optional(), ...fields });
const hasChange = (data: z.output<typeof changes>) =>
  Object.keys(data).some((key) => key !== 'apply_to_draft');

function confirmedContent(text: string) {
  const run = z.object({
    paragraph_element_type: z.literal('textRun'),
    text_run: z.object({ text: z.literal(text) })
  });
  const block = z.object({
    block_element_type: z.literal('paragraph'),
    paragraph: z.object({ elements: z.tuple([run]) })
  });
  return z.object({ blocks: z.tuple([block]) });
}

function patch(
  kind: 'objective' | 'key_result',
  target: string,
  query: z.output<typeof params>,
  data: z.output<typeof changes> & { category_id?: string | undefined }
) {
  const { title, ...rest } = data;
  const updated = z.object({
    id: z.literal(target),
    is_draft: data.apply_to_draft ? z.literal(true) : z.literal(false).optional(),
    score: data.score === undefined ? z.number().optional() : z.literal(data.score),
    deadline: data.deadline === undefined ? z.string().optional() : z.literal(data.deadline),
    ...(data.category_id === undefined ? {} : { category_id: z.literal(data.category_id) }),
    ...(kind === 'objective' ? { cycle_id: id } : { objective_id: id }),
    ...(title ? { content: confirmedContent(title) } : {})
  });
  return {
    method: 'PATCH' as const,
    path: 'okr/v2/' + kind + 's/' + target,
    ...(query ? { params: query } : {}),
    data: { ...rest, ...(title ? { content: content(title) } : {}) },
    read: (raw: unknown) => z.object({ [kind]: updated }).parse(raw)
  };
}

const patchObjective = localTool(
  {
    ...grant,
    name: 'okr.objectives.patch',
    title: '修改目标',
    method: 'PATCH',
    path: '/open-apis/okr/v2/objectives/{objective_id}'
  },
  '确认原目标、周期和修改内容。只传要修改的字段，改名会用纯文本替换原富文本标题。',
  z.strictObject({ path: objective, params, data: changes.extend(category).refine(hasChange) }),
  ({ path, params, data }) => patch('objective', path.objective_id, params, data)
);

const patchKeyResult = localTool(
  {
    ...grant,
    name: 'okr.key_results.patch',
    title: '修改关键结果',
    method: 'PATCH',
    path: '/open-apis/okr/v2/key_results/{key_result_id}'
  },
  '确认关键结果、所属目标和修改内容。只传要修改的字段，改名会用纯文本替换原富文本标题。',
  z.strictObject({ path: keyResult, params, data: changes.refine(hasChange) }),
  ({ path, params, data }) => patch('key_result', path.key_result_id, params, data)
);

export const okrTools = [
  readObjective,
  readKeyResult,
  createObjective,
  createKeyResult,
  patchObjective,
  patchKeyResult
];
