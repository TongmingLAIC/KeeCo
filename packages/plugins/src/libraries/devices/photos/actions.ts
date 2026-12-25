import { mobilePhotoQuery } from '@keeco/contracts/mobile-device';
import { type DevicePlugin, paged, confirmed, untrusted, text, summary } from '../define.js';

export default {
  actions: {
    'photo.save': {
      guide: `仅在用户明确要求保存图片时，将已有图片附件的副本写入系统相册。查看、展示或预览图片时，在回复中直接引用图片附件，不调用此操作。只接受已获授权的图片附件 ID。write_unverified 时让用户先检查系统相册，不自动重试。${confirmed}`
    },
    'photos.read': {
      guide: ({ photoBreakdown }) =>
        `按时间、类型或相簿查找照片和视频。只能搜索图片和视频的元数据，不能根据画面内容筛选。仅统计数量时传 countOnly:true，无需翻页。${photoBreakdown ? '同时需要分类或相簿数量时，用一次 countOnly:true、includeAlbums:true 合并统计，不传 album，返回 photoCount、videoCount 及同范围最多100个相簿名和数量 albums，各相簿可能重叠，truncated 表示未列全。' : ''}totalCount 是本次授权和筛选范围内的总数，records 是本页明细。可列出照片和视频的拍摄时间、尺寸、时长、是否收藏和是否截屏，不提供拍摄坐标，从新到旧；startAt、endAt 可以只给一个或都不给，kind 只要照片或只要视频，album 取 albums.read 给出的 ref。只需展示照片时，用结果中的 ref 在会话内预览，无需取用或另存。需要分析或处理内容时才用 photo.fetch。${paged}${confirmed}`,
      toolSchema: ({ photoBreakdown }) => (photoBreakdown ? undefined : mobilePhotoQuery)
    },
    'albums.read': {
      guide: `列出相册里的相簿和各自的数量，ref 用于 photos.read 的 album。${paged}${confirmed}`
    },
    'photo.fetch': {
      media: () => /^(image\/jpeg|video\/(mp4|quicktime|3gpp|webm))$/u,
      guide: ({ ios }) =>
        `需要分析或处理内容时使用，单纯展示照片请用 photos.read 返回的 ref 直接预览。ref 来自 photos.read 的结果。用户在手机上看到这一项并确认后，照片以长边不超过2048像素的 JPEG 附件交给当前任务，视频${ios ? '只取用当前版本，无法确认编辑版本时不导入' : '以原文件交给当前任务'}，视频大小上限 16 MiB。${confirmed}${untrusted}`
    },
    'media.pick': {
      media: () => /^(image|video)\/[a-z0-9.+-]+$/iu,
      guide: `需要按画面内容找照片、没有明确的单项引用时，可让用户从系统照片选择器中一次选取最多 8 项照片或视频，合计不超过 16 MiB。仅返回所选附件，避免逐张猜测和反复请求授权。${untrusted}`
    }
  },
  catalog({ has, ios }) {
    return summary(
      has('media.pick') &&
        text(
          '只导入你选中的照片或视频，无需开放整个相册。',
          'Import just the photos or videos you choose, without granting access to your entire library.'
        ),
      has('photo.save') &&
        (ios
          ? text('保存图片只需添加权限。', 'Saving images only needs add-only access.')
          : text('可保存图片副本。', 'Save a copy of an image.')),
      has('photos.read') &&
        has('photo.fetch') &&
        text('授权后可查找并取用所选照片。', 'Allow access to find and retrieve selected photos.')
    );
  }
} satisfies DevicePlugin;
