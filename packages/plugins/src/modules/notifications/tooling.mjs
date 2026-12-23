export default {
  async 'notifications.store'() {
    const { SqlNotificationStore } = await import('@keeco/plugins/notifications');
    return { SqlNotificationStore };
  }
};
