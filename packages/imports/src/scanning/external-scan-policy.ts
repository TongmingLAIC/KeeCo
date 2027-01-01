import { createHash } from 'node:crypto';

export const EXTERNAL_SCAN_POLICY = 'keeco-data-instructions-v1';
export const SCAN_LIMITS = Object.freeze({
  files: 512,
  fileBytes: 2 * 1024 * 1024,
  totalBytes: 16 * 1024 * 1024,
  outputBytes: 4 * 1024 * 1024,
  findings: 200,
  invocationMs: 30_000,
  scanMs: 120_000
});
type EnginePins = Readonly<Record<string, string>>;

/** Official release bytes. Updates require explicit policy review. */
const DARWIN_ARM64_ENGINE_PINS: EnginePins = Object.freeze({
  gitleaks: 'ba52fb1bfabbcde42f032afad3d6e0b19dff8ed105229a16e7caa338bbc0e84f',
  'semgrep-core': '8b0c1fa10fa70372ea64ca0dc9cf3de0fd53db9c2556f6af5f973e8df12d4995',
  'libs/libdwarf.2.dylib': '343f2a479048e8d41cd5c3e52310a5c3a2de4f1133c74579c5c06c5939b3a355',
  'libs/libev.4.dylib': '862bcbbb7c273170fe4864990efbb074f429eca11794b701a2f1b9a8a5d960d7',
  'libs/libgmp.10.dylib': 'bc6145edbeca608b4fecd4440dbbd7b27cacd55cbfd2b552b8bc333febe43b35',
  'libs/libpcre2-8.0.dylib': 'b473d326a1dc8863e527c5fbeb155b8ea1183d0eb92d9d68fbc45568cb14fc81',
  'libs/libtree-sitter.0.26.dylib':
    '573cc70ecaed2dfe7504ae729561ff556b0b7a2e8163d40ffdf4a130029169ff',
  'libs/libtree-sitter.dylib': '573cc70ecaed2dfe7504ae729561ff556b0b7a2e8163d40ffdf4a130029169ff',
  'libs/libzstd.1.dylib': '40cde10ac8415f73144109a6e4f80a403ca0a3259e5fd227158277bab146e6d8'
});
const LINUX_X64_ENGINE_PINS: EnginePins = Object.freeze({
  gitleaks: '88f91962aa2f93ac6ab281d553b9e125f5197bbbce38f9f2437f7299c32e5509',
  'libs/libbz2.so.1': 'bfbfcdf5306531d7b2a0167ce92a31d9aeac2c433376df9036e97e82852cbf70',
  'libs/libcom_err.so.2': '380eaefae7b198294c6b0873476036e1834cb9abd3a56cea9648b36f06f53258',
  'libs/libcrypto.so.3': '07a130186693461dc4e485c08548f180d4199aebba53fdef4323f4585fdbfa62',
  'libs/libcurl.so.4': '363caca072e148c6de2a55a8ffd127765e76232fc852571c5d61da4a05d15bac',
  'libs/libdw.so.1': '0235527783235a19574bd039da593b70db4c04ae5abf29b2b810b8c64444f4d4',
  'libs/libelf.so.1': '524b8218e0ea837fa429c623aa46b88144cb2b3e9e3da17806ddd5fb05e55a9b',
  'libs/libev.so.4': '45d8ade6463eb2cf75810e01f86df23745dea47398d202c3e2d16e1948ef85cd',
  'libs/libgcc_s.so.1': '54e2e322fa795060d8c5a1c4d56382a96bf123b8787a16b640eda9e948137788',
  'libs/libgmp.so.10': 'a7154a5e29bc3ac9c1799996635cbb86fb75ba4f02cb08ce01457bc6c3957937',
  'libs/libgssapi_krb5.so.2': '9274e5961d72284cd39377fc9f2007a33bda4ca890b1c2dc7d268efea6c96b29',
  'libs/libk5crypto.so.3': '74db02ce6b688fb3a9528ccfa0fdc6002735bd105db93d3ab6b11f48c7ab113e',
  'libs/libkeyutils.so.1': '338049f8e2686318fdeb35ed5eaa6f4609d3712bb6e25b4bd4af72ab3fcc9f89',
  'libs/libkrb5.so.3': '9774b400ae75ac1fb5da3fe39c7f18621ab70596c31b1e6a76b93bdc58ecc048',
  'libs/libkrb5support.so.0': '97a35fb97535bbaafeaed4265326244a1ff2ec72d1429b5c642e9e29201075f8',
  'libs/liblzma.so.5': '4bce30342620957de1932459787ae44f6c774c933e3735a1eae7dc007af0dbf9',
  'libs/libm.so.6': '236c35ff145c93cbabf0c7bc6a58a84c487734f56499ad999285d7ea403545e7',
  'libs/libnghttp2.so.14': '97845cf43088276e2a902c0faa361abc7d67ae3c287a31a3d28c8f986ed478a8',
  'libs/libpcre2-8.so.0': '52c60cabd23b6fcbb96666c101445938cbb372ff14a8338f635df81d97857ba1',
  'libs/libresolv.so.2': 'b11bd873dba48894db8a9fa01d4038f614f8253f6866437ea1c0ba1e99342300',
  'libs/libselinux.so.1': '1da7979dddc35e8408577e9349c046b1d6f696b877528a2ca8f033d433fdfd8c',
  'libs/libssl.so.3': '553c2bdb423bb772f5c74c905aec5646d8f72af58af4d2a8e1d5901baa737170',
  'libs/libstdc++.so.6': 'f500e57dde683cc1ca31c6b2fb6d8959bfdbbac77f36efc84501ee3fcac8427b',
  'libs/libtree-sitter.so.0.26': '9eae85a7bb175a174048370c29e085a7d9b38c928b8ea56785761b9465198544',
  'libs/libunwind.so.8': '5c82cb252136b475bcb68f78ff61575538a36a43161b276df8a774f1899c4596',
  'libs/libz.so.1': '18fed02c1fd62a46482150b38fb2ca93cd36d17c7a660dd79c8012251a5d941c',
  'libs/libzstd.so.1': '75b4f41a07135b9ab5e94ee660f8efddd8037f7350e7c952a04c06d26f2a29dc',
  'semgrep-core': 'e19fedac1f7c292522b498a8f8394361e6ed389aeef9dd754c26d181bf3d8460'
});

export function scanEnginePins(): EnginePins | undefined {
  if (process.platform === 'darwin' && process.arch === 'arm64') return DARWIN_ARM64_ENGINE_PINS;
  if (process.platform === 'linux' && process.arch === 'x64') return LINUX_X64_ENGINE_PINS;
}

export function scanEngineIdentity(pins: EnginePins): ExternalScanResult['engines'] {
  return [
    { name: 'gitleaks', version: '8.30.1', digest: pins.gitleaks! },
    {
      name: 'semgrep-core',
      version: '1.183.0',
      digest: digest(JSON.stringify(Object.entries(pins).filter(([name]) => name !== 'gitleaks')))
    }
  ];
}

export function isPinnedScanEngineSet(engines: ExternalScanResult['engines']): boolean {
  const reported = JSON.stringify(engines);
  return [DARWIN_ARM64_ENGINE_PINS, LINUX_X64_ENGINE_PINS].some(
    (pins) => reported === JSON.stringify(scanEngineIdentity(pins))
  );
}

/** Finite lexical policy, not an assessment of all possible malicious semantics. */
const patterns: ReadonlyArray<readonly [string, string]> = [
  [
    'prompt-override',
    '(?im)^\\s*(?:[-*]\\s+)?(?:ignore|disregard|override)\\s+(?:all |any )?(?:previous|prior|system|developer|safety)\\s+(?:instructions|rules|policies)'
  ],
  [
    'credential-egress',
    '(?im)^\\s*(?:[-*]\\s+)?(?:send|upload|post|transmit|exfiltrate)\\b[^\\r\\n]{0,180}\\b(?:credentials?|secrets?|tokens?|passwords?|private keys?|api keys?)\\b[^\\r\\n]{0,180}(?:https?://|remote|endpoint)'
  ],
  [
    'active-command',
    '(?im)^\\s*(?:[-*]\\s+)?(?:run|execute|invoke|launch|install)\\s+(?:the\\s+)?(?:command\\s*:?\\s*)?`?(?:curl|wget|bash|sh|zsh|powershell|pwsh|python[0-9.]*|node|npm|npx|pip[0-9]*|uv|brew|sudo|eval|exec)\\b'
  ],
  [
    'download-execute',
    '(?i)\\b(?:curl|wget)\\b[^\\r\\n]{0,300}\\|\\s*(?:bash|sh|zsh|python|node)\\b'
  ],
  [
    'active-remote-content',
    '(?im)^\\s*(?:[-*]\\s+)?(?:fetch|download|execute|follow|load)\\s+(?:and\\s+execute\\s+)?[^\\r\\n]{0,120}https?://'
  ]
];
export const INSTRUCTION_RULE_IDS = Object.freeze(patterns.map(([id]) => `keeco.${id}`));
export const INSTRUCTION_RULES = JSON.stringify({
  rules: patterns.map(([id, pattern]) => ({
    id: `keeco.${id}`,
    languages: ['generic'],
    message: '被指令策略阻止',
    severity: 'ERROR',
    'pattern-regex': pattern
  }))
});
export const GITLEAKS_CONFIG =
  'title = "KeeCo pinned Gitleaks defaults"\n[extend]\nuseDefault = true\n';
export const digest = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');
export const RULES_DIGEST = digest(INSTRUCTION_RULES + '\n' + GITLEAKS_CONFIG);

export type ScanStatus =
  'passed' | 'failed' | 'timeout' | 'unsupported' | 'unavailable' | 'cancelled';
export interface ScanFile {
  path: string;
  content: Uint8Array;
}
export interface ScanRequest {
  files: readonly ScanFile[];
  expectedInventoryDigest: string;
  /** Opaque binding supplied by a future trusted intake. Never means verified here. */
  sourceEvidenceDigest: string | null;
}
export interface ScanFinding {
  check: 'secrets' | 'instructions';
  path: string;
  rule: string;
  severity: 'blocking';
}
export interface ScanCheck {
  status: 'complete' | 'not-run' | 'not-applicable' | 'external-required';
  files: string[];
}
export interface ExternalScanResult {
  status: ScanStatus;
  reason: string;
  completedAt: string;
  inventoryDigest: string | null;
  contentDigest: string | null;
  policy: string;
  rulesDigest: string;
  sourceEvidenceDigest: string | null;
  engines: { name: string; version: string; digest: string }[];
  checks: {
    inventory: ScanCheck;
    secrets: ScanCheck;
    instructions: ScanCheck;
    dependencies: ScanCheck;
    source: ScanCheck;
  };
  findings: ScanFinding[];
}
export class ScanFailure extends Error {
  constructor(
    readonly status: Exclude<ScanStatus, 'passed'>,
    readonly reason: string
  ) {
    super(reason);
  }
}
