// When each GPU of a project's inventory was allowed, reserved or not listed
// (docs/guides/planning.md), for the GPU timeline's unavailable periods. The inventory keeps
// only each GPU's current state, so triggers on `gpu_inventory` append a row here whenever a
// GPU is added, removed or changes between allowed and reserved, whichever code path writes it.
// A host's rename rewrites its rows (hosts.ts). A database from before this table is seeded
// once from what the audit log still holds, then matched to the inventory.
import type Database from 'better-sqlite3';
import { ensureTables } from './schema.js';

type Row = Record<string, any>;
/** One change: from `since` on, the GPU is allowed (1), reserved (0) or not listed (null). */
export type AvailabilityChange = {
  host: string;
  gpu: number;
  since: number;
  allowed: boolean | null;
};
/** A span when a GPU was listed but kept out of allocation; `to` null: still is. */
export type UnavailableSpan = { gpu: number; from: number; to: number | null };

/** The latest state recorded for a GPU, compared in the triggers. */
const latest = (project: string, host: string, gpu: string) =>
  `(SELECT allowed FROM gpu_availability WHERE project=${project} AND host=${host} AND gpu=${gpu} ORDER BY since DESC LIMIT 1)`;

/** Creates the table and its triggers; seeds it from the audit log when the table is new. */
export function ensureAvailability(db: Database.Database) {
  const existed = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gpu_availability'")
    .get();
  ensureTables(
    db,
    "CREATE TABLE IF NOT EXISTS gpu_availability(project TEXT NOT NULL,host TEXT NOT NULL,gpu INTEGER NOT NULL,since REAL NOT NULL,allowed INTEGER,by TEXT NOT NULL DEFAULT '',PRIMARY KEY(project,host,gpu,since));",
  );
  if (!existed) seed(db);
  // `INSERT OR REPLACE` (gpusSave) fires only the insert trigger, which records a GPU that is
  // new, back after its removal, or changed between allowed and reserved (with no history the
  // latest state is null). A change at the same instant as the last one replaces it.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS gpu_availability_insert AFTER INSERT ON gpu_inventory
    WHEN ${latest('NEW.project', 'NEW.host', 'NEW.gpu')} IS NOT (NEW.allowed<>0)
    BEGIN
      INSERT OR REPLACE INTO gpu_availability(project,host,gpu,since,allowed,by)
      VALUES(NEW.project,NEW.host,NEW.gpu,NEW.updated,NEW.allowed<>0,NEW.by);
    END;
    CREATE TRIGGER IF NOT EXISTS gpu_availability_update AFTER UPDATE OF allowed ON gpu_inventory
    WHEN (OLD.allowed<>0) IS NOT (NEW.allowed<>0)
    BEGIN
      INSERT OR REPLACE INTO gpu_availability(project,host,gpu,since,allowed,by)
      VALUES(NEW.project,NEW.host,NEW.gpu,NEW.updated,NEW.allowed<>0,NEW.by);
    END;
    CREATE TRIGGER IF NOT EXISTS gpu_availability_delete AFTER DELETE ON gpu_inventory
    BEGIN
      INSERT OR REPLACE INTO gpu_availability(project,host,gpu,since,allowed)
      VALUES(OLD.project,OLD.host,OLD.gpu,unixepoch('subsec'),NULL);
    END;
  `);
}

/**
 * Rebuilds what the audit log still holds of `gpus_save`, `gpus_delete`, host renames and
 * deletions and project deletions, then records where the inventory differs from that replay
 * (a change older than the log, at the GPU's `updated` time) or lacks a GPU it ends with.
 * Before its first event in the log a GPU's state is unknown, unless the log reaches back to
 * the first audited call.
 */
function seed(db: Database.Database) {
  const insert = db.prepare(
      'INSERT OR REPLACE INTO gpu_availability(project,host,gpu,since,allowed,by) VALUES(?,?,?,?,?,?)',
    ),
    state = new Map<
      string,
      { project: string; host: string; gpu: number; allowed: boolean | null; at: number }
    >(),
    renamed = new Map<string, string>(),
    name = (host: string) => {
      const seen = new Set<string>();
      while (renamed.has(host) && !seen.has(host)) {
        seen.add(host);
        host = renamed.get(host)!;
      }
      return host;
    },
    set = (
      project: string,
      host: string,
      gpu: number,
      allowed: boolean | null,
      at: number,
      by: string,
    ) => {
      const key = JSON.stringify([project, host, gpu]),
        previous = state.get(key);
      if (previous && previous.allowed === allowed) return;
      if (!previous && allowed === null) return;
      state.set(key, { project, host, gpu, allowed, at });
      insert.run(project, host, gpu, at, allowed === null ? null : allowed ? 1 : 0, by);
    };
  const hasAudit = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='audit'")
    .get();
  const events = hasAudit
    ? (db
        .prepare(
          "SELECT id,time,tool,arguments FROM audit WHERE tool IN ('gpus_save','gpus_delete','host_save','host_delete','project_delete') ORDER BY id",
        )
        .all() as Row[])
    : [];
  // A log that starts at its first row was never pruned: a GPU absent from it was new.
  const complete =
    hasAudit && ((db.prepare('SELECT min(id) first FROM audit').get() as Row).first ?? 1) <= 1;
  for (const event of events) {
    let args: Row;
    try {
      args = JSON.parse(event.arguments);
    } catch {
      continue;
    }
    // A dry run changes nothing (and is not audited).
    if (!args || typeof args !== 'object' || args.dryRun) continue;
    const by = typeof args.by === 'string' ? args.by : '',
      listed = (project: string, host: string) =>
        [...state.values()].filter(
          (item) => item.project === project && item.host === host && item.allowed !== null,
        );
    if (event.tool === 'host_save') {
      if (typeof args.host === 'string' && typeof args.rename_to === 'string') {
        const from = name(args.host);
        renamed.set(from, args.rename_to);
        for (const [key, item] of [...state])
          if (item.host === from) {
            state.delete(key);
            state.set(JSON.stringify([item.project, args.rename_to, item.gpu]), {
              ...item,
              host: args.rename_to,
            });
          }
        db.prepare('UPDATE OR REPLACE gpu_availability SET host=? WHERE host=?').run(
          args.rename_to,
          from,
        );
      }
      continue;
    }
    if (event.tool === 'host_delete') {
      const host = name(String(args.host ?? ''));
      for (const item of [...state.values()].filter((item) => item.host === host))
        set(item.project, host, item.gpu, null, event.time, by);
      continue;
    }
    if (event.tool === 'project_delete') {
      for (const [key, item] of [...state]) if (item.project === args.id) state.delete(key);
      db.prepare('DELETE FROM gpu_availability WHERE project=?').run(args.id);
      continue;
    }
    if (typeof args.project !== 'string' || typeof args.host !== 'string') continue;
    const host = name(args.host),
      gpus = Array.isArray(args.gpus) ? (args.gpus as number[]) : null;
    if (event.tool === 'gpus_delete') {
      for (const item of listed(args.project, host))
        if (!gpus || gpus.includes(item.gpu))
          set(args.project, host, item.gpu, null, event.time, by);
      continue;
    }
    if (!gpus) continue;
    if (args.replace)
      for (const item of listed(args.project, host))
        if (!gpus.includes(item.gpu)) set(args.project, host, item.gpu, null, event.time, by);
    for (const gpu of gpus) {
      const previous = state.get(JSON.stringify([args.project, host, gpu]))?.allowed ?? null;
      const allowed =
        typeof args.allowed === 'boolean' ? args.allowed : (previous ?? (complete ? true : null));
      if (allowed !== null) set(args.project, host, gpu, allowed, event.time, by);
    }
  }
  // The inventory is the truth now: where the replay differs, the change is older than the log.
  const now = Date.now() / 1000,
    inventory = db
      .prepare('SELECT project,host,gpu,allowed,updated,by FROM gpu_inventory')
      .all() as Row[],
    current = new Set<string>();
  for (const row of inventory) {
    const key = JSON.stringify([row.project, row.host, row.gpu]),
      item = state.get(key);
    current.add(key);
    if (item?.allowed === !!row.allowed) continue;
    set(
      row.project,
      row.host,
      row.gpu,
      !!row.allowed,
      Math.max(row.updated, (item?.at ?? -Infinity) + 0.001),
      row.by,
    );
  }
  for (const [key, item] of state)
    if (!current.has(key) && item.allowed !== null)
      set(item.project, item.host, item.gpu, null, Math.max(now, item.at + 0.001), '');
}

/** A project's recorded changes, oldest first. */
export function availability(db: Database.Database, project: string): AvailabilityChange[] {
  return (
    db
      .prepare(
        'SELECT host,gpu,since,allowed FROM gpu_availability WHERE project=? ORDER BY host,gpu,since',
      )
      .all(project) as Row[]
  ).map((row) => ({
    host: row.host,
    gpu: row.gpu,
    since: row.since,
    allowed: row.allowed === null ? null : !!row.allowed,
  }));
}

/** The spans each GPU of `host` was reserved, from its changes (sorted by `since`). */
export function unavailableSpans(changes: AvailabilityChange[], host: string): UnavailableSpan[] {
  const spans: UnavailableSpan[] = [],
    open = new Map<number, number>();
  for (const change of changes) {
    if (change.host !== host) continue;
    const from = open.get(change.gpu);
    if (change.allowed === false) {
      if (from === undefined) open.set(change.gpu, change.since);
    } else if (from !== undefined) {
      spans.push({ gpu: change.gpu, from, to: change.since });
      open.delete(change.gpu);
    }
  }
  for (const [gpu, from] of open) spans.push({ gpu, from, to: null });
  return spans.sort((a, b) => a.gpu - b.gpu || a.from - b.from);
}
