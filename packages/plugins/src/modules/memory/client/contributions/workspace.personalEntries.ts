import { memoryManagement } from '../../public';
import { personalEntryError, usePersonalEntries, usePersonalEntryChange } from '../personalEntries';
import { memoryScopeHref } from '../sections';

const value = {
  personalEntryError,
  usePersonalEntries,
  usePersonalEntryChange,
  memoryScopeHref,
  memoryPluginKey: memoryManagement.key
};

export default { value };
