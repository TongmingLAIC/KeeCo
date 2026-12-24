import { mobileDeviceActions, mobileDeviceValues } from '@keeco/contracts/mobile-device';
import type { DevicePlugin } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'screening.remove': {
      expect(input) {
        const { ref } = mobileDeviceActions['screening.remove'].parse(input);
        return ({ status, data }) => {
          if (
            status === 'completed' &&
            mobileDeviceValues['screening.remove']
              .parse(data)
              .rules.some((item) => item.ref === ref)
          )
            throw new Error('screening_rule_changed');
        };
      }
    },
    'screening.save': {
      expect(input) {
        const saved = mobileDeviceActions['screening.save'].parse(input);
        return ({ status, data }) => {
          if (status !== 'completed') return;
          const { rules } = mobileDeviceValues['screening.save'].parse(data);
          if (
            !rules.some(
              (item) =>
                item.ref !== saved.ref &&
                item.number === saved.number &&
                item.label === saved.label &&
                item.decision === saved.decision
            ) ||
            rules.some((item) => item.ref === saved.ref)
          )
            throw new Error('screening_rule_changed');
        };
      }
    }
  }
} satisfies DevicePlugin;
