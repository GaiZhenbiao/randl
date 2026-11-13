// What randl reads from a plan's config file (docs/guides/planning.md "What randl derives"):
// where the run starts from, how many updates it trains, and what it changes against its
// baseline or starting run. Nothing here is stored: plans keep only their config text.
import { parse } from 'yaml';
import { configValue } from './occupancy.js';
import {
  diffConfigs,
  flattenConfig,
  resolveParent,
  type ConfigChange,
  type LineageRun,
  type LineageSettings,
  type RunMatcher,
} from './lineage.js';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Config = Record<string, Json>;

/** Where a plan's run starts: the run and update its checkpoint came from, or the run it resumes. */
export type StartsFrom = {
  /** The run, when the checkpoint path or the config's `lineage.parent` names one in the project. */
  run: string | null;
  update: number | null;
  /** The checkpoint path as the config states it. */
  checkpoint: string | null;
  /** resume: it continues `resume_run`; otherwise the config key's last part, such as initialize_from. */
  relation: string;
};

/** A config file's mapping, or null when it is empty, not a mapping or not YAML. */
export function parseConfig(text: string | null | undefined): Config | null {
  if (!text?.trim()) return null;
  try {
    const value = parse(text, { maxAliasCount: 1000 });
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Config) : null;
  } catch {
    return null;
  }
}

const finite = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value)
    ? value
    : typeof value === 'string' && /^\d+$/.test(value)
      ? Number(value)
      : null;
const text = (value: unknown) => (typeof value === 'string' && value ? value : null);

/**
 * Where a plan starts: the run it resumes, else its config's `lineage.parent` block, else the
 * first of the project's parent keys whose checkpoint path the config states, matched to a run
 * the way the lineage graph matches runs.
 */
export function startsFrom(
  plan: { id: string; name: string; resume_run?: string | null },
  config: Config | null,
  matcher: RunMatcher,
  settings: LineageSettings,
): StartsFrom | null {
  if (plan.resume_run)
    return { run: plan.resume_run, update: null, checkpoint: null, relation: 'resume' };
  if (!config) return null;
  const block = configValue(config, 'lineage'),
    lineage =
      block && typeof block === 'object' && !Array.isArray(block) && 'parent' in block
        ? (block as Record<string, Json>)
        : null;
  const run: LineageRun = {
    id: 'plan:' + plan.id,
    name: '',
    display_name: plan.name,
    state: 'planned',
    group: '',
    tags: [],
    created: Infinity,
    jobType: '',
    files: [],
    lineage,
    parents: settings.parentKeys.map((key) => text(configValue(config, key))),
    identities: settings.identityKeys.map((key) => text(configValue(config, key))),
  };
  const parent = resolveParent(run, matcher, settings);
  if (!parent) return null;
  const checkpoint =
    text((lineage?.parent as Record<string, Json> | undefined)?.checkpoint) ??
    run.parents.find(Boolean) ??
    null;
  if ('unresolved' in parent)
    return {
      run: null,
      update: parent.unresolved.update,
      checkpoint: checkpoint ?? parent.unresolved.source,
      relation: 'initialize_from',
    };
  return { run: parent.id, update: parent.update, checkpoint, relation: parent.relation };
}

/**
 * The plan ID the config's lineage block names (`lineage.plan`, at the top or one level down):
 * the run binds to that plan when it logs it.
 */
export function configPlan(config: Config | null): string | null {
  const named = (value: Json | undefined) =>
    value && typeof value === 'object' && !Array.isArray(value) ? text(value.plan) : null;
  if (!config) return null;
  return (
    named(config.lineage) ??
    Object.values(config)
      .map((value) =>
        value && typeof value === 'object' && !Array.isArray(value) ? named(value.lineage) : null,
      )
      .find(Boolean) ??
    null
  );
}
/** A whole number a config key holds, or null. */
export function configNumber(config: Config | null, key: string) {
  return key ? finite(configValue(config, key)) : null;
}
/** How many updates the plan trains: the config's budget (the lineage settings' budgetKey) less `from`. */
export function plannedUpdates(
  config: Config | null,
  settings: LineageSettings,
  from: number | null,
) {
  const budget = configNumber(config, settings.budgetKey);
  return budget !== null && from !== null && budget > from ? budget - from : null;
}

/** The plan's config keys that differ from a run's, leaving out the ignored, parent and identity keys. */
export function planChanges(
  config: Config | null,
  against: Config,
  settings: LineageSettings,
): ConfigChange[] {
  if (!config) return [];
  return diffConfigs(
    flattenConfig(against),
    flattenConfig(config),
    [
      // A lineage block anywhere describes the run, not its training.
      '*.lineage',
      '*.lineage.*',
      ...settings.ignoreKeys,
      ...settings.parentKeys,
      ...settings.identityKeys,
      settings.budgetKey,
      settings.startKey,
    ].filter(Boolean),
  );
}

const shown = (value: Json | undefined): string =>
  value === undefined
    ? 'unset'
    : typeof value === 'string'
      ? value
      : typeof value === 'number' &&
          value !== 0 &&
          (Math.abs(value) < 1e-3 || Math.abs(value) >= 1e7)
        ? value.toExponential()
        : JSON.stringify(value);
/**
 * A first draft of the plan's change summary: the changed keys by their last part, such as
 * `minibatch_sequences 96 → 192`, at most `limit` of them, then … when there are more.
 */
export function changeSummary(changes: ConfigChange[], limit = 4) {
  const parts = changes
    .slice(0, limit)
    .map((change) => `${change.key.split('.').at(-1)} ${shown(change.from)} → ${shown(change.to)}`);
  if (changes.length > limit) parts.push('…');
  return parts.join('; ');
}
