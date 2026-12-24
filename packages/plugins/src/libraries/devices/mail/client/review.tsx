import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { type Review, type Reviews } from '../../client/core';

const mail: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('起草邮件');
  const result = mobileDeviceActions['mail.compose'].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  const { to, subject, body, attachmentId, additionalAttachmentIds = [] } = result.data;
  const ids = attachmentId ? [attachmentId, ...additionalAttachmentIds] : [];
  return {
    action,
    ...(ids.length
      ? {
          reviewIdentifiers: ids.map((id) => ({
            label: interfaceCopy('附件编号末尾'),
            value: id.slice(-12)
          }))
        }
      : {}),
    device: {
      icon: 'chat',
      confirmLabel: interfaceCopy('打开邮件编辑器'),
      fields: [
        { label: interfaceCopy('收件人'), value: to },
        { label: interfaceCopy('主题'), value: subject || interfaceCopy('无主题') },
        ...(attachmentId
          ? [
              {
                label: interfaceCopy('附件'),
                value:
                  ids.length > 1
                    ? interfaceCopy('{{count}} 个文件', { count: ids.length })
                    : interfaceCopy('1 个文件')
              }
            ]
          : []),
        { label: interfaceCopy('正文'), value: body || interfaceCopy('无正文') }
      ],
      hint: interfaceCopy('草稿将在邮件中打开，需手动发送。')
    }
  };
};
export default {
  'mail.compose': {
    describe: mail,
    outcome: (_tool, result) =>
      result.status === 'completed' && result.code === 'draft_saved'
        ? interfaceCopy('邮件草稿已保存')
        : undefined,
    opened: '已交给系统邮件，无法确认送达'
  }
} satisfies Reviews;
