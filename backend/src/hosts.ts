// The server's hosts and their connectors (docs/guides/planning.md "Hosts, GPUs and connectors").
// A host is a machine runs train on, named by the label runs log in `lineage.compute` and
// projects list GPUs under. It keeps the name the machine reports, settings for its agent, the
// names it had before a rename, and its agent's last heartbeat. A connector is how the host
// reaches this server: an SSH reverse tunnel the server keeps up (connectors.ts).
import { ensureTables } from './schema.js';
import type Database from 'better-sqlite3';
import { managementError } from './management-errors.js';

type Row = Record<string, any>;
export type Heartbeat = {
  at: number;
  version: string;
  free_gpus: number[] | null;
  note: string;
  by: string;
};
export type Host = {
  name: string;
  /** The name the machine reports (`hostname`), so its agent can check it is on this host. */
  hostname: string;
  /** Free-form settings for the host's agent, such as its Python and checkout paths; randl only keeps them. */
  settings: Record<string, string>;
  note: string;
  /** Names it had before a rename: runs that logged them count as this host. */
  aliases: string[];
  heartbeat: Heartbeat | null;
  created: number;
  updated: number;
  by: string;
};
/** How a host reaches this server: an SSH reverse tunnel from the server to the host. */
export type Connector = {
  host: string;
  type: 'ssh_reverse';
  /** The SSH destination: an alias from the server user's SSH config, or user@host. */
  destination: string;
  /** Where the forward listens on the host. */
  remote_bind: string;
  /** The port it listens on there; null: the port this server listens on. */
  remote_port: number | null;
  /** Seconds between checks that the forward answers on the host. */
  check_seconds: number;
  /** Failed checks in a row (while this server answers locally) after which the tunnel restarts. */
  failures: number;
  enabled: boolean;
  note: string;
  created: number;
  updated: number;
  by: string;
};
export const connectorDefaults = {
  remote_bind: '127.0.0.1',
  remote_port: null,
  check_seconds: 40,
  failures: 3,
  enabled: true,
  note: '',
};
/** Host names: what runs log and GPUs are listed under. */
export const hostNamePattern = '^[A-Za-z0-9][A-Za-z0-9._-]*$';
/** SSH destinations: a config alias or user@host, never anything ssh could read as an option. */
export const destinationPattern = '^[A-Za-z0-9_][A-Za-z0-9._-]*(@[A-Za-z0-9_][A-Za-z0-9._-]*)?$';
/** Addresses the forward listens on at the host: IPv4, IPv6 or localhost. */
export const bindPattern = '^(localhost|[0-9.]+|[0-9A-Fa-f:]+)$';

const recordOf = (host: Host) =>
  JSON.stringify({
    hostname: host.hostname,
    settings: host.settings,
    note: host.note,
    aliases: host.aliases,
    heartbeat: host.heartbeat,
  });

export class Hosts {
  constructor(readonly db: Database.Database) {
    ensureTables(
      db,
      `
      CREATE TABLE IF NOT EXISTS hosts(name TEXT PRIMARY KEY,record TEXT NOT NULL,created REAL NOT NULL,updated REAL NOT NULL,by TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS connectors(host TEXT PRIMARY KEY,record TEXT NOT NULL,created REAL NOT NULL,updated REAL NOT NULL,by TEXT NOT NULL);
    `,
    );
    // Every host a project lists GPUs under is a host of the server.
    const now = Date.now() / 1000;
    for (const name of db
      .prepare('SELECT DISTINCT host FROM gpu_inventory WHERE host NOT IN (SELECT name FROM hosts)')
      .pluck()
      .all() as string[])
      if (!this.resolve(name)) this.insert(this.blank(name, now, ''));
  }
  private blank(name: string, now: number, by: string): Host {
    return {
      name,
      hostname: '',
      settings: {},
      note: '',
      aliases: [],
      heartbeat: null,
      created: now,
      updated: now,
      by,
    };
  }
  private insert(host: Host) {
    this.db
      .prepare('INSERT OR REPLACE INTO hosts(name,record,created,updated,by) VALUES(?,?,?,?,?)')
      .run(host.name, recordOf(host), host.created, host.updated, host.by);
  }
  private host(row: Row): Host {
    const record = JSON.parse(row.record);
    return {
      name: row.name,
      hostname: record.hostname ?? '',
      settings: record.settings ?? {},
      note: record.note ?? '',
      aliases: record.aliases ?? [],
      heartbeat: record.heartbeat ?? null,
      created: row.created,
      updated: row.updated,
      by: row.by,
    };
  }
  list(): Host[] {
    return (this.db.prepare('SELECT * FROM hosts ORDER BY name COLLATE NOCASE').all() as Row[]).map(
      (row) => this.host(row),
    );
  }
  get(name: string) {
    const row = this.db.prepare('SELECT * FROM hosts WHERE name=?').get(name) as Row | undefined;
    return row ? this.host(row) : undefined;
  }
  /** Each earlier name → the host's name now. */
  aliases() {
    const map = new Map<string, string>();
    for (const host of this.list()) for (const alias of host.aliases) map.set(alias, host.name);
    return map;
  }
  /** The host a name (its own or an earlier one) means, if any. */
  resolve(name: string) {
    return this.get(name) ?? this.list().find((host) => host.aliases.includes(name));
  }
  /** The host's current name for a name it is known by; other names unchanged. */
  canonical(name: string) {
    return this.resolve(name)?.name ?? name;
  }
  /** Adds the host when no host is known by that name (gpus_save on a new host). */
  ensure(name: string, by: string) {
    const known = this.resolve(name);
    if (known) return known.name;
    this.insert(this.blank(name, Date.now() / 1000, by));
    return name;
  }

  /**
   * Creates or updates a host. `rename_to` renames it: randl's own records (GPU lists,
   * plans' requests, allocations and claims, study drafts, its connector) take the new name in
   * one transaction, and the old name stays an alias, since runs that logged it keep it.
   */
  save(args: Row) {
    return this.db.transaction(() => {
      const now = Date.now() / 1000,
        previous = this.resolve(args.host);
      if (!previous && args.rename_to !== undefined)
        throw managementError(
          'HOST_UNKNOWN',
          `No host is named ${args.host}.`,
          { host: args.host },
          404,
        );
      if (!previous && !new RegExp(hostNamePattern).test(args.host))
        throw managementError('HOST_NAME_INVALID', `Not a usable host name: ${args.host}`, {
          host: args.host,
        });
      const current = previous ?? this.blank(args.host, now, args.by ?? '');
      const next: Host = {
        ...current,
        hostname: args.hostname ?? current.hostname,
        settings: args.settings ?? current.settings,
        note: args.note ?? current.note,
        updated: now,
        by: args.by ?? '',
      };
      const target = args.rename_to;
      if (target !== undefined && target !== current.name) {
        const other = this.resolve(target);
        if (other && other.name !== current.name)
          throw managementError('HOST_NAME_IN_USE', `Another host is named ${target}.`, {
            host: target,
          });
        next.name = target;
        next.aliases = [...new Set([...current.aliases, current.name])].filter(
          (alias) => alias !== target,
        );
      }
      const renamed = previous && next.name !== previous.name;
      const same =
        previous &&
        !renamed &&
        recordOf(previous) === recordOf({ ...next, heartbeat: previous.heartbeat });
      if (same) return { status: 'unchanged', host: previous };
      const status = previous ? 'updated' : 'created';
      if (args.dryRun) return { status, dryRun: true, host: next };
      if (renamed) {
        this.db.prepare('DELETE FROM hosts WHERE name=?').run(previous.name);
        this.rewrite(previous.name, next.name);
      }
      this.insert(next);
      return {
        status,
        host: this.get(next.name)!,
        ...(renamed ? { renamed_from: previous.name } : {}),
      };
    })();
  }
  /** Points randl's records at a host's new name (save with rename_to). */
  private rewrite(from: string, to: string) {
    const db = this.db;
    db.prepare('UPDATE gpu_inventory SET host=? WHERE host=?').run(to, from);
    db.prepare('UPDATE OR REPLACE gpu_availability SET host=? WHERE host=?').run(to, from);
    db.prepare('UPDATE connectors SET host=? WHERE host=?').run(to, from);
    const swap = (hosts: unknown) =>
      Array.isArray(hosts) ? hosts.map((host) => (host === from ? to : host)) : hosts;
    for (const row of db.prepare('SELECT project,id,record FROM planned_runs').all() as Row[]) {
      const record = JSON.parse(row.record),
        before = row.record;
      if (record.resources?.hosts) record.resources.hosts = swap(record.resources.hosts);
      if (record.allocation?.host === from) record.allocation.host = to;
      if (record.claim?.host === from) record.claim.host = to;
      const after = JSON.stringify(record);
      if (after !== before)
        db.prepare('UPDATE planned_runs SET record=? WHERE project=? AND id=?').run(
          after,
          row.project,
          row.id,
        );
    }
    // A study's draft is rewritten in place, like the plans: a rename is not an edit of the study.
    for (const row of db.prepare('SELECT project,id,record FROM studies').all() as Row[]) {
      const record = JSON.parse(row.record);
      if (!record.draft?.resources?.hosts) continue;
      const before = JSON.stringify(record.draft.resources.hosts);
      record.draft.resources.hosts = swap(record.draft.resources.hosts);
      if (JSON.stringify(record.draft.resources.hosts) !== before)
        db.prepare('UPDATE studies SET record=? WHERE project=? AND id=?').run(
          JSON.stringify(record),
          row.project,
          row.id,
        );
    }
  }
  /** Removes a host with its GPUs in every project and its connector (Store checks nothing holds them). */
  delete(name: string) {
    return this.db.transaction(() => {
      const host = this.resolve(name);
      if (!host) return { status: 'unchanged', gpus: 0 };
      const gpus = this.db.prepare('DELETE FROM gpu_inventory WHERE host=?').run(host.name).changes;
      this.db.prepare('DELETE FROM connectors WHERE host=?').run(host.name);
      this.db.prepare('DELETE FROM hosts WHERE name=?').run(host.name);
      return { status: 'deleted', host: host.name, gpus };
    })();
  }
  /** Records the host agent's heartbeat; not a change anyone reviews, so not audited. */
  heartbeat(args: Row) {
    const host = this.resolve(args.host);
    if (!host)
      throw managementError(
        'HOST_UNKNOWN',
        `No host is named ${args.host}.`,
        { host: args.host },
        404,
      );
    const heartbeat: Heartbeat = {
      at: Date.now() / 1000,
      version: args.version ?? '',
      free_gpus: args.free_gpus ?? null,
      note: args.note ?? '',
      by: args.by ?? '',
    };
    this.db
      .prepare('UPDATE hosts SET record=? WHERE name=?')
      .run(recordOf({ ...host, heartbeat }), host.name);
    return { status: 'recorded', host: host.name, heartbeat };
  }

  // Connectors: one per host.
  private connector(row: Row): Connector {
    const record = { ...connectorDefaults, ...JSON.parse(row.record) };
    return {
      host: row.host,
      type: 'ssh_reverse',
      destination: record.destination,
      remote_bind: record.remote_bind,
      remote_port: record.remote_port,
      check_seconds: record.check_seconds,
      failures: record.failures,
      enabled: record.enabled,
      note: record.note,
      created: row.created,
      updated: row.updated,
      by: row.by,
    };
  }
  connectors(): Connector[] {
    return (
      this.db.prepare('SELECT * FROM connectors ORDER BY host COLLATE NOCASE').all() as Row[]
    ).map((row) => this.connector(row));
  }
  connectorOf(host: string) {
    const row = this.db.prepare('SELECT * FROM connectors WHERE host=?').get(host) as
      Row | undefined;
    return row ? this.connector(row) : undefined;
  }
  connectorSave(args: Row) {
    return this.db.transaction(() => {
      const host = this.resolve(args.host);
      if (!host)
        throw managementError(
          'HOST_UNKNOWN',
          `No host is named ${args.host}.`,
          { host: args.host },
          404,
        );
      const now = Date.now() / 1000,
        previous = this.connectorOf(host.name);
      if (!previous && !args.destination)
        throw managementError(
          'CONNECTOR_DESTINATION_REQUIRED',
          'A new connector needs an SSH destination.',
          { host: host.name },
        );
      const field = <K extends keyof typeof connectorDefaults | 'destination'>(key: K) =>
        args[key] !== undefined
          ? args[key]
          : previous
            ? previous[key]
            : (connectorDefaults as Row)[key];
      const record = {
        type: 'ssh_reverse' as const,
        destination: field('destination'),
        remote_bind: field('remote_bind'),
        remote_port: field('remote_port'),
        check_seconds: field('check_seconds'),
        failures: field('failures'),
        enabled: field('enabled'),
        note: field('note'),
      };
      const old = previous
        ? JSON.stringify({
            type: previous.type,
            destination: previous.destination,
            remote_bind: previous.remote_bind,
            remote_port: previous.remote_port,
            check_seconds: previous.check_seconds,
            failures: previous.failures,
            enabled: previous.enabled,
            note: previous.note,
          })
        : null;
      if (old === JSON.stringify(record)) return { status: 'unchanged', connector: previous };
      const status = previous ? 'updated' : 'created';
      if (args.dryRun)
        return {
          status,
          dryRun: true,
          connector: {
            host: host.name,
            ...record,
            created: previous?.created ?? now,
            updated: now,
            by: args.by ?? '',
          },
        };
      this.db
        .prepare(
          'INSERT OR REPLACE INTO connectors(host,record,created,updated,by) VALUES(?,?,?,?,?)',
        )
        .run(host.name, JSON.stringify(record), previous?.created ?? now, now, args.by ?? '');
      return { status, connector: this.connectorOf(host.name)! };
    })();
  }
  connectorDelete(name: string) {
    const host = this.canonical(name);
    const changes = this.db.prepare('DELETE FROM connectors WHERE host=?').run(host).changes;
    return { status: changes ? 'deleted' : 'unchanged', host };
  }
}
