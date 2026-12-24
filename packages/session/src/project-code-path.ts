import { projectFilePathSchema } from '@keeco/contracts';

const ignored = new Set([
  '.git',
  '.svn',
  '.hg',
  '.keeco',
  '.local',
  '.claude',
  '.codex',
  '.zcode',
  '.git-credentials',
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  'node_modules',
  '.venv',
  '__pycache__',
  '.cache',
  'coverage'
]);
export function allowedCodePath(path: string) {
  if (!projectFilePathSchema.safeParse(path).success) return false;
  return path
    .split('/')
    .every(
      (part) =>
        !ignored.has(part.toLowerCase()) &&
        !part.toLowerCase().startsWith('.keeco') &&
        !/^(?:\.env(?:\.|$)|\.npmrc$|\.pypirc$|\.netrc$|credentials(?:\.|$)|id_rsa(?:\.|$)|id_ed25519(?:\.|$))/i.test(
          part
        ) &&
        !/\.(?:pem|key|p12|pfx)$/i.test(part) &&
        !/[:*?"<>|]/.test(part) &&
        !/[. ]$/.test(part) &&
        !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
    );
}
