import { keecoCreationPlugin } from '@keeco/contracts';
import { creationOperations } from '@keeco/capabilities/authoring.operations';

export default {
  value: { [keecoCreationPlugin.packageKey]: { operations: creationOperations } }
};
