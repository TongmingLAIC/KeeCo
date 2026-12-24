import { type DevicePlugin, text, summary } from '../define.js';

export default {
  actions: {
    'sms.compose': {
      completedAs: 'opened',
      guide: ({ ios }) =>
        ios
          ? '在 iOS 信息编辑器中预填收件人与正文，由本人发送。opened 仅表示已提交给系统，无法确认送达。取消和失败不得自动重试。'
          : '在 Android 短信应用中预填收件人与正文，由本人发送。opened 仅表示已交给短信应用，无法确认发送或送达。取消和失败不得自动重试。'
    }
  },
  catalog({ has, ios }) {
    return summary(
      has('sms.compose') &&
        (ios
          ? text(
              '在“信息”中核对并发送，KeeCo 无法确认送达。',
              'Review and send in Messages. KeeCo cannot confirm delivery.'
            )
          : text(
              '在短信应用中核对并发送，KeeCo 仅确认已交给短信应用。',
              'Review and send in your messaging app. KeeCo can only confirm the handoff.'
            )),
      has('sms.read') &&
        has('mms.read') &&
        text(
          '授权后可查看允许范围内的短信和彩信。疑似验证码消息会被遮盖。',
          'Read SMS and MMS within the allowed scope. Suspected verification messages are masked.'
        )
    );
  }
} satisfies DevicePlugin;
