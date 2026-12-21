import { type Reviews, standard } from '../../../../system-shared/client/reviews/core';

export default {
  'maps.lookup': {
    describe: standard(
      'maps.lookup',
      '搜索词会交给地图应用。搜索结果留在该应用中。',
      '在地图中搜索'
    ),
    opened: '已将搜索词交给地图应用'
  }
} satisfies Reviews;
