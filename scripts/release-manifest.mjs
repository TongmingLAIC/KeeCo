// The source receipt covers the public image build context, excluding itself.
// Only an explicit build-output receipt includes files from dist directories.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { evaluateContextWalk } from './check-container.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const manifestPath = 'release-manifest.json';
const mode = process.argv[2];
if (
  process.argv.length > 3 ||
  ![
    undefined,
    '--verify-source',
    '--with-artifacts',
    '--refresh-artifacts',
    '--verify-artifacts'
  ].includes(mode)
) {
  throw new Error(
    'Expected --verify-source, --with-artifacts, --refresh-artifacts, --verify-artifacts or no argument'
  );
}

function records(files) {
  const paths = new Map();
  for (const original of files) {
    const file = original.normalize('NFC');
    if (paths.has(file)) throw new Error(`Duplicate normalized file name: ${file}`);
    if (!lstatSync(original).isFile()) throw new Error(`Expected a regular file: ${original}`);
    paths.set(file, original);
  }
  return [...paths.keys()].sort().map((file) => ({
    file,
    sha256: digest(readFileSync(paths.get(file)))
  }));
}

function builtFiles() {
  const files = [];
  function visit(relative, built) {
    for (const entry of readdirSync(relative, { withFileTypes: true })) {
      if (!built && (entry.name === 'node_modules' || entry.name.startsWith('.'))) continue;
      const file = `${relative}/${entry.name}`;
      if (entry.isDirectory()) visit(file, built || entry.name === 'dist');
      else if (built) files.push(file);
    }
  }
  for (const root of ['apps', 'packages', 'dist']) visit(root, root === 'dist');
  return records(files);
}

if (mode === '--verify-artifacts') {
  const saved = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!saved.artifacts?.length || JSON.stringify(builtFiles()) !== JSON.stringify(saved.artifacts))
    throw new Error('Build output does not match the recorded artifacts');
  console.log(`Verified ${saved.artifacts.length} artifacts in ${saved.release}`);
} else if (mode === '--refresh-artifacts') {
  const saved = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!saved.release || !saved.sourceDigest || !saved.sourceFiles?.length)
    throw new Error('Cannot refresh artifacts without a source receipt');
  const receipt = { ...saved, artifacts: builtFiles() };
  writeFileSync(manifestPath, JSON.stringify(receipt, null, 2) + '\n');
  console.log(`Recorded ${receipt.artifacts.length} runtime artifacts in ${receipt.release}`);
} else {
  const { included } = evaluateContextWalk('.', readFileSync('.dockerignore', 'utf8'));
  const sourceFiles = records(included.filter((file) => file !== manifestPath));
  const sourceDigest = digest(JSON.stringify(sourceFiles));
  const release = `keeco-${sourceDigest.slice(0, 12)}`;
  const manifest = { release, sourceDigest, sourceFiles };
  if (mode === '--verify-source') {
    if (!existsSync(manifestPath))
      throw new Error(
        'No source receipt in this checkout: the deployment image build generates it.'
      );
    const bytes = readFileSync(manifestPath, 'utf8');
    if (bytes !== JSON.stringify(manifest, null, 2) + '\n') {
      const saved = JSON.parse(bytes);
      const prior = new Map(saved.sourceFiles?.map(({ file, sha256 }) => [file, sha256]));
      const changed = sourceFiles.filter(({ file, sha256 }) => prior.get(file) !== sha256);
      const current = new Set(sourceFiles.map(({ file }) => file));
      const missing = [...prior.keys()].filter((file) => !current.has(file));
      throw new Error(
        'Release source does not match its manifest. ' +
          [...changed.map(({ file }) => file), ...missing].slice(0, 8).join(', ')
      );
    }
    console.log(`Verified ${sourceFiles.length} source files in ${release}`);
  } else {
    const receipt =
      mode === '--with-artifacts' ? { ...manifest, artifacts: builtFiles() } : manifest;
    writeFileSync(manifestPath, JSON.stringify(receipt, null, 2) + '\n');
    console.log(`Recorded ${sourceFiles.length} source files in ${release}`);
  }
}
