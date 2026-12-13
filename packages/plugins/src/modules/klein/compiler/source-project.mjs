import { lstat, readFile, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';

export async function sourceProject(root, options) {
  let manifest = {};
  try {
    const path = join(root, 'package.json');
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 2_000_000) throw Error('Invalid project package.json');
    manifest = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const sourceName = manifest.name ?? basename(root);
  const requested = options.packageKey ?? sourceName;
  const key = typeof requested === 'string' ? requested.toLowerCase() : requested;
  if (
    typeof key !== 'string' ||
    !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(key) ||
    key.length > 128 ||
    key.startsWith('@keeco/') ||
    key.startsWith('keeco-command-')
  ) {
    throw Error('Supply an unreserved npm-style packageKey for the generated plugin');
  }
  const displayName = requested.split('/').at(-1);
  return {
    key,
    name: displayName[0].toUpperCase() + displayName.slice(1),
    version: options.version ?? '0.1.0'
  };
}

const FRONTEND =
  /^(react|react-dom|preact|vue|svelte|solid-js|next|nuxt|jquery|backbone|ember-source|@angular\/core|@remix-run\/react|@sveltejs\/kit|vite|webpack|parcel)$/;
const SKIPPED = new Set(['node_modules', 'vendor', 'dist', 'build', 'target', 'out', 'coverage']);
const PAGES = /\.(jsp|jspf|html|htm|php|erb|ejs|hbs|twig|vue|tmpl)$/;

/** Project-relative directories that hold the website's frontend: packages that depend on a
 * frontend framework and server-rendered page roots. The whole project when none stands out. */
export async function frontendRoots(root) {
  const found = [];
  async function visit(directory, name, depth) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
    const folders = entries.filter(
      (entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED.has(entry.name)
    );
    if (files.includes('package.json'))
      try {
        const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
        const names = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
        if (names.some((dependency) => FRONTEND.test(dependency))) {
          found.push(name);
          return;
        }
      } catch {
        // An unreadable manifest says nothing about where the frontend is.
      }
    // A server-rendered site keeps its pages and scripts under one web root.
    if (
      /^(webapp|templates|views|public|static|www)$/.test(basename(directory)) &&
      (files.some((file) => PAGES.test(file)) || folders.some((entry) => entry.name === 'WEB-INF'))
    ) {
      found.push(name);
      return;
    }
    if (depth < 5 && found.length < 16)
      for (const entry of folders)
        await visit(
          join(directory, entry.name),
          name ? name + '/' + entry.name : entry.name,
          depth + 1
        );
  }
  await visit(root, '', 0);
  return found.length && !found.includes('') ? found.slice(0, 16) : ['.'];
}
