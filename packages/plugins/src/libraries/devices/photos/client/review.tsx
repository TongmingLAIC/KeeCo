import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { formatFullDateTime } from '@keeco/shared/format';
import { type Review, type Reviews, queryReview, attachments, plain } from '../../client/core';
import { pick } from '../../client/pick';

const fetchPhoto: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('添加照片或视频');
  if (!mobileDeviceActions['photo.fetch'].safeParse(input).success)
    return { action, unavailable: true };
  return {
    action,
    device: {
      icon: 'mobile',
      confirmLabel: interfaceCopy('在手机上预览'),
      fields: [
        { label: interfaceCopy('附件'), value: interfaceCopy('1 张照片或 1 段视频') },
        { label: interfaceCopy('添加到'), value: interfaceCopy('当前会话') }
      ],
      hint: interfaceCopy('在手机上预览并确认后，才会发送附件。')
    }
  };
};
const photos: NonNullable<Review['describe']> = (_tool, input) => {
  const result = mobileDeviceActions['photos.read'].safeParse(input);
  if (!result.success) return { action: interfaceCopy('查看相册信息'), unavailable: true };
  const { startAt, endAt, kind, album, countOnly, includeAlbums } = result.data;
  const media = kind ?? 'all';
  const titles = includeAlbums
    ? { photo: '统计照片和相簿', video: '统计视频和相簿', all: '统计照片、视频和相簿' }
    : countOnly
      ? { photo: '统计照片数量', video: '统计视频数量', all: '统计照片和视频数量' }
      : { photo: '查看照片信息', video: '查看视频信息', all: '查看照片和视频信息' };
  return {
    action: interfaceCopy(titles[media]),
    device: {
      icon: 'mobile',
      fields: [
        {
          label: interfaceCopy('范围'),
          value: interfaceCopy(album ? '指定相簿' : '已授权的相册内容')
        },
        ...(startAt
          ? [{ label: interfaceCopy('开始时间'), value: formatFullDateTime(startAt) }]
          : []),
        ...(endAt ? [{ label: interfaceCopy('结束时间'), value: formatFullDateTime(endAt) }] : []),
        {
          returnedData: true,
          label: interfaceCopy('可见内容'),
          value: interfaceCopy(
            countOnly
              ? includeAlbums && media === 'all'
                ? '总数、照片数量和视频数量'
                : '仅返回数量'
              : '总数、拍摄时间、尺寸、时长、收藏和截屏标记'
          )
        },
        ...(includeAlbums
          ? [
              {
                label: interfaceCopy('相簿信息'),
                value: interfaceCopy('名称和项目数量（最多 100 个相簿）')
              }
            ]
          : [])
      ],
      ...(countOnly
        ? {
            confirmLabel: interfaceCopy(album ? '在手机上核对' : '允许统计'),
            hint: interfaceCopy('不会发送照片、视频或单项信息。')
          }
        : album
          ? {
              confirmLabel: interfaceCopy('在手机上核对'),
              hint: interfaceCopy('在手机上核对相簿后，可在本次任务中继续读取。')
            }
          : queryReview(interfaceCopy('获取照片或视频需另行确认。')))
    }
  };
};
export default {
  'photo.save': {
    describe: attachments(
      'photo.save',
      '保存到相册',
      '1 张图片',
      '在手机上核对',
      '请在手机上确认是否将这张图片保存到相册。'
    ),
    completed: '图片已保存到相册'
  },
  'media.pick': {
    permission: { title: '相册', confirm: '选择照片或视频' },
    describe: pick,
    adjust: (device) => {
      device.fields.push(
        { label: interfaceCopy('选择方式'), value: interfaceCopy('系统照片选择器') },
        { label: interfaceCopy('读取范围'), value: interfaceCopy('仅本次选择的内容') }
      );
    },
    completed: '所选照片或视频已添加为附件'
  },
  'albums.read': {
    permission: { title: '相册' },
    describe: plain('albums.read', '查看相簿', 'mobile', '相簿名称、照片和视频数量'),
    completed: '已读取相簿列表'
  },
  'photo.fetch': {
    permission: { title: '相册', confirm: '在手机上预览' },
    describe: fetchPhoto,
    completed: '已取用照片或视频'
  },
  'photos.read': {
    permission: { title: '相册' },
    describe: photos,
    outcome: (_tool, result) =>
      result.status === 'completed' &&
      typeof result.totalCount === 'number' &&
      Number.isSafeInteger(result.totalCount) &&
      result.totalCount >= 0
        ? interfaceCopy('符合条件的项目共 {{count}} 项', { count: result.totalCount })
        : undefined,
    completed: '已读取相册'
  }
} satisfies Reviews;
