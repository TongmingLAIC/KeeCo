import { DeviceWeather } from './DeviceWeather';
import { type Reviews } from '../../../../system-shared/client/reviews/core';
import { locationReview } from '../../../../system-shared/client/reviews/locationReview';

export default {
  'weather.read': {
    permission: { title: '天气' },
    expanded: DeviceWeather,
    describe: locationReview,
    completed: '已读取天气'
  }
} satisfies Reviews;
