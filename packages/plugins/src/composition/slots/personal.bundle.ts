export interface PersonalBundle {
  packageKey: string;
  initiallyDisabled?: true;
  prepareOnFirstStart?: true;
  prepareOnStart?: true;
  activationKey?: string;
}
