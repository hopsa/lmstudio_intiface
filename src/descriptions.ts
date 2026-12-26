// Persistent store for user-defined device descriptions, keyed by exact device name.
//
// Stored under the LM Studio app data directory (~/.lmstudio) rather than next to the
// plugin code so that notes survive plugin updates/reinstalls and session restarts, no
// matter where the plugin itself is hosted from.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const STORE_PATH = path.join(os.homedir(), '.lmstudio', 'intiface', 'device-descriptions.json');

// In-memory cache of the store; loaded lazily on first access. The process is short-
// lived per LM Studio session, so a single load plus write-through saves is sufficient.
let cache: Map<string, string> | null = null;

function load(): Map<string, string> {
  if (cache) return cache;

  const entries = new Map<string, string>();
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string') entries.set(k, v);
      }
    } else {
      console.warn(`Device description store at ${STORE_PATH} has an unexpected shape; starting fresh.`);
    }
  } catch (e) {
    // A missing file is the normal case on first run; anything else just means we start empty.
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      console.error(`Failed to read device descriptions from ${STORE_PATH}:`, e);
    }
  }

  cache = entries;
  return cache;
}

// Write-through save: temp file + rename is atomic on the same filesystem, so a crash
// mid-write cannot corrupt the store. Throws if the write fails (caller decides how to report it).
function persist(map: Map<string, string>): void {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  const tmpPath = STORE_PATH + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(Object.fromEntries(map), null, 2));
  fs.renameSync(tmpPath, STORE_PATH);
}

/**
 * Store (or replace) the description for a device name. An empty string clears any
 * stored entry. Throws if the value could not be persisted to disk.
 */
export function setDeviceDescription(deviceName: string, description: string): void {
  const map = load();
  if (description === '') {
    map.delete(deviceName);
  } else {
    map.set(deviceName, description);
  }
  persist(map);
}

/** Look up the stored description for a device name; undefined if none is set. */
export function getDeviceDescription(deviceName: string): string | undefined {
  return load().get(deviceName);
}
