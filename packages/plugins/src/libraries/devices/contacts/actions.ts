import { type DevicePlugin, paged, confirmed, untrusted, text, summary } from '../define.js';

export default {
  actions: {
    'contact.pick': { guide: `仅返回用户在手机上选择的姓名和号码。${untrusted}` },
    'contacts.read': {
      guide: `name 按姓名匹配，phoneNumber 按号码匹配，两者都不给时按姓名顺序分页列出。${paged}${confirmed}${untrusted}`
    },
    'contact.create': {
      guide: `在系统通讯录新建一个联系人。结果里的 ref 用于后续修改或删除。write_unverified 时先核对通讯录，禁止重复添加。${confirmed}`
    },
    'contact.update': {
      guide: `更新系统通讯录中的一个联系人。ref 来自 contacts.read 或上次写入。organization 修改单位，addPhoneNumber 和 addEmailAddress 只追加号码和邮箱。本人在手机上核对对象和修改内容。后续使用返回的新 ref。write_unverified 时先核对通讯录，不自动重试。${confirmed}`
    },
    'contact.delete': {
      guide: `删除一个联系人，ref 来自 contacts.read 或 contact.create。请本人核对具体联系人。无法确认单一联系人时不得删除。write_unverified 时先核对通讯录，不自动重试。${confirmed}`
    }
  },
  catalog({ has }) {
    return summary(
      has('contact.pick') &&
        text(
          '只取回你选择的姓名和一个号码，无需开放整本通讯录。',
          'Choose one name and number without granting access to all contacts.'
        ),
      has('contacts.read') &&
        text('授权后可查找可见的联系人。', 'Search the contacts you allow KeeCo to see.'),
      has('contact.create') &&
        has('contact.update') &&
        has('contact.delete') &&
        text(
          '核对后可新建、修改或删除联系人。',
          'Review contacts before creating, editing or deleting them.'
        )
    );
  }
} satisfies DevicePlugin;
