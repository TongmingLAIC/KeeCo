import { open } from 'node:fs/promises';

/** Makes a rename durable. Windows cannot flush a directory handle, so the rename alone carries durability there. */
export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return;
  const directory = await open(path, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
