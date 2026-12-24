export interface WebLoginProvider {
  provider: string;
  mode: 'unavailable' | 'browser';
  complete?: true;
}
