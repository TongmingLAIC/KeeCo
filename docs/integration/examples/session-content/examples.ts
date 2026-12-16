import { categoryChart, delivery, surface } from './slots.js';
import { contactCard, informationCard } from './information.js';

export const contact = contactCard({
  name: '沈知夏',
  email: 'zhixia@example.com',
  phone: '138 **** 2608'
});

export const recording = informationCard({
  title: '灯塔访谈录音',
  summary: '12 月 18 日 14:00 – 15:30',
  fields: [
    { label: '地点', value: '青屿声音工作室 · B 馆 302' },
    { label: '参与人', value: '沈知夏、周屿、许澄' },
    { label: '提醒', value: '提前 15 分钟' }
  ]
});

export const tasks = informationCard({
  title: '整理采访素材',
  summary: '周五截止 · 已完成 2 / 3',
  fields: [
    { label: '待处理', value: '补齐字幕时间码' },
    { label: '已完成', value: '核对采访对象姓名、清理背景噪声' }
  ]
});

const cuts = [
  { name: '灯塔', views: 1200, retention: [100, 94, 90, 87, 85, 83, 82] },
  { name: '海浪', views: 1200, retention: [100, 87, 80, 76, 73, 70, 68] }
] as const;

const summary = cuts.map(({ name, views, retention }) => {
  const rate = retention[6];
  return { name, views, completed: (views * rate) / 100, rate };
});
const views = summary.reduce((sum, cut) => sum + cut.views, 0);
const completed = summary.reduce((sum, cut) => sum + cut.completed, 0);

export const comparison = surface([
  {
    component: 'text',
    text: '两版各有 1,200 人次试看。横轴为播放秒数，纵轴为仍在观看的人次占比（%）。'
  },
  ...summary.map((cut) => ({
    component: 'metric' as const,
    label: cut.name + '开场',
    value: cut.rate,
    unit: '%'
  })),
  {
    component: 'metric',
    label: '完播率相差',
    value: cuts[0].retention[6] - cuts[1].retention[6],
    unit: '个百分点'
  },
  {
    component: 'chart',
    chartKind: 'line',
    series: cuts.map((cut) => ({
      name: cut.name + '开场',
      points: cut.retention.map((y, i) => ({ x: i * 5, y }))
    }))
  },
  {
    component: 'table',
    columns: ['开场画面', '试看人次', '看完人次', '完播率'],
    rows: [
      ...summary.map((cut) => [cut.name, cut.views, cut.completed, cut.rate.toFixed(1) + '%']),
      ['合计', views, completed, ((completed / views) * 100).toFixed(1) + '%']
    ]
  }
]);

const covers = [
  { id: 'light', label: '灯塔', time: '00:00', value: 54 },
  { id: 'hiker', label: '旅人', time: '00:12', value: 28 },
  { id: 'wave', label: '海浪', time: '00:04', value: 18 }
];
const totalVotes = covers.reduce((sum, cover) => sum + cover.value, 0);

export const votes = categoryChart({
  title: '最喜欢的封面',
  type: 'doughnut',
  rows: covers.map(({ label, value }) => ({ label, value }))
});

export const selection = {
  schemaVersion: 1,
  kind: 'table',
  id: 'cover-vote',
  title: '封面投票明细',
  source: { kind: 'inline', label: '封面单选记录' },
  columns: [
    { id: 'cover', label: '分镜' },
    { id: 'time', label: '出现时间' },
    { id: 'count', label: '票数' },
    { id: 'share', label: '占比' }
  ],
  rows: covers.map(({ id, label, time, value }) => ({
    id,
    cells: [label, time, value, totalVotes ? ((value / totalVotes) * 100).toFixed(0) + '%' : null]
  })),
  actions: ['analyze']
} as const;

export function trailer(video: string, poster: string, voice: string, stills: string[]) {
  return delivery({
    title: '潮汐来信 · 预告片',
    artifactId: video,
    posterId: poster,
    attachments: [voice, ...stills].map((artifactId) => ({ artifactId }))
  });
}
