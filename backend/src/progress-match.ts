// An arm's metric against its baseline's at matched progress, for study_get's deltas
// (docs/guides/ledger.md). Reads are bounded: the arm's last points, the progress logged with
// them, and the baseline's points around those progress values. Progress is expected to grow
// with the step, as an update counter does.
import type { HistoryStore } from './history-store.js';

type Point = { step: number; value: number };
/** A metric's points with the progress logged in the same history record, by step. */
type Paired = { step: number; x: number; value: number };
export type Delta = { value: number; at: number | null; baseline: number };
/** Points read per pass while walking a series. */
const chunk = 64;
/** Passes without a paired point after which a series counts as not logging its progress. */
const unpairedPasses = 2;

export class ProgressMatch {
  private ranges = new Map<string, { lo: number; hi: number } | null>();
  private present = new Map<string, boolean>();
  constructor(
    private readonly history: HistoryStore,
    private readonly key: string,
    private readonly window: number,
  ) {}
  /**
   * The arm's last `window` points whose progress lies within the baseline's logged progress
   * range of the metric, against the baseline interpolated at each of those progress values:
   * the difference of the means, the baseline's mean and the largest progress used. When
   * either run does not log the progress key with the metric, the difference of the recent
   * means with `at` null. Null when neither gives a value.
   */
  delta(
    arm: string,
    baseline: string,
    metric: string,
    armRecent: number | null,
    baseRecent: number | null,
  ): Delta | null {
    const recent = () =>
      armRecent !== null && baseRecent !== null
        ? { value: armRecent - baseRecent, at: null, baseline: baseRecent }
        : null;
    if (!this.hasProgress(arm) || !this.hasProgress(baseline)) return recent();
    const range = this.range(baseline, metric);
    if (!range) return recent();
    const points = this.armPoints(arm, metric, range);
    if (!points) return recent();
    if (!points.length) return null;
    const reference = this.baselineAt(baseline, metric, points),
      pairs = points.flatMap((point, index) =>
        reference[index] === undefined
          ? []
          : [{ x: point.x, arm: point.value, baseline: reference[index]! }],
      );
    if (!pairs.length) return null;
    const mean = (values: number[]) =>
        values.reduce((sum, value) => sum + value, 0) / values.length,
      base = mean(pairs.map((pair) => pair.baseline));
    return {
      value: mean(pairs.map((pair) => pair.arm)) - base,
      at: Math.max(...pairs.map((pair) => pair.x)),
      baseline: base,
    };
  }
  private hasProgress(run: string) {
    if (!this.key) return false;
    if (this.key === '_step') return true;
    let found = this.present.get(run);
    if (found === undefined) this.present.set(run, (found = this.history.hasPoints(run, this.key)));
    return found;
  }
  /** Points paired with the progress logged at their steps; unpaired and non-finite ones are left out. */
  private paired(run: string, points: Point[]): Paired[] {
    if (!points.length) return [];
    const progress = new Map<number, number>();
    if (this.key === '_step') for (const point of points) progress.set(point.step, point.step);
    else {
      const { steps, values } = this.history.series(run, this.key, {
        lo: points[0].step,
        hi: points.at(-1)!.step,
      });
      steps.forEach((step, index) => progress.set(step, values[index]));
    }
    return points.flatMap((point) => {
      const x = progress.get(point.step);
      return x !== undefined && Number.isFinite(x) && Number.isFinite(point.value)
        ? [{ step: point.step, x, value: point.value }]
        : [];
    });
  }
  /**
   * The baseline's logged progress range of a metric: from its first paired point to its last.
   * Null when its first and last points hold no progress, so the metric is logged apart from it.
   */
  private range(baseline: string, metric: string) {
    if (!this.ranges.has(metric)) {
      let first: Paired | undefined, last: Paired | undefined;
      for (let after = -Infinity, pass = 0; !first && pass < unpairedPasses; pass++) {
        const points = this.history.firstPoints(baseline, metric, chunk, after);
        if (!points.length) break;
        first = this.paired(baseline, points)[0];
        after = points.at(-1)!.step;
      }
      for (let before = Infinity, pass = 0; first && !last && pass < unpairedPasses; pass++) {
        const points = this.history.lastPoints(baseline, metric, chunk, before);
        if (!points.length) break;
        last = this.paired(baseline, points).at(-1);
        before = points[0].step;
      }
      this.ranges.set(
        metric,
        first && last ? { lo: Math.min(first.x, last.x), hi: Math.max(first.x, last.x) } : null,
      );
    }
    return this.ranges.get(metric)!;
  }
  /**
   * The arm's last `window` paired points within the range, oldest first; null when the
   * points it read there hold no progress.
   */
  private armPoints(arm: string, metric: string, range: { lo: number; hi: number }) {
    const kept: Paired[] = [],
      // An arm that ran past the baseline is read from the last step within its range.
      last =
        this.key === '_step'
          ? range.hi
          : this.history.stepAtValue(arm, this.key, range.hi, 'below');
    if (last === null) return kept;
    let read = false,
      pairedAny = false;
    walk: for (
      let before = this.history.firstPoints(arm, metric, 1, last)[0]?.step ?? Infinity, pass = 0;
      kept.length < this.window;
      pass++
    ) {
      const points = this.history.lastPoints(arm, metric, chunk, before);
      if (!points.length) break;
      const paired = this.paired(arm, points);
      read = true;
      pairedAny ||= paired.length > 0;
      if (!pairedAny && pass + 1 >= unpairedPasses) return null;
      for (let index = paired.length - 1; index >= 0 && kept.length < this.window; index--) {
        const point = paired[index];
        // Earlier points have less progress still.
        if (point.x < range.lo) break walk;
        if (point.x <= range.hi) kept.push(point);
      }
      before = points[0].step;
    }
    return pairedAny || !read ? kept.reverse() : null;
  }
  /**
   * The baseline's metric at each point's progress: an exact match takes that point, else the
   * line between its neighbours. Undefined where the baseline has no neighbour on one side.
   */
  private baselineAt(baseline: string, metric: string, points: Paired[]) {
    const xs = points.map((point) => point.x),
      low = Math.min(...xs),
      high = Math.max(...xs),
      // The progress records around those values, then the metric points just outside them.
      lowStep =
        this.key === '_step' ? low : this.history.stepAtValue(baseline, this.key, low, 'below'),
      highStep =
        this.key === '_step' ? high : this.history.stepAtValue(baseline, this.key, high, 'above'),
      from =
        lowStep === null
          ? -Infinity
          : (this.history.lastPoints(baseline, metric, 1, lowStep)[0]?.step ?? lowStep),
      to =
        highStep === null
          ? Infinity
          : (this.history.firstPoints(baseline, metric, 1, highStep)[0]?.step ?? highStep);
    const { steps, values } = this.history.series(baseline, metric, { lo: from, hi: to }),
      line = this.paired(
        baseline,
        Array.from(steps, (step, index) => ({ step, value: values[index] })),
      ).sort((a, b) => a.x - b.x || a.step - b.step);
    return xs.map((x) => {
      // The first point at or past x.
      let lo = 0,
        hi = line.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (line[mid].x < x) lo = mid + 1;
        else hi = mid;
      }
      const above = line[lo],
        below = line[lo - 1];
      if (above?.x === x) return above.value;
      if (!above || !below) return undefined;
      return below.value + ((above.value - below.value) * (x - below.x)) / (above.x - below.x);
    });
  }
}
