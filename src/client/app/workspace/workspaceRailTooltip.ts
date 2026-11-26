import type { TooltipProps } from '@keeco/components/basic';

export const workspaceRailTooltipProps = {
  placement: 'right',
  align: { offset: [12, 0] },
  trigger: ['hover', 'focus'],
  mouseEnterDelay: 0.3,
  arrow: false,
  destroyOnHidden: true
} satisfies TooltipProps;
