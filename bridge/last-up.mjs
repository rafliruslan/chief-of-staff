import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * When the socket was last known to be up, kept on disk.
 *
 * A bridge that restarts after an outage has to look for messages from the
 * whole of it, and only the process before knew when that began.
 */
export function createLastUp({ path }) {
  return {
    /** Milliseconds, or null when there is no usable record. */
    async read() {
      try {
        const at = JSON.parse(await readFile(path, 'utf8'))?.at;
        return Number.isFinite(at) ? at : null;
      } catch {
        return null;
      }
    },
    /** Best effort: a full disk must not take the bridge down. */
    async write(at) {
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(`${path}.tmp`, JSON.stringify({ at }));
        await rename(`${path}.tmp`, path);
      } catch {
        // The startup window falls back to its default.
      }
    },
  };
}
