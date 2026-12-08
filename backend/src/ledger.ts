// The experiment ledger kept beside runs (docs/guides/ledger.md): studies and the claims
// (knowledge) learned from them, both with their versions; the project's areas; the current
// best recipe and its history; planned runs and their queues; and run journals. Records have
// caller-chosen ids, so a repeated save is a no-op, and every change is a tool call that the
// audit log records.
import { ensureTables } from './schema.js';
import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { managementError } from './management-errors.js';
import { ensureAvailability } from './gpu-availability.js';

type Row = Record<string, any>;
export type Citation = { run: string; update?: number; note?: string };
/** Where a record came from, such as lines of a handbook (under a heading) it was extracted from. */
export type Source = {
  document: string;
  lines?: [number, number];
  quote?: string;
  /** The heading path in the document. */
  section?: string;
};
export type ClaimStatus = 'established' | 'ruled_out';
/**
 * A chart kept in a study's or claim's report: a workspace panel without its section, with the
 * runs it shows (none means the report's default runs), its width and a caption. tools.ts checks
 * it as panel_add does.
 */
export type ReportPanel = {
  id: string;
  plugin: string;
  metric: string;
  metrics?: string[];
  title?: string;
  settings?: Row;
  expressions?: { name: string; expression: string }[];
  runs?: string[];
  width?: 'half' | 'full';
  caption?: string;
};
/** How a study shows one metric: which way is better, a scale and a format. */
export type MetricOption = { goal?: 'max' | 'min'; scale?: number | null; format?: 'number' | 'percent' };
/** A study or claim holds at most this many report panels. */
export const reportPanelLimit = 50;
/** current: holds now; superseded: replaced by another claim; historical: true of an earlier setup. */
export type ClaimValidity = 'current' | 'superseded' | 'historical';
/** A piece of the project's knowledge: what was established or ruled out, citing its runs. */
export type Claim = {
  project: string;
  id: string;
  /** '' (unassigned) or one of the project's areas. */
  area: string;
  title: string;
  body: string;
  status: ClaimStatus;
  validity: ClaimValidity;
  /** The claim that replaced this one. */
  superseded_by: string | null;
  /** The claims this one replaced (their superseded_by), derived. */
  supersedes: string[];
  /** The study it came from. */
  study_id: string | null;
  /** The project's recipe run when the claim was made. */
  recipe_run: string | null;
  citations: Citation[];
  source: Source | null;
  /** Charts shown with the claim. */
  panels: ReportPanel[];
  /** The topic a claim had as a finding, kept as it was; never set by a save. */
  legacy_topic: string;
  /** Who first wrote it; later edits change `by`, never this. */
  created_by: string;
  version: number;
  created: number;
  updated: number;
  by: string;
};
export type StudyStatus = 'backlog' | 'active' | 'parked' | 'concluded';
export type StudyOutcome = 'adopted' | 'ruled_out' | 'inconclusive';
export type StudyPriority = 'high' | 'medium' | 'low';
/** What a study waits on before it can start. */
export type StudyLink = { kind: 'run' | 'plan' | 'study' | 'claim'; id: string };
/** A line of investigation: its hypothesis, the runs that test it and what was decided. */
export type Study = {
  project: string;
  id: string;
  title: string;
  /** '' (unassigned) or one of the project's areas. */
  area: string;
  status: StudyStatus;
  /** Set once concluded, and only then. */
  outcome: StudyOutcome | null;
  /** The decision summary (Markdown), shown once concluded. */
  decision: string;
  priority: StudyPriority;
  hypothesis: string;
  /** Living notes (Markdown). */
  notes: string;
  /** The run its arms are compared with (full run id). */
  baseline: string | null;
  /** Metric keys pinned for its arms; none means the lineage settings' metric. */
  metrics: string[];
  waits_on: StudyLink[];
  /** Runs attached by hand, such as diagnostics (full run ids). */
  runs: { run: string; note?: string }[];
  /** Plan fields kept for its next plan, such as those of an idea it was migrated from. */
  draft: Row | null;
  source: Source | null;
  /** The current takeaway (Markdown), shown above the notes. */
  summary: string;
  /** Charts shown in its report. */
  panels: ReportPanel[];
  /** How each metric is shown, by metric key. */
  metric_options: Record<string, MetricOption>;
  version: number;
  created: number;
  updated: number;
  by: string;
};
/** The fields of a study's stored record, in the order they are stored. */
const studyFields = [
  'title',
  'area',
  'status',
  'outcome',
  'decision',
  'priority',
  'hypothesis',
  'notes',
  'baseline',
  'metrics',
  'waits_on',
  'runs',
  'draft',
  'source',
  'summary',
  'panels',
  'metric_options',
] as const;
const studyDefaults = (id: string): Row => ({
  title: id,
  area: '',
  status: 'backlog',
  outcome: null,
  decision: '',
  priority: 'medium',
  hypothesis: '',
  notes: '',
  baseline: null,
  metrics: [],
  waits_on: [],
  runs: [],
  draft: null,
  source: null,
  summary: '',
  panels: [],
  metric_options: {},
});
/**
 * A study's stored record: its fields in their stored order. A record stored before a field
 * existed takes that field's default.
 */
const studyRecordOf = (study: Row) => {
  const defaults = studyDefaults(study.id);
  return Object.fromEntries(studyFields.map((key) => [key, study[key] !== undefined ? study[key] : defaults[key]]));
};
/** The server setting holding a project's areas. */
export const areasSetting = (project: string) => 'areas:' + project;
/** Thrown inside a transaction to roll back a dry run once its result is known. */
const rehearsal = Symbol('dry run');
export type Plan = {
  project: string;
  id: string;
  name: string;
  hypothesis: string;
  /** What it changes, in a sentence. */
  change: string;
  /** The run it is compared with. */
  baseline: string | null;
  /** How its result is judged. */
  rule: string;
  queue: number | null;
  /** The run or plan this one is queued after, when its position is stated that way. */
  after: string | null;
  /** The study it belongs to; may name a deleted study. */
  study?: string | null;
  /**
   * How long it is expected to run, in hours, as a person or agent estimates it; without one the
   * timeline uses its updates at the measured pace.
   */
  estimated_hours?: number | null;
  /**
   * planned: waiting in its slot's queue; started: claimed by a supervisor or carried out by
   * a running run; done: its run finished; stopped: its run was stopped, crashed or failed;
   * cancelled: set aside by a person or agent. Only planned and cancelled are set by callers;
   * the server sets the rest (Store.syncPlans).
   */
  status: PlanStatus;
  /** The exact config file text the run is launched with, stored and returned verbatim. */
  config_yaml?: string | null;
  /** The run this plan continues in its own directory, when it resumes one. */
  resume_run?: string | null;
  /** The run carrying it out, once one logs `lineage.plan` equal to its id. */
  run?: string | null;
  /** 'lineage' once that run logged this plan's id; else it was matched by its id or name. */
  binding?: 'lineage' | null;
  /** The GPUs it asks for; the allocator picks the host and GPU ids (plan_claim). */
  resources?: GpuRequest | null;
  /** The host agent that took it from the queue (plan_claim). */
  claim?: { by: string; host: string; at: number } | null;
  /** The host and GPUs allocated to it, until its run ends (released). */
  allocation?: Allocation | null;
  /** Status changes, oldest first. */
  events?: PlanEvent[];
  source: Source | null;
  created: number;
  updated: number;
  by: string;
};
export type PlanStatus = 'planned' | 'started' | 'done' | 'stopped' | 'cancelled';
/**
 * What a plan needs: `gpus` GPUs on one host (same_host), each with at least `min_memory_gb`,
 * whose model contains `model`, on one of `hosts` (any allowed host when empty).
 */
export type GpuRequest = {
  gpus: number;
  min_memory_gb?: number | null;
  model?: string | null;
  hosts?: string[] | null;
  same_host?: boolean;
};
/** GPUs given to a plan: from its claim until its run ends or the claim lapses. */
export type Allocation = {
  host: string;
  gpus: number[];
  at: number;
  by: string;
  released?: number | null;
};
/** One GPU of the project's inventory; `allowed` false keeps it out of allocation. */
export type InventoryGpu = {
  host: string;
  gpu: number;
  model: string;
  memory_gb: number | null;
  allowed: boolean;
  note: string;
  updated: number;
  by: string;
};
export type PlanEvent = {
  at: number;
  status: PlanStatus | 'claimed' | 'claim_expired' | 'moved';
  by?: string;
  run?: string;
  note?: string;
};
/** A claim whose run has not logged after this long returns its plan to the queue. */
export const claimTimeout = 30 * 60;
/** The keys of a stored plan record in the order planSave writes them. */
const planKeys = [
  'name',
  'hypothesis',
  'change',
  'baseline',
  'rule',
  'queue',
  'after',
  'status',
  'source',
  'estimated_hours',
  'config_yaml',
  'resume_run',
  'resources',
  'study',
  'run',
  'binding',
  'claim',
  'allocation',
  'events',
];
/** A plan record with its keys in planSave's order, any other keys after them. */
const inPlanOrder = (record: Row): Row =>
  Object.fromEntries([
    ...planKeys.filter((key) => key in record).map((key) => [key, record[key]]),
    ...Object.entries(record).filter(([key]) => !planKeys.includes(key)),
  ]);


/**
 * studies_list and knowledge_list with `sort` (updated or created): by that time, newest first
 * unless `order` is asc, ties by id. Null keeps the list's own order.
 */
export function byTime({ sort, order }: Row) {
  if (sort !== 'updated' && sort !== 'created') return null;
  const sign = order === 'asc' ? 1 : -1;
  return (a: Row, b: Row) => sign * (a[sort] - b[sort]) || String(a.id).localeCompare(String(b.id));
}
/** Seconds since the epoch from seconds or an ISO date, else now. */
export function seconds(value: number | string | undefined, now = Date.now() / 1000) {
  if (value === undefined) return now;
  if (typeof value === 'number') return value;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed))
    throw managementError('LEDGER_TIME_INVALID', `Unreadable time: ${value}`, { time: value });
  return parsed / 1000;
}
const notFound = (kind: string, id: string) =>
  managementError('LEDGER_NOT_FOUND', `${kind} not found: ${id}`, { id }, 404);

export class Ledger {
  constructor(readonly db: Database.Database) {
    // One transaction: a database from before studies and claims is moved over whole or not at
    // all, and a second start finds nothing left to move.
    db.transaction(() => {
      const tables = new Set(
        db.prepare("SELECT name FROM sqlite_master WHERE type='table'").pluck().all() as string[],
      );
      // A table from before the move beside its successor means an earlier randl ran on this
      // database after it was moved over. Empty, it is only what that release created at
      // startup and goes; holding rows, it holds records written since, which nothing here can
      // merge, so startup stops.
      for (const [left, successor] of [
        ['findings', 'claims'],
        ['finding_versions', 'claim_versions'],
        ['ideas', 'studies'],
      ]) {
        if (!tables.has(left) || !tables.has(successor)) continue;
        const rows = (db.prepare(`SELECT count(*) n FROM ${left}`).get() as Row).n;
        if (rows)
          throw Error(
            `The table ${left} holds ${rows} rows beside ${successor}: an earlier randl ran on this database after it was migrated. ` +
              `Restore the snapshot taken before the migration, or move those rows into ${successor} by hand and drop ${left}, then start again.`,
          );
        db.exec(`DROP TABLE ${left}`);
        tables.delete(left);
      }
      // Findings became claims: the tables are renamed, and a finding's topic is kept verbatim
      // as its read-only legacy topic (claims have areas instead).
      if (tables.has('findings') && !tables.has('claims')) {
        db.exec('ALTER TABLE findings RENAME TO claims');
        const columns = db.prepare("SELECT name FROM pragma_table_info('claims')").pluck().all();
        if (columns.includes('topic')) db.exec('ALTER TABLE claims RENAME COLUMN topic TO legacy_topic');
      }
      if (tables.has('finding_versions') && !tables.has('claim_versions'))
        db.exec('ALTER TABLE finding_versions RENAME TO claim_versions');
      // Tables from an earlier version gain the columns added since.
      const added = ensureTables(
        db,
        `
        CREATE TABLE IF NOT EXISTS claims(project TEXT NOT NULL,id TEXT NOT NULL,area TEXT NOT NULL DEFAULT '',title TEXT NOT NULL,body TEXT NOT NULL,status TEXT NOT NULL,validity TEXT NOT NULL DEFAULT 'current',superseded_by TEXT,study_id TEXT,recipe_run TEXT,citations TEXT NOT NULL,source TEXT NOT NULL DEFAULT 'null',panels TEXT NOT NULL DEFAULT '[]',legacy_topic TEXT NOT NULL DEFAULT '',created_by TEXT NOT NULL DEFAULT '',version INTEGER NOT NULL,created REAL NOT NULL,updated REAL NOT NULL,by TEXT NOT NULL,deleted REAL,PRIMARY KEY(project,id));
        CREATE TABLE IF NOT EXISTS claim_versions(project TEXT NOT NULL,id TEXT NOT NULL,version INTEGER NOT NULL,record TEXT NOT NULL,by TEXT NOT NULL,time REAL NOT NULL,PRIMARY KEY(project,id,version));
        CREATE TABLE IF NOT EXISTS studies(project TEXT NOT NULL,id TEXT NOT NULL,record TEXT NOT NULL,version INTEGER NOT NULL,created REAL NOT NULL,updated REAL NOT NULL,by TEXT NOT NULL,PRIMARY KEY(project,id));
        CREATE TABLE IF NOT EXISTS study_versions(project TEXT NOT NULL,id TEXT NOT NULL,version INTEGER NOT NULL,record TEXT NOT NULL,by TEXT NOT NULL,time REAL NOT NULL,PRIMARY KEY(project,id,version));
        CREATE TABLE IF NOT EXISTS recipe_events(id INTEGER PRIMARY KEY,project TEXT NOT NULL,run TEXT NOT NULL,since REAL NOT NULL,reason TEXT NOT NULL,source TEXT NOT NULL DEFAULT 'null',by TEXT NOT NULL,created REAL NOT NULL);
        CREATE INDEX IF NOT EXISTS recipe_history ON recipe_events(project,since);
        CREATE TABLE IF NOT EXISTS gpu_inventory(project TEXT NOT NULL,host TEXT NOT NULL,gpu INTEGER NOT NULL,model TEXT NOT NULL DEFAULT '',memory_gb REAL,allowed INTEGER NOT NULL DEFAULT 1,note TEXT NOT NULL DEFAULT '',updated REAL NOT NULL,by TEXT NOT NULL,PRIMARY KEY(project,host,gpu));
        CREATE TABLE IF NOT EXISTS planned_runs(project TEXT NOT NULL,id TEXT NOT NULL,record TEXT NOT NULL,created REAL NOT NULL,updated REAL NOT NULL,by TEXT NOT NULL,PRIMARY KEY(project,id));
        CREATE TABLE IF NOT EXISTS run_journal(id TEXT PRIMARY KEY,run TEXT NOT NULL,time REAL NOT NULL,update_index REAL,text TEXT NOT NULL,source TEXT NOT NULL DEFAULT 'null',by TEXT NOT NULL,created REAL NOT NULL);
        CREATE INDEX IF NOT EXISTS run_journal_time ON run_journal(run,time);
      `,
      );
      // Only when the column is new: a later start must not take a curator's `by` for the
      // author. The author wrote the earliest version since the claim was created (a deleted
      // claim's id may be reused, so older versions belong to it); without versions, `by`.
      if (added.includes('claims.created_by'))
        db.exec(
          'UPDATE claims SET created_by=coalesce((SELECT v.by FROM claim_versions v WHERE v.project=claims.project AND v.id=claims.id AND v.time>=claims.created ORDER BY v.time,v.version LIMIT 1),by)',
        );
      db.exec("UPDATE claims SET status='established' WHERE status='finding'");
      // Journal entries and citations are placed by update alone.
      const journal = db.prepare("SELECT name FROM pragma_table_info('run_journal')").pluck().all();
      if (journal.includes('step')) db.exec('ALTER TABLE run_journal DROP COLUMN step');
      for (const row of db
        .prepare(
          "SELECT project,id,citations FROM claims WHERE EXISTS (SELECT 1 FROM json_each(citations) WHERE json_type(value,'$.step') IS NOT NULL)",
        )
        .all() as Row[])
        db.prepare('UPDATE claims SET citations=? WHERE project=? AND id=?').run(
          JSON.stringify(
            (JSON.parse(row.citations) as Row[]).map(({ step: _, ...citation }) => citation),
          ),
          row.project,
          row.id,
        );
      this.migrateIdeas(tables.has('ideas'));
      ensureAvailability(db);
    })();
  }
  /**
   * Ideas became studies: each idea is copied (open → backlog, promoted → active, dropped →
   * parked; its evidence and prerequisites become sections of the notes) with the whole idea
   * kept under `migrated_from` in the study's first version, plans name their study instead of
   * their idea, and the ideas table is dropped. The constructor runs this only while no studies
   * table existed, so every id is free.
   */
  private migrateIdeas(ideasExist: boolean) {
    const db = this.db;
    if (ideasExist) {
      const statuses: Row = { open: 'backlog', promoted: 'active', dropped: 'parked' };
      for (const row of db.prepare('SELECT * FROM ideas ORDER BY project,id').all() as Row[]) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.record);
        } catch {
          // Reported below with the idea it belongs to.
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
          throw Error(
            `The idea ${row.id} of project ${row.project} has an unreadable record, so ideas could not become studies: ${String(row.record).slice(0, 200)}`,
          );
        const idea: Row = {
            project: row.project,
            id: row.id,
            ...parsed,
            created: row.created,
            updated: row.updated,
            by: row.by,
          },
          sections = (
            [
              ['Evidence', idea.evidence],
              ['Prerequisites', idea.prerequisites],
            ] as [string, unknown][]
          )
            .filter(([, text]) => typeof text === 'string' && text)
            .map(([heading, text]) => `## ${heading}\n\n${text}`);
        const record = studyRecordOf({
          ...studyDefaults(row.id),
          title: typeof idea.title === 'string' && idea.title ? idea.title : row.id,
          status: statuses[idea.status] ?? 'backlog',
          priority: ['high', 'medium', 'low'].includes(idea.priority) ? idea.priority : 'medium',
          hypothesis: typeof idea.hypothesis === 'string' ? idea.hypothesis : '',
          notes: sections.join('\n\n'),
          waits_on: (Array.isArray(idea.waits_on) ? idea.waits_on : []).map((link: Row) =>
            link?.kind === 'finding' ? { kind: 'claim', id: link.id } : link,
          ),
          draft: idea.draft ?? null,
          source: idea.source ?? null,
        });
        this.studyWrite(row.project, row.id, record, {
          by: row.by,
          created: row.created,
          updated: row.updated,
          extra: { migrated_from: idea },
        });
      }
      db.exec('DROP TABLE ideas');
    }
    // The plan's study takes the place planSave gives it, so re-saving the plan unchanged
    // reports unchanged; every other key is kept.
    for (const row of db
      .prepare("SELECT project,id,record FROM planned_runs WHERE json_type(record,'$.idea') IS NOT NULL")
      .all() as Row[]) {
      const { idea, ...record } = JSON.parse(row.record);
      record.study ??= idea;
      db.prepare('UPDATE planned_runs SET record=? WHERE project=? AND id=?').run(
        JSON.stringify(inPlanOrder(record)),
        row.project,
        row.id,
      );
    }
  }
  /** Runs fn and rolls back what it wrote: a dry run that answers as the real call would. */
  private rehearse<T>(fn: () => T): T {
    let result: T;
    try {
      this.db.transaction(() => {
        result = fn();
        throw rehearsal;
      })();
    } catch (error) {
      if (error !== rehearsal) throw error;
    }
    return result!;
  }

  // Areas: the project's ordered list, which studies and claims are filed under.
  areas(project: string): string[] {
    const row = this.db
      .prepare('SELECT value FROM server_settings WHERE key=?')
      .get(areasSetting(project)) as Row | undefined;
    return row ? (JSON.parse(row.value).areas ?? []) : [];
  }
  /** Refuses an area that is neither '' (unassigned) nor one of the project's. */
  private checkArea(project: string, area: string) {
    if (area && !this.areas(project).includes(area))
      throw managementError('AREA_UNKNOWN', `${area} is not an area of this project.`, { area });
  }
  /**
   * Sets a project's areas, or renames one everywhere (`rename`: the list, and every study and
   * claim filed under it, each as a new version). An area still in use is never removed.
   */
  areasUpdate(args: Row): Row {
    if (args.dryRun) return { ...this.rehearse(() => this.areasUpdate({ ...args, dryRun: false })), dryRun: true };
    return this.db.transaction(() => {
      const project = args.id,
        current = this.areas(project),
        now = Date.now() / 1000,
        by = args.by ?? '';
      let next = current,
        renamed: Row | undefined;
      if (args.rename) {
        const { from, to } = args.rename;
        if (!current.includes(from))
          throw managementError('AREA_UNKNOWN', `${from} is not an area of this project.`, { area: from });
        if (from !== to) {
          // Renaming onto an existing area merges the two.
          next = current.includes(to)
            ? current.filter((area) => area !== from)
            : current.map((area) => (area === from ? to : area));
          let studies = 0,
            claims = 0;
          for (const study of this.studies(project).filter((item) => item.area === from)) {
            this.studyWrite(project, study.id, { ...studyRecordOf(study), area: to }, { by, previous: study });
            studies++;
          }
          for (const row of this.db
            .prepare('SELECT * FROM claims WHERE project=? AND area=? AND deleted IS NULL')
            .all(project, from) as Row[]) {
            this.claimWrite(project, row.id, { ...this.claimFields(row), area: to }, row, by, now);
            claims++;
          }
          renamed = { from, to, studies, claims };
        }
      }
      if (args.areas) next = args.areas;
      for (const area of current.map((item) => (item === renamed?.from ? renamed.to : item))) {
        if (next.includes(area)) continue;
        const studies = this.studies(project).filter((study) => study.area === area).length,
          claims = (
            this.db
              .prepare('SELECT count(*) n FROM claims WHERE project=? AND area=? AND deleted IS NULL')
              .get(project, area) as Row
          ).n;
        if (studies || claims)
          throw managementError(
            'AREA_IN_USE',
            `${area} is still used by ${studies} studies and ${claims} claims.`,
            { area, studies, claims },
            409,
          );
      }
      if (!renamed && JSON.stringify(next) === JSON.stringify(current))
        return { status: 'unchanged', areas: current };
      this.db
        .prepare('INSERT OR REPLACE INTO server_settings(key,value) VALUES(?,?)')
        .run(areasSetting(project), JSON.stringify({ areas: next }));
      return { status: 'updated', areas: next, ...(renamed ? { renamed } : {}) };
    })();
  }

  // Studies: one current record per id, every version kept (also past a delete).
  private study(row: Row): Study {
    const record = JSON.parse(row.record);
    return {
      project: row.project,
      id: row.id,
      // A record stored before a field existed reads as having its default.
      ...studyDefaults(row.id),
      ...record,
      version: row.version,
      created: row.created,
      updated: row.updated,
      by: row.by,
    };
  }
  studyRecord(project: string, id: string) {
    const row = this.db
      .prepare('SELECT * FROM studies WHERE project=? AND id=?')
      .get(project, id) as Row | undefined;
    return row ? this.study(row) : undefined;
  }
  /** A project's studies, unordered (Store orders them with their activity). */
  studies(project: string) {
    return (this.db.prepare('SELECT * FROM studies WHERE project=?').all(project) as Row[]).map(
      (row) => this.study(row),
    );
  }
  studyVersions(project: string, id: string) {
    return this.db
      .prepare(
        'SELECT version,by,time FROM study_versions WHERE project=? AND id=? ORDER BY version DESC',
      )
      .all(project, id) as Row[];
  }
  /**
   * Stores a study's record as its next version: past both the current record's version and
   * every kept version (a deleted study of that id included), so a stale version never matches.
   */
  private studyWrite(
    project: string,
    id: string,
    record: Row,
    options: { by: string; previous?: Study; created?: number; updated?: number; extra?: Row },
  ) {
    const now = options.updated ?? Date.now() / 1000,
      version =
        (
          this.db
            .prepare(
              'SELECT max(coalesce((SELECT max(version) FROM study_versions WHERE project=? AND id=?),0),coalesce((SELECT version FROM studies WHERE project=? AND id=?),0)) n',
            )
            .get(project, id, project, id) as Row
        ).n + 1;
    this.db
      .prepare(
        'INSERT OR REPLACE INTO studies(project,id,record,version,created,updated,by) VALUES(?,?,?,?,?,?,?)',
      )
      .run(
        project,
        id,
        JSON.stringify(record),
        version,
        options.previous?.created ?? options.created ?? now,
        now,
        options.by,
      );
    const study = this.studyRecord(project, id)!;
    this.db
      .prepare(
        'INSERT INTO study_versions(project,id,version,record,by,time) VALUES(?,?,?,?,?,?)',
      )
      .run(project, id, version, JSON.stringify({ ...study, ...options.extra }), options.by, now);
    return study;
  }
  /** Whether a run is stored and not in the trash. */
  private runExists(id: string) {
    return !!this.db.prepare('SELECT 1 FROM runs WHERE id=? AND deleted_at IS NULL').get(id);
  }
  private refuseMissingRuns(runs: string[]) {
    const missing = runs.find((run) => !this.runExists(run));
    if (missing !== undefined)
      throw managementError('RUN_NOT_FOUND', `Run not found: ${missing}`, { id: missing }, 404);
  }
  /**
   * Creates or updates a study: omitted fields keep their value, `version` (when given) must be
   * the current one, a concluded study needs its outcome and any other status clears it.
   */
  studySave(args: Row) {
    return this.db.transaction(() => {
      const previous = this.studyRecord(args.project, args.id);
      if (args.version !== undefined && (previous?.version ?? 0) !== args.version)
        throw managementError(
          'STUDY_CONFLICT',
          'This study changed since it was read; reload it before saving.',
          { id: args.id, version: previous?.version ?? 0 },
          409,
        );
      // A run listed twice is attached once, as first listed.
      if (args.runs !== undefined)
        args = {
          ...args,
          runs: (args.runs as Row[]).filter(
            (item, index, all) => all.findIndex((other) => other.run === item.run) === index,
          ),
        };
      const base: Row = previous ? studyRecordOf(previous) : studyDefaults(args.id),
        record = studyRecordOf(
          Object.fromEntries(
            studyFields.map((key) => [key, args[key] !== undefined ? args[key] : base[key]]),
          ),
        );
      if (record.status !== 'concluded') record.outcome = null;
      else if (!record.outcome)
        throw managementError(
          'STUDY_OUTCOME_REQUIRED',
          'A concluded study needs its outcome: adopted, ruled_out or inconclusive.',
          { id: args.id },
        );
      // References are checked when they change, so a study keeps one that later disappeared.
      if (record.area !== base.area) this.checkArea(args.project, record.area);
      if (record.baseline && record.baseline !== base.baseline) this.refuseMissingRuns([record.baseline]);
      const had = new Set((base.runs as Row[]).map((item) => item.run));
      this.refuseMissingRuns((record.runs as Row[]).map((item) => item.run).filter((run) => !had.has(run)));
      if (args.panels !== undefined) this.checkPanels(record.panels, base.panels);
      if (previous && JSON.stringify(record) === JSON.stringify(base))
        return { status: 'unchanged', study: previous };
      if (args.dryRun) return { status: previous ? 'updated' : 'created', dryRun: true };
      return {
        status: previous ? 'updated' : 'created',
        study: this.studyWrite(args.project, args.id, record, { by: args.by ?? '', previous }),
      };
    })();
  }
  /** Attaches runs to a study, or with `remove` detaches them, without a version check. */
  studyAttach(args: Row) {
    return this.db.transaction(() => {
      const study = this.studyRecord(args.project, args.id);
      if (!study) throw notFound('Study', args.id);
      let runs = study.runs.map((item) => ({ ...item }));
      if (args.remove) runs = runs.filter((item) => !args.runs.includes(item.run));
      else {
        this.refuseMissingRuns(args.runs);
        for (const run of new Set<string>(args.runs)) {
          const attached = runs.find((item) => item.run === run);
          if (!attached) runs.push(args.note !== undefined ? { run, note: args.note } : { run });
          else if (args.note !== undefined) attached.note = args.note;
        }
        if (runs.length > 500)
          throw Object.assign(Error('A study holds at most 500 attached runs.'), { statusCode: 400 });
      }
      if (JSON.stringify(runs) === JSON.stringify(study.runs)) return { status: 'unchanged', study };
      if (args.dryRun) return { status: 'updated', dryRun: true };
      return {
        status: 'updated',
        study: this.studyWrite(
          args.project,
          args.id,
          { ...studyRecordOf(study), runs },
          { by: args.by ?? '', previous: study },
        ),
      };
    })();
  }
  /**
   * Refuses a report whose panel ids repeat, that holds more than reportPanelLimit panels, or
   * whose panels newly show a run that does not exist (one no stored panel of the report
   * showed), so a report keeps, and can copy between its panels, a run that later disappeared.
   */
  private checkPanels(panels: ReportPanel[], stored: ReportPanel[]) {
    const ids = new Set<string>();
    for (const panel of panels) {
      if (ids.has(panel.id))
        throw Object.assign(Error(`Two panels have the id ${panel.id}.`), { statusCode: 400 });
      ids.add(panel.id);
    }
    if (panels.length > reportPanelLimit)
      throw Object.assign(Error(`A report holds at most ${reportPanelLimit} panels.`), { statusCode: 400 });
    const shown = new Set(stored.flatMap((panel) => panel.runs ?? []));
    this.refuseMissingRuns(panels.flatMap((panel) => (panel.runs ?? []).filter((run) => !shown.has(run))));
  }
  /**
   * A report's panels with `panel` put in by its id: at `position` (0-based) when given, else
   * in the place of the panel it replaces, else last.
   */
  private static placePanel(panels: ReportPanel[], panel: ReportPanel, position?: number) {
    const at = panels.findIndex((item) => item.id === panel.id),
      rest = panels.filter((item) => item.id !== panel.id);
    rest.splice(Math.min(position ?? (at >= 0 ? at : rest.length), rest.length), 0, panel);
    return rest;
  }
  /** Inserts or replaces one panel of a study's report by its id, without a version check. */
  studyPanelSave(args: Row) {
    return this.studyPanels(args, (panels) => Ledger.placePanel(panels, args.panel, args.position));
  }
  /** Removes one panel, by its id, from a study's report. */
  studyPanelRemove(args: Row) {
    return this.studyPanels(args, (panels) => panels.filter((panel) => panel.id !== args.panel));
  }
  private studyPanels(args: Row, change: (panels: ReportPanel[]) => ReportPanel[]) {
    return this.db.transaction(() => {
      const study = this.studyRecord(args.project, args.id);
      if (!study) throw notFound('Study', args.id);
      const panels = change(study.panels);
      if (JSON.stringify(panels) === JSON.stringify(study.panels)) return { status: 'unchanged', study };
      this.checkPanels(panels, study.panels);
      if (args.dryRun) return { status: 'updated', dryRun: true };
      return {
        status: 'updated',
        study: this.studyWrite(
          args.project,
          args.id,
          { ...studyRecordOf(study), panels },
          { by: args.by ?? '', previous: study },
        ),
      };
    })();
  }
  /** Deletes a study; its versions stay, and plans keep naming it. */
  studyDelete(project: string, id: string) {
    const changes = this.db
      .prepare('DELETE FROM studies WHERE project=? AND id=?')
      .run(project, id).changes;
    return { status: changes ? 'deleted' : 'unchanged' };
  }

  // Claims: one current record per id, every earlier version kept.
  private claimRow(project: string, id: string) {
    return this.db
      .prepare('SELECT * FROM claims WHERE project=? AND id=? AND deleted IS NULL')
      .get(project, id) as Row | undefined;
  }
  /** Claims replaced by each claim of a project (their superseded_by), by that claim's id. */
  private supersededBy(project: string) {
    const map = new Map<string, string[]>();
    for (const row of this.db
      .prepare(
        'SELECT id,superseded_by FROM claims WHERE project=? AND superseded_by IS NOT NULL AND deleted IS NULL ORDER BY id',
      )
      .all(project) as Row[])
      map.set(row.superseded_by, [...(map.get(row.superseded_by) ?? []), row.id]);
    return map;
  }
  private claim(row: Row, supersedes = this.supersededBy(row.project)): Claim {
    const { deleted: _, citations, source, panels, ...rest } = row;
    return {
      ...rest,
      supersedes: supersedes.get(row.id) ?? [],
      citations: JSON.parse(citations),
      source: JSON.parse(source),
      panels: JSON.parse(panels),
    } as Claim;
  }
  /** A claim's settable fields as stored (citations, source and panels as JSON text). */
  private claimFields(row: Row) {
    const { area, title, body, status, validity, superseded_by, study_id, recipe_run, citations, source, panels } = row;
    return { area, title, body, status, validity, superseded_by, study_id, recipe_run, citations, source, panels };
  }
  /**
   * Stores a claim's fields as its next version: past both the stored row's version (a deleted
   * claim of that id included) and every kept version, so a stale version never matches; a
   * finding kept fewer versions than its number.
   */
  private claimWrite(project: string, id: string, next: Row, old: Row | undefined, by: string, now: number) {
    const version =
      (
        this.db
          .prepare(
            'SELECT max(coalesce((SELECT max(version) FROM claim_versions WHERE project=? AND id=?),0),coalesce((SELECT version FROM claims WHERE project=? AND id=?),0)) n',
          )
          .get(project, id, project, id) as Row
      ).n + 1;
    // A deleted claim with the same id is replaced, keeping its versions.
    this.db
      .prepare(
        'INSERT OR REPLACE INTO claims(project,id,area,title,body,status,validity,superseded_by,study_id,recipe_run,citations,source,panels,legacy_topic,created_by,version,created,updated,by,deleted) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)',
      )
      .run(
        project,
        id,
        next.area,
        next.title,
        next.body,
        next.status,
        next.validity,
        next.superseded_by,
        next.study_id,
        next.recipe_run,
        next.citations,
        next.source,
        next.panels,
        old?.legacy_topic ?? '',
        old?.created_by ?? by,
        version,
        old?.created ?? now,
        now,
        by,
      );
    const claim = this.claim(this.claimRow(project, id)!);
    this.db
      .prepare('INSERT OR REPLACE INTO claim_versions(project,id,version,record,by,time) VALUES(?,?,?,?,?,?)')
      .run(project, id, version, JSON.stringify(claim), by, now);
    return claim;
  }
  /**
   * Creates or updates a claim. Omitted fields keep their value, or for a new claim take
   * `inherited`'s (claim_supersede) or the defaults; a new claim records the project's recipe
   * run unless given one. References are checked when they change.
   */
  claimSave(args: Row, inherited: Row = {}) {
    return this.db.transaction(() => {
      const now = Date.now() / 1000,
        old = this.claimRow(args.project, args.id);
      if (args.version !== undefined && (old?.version ?? 0) !== args.version)
        throw managementError(
          'CLAIM_CONFLICT',
          'This claim changed since it was read; reload it before saving.',
          { id: args.id, version: old?.version ?? 0 },
          409,
        );
      if (args.area !== undefined && args.area !== old?.area) this.checkArea(args.project, args.area);
      if (args.study_id != null && args.study_id !== old?.study_id && !this.studyRecord(args.project, args.study_id))
        throw notFound('Study', args.study_id);
      const replacing = args.superseded_by != null && args.superseded_by !== old?.superseded_by,
        // No longer replaced: a claim that was superseded only by that holds again.
        restored = args.superseded_by === null && old?.superseded_by != null;
      if (replacing) {
        if (args.superseded_by === args.id)
          throw managementError('CLAIM_SUPERSEDE_SELF', 'A claim cannot supersede itself.', { id: args.id });
        if (!this.claimRow(args.project, args.superseded_by)) throw notFound('Claim', args.superseded_by);
        // The chain of replacements from the new one must not lead back to this claim. Stored
        // data may already loop, so each claim is visited once.
        const visited = new Set<string>();
        for (
          let at: string | null = args.superseded_by;
          at != null && !visited.has(at);
          at = this.claimRow(args.project, at)?.superseded_by ?? null
        ) {
          if (at === args.id)
            throw managementError(
              'CLAIM_SUPERSEDE_CYCLE',
              `${args.superseded_by} is itself replaced, through its successors, by ${args.id}.`,
              { id: args.id, superseded_by: args.superseded_by },
            );
          visited.add(at);
        }
      }
      const pick = (key: string, fallback: unknown) =>
        args[key] !== undefined ? args[key] : old ? old[key] : (inherited[key] ?? fallback);
      const next = {
        area: pick('area', ''),
        title: pick('title', args.id),
        body: pick('body', ''),
        status: pick('status', 'established'),
        validity:
          args.validity ??
          (replacing
            ? 'superseded'
            : restored && old!.validity === 'superseded'
              ? 'current'
              : (old?.validity ?? 'current')),
        superseded_by: pick('superseded_by', null),
        study_id: pick('study_id', null),
        recipe_run:
          args.recipe_run !== undefined
            ? args.recipe_run
            : old
              ? old.recipe_run
              : (this.recipe(args.project).current?.run ?? null),
        citations: JSON.stringify(args.citations ?? (old ? JSON.parse(old.citations) : [])),
        source: JSON.stringify(args.source !== undefined ? args.source : old ? JSON.parse(old.source) : null),
        panels: JSON.stringify(args.panels ?? (old ? JSON.parse(old.panels) : (inherited.panels ?? []))),
      };
      if (args.panels !== undefined)
        this.checkPanels(args.panels, old ? JSON.parse(old.panels) : (inherited.panels ?? []));
      if (
        old &&
        (Object.keys(next) as (keyof typeof next)[]).every((key) => next[key] === old[key])
      )
        return { status: 'unchanged', claim: this.claim(old) };
      if (args.dryRun) return { status: old ? 'updated' : 'created', dryRun: true };
      return {
        status: old ? 'updated' : 'created',
        claim: this.claimWrite(args.project, args.id, next, old, args.by ?? '', now),
      };
    })();
  }
  /**
   * Replaces a claim with another (claim_supersede): `new_id` is created from the fields given,
   * its area, status and study defaulting to the old claim's, or updated when it exists; the old
   * claim, at `version` when given, then names it in superseded_by and becomes superseded. One
   * transaction.
   */
  claimSupersede(args: Row): Row {
    if (args.dryRun) {
      const { status } = this.rehearse(() => this.claimSupersede({ ...args, dryRun: false }));
      return { status, dryRun: true };
    }
    return this.db.transaction(() => {
      if (args.id === args.new_id)
        throw managementError('CLAIM_SUPERSEDE_SELF', 'A claim cannot supersede itself.', { id: args.id });
      const old = this.claimRow(args.project, args.id);
      if (!old) throw notFound('Claim', args.id);
      // `version` is the replaced claim's, as read.
      if (args.version !== undefined && old.version !== args.version)
        throw managementError(
          'CLAIM_CONFLICT',
          'This claim changed since it was read; reload it before saving.',
          { id: args.id, version: old.version },
          409,
        );
      const exists = !!this.claimRow(args.project, args.new_id);
      if (!exists && (args.title === undefined || args.body === undefined))
        throw Object.assign(
          Error(`Claim ${args.new_id} does not exist yet; give its title and body.`),
          { statusCode: 400 },
        );
      const fields: Row = { project: args.project, id: args.new_id, by: args.by };
      for (const key of ['title', 'body', 'status', 'area', 'citations', 'study_id', 'recipe_run', 'source'])
        if (args[key] !== undefined) fields[key] = args[key];
      const made = this.claimSave(fields, {
          area: old.area,
          status: old.status,
          study_id: old.study_id,
          panels: JSON.parse(old.panels),
        }),
        replaced = this.claimSave({
          project: args.project,
          id: args.id,
          superseded_by: args.new_id,
          validity: 'superseded',
          by: args.by,
        });
      return {
        status: made.status === 'unchanged' && replaced.status === 'unchanged' ? 'unchanged' : 'superseded',
        claim: this.claimGet(args.project, args.new_id).claim,
        superseded: this.claimGet(args.project, args.id).claim,
      };
    })();
  }
  /** Inserts or replaces one panel of a claim by its id, without a version check. */
  claimPanelSave(args: Row) {
    return this.claimPanels(args, (panels) => Ledger.placePanel(panels, args.panel, args.position));
  }
  /** Removes one panel, by its id, from a claim. */
  claimPanelRemove(args: Row) {
    return this.claimPanels(args, (panels) => panels.filter((panel) => panel.id !== args.panel));
  }
  private claimPanels(args: Row, change: (panels: ReportPanel[]) => ReportPanel[]) {
    return this.db.transaction(() => {
      const row = this.claimRow(args.project, args.id);
      if (!row) throw notFound('Claim', args.id);
      const stored: ReportPanel[] = JSON.parse(row.panels),
        panels = change(stored);
      if (JSON.stringify(panels) === row.panels) return { status: 'unchanged', claim: this.claim(row) };
      this.checkPanels(panels, stored);
      if (args.dryRun) return { status: 'updated', dryRun: true };
      return {
        status: 'updated',
        claim: this.claimWrite(
          args.project,
          args.id,
          { ...this.claimFields(row), panels: JSON.stringify(panels) },
          row,
          args.by ?? '',
          Date.now() / 1000,
        ),
      };
    })();
  }
  claimGet(project: string, id: string) {
    const row = this.claimRow(project, id);
    if (!row) throw notFound('Claim', id);
    const versions = (
      this.db
        .prepare(
          'SELECT version,record,by,time FROM claim_versions WHERE project=? AND id=? ORDER BY version DESC',
        )
        .all(project, id) as Row[]
    ).map((item) => ({ ...item, record: JSON.parse(item.record) }));
    return { claim: this.claim(row), versions };
  }
  claimDelete(project: string, id: string) {
    if (!this.claimRow(project, id)) return { status: 'unchanged' };
    this.db
      .prepare('UPDATE claims SET deleted=? WHERE project=? AND id=?')
      .run(Date.now() / 1000, project, id);
    return { status: 'deleted' };
  }
  /**
   * A project's claims by area, then status, newest first (or by `sort`, see byTime), narrowed
   * by validity, area, status, a cited run or the study they came from.
   */
  claims(project: string, filter: Row = {}) {
    const supersedes = this.supersededBy(project),
      compare = byTime(filter);
    const claims = (
      this.db
        .prepare(
          'SELECT * FROM claims WHERE project=? AND deleted IS NULL ORDER BY area,status,created DESC',
        )
        .all(project) as Row[]
    )
      .map((row) => this.claim(row, supersedes))
      .filter(
        (claim) =>
          (!filter.validity || claim.validity === filter.validity) &&
          (filter.area === undefined || claim.area === filter.area) &&
          (!filter.status || claim.status === filter.status) &&
          (!filter.study || claim.study_id === filter.study) &&
          (!filter.run || claim.citations.some((citation) => citation.run === filter.run)),
      );
    return compare ? claims.sort(compare) : claims;
  }

  // The current best recipe: the latest event by `since`, with the whole history.
  recipeSet(args: Row) {
    const since = seconds(args.since),
      current = this.recipe(args.project).current;
    if (current && current.run === args.run && current.reason === args.reason)
      return { status: 'unchanged', ...this.recipe(args.project) };
    if (
      this.db
        .prepare('SELECT 1 FROM recipe_events WHERE project=? AND run=? AND since=? AND reason=?')
        .get(args.project, args.run, since, args.reason)
    )
      return { status: 'unchanged', ...this.recipe(args.project) };
    if (args.dryRun) return { status: 'set', dryRun: true };
    this.db
      .prepare(
        'INSERT INTO recipe_events(project,run,since,reason,source,by,created) VALUES(?,?,?,?,?,?,?)',
      )
      .run(
        args.project,
        args.run,
        since,
        args.reason,
        JSON.stringify(args.source ?? null),
        args.by ?? '',
        Date.now() / 1000,
      );
    return { status: 'set', ...this.recipe(args.project) };
  }
  recipe(project: string) {
    const history = this.db
      .prepare(
        'SELECT id,run,since,reason,source,by,created FROM recipe_events WHERE project=? ORDER BY since DESC,id DESC',
      )
      .all(project) as Row[];
    for (const event of history) event.source = JSON.parse(event.source);
    return { current: history[0] ?? null, history };
  }

  // Planned runs: a whole record per id; it binds to the run that logs `lineage.plan` = id.
  planSave(args: Row) {
    const now = Date.now() / 1000,
      old = this.db
        .prepare('SELECT * FROM planned_runs WHERE project=? AND id=?')
        .get(args.project, args.id) as Row | undefined,
      previous = old ? (JSON.parse(old.record) as Plan) : undefined;
    const field = <K extends keyof Plan>(key: K, fallback: Plan[K]): Plan[K] =>
      (args[key] !== undefined ? args[key] : (previous?.[key] ?? fallback)) as Plan[K];
    const optional = (key: string, value: unknown) => (value === null ? {} : { [key]: value });
    const record = inPlanOrder({
      name: field('name', args.id),
      hypothesis: field('hypothesis', ''),
      change: field('change', ''),
      baseline: field('baseline', null),
      rule: field('rule', ''),
      queue: field('queue', null),
      after: field('after', null),
      status: field('status', 'planned'),
      source: field('source', null),
      // Left out while unset.
      ...optional('estimated_hours', field('estimated_hours', null)),
      ...optional('config_yaml', field('config_yaml', null)),
      ...optional('resume_run', field('resume_run', null)),
      ...optional('resources', field('resources', null)),
      ...optional('study', field('study', null)),
      // Kept by the server, never set by a save.
      ...optional('run', previous?.run ?? null),
      ...optional('binding', previous?.binding ?? null),
      ...optional('claim', previous?.claim ?? null),
      ...optional('allocation', previous?.allocation ?? null),
      ...optional('events', previous?.events?.length ? previous.events : null),
    });
    // A caller may set planned or cancelled; both release any active allocation, and cancelling
    // (or returning an unstarted plan to planned) clears any pending claim.
    const releaseAllocation = () => {
      if ((record as Row).allocation && !(record as Row).allocation.released)
        (record as Row).allocation = { ...(record as Row).allocation, released: now };
    };
    if (args.status === 'planned' && previous?.claim && !previous.run) {
      delete (record as Row).claim;
      releaseAllocation();
      (record as Row).events = [
        ...(previous.events ?? []),
        { at: now, status: 'planned', by: args.by ?? '', note: 'claim released' },
      ];
    } else {
      if (args.status === 'cancelled') {
        delete (record as Row).claim;
        releaseAllocation();
      } else if (args.status === 'planned') releaseAllocation();
      if (args.status !== undefined && args.status !== previous?.status)
        (record as Row).events = [
          ...(previous?.events ?? []),
          { at: now, status: args.status, by: args.by ?? '' },
        ];
    }
    if (old && JSON.stringify(record) === old.record)
      return { status: 'unchanged', plan: this.plan(old) };
    if (args.dryRun) return { status: old ? 'updated' : 'created', dryRun: true };
    this.db
      .prepare(
        'INSERT OR REPLACE INTO planned_runs(project,id,record,created,updated,by) VALUES(?,?,?,?,?,?)',
      )
      .run(args.project, args.id, JSON.stringify(record), old?.created ?? now, now, args.by ?? '');
    return {
      status: old ? 'updated' : 'created',
      plan: this.plan(
        this.db
          .prepare('SELECT * FROM planned_runs WHERE project=? AND id=?')
          .get(args.project, args.id) as Row,
      ),
    };
  }
  private plan(row: Row): Plan {
    return {
      project: row.project,
      id: row.id,
      ...JSON.parse(row.record),
      created: row.created,
      updated: row.updated,
      by: row.by,
    };
  }
  /** Replaces a plan's record as the server keeps it (status, run, claim, queue, events). */
  planWrite(project: string, id: string, record: Row, by = 'randl') {
    this.db
      .prepare('UPDATE planned_runs SET record=?,updated=?,by=? WHERE project=? AND id=?')
      .run(JSON.stringify(record), Date.now() / 1000, by, project, id);
  }
  /** A plan's stored record, without the row fields. */
  planRecord(project: string, id: string) {
    const row = this.db
      .prepare('SELECT record FROM planned_runs WHERE project=? AND id=?')
      .get(project, id) as Row | undefined;
    return row ? (JSON.parse(row.record) as Row) : undefined;
  }
  planDelete(project: string, id: string) {
    const changes = this.db
      .prepare('DELETE FROM planned_runs WHERE project=? AND id=?')
      .run(project, id).changes;
    return { status: changes ? 'deleted' : 'unchanged' };
  }
  plans(project: string) {
    return (
      this.db
        .prepare('SELECT * FROM planned_runs WHERE project=? ORDER BY created')
        .all(project) as Row[]
    ).map((row) => this.plan(row));
  }

  // Run journals: append-only entries, idempotent by key or by content.
  journalAdd(args: Row) {
    // Without a key, the id hashes [run, update, null, text]: entries added before keep their ids.
    const time = seconds(args.time),
      id =
        args.key ??
        createHash('sha256')
          .update(JSON.stringify([args.run, args.update ?? null, null, args.text]))
          .digest('hex')
          .slice(0, 24);
    const old = this.db.prepare('SELECT * FROM run_journal WHERE id=?').get(id) as Row | undefined;
    if (old) {
      if (old.run === args.run && old.text === args.text)
        return { status: 'unchanged', entry: this.entry(old) };
      throw managementError(
        'JOURNAL_KEY_IN_USE',
        `Journal entry ${id} already holds other text; entries are never changed.`,
        { key: id },
        409,
      );
    }
    if (args.dryRun) return { status: 'added', dryRun: true };
    this.db
      .prepare(
        'INSERT INTO run_journal(id,run,time,update_index,text,source,by,created) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(
        id,
        args.run,
        time,
        args.update ?? null,
        args.text,
        JSON.stringify(args.source ?? null),
        args.by ?? '',
        Date.now() / 1000,
      );
    return {
      status: 'added',
      entry: this.entry(this.db.prepare('SELECT * FROM run_journal WHERE id=?').get(id) as Row),
    };
  }
  private entry({ update_index, source, ...row }: Row) {
    return { ...row, update: update_index, source: JSON.parse(source) };
  }
  /** One run's journal, or a project's (runs whose id starts with the project). */
  journal(args: { run?: string; project?: string }) {
    const rows = args.run
      ? this.db.prepare('SELECT * FROM run_journal WHERE run=? ORDER BY time,created').all(args.run)
      : this.db
          .prepare('SELECT * FROM run_journal WHERE substr(run,1,?)=? ORDER BY time,created')
          .all(args.project!.length + 1, args.project + '/');
    return (rows as Row[]).map((row) => this.entry(row));
  }

  // GPU inventory: each host's GPUs by PCI index, with model and memory, allowed or reserved.
  gpus(project: string): InventoryGpu[] {
    return (
      this.db
        .prepare('SELECT * FROM gpu_inventory WHERE project=? ORDER BY host,gpu')
        .all(project) as Row[]
    ).map(({ project: _, allowed, ...row }) => ({ ...row, allowed: !!allowed }) as InventoryGpu);
  }
  /** Adds or updates GPUs of one host; with replace, the host's other GPUs are removed. */
  gpusSave(args: Row) {
    return this.db.transaction(() => {
      const now = Date.now() / 1000,
        old = new Map(
          this.gpus(args.project)
            .filter((gpu) => gpu.host === args.host)
            .map((gpu) => [gpu.gpu, gpu]),
        ),
        changed: number[] = [],
        removed = args.replace
          ? [...old.keys()].filter((gpu) => !args.gpus.includes(gpu))
          : [];
      for (const gpu of args.gpus as number[]) {
        const previous = old.get(gpu),
          next = {
            model: args.model ?? previous?.model ?? '',
            memory_gb: args.memory_gb !== undefined ? args.memory_gb : (previous?.memory_gb ?? null),
            allowed: args.allowed ?? previous?.allowed ?? true,
            note: args.note ?? previous?.note ?? '',
          };
        if (
          previous &&
          previous.model === next.model &&
          previous.memory_gb === next.memory_gb &&
          previous.allowed === next.allowed &&
          previous.note === next.note
        )
          continue;
        changed.push(gpu);
        if (args.dryRun) continue;
        this.db
          .prepare(
            'INSERT OR REPLACE INTO gpu_inventory(project,host,gpu,model,memory_gb,allowed,note,updated,by) VALUES(?,?,?,?,?,?,?,?,?)',
          )
          .run(
            args.project,
            args.host,
            gpu,
            next.model,
            next.memory_gb,
            next.allowed ? 1 : 0,
            next.note,
            now,
            args.by ?? '',
          );
      }
      if (!args.dryRun)
        for (const gpu of removed)
          this.db
            .prepare('DELETE FROM gpu_inventory WHERE project=? AND host=? AND gpu=?')
            .run(args.project, args.host, gpu);
      const status = changed.length || removed.length ? 'updated' : 'unchanged';
      return {
        status,
        ...(args.dryRun ? { dryRun: true } : {}),
        host: args.host,
        changed,
        removed,
        gpus: this.gpus(args.project).filter((gpu) => gpu.host === args.host),
      };
    })();
  }
  gpusDelete(args: Row) {
    const changes = args.gpus?.length
      ? (args.gpus as number[]).reduce(
          (sum, gpu) =>
            sum +
            this.db
              .prepare('DELETE FROM gpu_inventory WHERE project=? AND host=? AND gpu=?')
              .run(args.project, args.host, gpu).changes,
          0,
        )
      : this.db
          .prepare('DELETE FROM gpu_inventory WHERE project=? AND host=?')
          .run(args.project, args.host).changes;
    return { status: changes ? 'deleted' : 'unchanged', removed: changes };
  }

  /** Removes a project's ledger with the project (`project_delete`). */
  deleteProject(project: string) {
    for (const table of [
      'claims',
      'claim_versions',
      'studies',
      'study_versions',
      'recipe_events',
      'planned_runs',
      'gpu_inventory',
      // After the inventory, whose deletions its triggers record.
      'gpu_availability',
    ])
      this.db.prepare(`DELETE FROM ${table} WHERE project=?`).run(project);
    this.db.prepare('DELETE FROM server_settings WHERE key=?').run(areasSetting(project));
    this.db
      .prepare('DELETE FROM run_journal WHERE substr(run,1,?)=?')
      .run(project.length + 1, project + '/');
  }
}
