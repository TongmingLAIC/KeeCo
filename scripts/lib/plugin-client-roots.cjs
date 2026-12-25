const fs = require('node:fs');
const path = require('node:path');

/**
 * Repository-relative paths are lookup keys in baselines and audits, which spell them with
 * forward slashes on every platform. `path.relative` returns backslashes on Windows, so those
 * keys would silently miss every entry.
 */
function toPosixPath(value) {
  return value.replace(/\\/g, '/');
}

/** Discover browser owners for both the real repository and isolated audit fixtures. */
function pluginClientRoots(repositoryRoot) {
  const source = path.join(repositoryRoot, 'packages/plugins/src');
  const roots = [];
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || ['node_modules', 'dist'].includes(entry.name)) continue;
      const child = path.join(directory, entry.name);
      if (entry.name === 'client') roots.push(toPosixPath(path.relative(repositoryRoot, child)));
      else visit(child);
    }
  }
  for (const name of ['modules', 'libraries']) {
    const tree = path.join(source, name);
    if (fs.existsSync(tree)) visit(tree);
  }
  return roots.sort();
}
function clientPluginRoots(clientRoot) {
  const repositoryRoot = path.resolve(clientRoot, '../..');
  return pluginClientRoots(repositoryRoot).map((root) =>
    toPosixPath(path.relative(clientRoot, path.join(repositoryRoot, root)))
  );
}
module.exports = { pluginClientRoots, clientPluginRoots, toPosixPath };
