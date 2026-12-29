// Persistent store for pre-planned vibration patterns ("pattern library"), keyed by
// pattern name.
//
// A pattern is a list of vibration entries with RELATIVE offsets: each entry's `delay`
// is seconds after the moment the pattern is started, and `reps` are stored unexpanded.
// Entries only become absolute times when executeSchedule re-bases the schedule, so a
// stored pattern stays movable: inserting it at a later start time is just adding that
// offset to every entry's delay.
//
// Stored under the LM Studio app data directory next to the device description store,
// so the library survives sessions and plugin restarts.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const STORE_PATH = path.join(os.homedir(), '.lmstudio', 'intiface', 'pattern-library.json');

// One vibration entry inside a pattern. This is the single source of truth for the
// shape toolsProvider also uses for its pending schedule entries (ScheduledVibration is
// an alias of it): relative delay, unexpanded reps, optional per-entry device.
export interface PatternEntry {
  strength: number; // percent, 1-100
  duration: number; // seconds per rep
  delay: number; // seconds after the pattern's start when this entry's first rep runs
  reps: number;
  mode: number; // motor selection; 0 = all
  device?: string | null; // exact device name/display name; null = active device
}

export interface StoredPattern {
  name: string;
  entries: PatternEntry[];
}

// In-memory cache of the library; loaded lazily on first access. The process is short-
// lived per LM Studio session, so a single load plus write-through saves is sufficient.
let cache: Map<string, PatternEntry[]> | null = null;

// Validates one entry. Returns null if it does not have the required numeric shape.
function normalizeEntry(value: unknown): PatternEntry | null {
  if (!value || typeof value !== 'object') return null;
  const o = value as Record<string, unknown>;
  if (
    typeof o.strength !== 'number' ||
    typeof o.duration !== 'number' ||
    typeof o.delay !== 'number' ||
    typeof o.reps !== 'number' ||
    typeof o.mode !== 'number'
  ) {
    return null;
  }
  return {
    strength: o.strength,
    duration: o.duration,
    delay: o.delay,
    reps: o.reps,
    mode: o.mode,
    device: typeof o.device === 'string' && o.device !== '' ? o.device : null,
  };
}

// Validates a whole pattern value. Returns null (skip this pattern) if the value is not
// an array or any entry is malformed - a partially recovered pattern is worse than none.
function normalizeEntries(value: unknown, name: string): PatternEntry[] | null {
  if (!Array.isArray(value)) return null;
  const out: PatternEntry[] = [];
  for (const item of value) {
    const entry = normalizeEntry(item);
    if (!entry) {
      console.warn(`Pattern library: skipping pattern "${name}" (malformed entry).`);
      return null;
    }
    out.push(entry);
  }
  return out;
}

function load(): Map<string, PatternEntry[]> {
  if (cache) return cache;

  const lib = new Map<string, PatternEntry[]>();
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
        const entries = normalizeEntries(value, name);
        if (entries) lib.set(name, entries);
      }
    } else {
      console.warn(`Pattern library at ${STORE_PATH} has an unexpected shape; starting fresh.`);
    }
  } catch (e) {
    // A missing file is the normal case on first run; anything else just means we start empty.
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      console.error(`Failed to read pattern library from ${STORE_PATH}:`, e);
    }
  }

  cache = lib;
  return lib;
}

// Write-through save: temp file + rename is atomic on the same filesystem, so a crash
// mid-write cannot corrupt the store. Throws if the write fails.
function persist(lib: Map<string, PatternEntry[]>): void {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  const tmpPath = STORE_PATH + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(Object.fromEntries(lib), null, 2));
  fs.renameSync(tmpPath, STORE_PATH);
}

/**
 * Store (or replace) a pattern. Returns true if an existing pattern with the same name
 * was replaced. Restores the previous state and rethrows if persisting fails.
 */
export function savePattern(name: string, entries: PatternEntry[]): boolean {
  const lib = load();
  const replaced = lib.has(name);
  const previous = replaced ? lib.get(name) : undefined;
  lib.set(name, entries);
  try {
    persist(lib);
  } catch (e) {
    if (previous) lib.set(name, previous);
    else lib.delete(name);
    throw e;
  }
  return replaced;
}

/** Look up a pattern's entries; undefined if none is stored. Returns deep copies. */
export function getPattern(name: string): PatternEntry[] | undefined {
  const entries = load().get(name);
  return entries ? entries.map((e) => ({ ...e })) : undefined;
}

/**
 * Delete a pattern by name. Returns false if no such pattern exists. Restores the entry
 * and rethrows if persisting the deletion fails.
 */
export function deletePattern(name: string): boolean {
  const lib = load();
  if (!lib.has(name)) return false;
  const removed = lib.get(name)!;
  lib.delete(name);
  try {
    persist(lib);
  } catch (e) {
    lib.set(name, removed);
    throw e;
  }
  return true;
}

/** All stored patterns as deep copies. */
export function listStoredPatterns(): StoredPattern[] {
  const lib = load();
  const out: StoredPattern[] = [];
  for (const [name, entries] of lib) {
    out.push({ name, entries: entries.map((e) => ({ ...e })) });
  }
  return out;
}

/**
 * Total span of a pattern in seconds: from the pattern's start until the last rep of the
 * last entry finishes. Matches executeSchedule's re-basing exactly: rep i starts
 * `delay + i * (duration + 0.1)`, so an entry ends at delay + reps*duration + (reps-1)*0.1.
 * Rounded to 2 decimals for display.
 */
export function patternSpan(entries: PatternEntry[]): number {
  let max = 0;
  for (const e of entries) {
    const end = e.delay + e.reps * e.duration + Math.max(0, e.reps - 1) * 0.1;
    if (end > max) max = end;
  }
  return Math.round(max * 100) / 100;
}
