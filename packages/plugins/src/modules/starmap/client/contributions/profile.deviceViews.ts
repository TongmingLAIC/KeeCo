import { lazy } from 'react';
export default {
  value: {
    key: 'topology',
    label: 'KeeCo 链图',
    Page: lazy(() => import('../ConnectionTopologyPage'))
  }
};
