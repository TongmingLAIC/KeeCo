import { DeviceWeather } from './DeviceWeather';
import { type Reviews } from '../../../../../libraries/devices/client/core';
import { locationReview } from '../../../../../libraries/devices/location/client/locationReview';

export default {
  'weather.read': {
    permission: { title: '天气' },
    expanded: DeviceWeather,
    describe: locationReview,
    completed: '已读取天气'
  }
} satisfies Reviews;
