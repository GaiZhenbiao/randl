// Panels of study and claim reports (docs/guides/ledger.md): the workspace's panel shape without
// a section, with the runs it draws, its width and a caption.
import { resolvePlotSettings, type SettingsLayer } from './plot-settings';
import type { Panel, PlotSettings, Plugin } from './types';

export type ReportPanel = Omit<Panel, 'section'> & {
  /** Full run IDs; missing or empty draws the report's default runs. */
  runs?: string[];
  width?: 'half' | 'full';
  /** Inline Markdown below the panel. */
  caption?: string;
};
/** The lineage settings a report reads: its progress key is the default X axis. */
export type ReportSettings = { progressKey?: string } | null;

export const reportPanelLimit = 50;
export const reportRunLimit = 100;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** A panel ID made from `base` that no ID in `taken` uses, suffixing `-2`, `-3`… as needed. */
export function uniquePanelId(base: string, taken: Iterable<string>) {
  const used = new Set(taken);
  let stem = base
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 56);
  if (!idPattern.test(stem)) stem = 'panel';
  if (!used.has(stem)) return stem;
  // A duplicate of `loss-2` becomes `loss-3`, not `loss-2-2`.
  const root = stem.replace(/-\d+$/, '') || stem;
  let next = 2;
  while (used.has(root + '-' + next)) next++;
  return root + '-' + next;
}

/** A line chart of one metric over the progress key, its legend below. */
function lineChart(metric: string, settings: ReportSettings, taken: string[]): ReportPanel {
  const panel: ReportPanel = {
    id: uniquePanelId(metric, taken),
    plugin: 'line',
    metric,
    metrics: [metric],
    title: metric,
    settings: {
      ...(settings?.progressKey ? { xAxis: settings.progressKey } : {}),
      legendPosition: 'bottom',
    },
  };
  taken.push(panel.id);
  return panel;
}
/** A study's panels when it stores none: one line chart per study metric. */
export function defaultStudyPanels(metrics: string[], settings: ReportSettings): ReportPanel[] {
  const taken: string[] = [];
  return [...new Set(metrics.filter(Boolean))].map((metric) =>
    lineChart(metric, settings, taken),
  );
}
/** A claim's panels when it stores none: the project's primary metric over its cited runs. */
export function defaultClaimPanels(metric: string, settings: ReportSettings): ReportPanel[] {
  return metric ? [lineChart(metric, settings, [])] : [];
}

/** Settings only the page draws (cited updates); never stored. */
export function storable(panel: ReportPanel): ReportPanel {
  if (!panel.settings || !('marks' in panel.settings)) return panel;
  const { marks: _, ...settings } = panel.settings as PlotSettings;
  return { ...panel, settings };
}

/**
 * A workspace panel as a report panel that looks the same: the workspace and section settings
 * it inherits fold into its own (the cascade it renders with), under a fresh ID. Options of
 * plugins other than its own and its extensions are left out, as are host-only marks.
 */
export function reportPanelOf(
  panel: Panel,
  inherited: SettingsLayer[],
  plugins: Pick<Plugin, 'id' | 'settings' | 'kind' | 'extends'>[],
  taken: Iterable<string>,
  runs?: string[],
): ReportPanel {
  const { section: _, ...rest } = panel;
  const settings: PlotSettings = resolvePlotSettings(
    [...inherited, { scope: 'panel', settings: panel.settings }],
    plugins.filter((p) => p.id === panel.plugin),
  ).settings;
  delete settings.marks;
  if (settings.options) {
    const kept = Object.fromEntries(
      Object.entries(settings.options).filter(
        ([id]) =>
          id === panel.plugin ||
          plugins.some(
            (p) =>
              p.id === id &&
              p.kind === 'extension' &&
              (p.extends || []).some(
                (target) => target.panels.includes('*') || target.panels.includes(panel.plugin),
              ),
          ),
      ),
    );
    if (Object.keys(kept).length) settings.options = kept;
    else delete settings.options;
  }
  return {
    ...rest,
    id: uniquePanelId(panel.title || panel.metric || 'panel', taken),
    settings,
    ...(runs?.length ? { runs: runs.slice(0, reportRunLimit) } : {}),
  };
}
