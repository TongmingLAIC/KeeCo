const { renameSync, rmSync, lstatSync, writeFileSync, mkdirSync, readdirSync } = require('node:fs');
const { resolve, parse, join } = require('node:path');
const { randomUUID } = require('node:crypto');
const process = require('node:process');

const root = resolve(process.argv[2]);
process.on('uncaughtException', (error) => {
  writeFileSync(`${root}.uninstall-error.log`, error.stack);
  process.exitCode = 1;
});
if (root === parse(root).root || lstatSync(root).isSymbolicLink()) {
  throw new Error('Refusing to remove an installation root or link');
}
// The parent installer holds the installation directory open on Windows.
const backup = `${root}.uninstall-${randomUUID()}`;
mkdirSync(backup);
const moved = [];
try {
  for (const name of readdirSync(root)) {
    renameSync(join(root, name), join(backup, name));
    moved.push(name);
  }
} catch (error) {
  for (const name of moved.reverse()) renameSync(join(backup, name), join(root, name));
  rmSync(backup);
  throw error;
}
rmSync(backup, { recursive: true });
