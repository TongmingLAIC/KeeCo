import { type DevicePlugin, confirmed, bounded } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'weather.read': {
      guide: `返回手机当前位置的天气：现在的天气、气温、体感、湿度、风速和紫外线指数，以及今天起最多10天的预报，days 不给时是3天。展示天气时必须同时写出结果里 attribution 的名称和链接。${bounded('位置', '默认只按大致位置查')}${confirmed}`
    }
  }
} satisfies DevicePlugin;
