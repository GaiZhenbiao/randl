import {managementError} from './management-errors.js';
import selectionLimits from './selection-limits.json' with { type: 'json' };
import { checkSelectionLimits } from './selection-limits.js';
import panelLimits from './panel-limits.json' with {type:'json'};
import {KeyedLocks} from './locks.js';
import { invalidOption, optionKeyPattern, optionLimits, pluginIdPattern, slotEdges, slotKeyPattern } from './plugin-options.js';
import { randomUUID } from 'node:crypto';
import type { DB } from './db.js';
import {
  mediaCapMax,
  mediaCapSetting,
  mediaLimit,
  projectLimitSetting,
  projectMediaLimit,
} from './media-cap.js';
import type { Plugins } from './plugins.js';
import type { ConnectorSupervisor } from './connectors.js';
import { bindPattern, destinationPattern, hostNamePattern } from './hosts.js';
import { lineageDefaults, type LineageSettings } from './lineage.js';
import { validateComputedMetrics } from './expressions.js';
import { reportPanelLimit } from './ledger.js';
type Args = Record<string, any>;
const string = { type: 'string', maxLength: 4096 },
  strings = { type: 'array', items: string, maxItems: 1000 },
  selectedRuns = { ...strings, maxItems: selectionLimits.maxSelectedRuns, uniqueItems: true };
/** Run fields that can group runs, matching the browser's group choices. */
const groupField =
  '(?:state|running|group_name|job_type|tags|host|program|git_commit|username|os|python|gpu|(?:config|summary)\\.(?!_).+)';
/** An empty run-list group means no grouping; there is no separate sentinel. */
export const runGroupRule =
  'must be empty (no grouping) or a run field such as config.seed, summary.loss or tags';
export const chartGroupRule = 'must be none, all or a run field such as config.seed';
const runGroup = { ...string, pattern: `^(?:${groupField})?$`, description: runGroupRule };
/** Chart settings also need `none` (override an inherited grouping) and `all`. */
const chartGroup = {
  ...string,
  pattern: `^(?:none|all|${groupField})$`,
  description: chartGroupRule,
};
function schema(properties: Args = {}, required: string[] = []) {
  return { type: 'object', properties, required, additionalProperties: false };
}
/** Top-level config keys and their new values; `_` keys belong to the SDK. */
const configPatch = {
  type: 'object',
  propertyNames: { pattern: '^[^_]', maxLength: 512 },
  maxProperties: 100,
};
/** Ledger record ids: caller-chosen and stable, so a repeated backfill is a no-op. */
const ledgerId = { type: 'string', minLength: 1, maxLength: 200, pattern: '^[^/]+$' };
const author = { type: 'string', maxLength: 200 };
const orNull = (value: Args) => ({ anyOf: [value, { type: 'null' }] });
/** Where a record came from: lines of a document, optionally quoted. */
const source = schema(
  {
    document: { type: 'string', minLength: 1, maxLength: 500 },
    lines: { type: 'array', items: { type: 'integer', minimum: 0 }, minItems: 2, maxItems: 2 },
    quote: { type: 'string', maxLength: 5000 },
    section: { type: 'string', maxLength: 500 },
  },
  ['document'],
);
const dryRun = { type: 'boolean' };
/** A plan's GPU request: how many GPUs on one host, and of what kind. */
const gpuRequest = schema(
  {
    gpus: { type: 'integer', minimum: 1, maximum: 64 },
    min_memory_gb: orNull({ type: 'number', minimum: 0 }),
    model: orNull({ type: 'string', maxLength: 200 }),
    hosts: orNull({ type: 'array', items: { type: 'string', minLength: 1, maxLength: 200 }, maxItems: 64 }),
    same_host: { type: 'boolean', enum: [true] },
  },
  ['gpus'],
);
/** A planned run's fields, as plan_save takes them. */
const planFields = {
  name: { type: 'string', minLength: 1, maxLength: 256 },
  hypothesis: { type: 'string', maxLength: 20000 },
  change: { type: 'string', maxLength: 2000 },
  baseline: orNull({ type: 'string' }),
  rule: { type: 'string', maxLength: 5000 },
  queue: orNull({ type: 'integer' }),
  after: orNull({ type: 'string', maxLength: 512 }),
  config_yaml: orNull({ type: 'string', maxLength: 1000000 }),
  resume_run: orNull({ type: 'string', maxLength: 512 }),
  /** How long it is expected to run, in hours; preferred over the measured pace. */
  estimated_hours: orNull({ type: 'number', exclusiveMinimum: 0, maximum: 100000 }),
  resources: orNull(gpuRequest),
  /** The study it belongs to. */
  study: orNull(ledgerId),
};
/** What plans_list, plan_queue and plan_claim say randl derives from a plan's config_yaml. */
const derivedPlanFields =
  "starts_from ({run, update, checkpoint, relation}: the run it resumes, else the run and update its config's lineage.parent block or first parent key (lineage settings) names, matched the way the lineage graph matches checkpoint paths; run null when the path matches no run; null without config_yaml) and updates (the config's budgetKey less its startKey, else less starts_from.update; for a resume, less the resumed run's progress; null when the config states no budget)";
/** One of a project's areas: trimmed, 1 to 80 characters. */
const areaName = { type: 'string', minLength: 1, maxLength: 80, pattern: '^\\S(?:.*\\S)?$' };
/** A study's or claim's area: '' (unassigned) or one of the project's areas. */
const area = { type: 'string', maxLength: 80 };
/** The runs, plans, studies and claims a study waits on. */
const studyLinks = {
  type: 'array',
  maxItems: 100,
  items: schema(
    {
      kind: { type: 'string', enum: ['run', 'plan', 'study', 'claim'] },
      id: { type: 'string', minLength: 1, maxLength: 512 },
    },
    ['kind', 'id'],
  ),
};
const studyStatus = { type: 'string', enum: ['backlog', 'active', 'parked', 'concluded'] };
const claimStatus = { type: 'string', enum: ['established', 'ruled_out'] };
const claimValidity = { type: 'string', enum: ['current', 'superseded', 'historical'] };
// studies_list and knowledge_list: by last change or creation instead of their own order.
const listSort = { type: 'string', enum: ['updated', 'created'] };
const listOrder = { type: 'string', enum: ['desc', 'asc'] };
const citations = {
  type: 'array',
  maxItems: 500,
  items: schema(
    {
      run: string,
      update: { type: 'number' },
      note: { type: 'string', maxLength: 2000 },
    },
    ['run'],
  ),
};
/** Seconds since the epoch or an ISO date. */
const when = { anyOf: [{ type: 'number' }, { type: 'string', maxLength: 64 }] };
/** A metric key a rename may use; `_` keys belong to the SDK. */
const metricName = { type: 'string', minLength: 1, maxLength: 512, pattern: '^[^_]' };
const lineageKeys = {
  type: 'array',
  items: { type: 'string', minLength: 1, maxLength: 512 },
  maxItems: 50,
};
/** The server setting holding a project's lineage settings. */
export const lineageSetting = (project: string) => 'lineage:' + project;
/** A project's lineage settings, defaults filled in. */
async function lineageSettings(db: DB, project: string): Promise<LineageSettings> {
  return { ...lineageDefaults, ...(await db.call('settingGet', lineageSetting(project))) };
}
export const settingsSchema = schema({
  maxRuns: {
    anyOf: [
      { type: ['integer', 'null'], minimum: 1, maximum: panelLimits.chartRuns },
      { type: 'string', const: 'focused' },
    ],
  },
  legendPosition: string,
  legendTemplate: string,
  tooltipLimit: { type: 'integer', minimum: 1, maximum: 100 },
  tooltipFullNames: { type: 'boolean' },
  tooltipColoredNames: { type: 'boolean' },
  tooltipOnlyHighlighted: { type: 'boolean' },
  xAxis: string,
  xScale: string,
  yScale: string,
  xMin: orNull({ type: 'number' }),
  xMax: orNull({ type: 'number' }),
  yMin: orNull({ type: 'number' }),
  yMax: orNull({ type: 'number' }),
  excludeOutliers: { type: 'boolean' },
  outlierLower: { type: 'number', minimum: 0, maximum: 100 },
  outlierUpper: { type: 'number', minimum: 0, maximum: 100 },
  smoothingMethod: { type: 'string', enum: ['none', 'ema', 'twema', 'gaussian', 'running'] },
  smoothingValue: { type: 'number', minimum: 0 },
  showOriginal: { type: 'boolean' },
  showPoints: { type: 'boolean' },
  legend: { type: 'boolean' },
  lineWidth: { type: 'number', minimum: 0.5, maximum: 8 },
  groupBy: chartGroup,
  aggregation: string,
  spread: string,
  resolution: { type: 'string', enum: Object.keys(panelLimits.resolution.points) },
  // cellLayout panels: every run or group in one chart, a grid of cells, or one cell at a time.
  // itemLayout (media) panels: a grid of items or one at a time.
  layout: { type: 'string', enum: ['single', 'grid', 'coverflow'] },
  itemSize: {
    type: 'integer',
    minimum: panelLimits.itemSize.min,
    maximum: panelLimits.itemSize.max,
  },
  sharedY: { type: 'boolean' },
  // Media panels: runs at one step, or the steps of one run; files shown per step.
  mediaAcross: { type: 'string', enum: ['runs', 'steps'] },
  mediaFiles: { type: 'integer', minimum: 1, maximum: panelLimits.media.files.max },
  // Panel extensions by plugin ID (docs/reference/panel-extensions.md): on (true) even without
  // data, off (false), or shown where its data asks for it (null, or absent).
  extensions: {
    type: 'object',
    maxProperties: optionLimits.plugins,
    propertyNames: { pattern: pluginIdPattern.source },
    additionalProperties: { type: ['boolean', 'null'] },
  },
  // The edge each extension slot takes, by `<extension id>/<slot name>`, overriding the
  // edge its manifest proposes.
  extensionPlacement: {
    type: 'object',
    maxProperties: optionLimits.plugins * 4,
    propertyNames: { pattern: slotKeyPattern.source },
    additionalProperties: { type: 'string', enum: [...slotEdges] },
  },
  // Plugin option values by plugin ID; each installed plugin's descriptors check them in Tools.
  options: {
    type: 'object',
    maxProperties: optionLimits.plugins,
    propertyNames: { pattern: pluginIdPattern.source },
    additionalProperties: {
      type: 'object',
      maxProperties: optionLimits.options,
      propertyNames: { pattern: optionKeyPattern.source },
      additionalProperties: {
        anyOf: [
          { type: 'boolean' },
          { type: 'number' },
          { type: 'string', maxLength: optionLimits.text },
        ],
      },
    },
  },
});
// Computed metrics: named expressions over metrics of the same history record (docs/reference/panel-api.md).
const expressionsSchema = {
  type: 'array',
  maxItems: panelLimits.maxMetrics,
  items: schema(
    { name: { ...string, maxLength: 200 }, expression: { ...string, maxLength: 1000 } },
    ['name', 'expression'],
  ),
};
export const panelSchema = schema(
  {
    id: string,
    section: string,
    plugin: string,
    metric: string,
    metrics: { type: 'array', items: string, maxItems: panelLimits.maxMetrics },
    title: string,
    settings: settingsSchema,
    expressions: expressionsSchema,
  },
  ['id', 'plugin', 'metric'],
);
/**
 * A chart in a study's or claim's report: a workspace panel without its section, with the runs
 * it shows (none means the report's default runs), its width and a caption.
 */
const { section: _section, ...reportPanelProperties } = panelSchema.properties;
export const reportPanelSchema = schema(
  {
    ...reportPanelProperties,
    id: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$' },
    runs: {
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: 4096 },
      maxItems: 100,
      uniqueItems: true,
    },
    width: { type: 'string', enum: ['half', 'full'] },
    caption: { type: 'string', maxLength: 1000 },
  },
  ['id', 'plugin'],
);
const reportPanels = { type: 'array', items: reportPanelSchema, maxItems: reportPanelLimit };
/** A report panel's place among the others, 0-based. */
const panelPosition = { type: 'integer', minimum: 0, maximum: reportPanelLimit };
export const viewBodySchema = schema(
  {
    sections: {
      type: 'array',
      items: schema({ id: string, name: string, collapsed: { type: 'boolean' } }, ['id', 'name']),
      maxItems: 500,
    },
    sectionLayouts: {
      type: 'object',
      additionalProperties: schema({
        width: { type: 'number', minimum: 240, maximum: 3000 },
        height: { type: 'number', minimum: 220, maximum: 800 },
        rows: { type: 'integer', minimum: 1, maximum: 20 },
      }),
      maxProperties: 500,
    },
    generation: { type: 'string', enum: ['automatic', 'manual'] },
    hiddenMetrics: { type: 'array', items: string, maxItems: 5000 },
    hidePattern: string,
    panels: { type: 'array', items: panelSchema, maxItems: 500 },
    pinned: {...strings,maxItems:20,uniqueItems:true},
    // Config paths every run's Config tab shows first.
    configPins: { type: 'array', items: string, maxItems: 200, uniqueItems: true },
    visible: selectedRuns,
    // Runs created after this time (run creation seconds) are shown in addition to `visible`.
    visibleThrough: { type: 'number', minimum: 0 },
    solo: selectedRuns,
    run: string,
    runQuery: schema({
      sort: string,
      group: runGroup,
      columns: { type: 'array', items: string, maxItems: panelLimits.maxColumns },
    }),
    runColors: {
      type: 'object',
      additionalProperties: { type: 'string', pattern: '^#[a-fA-F0-9]{6}$' },
      maxProperties: 10000,
    },
    plotSettings: settingsSchema,
    sectionSettings: { type: 'object', additionalProperties: settingsSchema, maxProperties: 500 },
    filters: {
      type: 'array',
      items: schema({ field: string, operator: string, value: string }, [
        'field',
        'operator',
        'value',
      ]),
      maxItems: 20,
    },
    filterMode: string,
  },
  ['panels', 'visible', 'solo'],
);
export const toolCatalog = [
  {
    name: 'runs_update',
    description:
      'Move runs to trash, restore them, request a stop, or add/remove tags. Actions: delete, restore, stop, add-tags, remove-tags.',
    parameters: schema({ ids: strings, action: string, tags: strings }, ['ids', 'action']),
  },

  {
    name: 'workspace_snapshot',
    description: 'List projects, saved views and installed panel plugins.',
    parameters: schema(),
  },
  {
    name: 'runs_list',
    description:
      "List all lightweight run metadata. Optional project id filters entity/project. state is running, finished, failed, crashed or killed (stopped on purpose; state_reason says why).",
    parameters: schema({ project: string }),
  },
  {
    name: 'settings_get',
    description:
      'Read the server settings. mediaLimit says whether runs are limited in logged media files (enabled) and to how many megabytes each; projects use it unless they set their own (project_media_limit_get).',
    parameters: schema(),
  },
  {
    name: 'settings_update',
    description:
      'Change server settings. Not available to the Assistant. mediaLimit turns the per-run media limit on or off (enabled) and sets its size (megabytes, kept when omitted). While it is on, every run over the limit, finished runs included, permanently loses media entries, thinned evenly over its steps, keeping the first and the newest of every key.',
    agent: false,
    parameters: schema(
      {
        mediaLimit: schema(
          {
            enabled: { type: 'boolean' },
            megabytes: { type: 'integer', minimum: 1, maximum: mediaCapMax },
          },
          ['enabled'],
        ),
      },
      ['mediaLimit'],
    ),
  },
  {
    name: 'project_media_limit_get',
    description:
      "Read a project's media limit settings: inherit (use the server's limit), its own enabled and megabytes, the thinning axis its runs' media are spaced on (_step, _runtime, _relative_wall, _timestamp or a metric), and the limit in effect.",
    parameters: schema({ id: string }, ['id']),
  },
  {
    name: 'project_media_limit_update',
    description:
      "Change the supplied fields of a project's media limit settings. Not available to the Assistant. inherit: true uses the server's limit; false uses the project's own enabled and megabytes. axis is the metric the media of the project's runs are spaced on when thinned. Runs over the limit in effect permanently lose media entries.",
    agent: false,
    parameters: schema(
      {
        id: string,
        inherit: { type: 'boolean' },
        enabled: { type: 'boolean' },
        megabytes: { type: 'integer', minimum: 1, maximum: mediaCapMax },
        axis: { type: 'string', minLength: 1, maxLength: 512 },
      },
      ['id'],
    ),
  },
  {
    name: 'media_limit_apply',
    description:
      'Apply the media limit to every run and wait for the result; the server also does this on its own at startup and when the limit changes. dryRun: true only reports the runs, entries, files and bytes that would be removed; dryRun: false permanently deletes media of runs over the limit.',
    agent: false,
    parameters: schema({ dryRun: { type: 'boolean' } }, ['dryRun']),
  },
  {
    name: 'project_lineage',
    description:
      "Read a project's run lineage graph: one node per run (state, verdict from verdict:* tags, hypothesis, latest and best value of the lineage metric, study: lineage.study as logged, else the study of the plan it carries out) and one edge per run that started from another run's checkpoint (relation, parent update, explicit when the run logged a lineage config block, the first changed config keys and their count). Runs whose named parent matched no run carry unresolved.",
    parameters: schema({ id: string }, ['id']),
  },
  {
    name: 'project_lineage_settings_get',
    description:
      "Read a project's lineage settings: the metric shown on each node, its display scale and goal (max or min), the config keys holding a run's parent checkpoint path (parentKeys) and its own folder or name (identityKeys), the config keys left out of diffs (ignoreKeys, * matches any characters), and for the Plans page the summary key of a run's progress (progressKey, such as update) with the config keys of the progress it stops at (budgetKey) and starts from (startKey).",
    parameters: schema({ id: string }, ['id']),
  },
  {
    name: 'project_lineage_settings_update',
    description:
      "Change the supplied fields of a project's lineage settings (see project_lineage_settings_get). scale null shows the metric's value unscaled.",
    parameters: schema(
      {
        id: string,
        metric: { type: 'string', maxLength: 512 },
        scale: { anyOf: [{ type: 'number', exclusiveMinimum: 0 }, { type: 'null' }] },
        goal: { type: 'string', enum: ['max', 'min'] },
        parentKeys: lineageKeys,
        identityKeys: lineageKeys,
        ignoreKeys: lineageKeys,
        window: { type: 'integer', minimum: 1, maximum: 100 },
        progressKey: { type: 'string', maxLength: 512 },
        budgetKey: { type: 'string', maxLength: 512 },
        startKey: { type: 'string', maxLength: 512 },
      },
      ['id'],
    ),
  },
  {
    name: 'run_state_set',
    description:
      "Mark a run that has ended as stopped on purpose (state stopped: ended deliberately before its plan, as opposed to finished at its budget, failed or crashed), or set it back to finished, failed or crashed. reason says why it was stopped and shows on the run page and in Lineage. A running run is refused (code RUN_STATE_RUNNING): mark it once it ends. A stopped run stays stopped when its SDK or a re-sync later reports it finished. by names the caller in the audit log; the same request again changes nothing; dryRun reports what would change. Run lists report a stopped run's state as killed.",
    parameters: schema(
      {
        id: string,
        state: { type: 'string', enum: ['stopped', 'finished', 'failed', 'crashed'] },
        reason: { type: 'string', maxLength: 2000 },
        by: author,
        dryRun,
      },
      ['id', 'state'],
    ),
  },
  {
    name: 'run_metadata_update',
    description:
      "Change a stored run's config keys, tags or notes without touching its state, history, summary, files or runtime; for backfilling metadata such as a lineage block or verdict:* tags. config replaces top-level config keys with JSON values (null removes a key); configMerge deep-merges objects into top-level keys (a null leaf removes that nested key); summary sets top-level summary keys (null removes one), for example a final audit value; tags replaces the tag list, addTags and removeTags edit it; notes replaces the notes. by names the caller (a script or person) in the audit log. Keys starting with _ are reserved. Repeating a request changes nothing. A running run's SDK sends its whole config again on its next config update, which replaces keys set here.",
    parameters: schema(
      {
        id: string,
        config: configPatch,
        configMerge: configPatch,
        summary: configPatch,
        tags: { ...strings, maxItems: 100 },
        addTags: { ...strings, maxItems: 100 },
        removeTags: { ...strings, maxItems: 100 },
        notes: { type: 'string', maxLength: 100000 },
        by: { type: 'string', maxLength: 200 },
      },
      ['id'],
    ),
  },
  {
    name: 'run_metrics_rename',
    description:
      "Rename metric keys of a stored run, for example old names to current ones so runs compare: its history records, chart points, logged media, metric index, summary and define_metric settings. Not available to the Assistant. renames is a list of {from, to}. A key already renamed (from gone, to present) is left alone; a target that already exists is refused unless merge is true, and a merge is refused when a step or history record holds both keys. Each rename reports its status (renamed, merged, unchanged, missing, or refused with exists, both or same) and how many history records and points hold the old key; dryRun: true only reports, and one refused rename refuses the whole request. Each applied rename returns an undo id for run_metrics_rename_undo. by names the caller in the audit log.",
    agent: false,
    parameters: schema(
      {
        id: string,
        renames: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          items: schema({ from: metricName, to: metricName }, ['from', 'to']),
        },
        merge: { type: 'boolean' },
        dryRun: { type: 'boolean' },
        by: { type: 'string', maxLength: 200 },
      },
      ['id', 'renames'],
    ),
  },
  {
    name: 'run_metrics_rename_undo',
    description:
      'Reverse one metric rename by the undo id run_metrics_rename returned. Not available to the Assistant. Repeating it changes nothing.',
    agent: false,
    parameters: schema(
      { undo: { type: 'integer', minimum: 1 }, by: { type: 'string', maxLength: 200 } },
      ['undo'],
    ),
  },
  {
    name: 'run_history_write',
    description:
      "Write numeric values into a stored run's history, such as audit results computed after training (the SDK cannot log at earlier steps). Not available to the Assistant. Each row is {step, values} (the record with that _step, or a new record) or {match, values}, where match names logged fields such as {\"update\": 473000}. A matching record is merged into; several matches are refused (listing their steps) unless pick is first or last, which takes the matching record with the smallest or largest _step, as when a resumed run logged an update twice; with none, a record holding the match fields is added at the row's step if given, else at the step the neighbouring records imply (refused when that is not a whole, unused step). While the run is running no record is added, since its SDK streams the next history lines; merging into its records works. values maps metric names to numbers and merges into the record; a different stored value is refused unless replace is true, and identical values change nothing (a value a record holds without its chart point, as an interrupted write leaves it, is merged again and reported as repaired). A value written at a metric's latest step also becomes its summary value; values at earlier steps leave the summary as it is. Every row gets a status (merged, added, unchanged, or refused with no-match, ambiguous, step-taken, running or conflict; added rows report the step and whether it was inferred). dryRun: true writes nothing; otherwise one refused row refuses the whole request. by names the caller in the audit log.",
    agent: false,
    parameters: schema(
      {
        id: string,
        rows: {
          type: 'array',
          minItems: 1,
          maxItems: 100000,
          items: {
            ...schema(
              {
              step: { type: 'number' },
              pick: { type: 'string', enum: ['first', 'last'] },
              match: {
                type: 'object',
                minProperties: 1,
                maxProperties: 20,
                propertyNames: { maxLength: 512 },
                additionalProperties: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] },
              },
              values: {
                type: 'object',
                propertyNames: { pattern: '^[^_]', maxLength: 512 },
                additionalProperties: { type: 'number' },
                minProperties: 1,
                maxProperties: 1000,
              },
              },
              ['values'],
            ),
            anyOf: [{ required: ['step'] }, { required: ['match'] }],
          },
        },
        replace: { type: 'boolean' },
        dryRun: { type: 'boolean' },
        by: { type: 'string', maxLength: 200 },
      },
      ['id', 'rows'],
    ),
  },
  // The experiment ledger (ledger.ts, docs/guides/ledger.md). Records have caller-chosen
  // ids; saving identical content reports unchanged. The Assistant does not see the ledger.
  {
    name: 'project_areas_get',
    description:
      "Read a project's areas: the ordered list of names its studies and claims are filed under.",
    agent: false,
    parameters: schema({ id: string }, ['id']),
  },
  {
    name: 'project_areas_update',
    description:
      "Change a project's areas. areas replaces the list (ordered, unique, trimmed, 1 to 80 characters each, at most 50); an area a study or claim still uses cannot be removed (AREA_IN_USE, with how many of each use it). rename {from, to} renames an area everywhere in one step: the list, and every study and claim filed under it, each saved as a new version; renaming onto an existing area merges the two. With both, the rename comes first. Returns {status, areas, renamed: {from, to, studies, claims}}.",
    agent: false,
    parameters: schema(
      {
        id: string,
        areas: { type: 'array', items: areaName, maxItems: 50, uniqueItems: true },
        rename: schema({ from: areaName, to: areaName }, ['from', 'to']),
        dryRun,
        by: author,
      },
      ['id'],
    ),
  },
  {
    name: 'studies_list',
    description:
      "List a project's studies: active, backlog, parked, then concluded; backlog by priority (high, medium, low); then the latest changed. Each is the study (title, area, status, outcome, decision, priority, hypothesis, notes, baseline, metrics, waits_on, runs, draft, source, summary, panels, metric_options, version) with activity {running, queued, arms, finished} (arms: its runs with role arm, so neither the baseline nor evidence; running and finished split them by state; queued: its plans without a run yet), ready (everything it waits on is met), needs_verdict (active, at least one arm, none running or queued), baseline_name and metrics_effective (metrics, else the lineage settings' metric). A run belongs to a study when it logs lineage.study equal to its id, is bound to a plan whose study it is (the plan it logs as lineage.plan, or any plan whose run it is, so a resumed run stays in the study of the plan it first carried out), is attached to it, or is its baseline. status and area narrow the list; run keeps the studies that run belongs to. sort (updated or created) lists them by their last change or creation instead, newest first unless order is asc. Returns {studies, primary_metric}.",
    agent: false,
    parameters: schema(
      { project: string, status: studyStatus, area, run: string, sort: listSort, order: listOrder },
      ['project'],
    ),
  },
  {
    name: 'study_get',
    description:
      "Read one study (as studies_list gives it) with its versions ({version, by, time}, newest first); its arms: the baseline first (role baseline), then by creation the runs that log the study or are bound to one of its plans (role arm) and the runs attached to it (role evidence for an evaluation, diagnostic or calibration attached only by hand, else arm), each {id, display_name, state, job_type, role, via (lineage, plan, attached), plan (the study's plan bound to the run, else the plan it logs), verdict, verdict_reason (lineage.verdict.reason), change (its plan's change, else lineage.change), result (lineage.result), parent ({id, display_name, update}: lineage.parent.run_id resolved to a run, id null when none matches), progress, budget, values, deltas, changes, parent_changes, note}, where values maps each of its metrics to the mean of the run's last values over the lineage window (as Lineage cards show); deltas maps each to {value, at, baseline} matched by progress: the arm's last window points whose progress (progressKey, from the same history record) lies within the baseline's logged progress range, against the baseline interpolated linearly at each of those progress values, value being the difference of the means, baseline the baseline's mean and at the largest progress used, where a run whose progress went back at some step (a resume from an earlier checkpoint, or a restart at 0) counts its records from that step on in place of its earlier ones at progress at least the new value; when either run does not log the progress key with the metric, the difference of the recent means with at null; null for the baseline, without data, or when no arm point lies within the baseline's range; changes {count, items [{key, from, to}] (at most 200)} the config keys that differ from the baseline, leaving out the lineage settings' ignored, parent and identity keys, and parent_changes the same against its parent when that is another arm of the study, else null; plans (its plans without a run yet, with their queue position); waits_on [{kind, id, label, state, met}] (a run is met once it exists and is not running, a plan once done, stopped or cancelled, a study once concluded, a claim once it exists; a missing one has state missing); claims made from it [{id, title, status, validity}]; and metrics.",
    agent: false,
    parameters: schema({ project: string, id: ledgerId }, ['project', 'id']),
  },
  {
    name: 'study_save',
    description:
      "Create or update a study by its id: title, area ('' or one of the project's areas), status (backlog, active, parked, concluded), outcome (adopted, ruled_out, inconclusive; required when concluded, cleared when the status is anything else), decision (Markdown, the decision summary), priority (high, medium, low), hypothesis, notes (living Markdown), baseline (a full run id), metrics (up to 4 metric keys; none means the lineage settings' metric), waits_on (runs, plans, studies and claims), runs (attached runs: [{run, note}], full run ids; a run listed twice is kept once, as first listed), draft (plan fields kept for its next plan), source, summary (Markdown, the current takeaway in 1 to 3 sentences), panels (the report's charts, replacing the whole list; see study_panel_save) and metric_options (by metric key, at most 20: {goal (max or min, which way is better), scale (a multiplier such as an episode count, shown as k/scale; null for none), format (number or percent, a value in [0, 1] shown as a percentage)}). Omitted fields keep their value; saving the same content reports unchanged. Every change is kept as a version; version, when given, must be the current one (STUDY_CONFLICT otherwise). Runs log lineage.study equal to its id to join it.",
    agent: false,
    parameters: schema(
      {
        project: string,
        id: ledgerId,
        title: { type: 'string', minLength: 1, maxLength: 500 },
        area,
        status: studyStatus,
        outcome: orNull({ type: 'string', enum: ['adopted', 'ruled_out', 'inconclusive'] }),
        decision: { type: 'string', maxLength: 20000 },
        priority: { type: 'string', enum: ['high', 'medium', 'low'] },
        hypothesis: { type: 'string', maxLength: 20000 },
        notes: { type: 'string', maxLength: 200000 },
        baseline: orNull({ type: 'string', minLength: 1, maxLength: 4096 }),
        metrics: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 512 }, maxItems: 4 },
        waits_on: studyLinks,
        runs: {
          type: 'array',
          maxItems: 500,
          items: schema(
            { run: { type: 'string', minLength: 1, maxLength: 4096 }, note: { type: 'string', maxLength: 2000 } },
            ['run'],
          ),
        },
        draft: orNull({ type: 'object' }),
        summary: { type: 'string', maxLength: 4000 },
        panels: reportPanels,
        metric_options: {
          type: 'object',
          maxProperties: 20,
          propertyNames: { minLength: 1, maxLength: 512 },
          additionalProperties: schema({
            goal: { type: 'string', enum: ['max', 'min'] },
            scale: orNull({ type: 'number', exclusiveMinimum: 0 }),
            format: { type: 'string', enum: ['number', 'percent'] },
          }),
        },
        version: { type: 'integer', minimum: 0 },
        source,
        dryRun,
        by: author,
      },
      ['project', 'id'],
    ),
  },
  {
    name: 'study_panel_save',
    description:
      "Insert or replace one chart of a study's report by panel.id, with no version check; the change is kept as a new study version. A panel is a workspace panel without its section ({id, plugin, metric, metrics, title, settings, expressions}, checked as panel_add checks them) plus runs (full run ids, at most 100; none means the study's visible arms and its baseline), width (half, the default, or full) and caption (inline Markdown). id is 1 to 64 letters, digits, _, . or -, unique in the study, which holds at most 50 panels. A replaced panel keeps its place and a new one goes last, unless position (0-based) is given. A run that no panel of the study showed before must exist (RUN_NOT_FOUND). Saving the same panel reports unchanged.",
    agent: false,
    parameters: schema(
      { project: string, id: ledgerId, panel: reportPanelSchema, position: panelPosition, dryRun, by: author },
      ['project', 'id', 'panel'],
    ),
  },
  {
    name: 'study_panel_remove',
    description:
      "Remove one chart, by its panel id, from a study's report, kept as a new study version. A panel that is not there reports unchanged.",
    agent: false,
    parameters: schema(
      { project: string, id: ledgerId, panel: { type: 'string', minLength: 1, maxLength: 64 }, dryRun, by: author },
      ['project', 'id', 'panel'],
    ),
  },
  {
    name: 'study_attach',
    description:
      'Attach runs (full run ids) to a study, such as diagnostics or runs that did not log lineage.study, with an optional note; remove: true detaches them instead. No version check; attaching an attached run again changes nothing unless note differs. An unknown run is refused (RUN_NOT_FOUND).',
    agent: false,
    parameters: schema(
      {
        project: string,
        id: ledgerId,
        runs: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 4096 }, minItems: 1, maxItems: 500 },
        note: { type: 'string', maxLength: 2000 },
        remove: { type: 'boolean' },
        dryRun,
        by: author,
      },
      ['project', 'id', 'runs'],
    ),
  },
  {
    name: 'study_delete',
    description:
      'Delete a study; its versions are kept, and plans and claims naming it keep the id.',
    agent: false,
    parameters: schema({ project: string, id: ledgerId, by: author }, ['project', 'id']),
  },
  {
    name: 'knowledge_list',
    description:
      "List a project's claims by area, then status, newest first. Each is {id, area, title, body, status (established or ruled_out), validity (current, superseded or historical), superseded_by, supersedes (the claims it replaced), study_id, recipe_run (the recipe when it was made), citations, source, panels (charts shown with it), legacy_topic (its topic when it was a finding), created_by, version, created, updated, by}. validity, area, status, study and run (claims citing that run) narrow the list; without validity every validity is listed. sort (updated or created) lists them by their last change or creation instead, newest first unless order is asc.",
    agent: false,
    parameters: schema(
      {
        project: string,
        validity: claimValidity,
        area,
        status: claimStatus,
        run: string,
        study: ledgerId,
        sort: listSort,
        order: listOrder,
      },
      ['project'],
    ),
  },
  {
    name: 'claim_get',
    description: 'Read one claim with all of its earlier versions. Returns {claim, versions}.',
    agent: false,
    parameters: schema({ project: string, id: ledgerId }, ['project', 'id']),
  },
  {
    name: 'claim_save',
    description:
      "Create or update a claim by its id: area ('' or one of the project's areas), title, body (Markdown), status (established or ruled_out), validity (current, superseded, historical), superseded_by (another existing claim whose own chain of superseded_by does not lead back to this one, CLAIM_SUPERSEDE_CYCLE otherwise; setting it makes this one superseded unless validity is given, and clearing it to null makes a superseded claim current again unless validity is given), study_id (an existing study), recipe_run (by default a new claim records the project's current recipe run) and citations (runs, optionally at an update, with a note) and panels (charts shown with the claim, replacing the whole list; see claim_panel_save). Omitted fields keep their value. Every change is kept as a version; version, when given, must be the current one (CLAIM_CONFLICT otherwise). by names the author; the first author stays in created_by.",
    agent: false,
    parameters: schema(
      {
        project: string,
        id: ledgerId,
        area,
        title: { type: 'string', maxLength: 500 },
        body: { type: 'string', maxLength: 200000 },
        status: claimStatus,
        validity: claimValidity,
        superseded_by: orNull(ledgerId),
        study_id: orNull(ledgerId),
        recipe_run: orNull({ type: 'string', maxLength: 4096 }),
        citations,
        panels: reportPanels,
        version: { type: 'integer', minimum: 0 },
        source,
        dryRun,
        by: author,
      },
      ['project', 'id'],
    ),
  },
  {
    name: 'claim_panel_save',
    description:
      "Insert or replace one chart of a claim by panel.id, as study_panel_save does for a study: no version check, the change kept as a new claim version, a replaced panel keeping its place and a new one going last unless position (0-based) is given. A panel without runs shows the claim's cited runs.",
    agent: false,
    parameters: schema(
      { project: string, id: ledgerId, panel: reportPanelSchema, position: panelPosition, dryRun, by: author },
      ['project', 'id', 'panel'],
    ),
  },
  {
    name: 'claim_panel_remove',
    description:
      'Remove one chart, by its panel id, from a claim, kept as a new claim version. A panel that is not there reports unchanged.',
    agent: false,
    parameters: schema(
      { project: string, id: ledgerId, panel: { type: 'string', minLength: 1, maxLength: 64 }, dryRun, by: author },
      ['project', 'id', 'panel'],
    ),
  },
  {
    name: 'claim_supersede',
    description:
      "Replace a claim with another in one step: new_id is created from the fields given (title and body required; area, status, study_id and panels default to the old claim's; recipe_run to the project's current recipe run), or updated with them when it exists; the old claim then names it in superseded_by and becomes superseded. version, when given, must be the old claim's current version (CLAIM_CONFLICT otherwise). A replacement whose chain of superseded_by leads back to the old claim is refused (CLAIM_SUPERSEDE_CYCLE). Both changes are kept as versions. Repeating it changes nothing. Returns {status, claim (the new one), superseded (the old one)}.",
    agent: false,
    parameters: schema(
      {
        project: string,
        id: ledgerId,
        new_id: ledgerId,
        title: { type: 'string', maxLength: 500 },
        body: { type: 'string', maxLength: 200000 },
        status: claimStatus,
        area,
        citations,
        study_id: orNull(ledgerId),
        recipe_run: orNull({ type: 'string', maxLength: 4096 }),
        version: { type: 'integer', minimum: 0 },
        source,
        dryRun,
        by: author,
      },
      ['project', 'id', 'new_id'],
    ),
  },
  {
    name: 'claim_delete',
    description: 'Delete a claim; its versions are kept.',
    agent: false,
    parameters: schema({ project: string, id: ledgerId, by: author }, ['project', 'id']),
  },
  {
    name: 'recipe_get',
    description: "Read a project's current best recipe (a run, since when, why) and its history.",
    agent: false,
    parameters: schema({ project: string }, ['project']),
  },
  {
    name: 'recipe_set',
    description:
      "Promote a run to the project's current best recipe, with the reason and since (seconds or an ISO date; now by default). The history keeps every promotion; repeating the current one changes nothing.",
    agent: false,
    parameters: schema(
      {
        project: string,
        run: string,
        reason: { type: 'string', minLength: 1, maxLength: 5000 },
        since: when,
        source,
        dryRun,
        by: author,
      },
      ['project', 'run', 'reason'],
    ),
  },
  {
    name: 'plans_list',
    description:
      "List a project's planned runs (name, hypothesis, change, baseline, decision rule, config_yaml, resume_run, GPU request, queue position or after, estimated_hours, status, claim and allocation, and the run that carried it out, if any), each with what randl derives from it: " +
      derivedPlanFields +
      '; and its running runs with the host and slot their lineage.compute names.',
    agent: false,
    parameters: schema({ project: string }, ['project']),
  },
  {
    name: 'project_occupancy',
    description:
      "GPU occupancy over time for the Plans page: each host's GPU rows (indices 0 to the highest a run or plan named, then rows for runs whose GPU indices were not logged) and bars for finished segments of runs' lineage.compute, running runs up to now and on to their estimated end (progress, budget and rate from the lineage settings' progressKey, budgetKey and startKey), and open plans where the allocator would put them, at their estimated start and end (estimated_hours, else their derived updates at the measured pace on that host; basis says which). unplaced lists running runs that log no compute block.",
    agent: false,
    parameters: schema({ project: string }, ['project']),
  },
  {
    name: 'plan_save',
    description:
      'Create or update a planned run by its id. It turns into its run once a run logs lineage.plan equal to this id (or has this name, unless the plan has a resume_run: those bind only through lineage.plan). Callers set status planned or cancelled (planned also releases a claim waiting for its run); the server sets started, done and stopped from the claim and the run. config_yaml is the exact config file text, returned verbatim by plan_claim; randl derives the starting point and updates from it (see plans_list and plan_derive), so they are not saved. resume_run names a run the plan continues in its own directory. resources is the GPU request the allocator fills (default one GPU). queue is its position; after names what it waits for: plan:<id> lets it start once that plan starts (is claimed), on any host; a run id, once that run ends. estimated_hours is how long it is expected to run, in hours, which the GPU timeline uses before the derived updates at the measured pace; leave it unset to use the pace. study names the study it belongs to (an existing study; null removes it); its run belongs to that study too. A plan with resume_run saved without a study (absent or null) takes the study of the run it resumes (the one that run logs, else the study of a plan bound to it) when it is created or its resume_run changes; saving null later leaves it without one. Changing study leaves the claim, allocation, status and run of a claimed or started plan as they are. Omitted fields keep their value; status cancelled keeps it for the record.',
    agent: false,
    parameters: schema(
      {
        project: string,
        id: ledgerId,
        ...planFields,
        status: { type: 'string', enum: ['planned', 'cancelled'] },
        source,
        dryRun,
        by: author,
      },
      ['project', 'id'],
    ),
  },
  {
    name: 'plan_derive',
    description:
      "What randl derives for a plan as written, before or after saving it: starts_from and updates (as plans_list gives them), changes (the config keys config_yaml changes against the baseline run, else against the run it starts from, leaving out the lineage settings' ignored, parent, identity, budget and start keys: {against: {run, name, as: 'baseline' or 'starts_from', config: 'plan' or 'logged'} or null, count, keys: [{key, from, to}] up to 200}; against the config file of the plan that run carried out when it kept one, else against the run's logged config, comparing only keys both state), change (a first draft of the change summary from those keys), config_plan (the plan id the config's lineage block names, which its run will log as lineage.plan; null when it names none) and estimate ({hours, host, seconds_per_update}: its updates at the measured pace on the host the allocator would give it last in the queue; null when the pace or updates are unknown). id reads a saved plan's fields; the fields given here replace them.",
    agent: false,
    parameters: schema(
      {
        project: string,
        id: ledgerId,
        name: planFields.name,
        config_yaml: planFields.config_yaml,
        resume_run: planFields.resume_run,
        baseline: planFields.baseline,
        resources: planFields.resources,
      },
      ['project'],
    ),
  },
  {
    name: 'plan_queue',
    description:
      "The project's waiting plans in the order host agents take them, one queue for every host: queue position, then the after chain, then creation. Each plan carries its position, resources (its GPU request) and what randl derives from its config_yaml (starts_from, updates; see plans_list). Returns {project, plans}.",
    agent: false,
    parameters: schema({ project: string }, ['project']),
  },
  {
    name: 'plan_claim',
    description:
      "A host agent's request for work: given the host and the GPU ids (PCI order) it sees free, randl picks the first waiting plan in queue order whose GPU request fits those GPUs (count, minimum memory, model, hosts from gpus_save's inventory; reserved GPUs never), allocates specific GPUs and marks the plan started. A later plan may take GPUs the head cannot use yet, unless the head has waited over six hours and this host could run it (status 'held'). Returns {status: 'claimed', plan: {id, name, config_yaml, resume_run, estimated_hours, study, starts_from, updates, resources, host, gpu_ids}, gpu_ids, host, allocation: {host, gpus, at, by}, claim}, {status: 'empty', plan: null, waiting, free_gpus} or {status: 'held', plan: null, head, free_gpus}. Launch with those GPUs and log lineage.plan = plan.id (and lineage.study = plan.study when set); the GPUs are released when the run ends, when the claim lapses after 30 minutes without the run logging, or when plan_save sets the plan back to planned. The same agent asking again while its claim waits for its run, with those GPUs still free, gets the same claim (repeat: true).",
    agent: false,
    parameters: schema(
      {
        project: string,
        host: { type: 'string', minLength: 1, maxLength: 200 },
        free_gpus: {
          type: 'array',
          items: { type: 'integer', minimum: 0, maximum: 1023 },
          maxItems: 64,
          uniqueItems: true,
        },
        by: author,
        dryRun,
      },
      ['project', 'host', 'free_gpus', 'by'],
    ),
  },
  {
    name: 'plan_move',
    description:
      'Move a waiting plan in the queue: before or after another waiting plan, else to its end; the queue is renumbered 1, 2, …',
    agent: false,
    parameters: schema(
      { project: string, id: ledgerId, before: ledgerId, after: ledgerId, by: author, dryRun },
      ['project', 'id'],
    ),
  },
  {
    name: 'gpus_list',
    description:
      "The project's GPU inventory by host: each GPU's id (PCI order), model, memory_gb, allowed (false: kept out of allocation) and note, with its holder now (the plan claimed for it, and its run once running).",
    agent: false,
    parameters: schema({ project: string }, ['project']),
  },
  {
    name: 'gpus_save',
    description:
      "Add or update GPUs of one host in the project's inventory: gpus lists their ids (PCI order) and the rest applies to each. allowed false keeps them out of allocation (listed, but never given to a plan). With replace, the host's other GPUs are removed. Omitted fields keep their value.",
    agent: false,
    parameters: schema(
      {
        project: string,
        host: { type: 'string', minLength: 1, maxLength: 200 },
        gpus: {
          type: 'array',
          items: { type: 'integer', minimum: 0, maximum: 1023 },
          minItems: 1,
          maxItems: 64,
          uniqueItems: true,
        },
        model: { type: 'string', maxLength: 200 },
        memory_gb: orNull({ type: 'number', minimum: 0 }),
        allowed: { type: 'boolean' },
        note: { type: 'string', maxLength: 500 },
        replace: { type: 'boolean' },
        by: author,
        dryRun,
      },
      ['project', 'host', 'gpus'],
    ),
  },
  {
    name: 'gpus_delete',
    description: "Remove GPUs of a host from the inventory (all of the host's when gpus is omitted).",
    agent: false,
    parameters: schema(
      {
        project: string,
        host: { type: 'string', minLength: 1, maxLength: 200 },
        gpus: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 1023 }, maxItems: 64 },
        by: author,
      },
      ['project', 'host'],
    ),
  },
  {
    name: 'hosts_list',
    description:
      "The server's hosts: each one's name (what runs log in lineage.compute and GPUs are listed under), hostname (the name the machine reports), settings (free-form strings for its agent, which randl only keeps), note, aliases (names it had before a rename; runs that logged them count as this host), heartbeat (its agent's last host_heartbeat: at, version, free_gpus, note) and projects (each project that lists GPUs under it, with how many), and its connector with its state now (connector_list). connectors_running says whether this server keeps connectors' tunnels up (started with --connectors).",
    agent: false,
    parameters: schema(),
  },
  {
    name: 'host_save',
    description:
      "Add or change a host of the server. hostname is the name the machine reports, so its agent can confirm it runs on this host; settings is a map of strings for the host's agent (such as python and checkout paths), replaced whole and never read by randl. rename_to renames it: GPU lists, plans' requests, allocations and claims, study drafts and its connector take the new name, and the old one stays an alias, since runs logged it (gpus_save, plan_claim and host_heartbeat accept it too). Omitted fields keep their value.",
    agent: false,
    parameters: schema(
      {
        host: { type: 'string', minLength: 1, maxLength: 200 },
        rename_to: { type: 'string', minLength: 1, maxLength: 100, pattern: hostNamePattern },
        hostname: { type: 'string', maxLength: 255 },
        settings: {
          type: 'object',
          maxProperties: 100,
          propertyNames: { minLength: 1, maxLength: 100 },
          additionalProperties: { type: 'string', maxLength: 4096 },
        },
        note: { type: 'string', maxLength: 500 },
        by: author,
        dryRun,
      },
      ['host'],
    ),
  },
  {
    name: 'host_delete',
    description:
      "Remove a host from the server: its GPUs in every project and its connector (the tunnel stops) go with it. Refused (GPU_IN_USE) while a running run or a claimed plan holds one of its GPUs.",
    agent: false,
    parameters: schema(
      { host: { type: 'string', minLength: 1, maxLength: 200 }, by: author },
      ['host'],
    ),
  },
  {
    name: 'host_heartbeat',
    description:
      "A host agent's sign of life: its version, the GPU ids it sees free and a short note, shown with the host (hosts_list). Call it every minute or so; it is not audited.",
    agent: false,
    parameters: schema(
      {
        host: { type: 'string', minLength: 1, maxLength: 200 },
        version: { type: 'string', maxLength: 200 },
        free_gpus: {
          type: 'array',
          items: { type: 'integer', minimum: 0, maximum: 1023 },
          maxItems: 64,
          uniqueItems: true,
        },
        note: { type: 'string', maxLength: 500 },
        by: author,
      },
      ['host'],
    ),
  },
  {
    name: 'connector_list',
    description:
      "How hosts reach this server: each host's connector, an SSH reverse tunnel this server keeps up (host, destination, remote_bind, remote_port, check_seconds, failures, enabled, note), with its state now: status (off: this server runs no connectors; stopped; connecting; up; failing), pid, started, last_check, last_ok, failures in a row, restarts, next_attempt, problem (port_in_use: something else holds the port on the host, such as a tunnel started by hand; check_failed; check_unavailable: the host could not run curl, never counted; ssh_exited), error (ssh's own words) and the last log lines.",
    agent: false,
    parameters: schema(),
  },
  {
    name: 'connector_save',
    description:
      "Add or change a host's connector: an SSH reverse tunnel from this server (ssh -N -R remote_bind:remote_port:<this server's address and port> destination, as the user the server runs as, with its keys), so the host reaches this server on its own remote_bind:remote_port. destination is an alias from that user's SSH config or user@host. remote_port null: this server's port. Every check_seconds the server runs curl on the host (over ssh) against the forwarded port, where any HTTP answer counts; failures failed checks in a row, counted only while this server answers locally, restart the tunnel. A tunnel that exits starts again after a backoff of 5 s doubling to 5 min. enabled false stops it. Omitted fields keep their value.",
    agent: false,
    parameters: schema(
      {
        host: { type: 'string', minLength: 1, maxLength: 200 },
        destination: { type: 'string', minLength: 1, maxLength: 255, pattern: destinationPattern },
        remote_bind: { type: 'string', minLength: 1, maxLength: 64, pattern: bindPattern },
        remote_port: orNull({ type: 'integer', minimum: 1, maximum: 65535 }),
        check_seconds: { type: 'integer', minimum: 10, maximum: 3600 },
        failures: { type: 'integer', minimum: 1, maximum: 20 },
        enabled: { type: 'boolean' },
        note: { type: 'string', maxLength: 500 },
        by: author,
        dryRun,
      },
      ['host'],
    ),
  },
  {
    name: 'connector_delete',
    description: "Remove a host's connector; its tunnel stops.",
    agent: false,
    parameters: schema(
      { host: { type: 'string', minLength: 1, maxLength: 200 }, by: author },
      ['host'],
    ),
  },
  {
    name: 'connector_restart',
    description:
      "Restart a host's tunnel now: stop its ssh and start it again. Refused when the connector is disabled or this server runs no connectors.",
    agent: false,
    parameters: schema(
      { host: { type: 'string', minLength: 1, maxLength: 200 }, by: author },
      ['host'],
    ),
  },
  {
    name: 'plan_delete',
    description: 'Delete a planned run.',
    agent: false,
    parameters: schema({ project: string, id: ledgerId, by: author }, ['project', 'id']),
  },
  {
    name: 'evidence_save',
    description:
      "Import an evaluation, diagnostic or calibration as a finished run of its own, dated created (seconds or ISO), with the runs it examines (full run ids), summary numbers, config, notes, source, and its files: those marked upload are sent afterwards with PUT /upload/<entity>/<project>/<id>/<name>; the rest are kept as references to a host and path. The id is the run's id within the project; the same request again changes nothing. dryRun only reports created, updated or unchanged.",
    agent: false,
    parameters: schema(
      {
        project: string,
        id: ledgerId,
        name: { type: 'string', maxLength: 256 },
        job_type: { type: 'string', enum: ['evaluation', 'diagnostic', 'calibration'] },
        created: when,
        examines: { ...strings, maxItems: 500 },
        summary: { type: 'object', maxProperties: 1000 },
        config: { type: 'object', propertyNames: { pattern: '^[^_]' }, maxProperties: 500 },
        notes: { type: 'string', maxLength: 100000 },
        source,
        files: {
          type: 'array',
          maxItems: 10000,
          items: schema(
            {
              name: { type: 'string', minLength: 1, maxLength: 1024 },
              path: { type: 'string', maxLength: 4096 },
              host: { type: 'string', maxLength: 200 },
              bytes: { type: 'integer', minimum: 0 },
              upload: { type: 'boolean' },
            },
            ['name'],
          ),
        },
        dryRun,
        by: author,
      },
      ['project', 'id', 'job_type', 'created'],
    ),
  },
  {
    name: 'journal_list',
    description: "List a run's journal entries, or every entry in a project, oldest first.",
    agent: false,
    parameters: schema({ run: string, project: string }),
  },
  {
    name: 'journal_add',
    description:
      "Append a dated entry to a run's journal, optionally tied to an update; separate from the run's notes. Entries are never changed: key (or, without one, the run, update and text) makes repeating an addition a no-op.",
    agent: false,
    parameters: schema(
      {
        run: string,
        text: { type: 'string', minLength: 1, maxLength: 20000 },
        time: when,
        update: { type: 'number' },
        key: ledgerId,
        source,
        dryRun,
        by: author,
      },
      ['run', 'text'],
    ),
  },
  {
    name: 'runs_compare',
    description:
      "Compare runs with a baseline run on one metric at matched points: where both logged the same value of x (a logged field such as update, the default, or _step). Returns each run's matched count, mean and last difference, and up to 200 matched points.",
    parameters: schema(
      {
        baseline: string,
        runs: { ...strings, minItems: 1, maxItems: 100 },
        metric: string,
        x: string,
      },
      ['baseline', 'runs', 'metric'],
    ),
  },
  {
    name: 'runs_config_diff',
    description:
      "List every config key whose value differs from run from to run to, with both values; ignored marks keys the project's lineage settings leave out of diffs.",
    parameters: schema({ from: string, to: string }, ['from', 'to']),
  },
  {name:'run_get',description:'Read a run, its environment, configuration, summary, runtime, and logged alerts.',parameters:schema({id:string},['id'])},
  {
    name: 'metrics_list',
    description: 'List available metric names, data kinds, and SDK-defined step/hidden/summary settings for runs.',
    parameters: schema({ runs: strings }, ['runs']),
  },
  { name:'project_create', description:'Create a project with a display name and optional description.', parameters:schema({id:string,name:{type:'string',maxLength:200},description:{type:'string',maxLength:5000}},['id','name']) },
  { name:'project_update', description:'Update only the supplied project fields: display name, description or archived status.', parameters:schema({id:string,name:{type:'string',maxLength:200},description:{type:'string',maxLength:5000},archived:{type:'boolean'}},['id']) },
  { name:'project_get', description:'Read project details, run counts, runtime and logical storage bytes.', parameters:schema({id:string},['id']) },
  { name:'project_delete', description:'Permanently delete a project and all its data after user confirmation. Refuses while local runs are running.', tier:'confirm', agentParameters:schema({id:string},['id']), parameters:schema({id:string,confirm:string,expected:schema(Object.fromEntries(['runs','deletedRuns','artifactVersions','views'].map(key=>[key,{type:'integer',minimum:0}])),['runs','deletedRuns','artifactVersions','views'])},['id','confirm']) },
  {
    name: 'view_save',
    description: 'Save a complete view with an optimistic version check. Read it first.',
    parameters: schema(
      {
        id: string,
        name: string,
        project: string,
        body: viewBodySchema,
        version: { type: 'integer', minimum: 1 },
      },
      ['id', 'name', 'project', 'body', 'version'],
    ),
  },
  {
    name: 'view_delete',
    description: 'Delete a saved view without deleting run data.',
    parameters: schema({ id: string }, ['id']),
  },
  {
    name: 'view_get',
    description: 'Read a complete saved view before changing it.',
    parameters: schema({ id: string }, ['id']),
  },
  {
    name: 'view_create',
    description: 'Create a named view in an entity/project, or empty project for all.',
    parameters: schema({ name: string, project: string, run: string, body: viewBodySchema }, [
      'name',
    ]),
  },
  {
    name: 'view_rename',
    description: 'Rename a saved view.',
    parameters: schema({ id: string, name: string }, ['id', 'name']),
  },
  {
    name: 'panel_add',
    description:
      'Add a plugin panel to a view. metric is the primary key; metrics supplies extra axes for scatter/parallel or the components of a stacked or percent area. On plugins with the expressions setting, expressions adds computed metrics: [{name, expression}], where the expression references metrics of the same history record as ${metric/name} and may use numbers, + - * / % **, comparisons, && || !, ?: and Math functions, for example {name: "Collision rate", expression: "${collisions} / ${episodes}"}. metric may be omitted when expressions are given.',
    parameters: schema(
      {
        view: string,
        plugin: string,
        metric: string,
        metrics: { type: 'array', items: string, maxItems: panelLimits.maxMetrics },
        title: string,
        settings: settingsSchema,
        expressions: expressionsSchema,
      },
      ['view', 'plugin'],
    ),
  },
  {
    name: 'panel_update',
    description:
      'Change a panel plugin, metrics, computed metrics (expressions; null removes them), axes or title. Plugin options go in settings.options[pluginId]; see plugins_list.',
    parameters: schema(
      {
        view: string,
        id: string,
        plugin: string,
        metric: string,
        metrics: { type: 'array', items: string, maxItems: panelLimits.maxMetrics },
        title: string,
        settings: settingsSchema,
        expressions: { ...expressionsSchema, type: ['array', 'null'] },
      },
      ['view', 'id'],
    ),
  },
  {
    name: 'panel_remove',
    description: 'Remove one panel from a saved view, preserving experiment data.',
    parameters: schema({ view: string, id: string }, ['view', 'id']),
  },
  {
    name: 'runs_select',
    description:
      'Set visibility and/or multi-solo selections. Active solos override visibility without changing it. Runs created after a visibility change are visible until hidden.',
    parameters: schema({ view: string, visible: selectedRuns, solo: selectedRuns }, ['view']),
  },
  {
    name: 'plugins_list',
    description: 'List built-in and installed panel plugins and their enabled state.',
    parameters: schema(),
  },
];
export class Tools {
  /** Keeps connectors' tunnels up, when this server runs them (server.ts). */
  supervisor: ConnectorSupervisor | null = null;
  private viewLocks=new KeyedLocks();
  private queuedWrites=0;
  constructor(
    readonly db: DB,
    readonly plugins: Plugins,
    readonly changed: (ids?: string[]) => void = () => {},
    readonly cleanupProject: (result:Args)=>Promise<number> = async()=>0,
    readonly applyMediaLimit: (dryRun: boolean) => Promise<Args> = async () => ({}),
    readonly mediaLimitChanged: () => void = () => {},
  ) {}
  async execute(name: string, a: Args) {
    const tool = toolCatalog.find((t) => t.name === name);
    if (!tool) throw Error('Unknown tool');
    if (name === 'runs_select') checkSelectionLimits(a);
    if (name === 'view_save' || name === 'view_create') checkSelectionLimits(a.body);
    await this.checkOptions(name, a);
    if(['panel_add','panel_update','panel_remove','runs_select','view_rename','view_delete','view_save'].includes(name)){
      if(this.queuedWrites>=128)throw Object.assign(Error('Workspace is busy. Try again shortly.'), { statusCode: 503 });
      this.queuedWrites++;
      try{return await this.viewLocks.run(a.view||a.id,()=>this.perform(name,a));}finally{this.queuedWrites--;}
    }
    return this.perform(name,a);
  }
  // Every writer (browser, CLI, agent) reaches views through these tools, so option values are
  // checked against the installed plugins' descriptors here and nowhere else.
  private async checkOptions(name: string, a: Args) {
    const panelWrite = name === 'panel_add' || name === 'panel_update';
    if (!panelWrite && name !== 'view_save' && name !== 'view_create') return;
    // A panel's plugin is a panel, never an extension (docs/reference/panel-extensions.md).
    if (!panelWrite && Array.isArray(a.body?.panels)) {
      const extensions = new Set(
        (await this.plugins.list()).filter((p) => p.kind === 'extension').map((p) => p.id),
      );
      const misused = a.body.panels.find((item: Args) => extensions.has(item.plugin));
      if (misused)
        throw managementError(
          'PLUGIN_NOT_PANEL',
          `${misused.plugin} is a panel extension; turn it on in a panel's settings.extensions`,
          { plugin: misused.plugin },
        );
    }
    // Submitted layers by location: [kind, id, settings].
    const submitted: [string, string, Args | undefined][] = panelWrite
      ? [['panel', a.id, a.settings]]
      : a.body
        ? [
            ['workspace', '', a.body.plotSettings],
            ...Object.entries(a.body.sectionSettings || {}).map(
              ([id, settings]) => ['section', id, settings as Args] as [string, string, Args],
            ),
            ...a.body.panels.map((item: Args) => ['panel', item.id, item.settings]),
          ]
        : [];
    if (!submitted.some(([, , settings]) => settings?.options)) return;
    const previous =
      name === 'view_save' || name === 'panel_update'
        ? (await this.db.call('view', name === 'view_save' ? a.id : a.view))?.body
        : undefined;
    const stored = (kind: string, id: string) =>
      kind === 'workspace'
        ? previous?.plotSettings
        : kind === 'section'
          ? previous?.sectionSettings?.[id]
          : previous?.panels.find((item: Args) => item.id === id)?.settings;
    const failure = invalidOption(
      submitted.map(([kind, id, settings]) => ({ settings, stored: stored(kind, id) })),
      await this.plugins.list(),
    );
    if (failure)
      throw managementError(
        'PLUGIN_OPTION_INVALID',
        `${failure.plugin}: “${failure.key}” has an invalid value.`,
        failure,
      );
  }
  /**
   * Checks the report panels a study or claim write submits as panel_add checks a workspace
   * panel, and returns them as they are stored. The plugin must be an enabled panel plugin;
   * its option values must be valid unless unchanged from the stored panel of the same id;
   * computed metrics need a plugin that offers them; metric defaults to the first of metrics,
   * else the first computed metric, and title to metric. Ids must be unique. The ledger checks
   * what depends on the stored record: the panel count after an insert, and the runs.
   */
  private async checkReportPanels(kind: 'study' | 'claim', a: Args, panels: Args[]) {
    const plugins = await this.plugins.list(),
      ids = new Set<string>();
    const checked = panels.map((panel) => {
      if (ids.has(panel.id)) throw Error(`Two panels have the id ${panel.id}.`);
      ids.add(panel.id);
      const meta = plugins.find((item) => item.id === panel.plugin);
      if (meta?.kind === 'extension')
        throw managementError(
          'PLUGIN_NOT_PANEL',
          `${meta.id} is a panel extension; turn it on in a panel's settings.extensions`,
          { plugin: meta.id },
        );
      if (!meta?.enabled) throw Error(`Panel plugin is not enabled: ${panel.plugin}`);
      const expressions = panel.expressions?.length ? panel.expressions : undefined;
      if (expressions && !meta.settings.common.includes('expressions'))
        throw Error('This panel type does not support computed metrics.');
      const computed = new Set((expressions ?? []).map((item: Args) => item.name)),
        metrics: string[] =
          panel.metrics ?? (panel.metric && !computed.has(panel.metric) ? [panel.metric] : []),
        metric = panel.metric || metrics[0] || expressions?.[0]?.name || '';
      if (!metric) throw Error('Choose a metric or add a computed metric.');
      if (expressions)
        try {
          validateComputedMetrics(expressions, metrics);
        } catch (error) {
          const failure = error as Error & { params?: Record<string, string | number> };
          failure.params = { ...failure.params, panel: panel.title || panel.id };
          throw failure;
        }
      // Stored in one key order, so saving the same panel again reports unchanged.
      return {
        id: panel.id,
        plugin: panel.plugin,
        metric,
        metrics,
        title: panel.title || metric,
        settings: panel.settings ?? {},
        ...(expressions ? { expressions } : {}),
        ...(panel.runs?.length ? { runs: panel.runs } : {}),
        width: panel.width ?? 'half',
        ...(panel.caption ? { caption: panel.caption } : {}),
      };
    });
    if (checked.some((panel) => panel.settings.options)) {
      const stored: Args[] = await this.db.call('reportPanels', kind, a.project, a.id),
        failure = invalidOption(
          checked.map((panel) => ({
            settings: panel.settings,
            stored: stored.find((item) => item.id === panel.id)?.settings,
          })),
          plugins,
        );
      if (failure)
        throw managementError(
          'PLUGIN_OPTION_INVALID',
          `${failure.plugin}: “${failure.key}” has an invalid value.`,
          failure,
        );
    }
    return checked;
  }
  /** The stored connectors with their state now. */
  private async connectorList() {
    const { connectors } = await this.db.call('connectorList');
    return connectors.map((connector: Args) => ({
      ...connector,
      state: this.connectorState(connector.host, connector.enabled),
    }));
  }
  private connectorState(host: string, enabled = true) {
    if (!this.supervisor)
      return { host, status: enabled ? 'off' : 'stopped', since: null, log: [] };
    return (
      this.supervisor.state(host) ?? { host, status: 'stopped', since: null, log: [] }
    );
  }
  private async perform(name:string,a:Args){
    let result: any, removedRuns: string[] | undefined;
    switch (name) {
      case 'workspace_snapshot':
        return {
          projects: await this.db.call('projects'),
          views: await this.db.call('views'),
          plugins: await this.plugins.list(),
        };
      case 'settings_get':
        return { mediaLimit: await mediaLimit(this.db) };
      case 'settings_update': {
        const limit = {
          enabled: a.mediaLimit.enabled,
          megabytes: a.mediaLimit.megabytes ?? (await mediaLimit(this.db)).megabytes,
        };
        await this.db.call('settingSet', mediaCapSetting, limit);
        this.mediaLimitChanged();
        result = { mediaLimit: limit };
        break;
      }
      case 'project_media_limit_get':
        await this.db.call('projectGet', a.id);
        return projectMediaLimit(this.db, a.id);
      case 'project_media_limit_update': {
        await this.db.call('projectGet', a.id);
        const { effective: _, ...current } = await projectMediaLimit(this.db, a.id),
          { id, ...changes } = a;
        await this.db.call('settingSet', projectLimitSetting(id), { ...current, ...changes });
        this.mediaLimitChanged();
        result = await projectMediaLimit(this.db, id);
        break;
      }
      case 'media_limit_apply':
        if (a.dryRun !== false) return this.applyMediaLimit(true);
        result = await this.applyMediaLimit(false);
        break;
      case 'runs_list':
        return (await this.db.call('runs')).filter(
          (r: any) => !a.project || r.entity + '/' + r.project === a.project,
        );
      case 'run_get':{const run=await this.db.call('run',a.id);if(!run)throw managementError('RUN_NOT_FOUND', 'Run not found');return {run,alerts:await this.db.call('alerts',a.id)};}
      case 'metrics_list':
        return {metrics:await this.db.call('keys',a.runs),kinds:await this.db.call('metricTypes',a.runs),definitions:await this.db.call('metricSettings',a.runs)};
      case 'plugins_list':
        return this.plugins.list();
      case 'runs_update':
        result = await this.db.call('runManage', a);
        break;
      case 'project_get': return this.db.call('projectGet',a.id);
      case 'project_lineage':
        await this.db.call('projectGet', a.id);
        return this.db.call('lineage', a.id, await lineageSettings(this.db, a.id));
      case 'project_lineage_settings_get':
        await this.db.call('projectGet', a.id);
        return lineageSettings(this.db, a.id);
      case 'project_lineage_settings_update': {
        await this.db.call('projectGet', a.id);
        const { id, ...changes } = a;
        await this.db.call('settingSet', lineageSetting(id), {
          ...(await lineageSettings(this.db, id)),
          ...changes,
        });
        result = await lineageSettings(this.db, id);
        break;
      }
      case 'run_state_set':
        result = await this.db.call('runStateSet', a);
        // A dry run or a repeat changes nothing, so it is not audited.
        if (a.dryRun || result.status === 'unchanged') return result;
        break;
      case 'run_metadata_update': {
        const { by: _, ...changes } = a;
        result = await this.db.call('runMetadataUpdate', changes);
        break;
      }
      case 'run_metrics_rename':
        result = await this.db.call('metricsRename', a);
        if (a.dryRun) return result;
        break;
      case 'run_metrics_rename_undo':
        result = await this.db.call('metricsRenameUndo', a);
        break;
      case 'run_history_write':
        result = await this.db.call('historyWrite', a);
        if (a.dryRun) return result;
        break;
      case 'project_areas_get':
        await this.db.call('projectGet', a.id);
        return this.db.call('areasGet', a);
      case 'studies_list':
      case 'study_get':
      case 'knowledge_list':
      case 'claim_get':
        await this.db.call('projectGet', a.project);
        return this.db.call(
          { studies_list: 'studiesList', study_get: 'studyGet', knowledge_list: 'knowledgeList', claim_get: 'claimGet' }[name]!,
          a,
        );
      case 'recipe_get':
        await this.db.call('projectGet', a.project);
        return this.db.call('recipe', a);
      case 'plans_list':
        await this.db.call('projectGet', a.project);
        return this.db.call('plans', a);
      case 'plan_queue':
        await this.db.call('projectGet', a.project);
        return this.db.call('planQueue', a);
      case 'gpus_list':
        await this.db.call('projectGet', a.project);
        return this.db.call('gpusList', a);
      case 'hosts_list': {
        const [{ hosts }, connectors] = await Promise.all([
          this.db.call('hostsList'),
          this.connectorList(),
        ]);
        return {
          hosts: hosts.map((host: Args) => ({
            ...host,
            connector: connectors.find((item: Args) => item.host === host.name) ?? null,
          })),
          connectors_running: !!this.supervisor,
        };
      }
      case 'connector_list':
        return { connectors: await this.connectorList(), connectors_running: !!this.supervisor };
      case 'host_heartbeat':
        return this.db.call('hostHeartbeat', a);
      case 'host_save':
      case 'host_delete':
      case 'connector_save':
      case 'connector_delete':
        result = await this.db.call(
          {
            host_save: 'hostSave',
            host_delete: 'hostDelete',
            connector_save: 'connectorSave',
            connector_delete: 'connectorDelete',
          }[name]!,
          a,
        );
        if (a.dryRun || result.status === 'unchanged') return result;
        await this.supervisor?.sync();
        if (name === 'connector_save')
          result = { ...result, state: this.connectorState(result.connector.host) };
        break;
      case 'connector_restart': {
        const [{ connectors }, { hosts }] = await Promise.all([
            this.db.call('connectorList'),
            this.db.call('hostsList'),
          ]),
          // A host's earlier name means the host.
          host =
            hosts.find((item: Args) => item.name === a.host || item.aliases.includes(a.host))
              ?.name ?? a.host,
          connector = connectors.find((item: Args) => item.host === host);
        if (!connector)
          throw managementError('LEDGER_NOT_FOUND', `No connector for host ${a.host}.`, { id: a.host }, 404);
        if (!this.supervisor)
          throw managementError(
            'CONNECTORS_OFF',
            'This server runs no connectors; start it with --connectors.',
            {},
            409,
          );
        if (!(await this.supervisor.restart(connector.host)))
          throw managementError('CONNECTOR_DISABLED', `The connector for ${a.host} is disabled.`, { host: a.host }, 409);
        result = { status: 'restarted', host: connector.host, state: this.connectorState(connector.host) };
        break;
      }
      case 'project_areas_update':
        await this.db.call('projectGet', a.id);
        result = await this.db.call('areasUpdate', a);
        // A dry run or a repeat changes nothing, so it is not audited.
        if (a.dryRun || result.status === 'unchanged') return result;
        break;
      case 'gpus_save':
      case 'gpus_delete':
      case 'study_save':
      case 'study_attach':
      case 'study_panel_save':
      case 'study_panel_remove':
      case 'study_delete':
      case 'claim_save':
      case 'claim_supersede':
      case 'claim_panel_save':
      case 'claim_panel_remove':
      case 'claim_delete':
        await this.db.call('projectGet', a.project);
        if (name === 'study_save' || name === 'claim_save') {
          if (a.panels !== undefined)
            a = { ...a, panels: await this.checkReportPanels(name === 'study_save' ? 'study' : 'claim', a, a.panels) };
        } else if (name === 'study_panel_save' || name === 'claim_panel_save')
          a = {
            ...a,
            panel: (await this.checkReportPanels(name === 'study_panel_save' ? 'study' : 'claim', a, [a.panel]))[0],
          };
        result = await this.db.call(
          {
            gpus_save: 'gpusSave',
            gpus_delete: 'gpusDelete',
            study_save: 'studySave',
            study_attach: 'studyAttach',
            study_panel_save: 'studyPanelSave',
            study_panel_remove: 'studyPanelRemove',
            study_delete: 'studyDelete',
            claim_save: 'claimSave',
            claim_supersede: 'claimSupersede',
            claim_panel_save: 'claimPanelSave',
            claim_panel_remove: 'claimPanelRemove',
            claim_delete: 'claimDelete',
          }[name]!,
          a,
        );
        // A dry run or a repeat changes nothing, so it is not audited.
        if (a.dryRun || result.status === 'unchanged') return result;
        break;
      case 'plan_claim':
      case 'plan_move':
        await this.db.call('projectGet', a.project);
        result = await this.db.call(name === 'plan_claim' ? 'planClaim' : 'planMove', a);
        // A dry run, an empty queue, a hold or a repeated claim changes nothing.
        if (a.dryRun || ['empty', 'held'].includes(result.status) || result.repeat) return result;
        break;
      case 'plan_derive':
        await this.db.call('projectGet', a.project);
        return this.db.call('planDerive', a);
      case 'project_occupancy':
        await this.db.call('projectGet', a.project);
        return this.db.call('occupancy', a.project, await lineageSettings(this.db, a.project));
      case 'journal_list':
        if (!a.run && !a.project)
          throw managementError('RUN_NOT_FOUND', 'Name a run or a project.', {}, 400);
        return { entries: await this.db.call('journal', a) };
      case 'recipe_set':
      case 'plan_save':
      case 'plan_delete':
      case 'evidence_save':
        await this.db.call('projectGet', a.project);
        result = await this.db.call(
          {
            recipe_set: 'recipeSet',
            plan_save: 'planSave',
            plan_delete: 'planDelete',
            evidence_save: 'evidenceSave',
          }[name]!,
          a,
        );
        // A dry run changes nothing, so it is not audited.
        if (a.dryRun) return result;
        break;
      case 'journal_add':
        result = { ...(await this.db.call('journalAdd', a)), id: a.run };
        if (a.dryRun) return result;
        break;
      case 'runs_compare':
        return this.db.call('runsCompare', { x: 'update', ...a });
      case 'runs_config_diff': {
        const run = await this.db.call('run', a.to);
        if (!run) throw managementError('RUN_NOT_FOUND', 'Run not found');
        const { ignoreKeys, parentKeys, identityKeys } = await lineageSettings(
          this.db,
          run.entity + '/' + run.project,
        );
        return this.db.call('configDiff', a.from, a.to, [
          ...ignoreKeys,
          ...parentKeys,
          ...identityKeys,
        ]);
      }
      case 'project_create': result = await this.db.call('projectCreate',a); break;
      case 'project_update': result = await this.db.call('projectUpdate',a); break;
      case 'project_delete': {
        const removed = await this.db.call('projectDelete',a);
        await this.db.call('settingDelete', projectLimitSetting(a.id));
        const cleanupFailed=await this.cleanupProject(removed);
        const {runIds,artifactIds,...summary}=removed;
        result={...summary,cleanupFailed};
        removedRuns=runIds;
        break;
      }
      case 'view_save':
        result = await this.db.call('viewSave', a);
        break;
      case 'view_delete':
        result = await this.db.call('viewDelete', a.id);
        break;
      case 'view_get':
        return this.db.call('view', a.id);
      case 'view_create':
        result = await this.db.call('viewSave', {
          id: randomUUID(),
          name: a.name,
          project: a.project || '',
          body: a.body || {
            panels: [],
            visible: [],
            solo: [],
            ...(a.run ? { run: a.run } : {}),
          },
        });
        break;
      default: {
        const view = await this.db.call('view', a.view || a.id);
        if (!view) throw managementError('VIEW_NOT_FOUND', 'View not found');
        if (name === 'view_rename') view.name = a.name;
        else if (name === 'runs_select') {
          if (a.visible) {
            view.body.visible = a.visible;
            // An explicit choice covers every run that exists now.
            delete view.body.visibleThrough;
          }
          if (a.solo) view.body.solo = a.solo;
        } else if (name === 'panel_remove')
          view.body.panels = view.body.panels.filter((p: any) => p.id !== a.id);
        else if (name === 'panel_add' || name === 'panel_update') {
          const p =
            name === 'panel_add'
              ? {
                  id: randomUUID(),
                  plugin: a.plugin,
                  metric: '',
                  metrics: [],
                  settings: a.settings || {},
                }
              : view.body.panels.find((p: any) => p.id === a.id);
          if (!p) throw Error('Panel not found');
          const meta = (await this.plugins.list()).find(
            (item) => item.id === (a.plugin || p.plugin),
          );
          if (meta?.kind === 'extension')
            throw managementError(
              'PLUGIN_NOT_PANEL',
              `${meta.id} is a panel extension; turn it on in a panel's settings.extensions`,
              { plugin: meta.id },
            );
          if (!meta?.enabled) throw Error('Panel plugin is not enabled');
          for (const key of ['plugin', 'metric', 'metrics', 'title', 'settings', 'expressions'])
            if (a[key] != null) p[key] = a[key];
          if (a.expressions === null || (Array.isArray(p.expressions) && !p.expressions.length))
            delete p.expressions;
          const computed = new Set((p.expressions || []).map((item: any) => item.name));
          if (a.metric && !a.metrics) p.metrics = computed.has(a.metric) ? [] : [a.metric];
          p.metric ||= p.metrics[0] || p.expressions?.[0]?.name || '';
          if (!p.metric) throw Error('Choose a metric or add a computed metric.');
          p.title ||= p.metric;
          if (
            p.expressions &&
            !(await this.plugins.list()).some(
              (meta) => meta.id === p.plugin && meta.settings.common.includes('expressions'),
            )
          )
            throw Error('This panel type does not support computed metrics.');
          if (name === 'panel_add') view.body.panels.push(p);
          if (view.body.panels.length > 500) throw Error('At most 500 panels per view');
        } else throw Error('Unknown management tool');
        result = await this.db.call('viewSave', view);
      }
    }
    const summarizeSelection = (value: Args) => {
      const result = { ...value };
      for (const field of ['visible', 'solo']) {
        if (Array.isArray(result[field])) {
          result[field + 'Count'] = result[field].length;
          delete result[field];
        }
      }
      return result;
    };
    const auditArgs = name === 'project_delete'
      ? { id: a.id, counts: result.counts }
      : name === 'runs_select'
      ? summarizeSelection(a)
      : ['view_save', 'view_create'].includes(name) && a.body
        ? { ...a, body: summarizeSelection(a.body) }
        : a;
    await this.db.call('audit', { tool: name, arguments: auditArgs });
    this.changed(
      name === 'runs_update'
        ? result.ids
        : [
              'run_metadata_update',
              'run_metrics_rename',
              'run_metrics_rename_undo',
              'run_history_write',
              'journal_add',
              'evidence_save',
            ].includes(name)
          ? [result.id]
          : removedRuns,
    );
    return result;
  }
}
