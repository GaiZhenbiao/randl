import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect as playwrightExpect } from '@playwright/test';
import { createServer } from '../backend/dist/server.js';
import { launchBrowser, listen } from './helpers.mjs';

// Each smoothing method visibly smooths at its default on steps far apart, on a custom
// metric X axis and on wall time; the editor offers per-method ranges and remembers values.
// npm run build && PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/path/to/chrome npm run test:smoothing
const expect = playwrightExpect.configure({ timeout: 10000 });
const directory = await mkdtemp(join(tmpdir(), 'randl-smoothing-'));
const checks = [];
let server, browser;
try {
  server = await createServer(directory);
  const run = await server.db.call('upsert', {
    entity: 'test',
    project: 'smoothing',
    name: 'noisy',
    displayName: 'Noisy run',
  });
  // Steps 1e7 apart with uneven gaps; global_step is a custom X near 1e9.
  const content = Array.from({ length: 160 }, (_, i) =>
    JSON.stringify({
      _step: i * 10_000_000 + (i % 3) * 2_000_000,
      _timestamp: 1_790_000_000 + i * 60 + (i % 4) * 7,
      global_step: 1_000_000_000 + i * 12_500_000,
      loss: Math.sin(i / 15) + (i % 2 ? 1 : -1),
    }),
  );
  await server.db.call('ingest', run.id, {
    files: { 'wandb-history.jsonl': { offset: 0, content } },
    complete: true,
  });
  const methods = ['ema', 'twema', 'gaussian', 'running'];
  const panels = [];
  for (const [axis, xAxis] of [
    ['step', '_step'],
    ['custom', 'global_step'],
    ['time', '_timestamp'],
  ])
    for (const method of methods)
      panels.push({
        id: `${axis}-${method}`,
        plugin: 'line',
        metric: 'loss',
        metrics: ['loss'],
        title: `${axis} ${method}`,
        section: axis,
        settings: { xAxis, smoothingMethod: method },
      });
  const view = await server.tools.execute('view_create', {
    project: 'test/smoothing',
    name: 'Smoothing',
    body: {
      generation: 'manual',
      panels,
      sections: ['step', 'custom', 'time'].map((id) => ({ id, name: id })),
      sectionLayouts: Object.fromEntries(
        ['step', 'custom', 'time'].map((id) => [id, { width: 340, height: 240, rows: 2 }]),
      ),
      visible: [run.id],
      solo: [],
    },
  });
  const base = await listen(server);
  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 }, locale: 'en-US' }),
    errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(base + '/test/smoothing/workspace?view=' + view.id);

  // Smoothed values come from the model; original values remain in the inspector only.
  async function traces(id) {
    const chart = page.locator(`[data-panel-id="${id}"] [_echarts_instance_]`);
    await expect(chart.locator('canvas').first()).toBeVisible();
    return chart.evaluate(async (host) => {
      const url = performance
        .getEntriesByType('resource')
        .map((e) => e.name)
        .find((n) => /\/assets\/engine-[^/]+\.js/.test(n));
      const mod = await import(url),
        instance = Object.values(mod)
          .find((v) => v?.getInstanceByDom)
          .getInstanceByDom(host);
      const series = instance.getOption().series.find((s) => s.randlKey);
      return { smoothed: series.data, hasOriginalMetadata: 'randlOriginal' in series };
    });
  }
  const roughness = (points) =>
    points.slice(1).reduce((sum, p, i) => sum + Math.abs(p[1] - points[i][1]), 0);
  const results = {};
  for (const panel of panels) {
    await page.locator(`[data-panel-id="${panel.id}"]`).scrollIntoViewIfNeeded();
    const { smoothed, hasOriginalMetadata } = await traces(panel.id);
    assert.equal(hasOriginalMetadata, false, 'ECharts must not clone inspector originals');
    const original = content.map((line) => {
      const row = JSON.parse(line);
      return [row._step, row.loss];
    });
    const host = page.locator(`[data-panel-id="${panel.id}"] [_echarts_instance_]`);
    await host.focus();
    await host.press('End');
    const last = original.at(-1)[1];
    const expected = new Intl.NumberFormat('en-US', {
      maximumFractionDigits: Math.max(
        1,
        Math.min(6, 7 - (Math.abs(last) >= 1 ? Math.floor(Math.log10(Math.abs(last))) + 1 : 0)),
      ),
    }).format(last);
    await expect(
      page.locator('.plot-inspector[data-local="true"]:not([hidden]) [data-label="Original"]'),
    ).toHaveText(expected);
    await host.press('Escape');
    assert.ok(original?.length > 100, panel.id);
    assert.equal(smoothed.length, original.length);
    const ratio = roughness(smoothed) / roughness(original);
    results[panel.id] = Number(ratio.toFixed(3));
    assert.ok(ratio < 0.5, `${panel.id} smooths visibly at its default (${ratio})`);
  }
  checks.push(
    'every method visibly smooths at its default on 1e7 steps, a custom X near 1e9 and wall time',
  );

  // The editor offers each method's range and default and remembers chosen values.
  await page.locator('main').evaluate((main) => (main.scrollTop = 0));
  const first = page.locator('[data-panel-id="step-ema"]');
  await first.hover();
  await first.getByRole('button', { name: 'Panel settings', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Panel settings', exact: true });
  await editor.getByRole('tab', { name: 'Smoothing', exact: true }).click();
  const method = editor.getByRole('combobox', { name: 'Smoothing method', exact: true });
  const slider = (name) => editor.getByRole('spinbutton', { name, exact: true });
  const range = async (name) =>
    slider(name).evaluate((input) => [Number(input.min), Number(input.max), Number(input.step)]);
  await expect(slider('Weight')).toHaveValue('0.6');
  assert.deepEqual(await range('Weight'), [0, 0.99, 0.01]);
  await method.selectOption('twema');
  await expect(slider('Weight')).toHaveValue('0.6');
  assert.deepEqual(await range('Weight'), [0, 0.99, 0.01]);
  await slider('Weight').fill('0.9');
  await slider('Weight').press('Tab');
  await method.selectOption('gaussian');
  await expect(slider('Standard deviation (points)')).toHaveValue('3');
  assert.deepEqual(await range('Standard deviation (points)'), [0.5, 50, 0.5]);
  await method.selectOption('running');
  await expect(slider('Window (points)')).toHaveValue('10');
  assert.deepEqual(await range('Window (points)'), [1, 500, 1]);
  await method.selectOption('twema');
  await expect(slider('Weight')).toHaveValue('0.9');
  await editor.getByRole('button', { name: 'Save panel', exact: true }).click();
  await expect
    .poll(async () => {
      const stored = await server.tools.execute('view_get', { id: view.id });
      return stored.body.panels.find((p) => p.id === 'step-ema').settings;
    })
    .toMatchObject({ smoothingMethod: 'twema', smoothingValue: 0.9 });
  checks.push('editor ranges and defaults per method; a chosen value returns when switching back');

  // A downsampled skewed metric (about 0.59, and 1–6 in one row of twenty) is smoothed from
  // its bucket means, so the line sits at the data's mean; the original trace keeps spikes.
  const skewed = await server.db.call('upsert', {
    entity: 'test',
    project: 'skewed',
    name: 'skewed',
    displayName: 'Skewed run',
  });
  let seed = 7;
  const next = () => (seed = (seed * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32;
  const skewedRows = Array.from({ length: 20_000 }, (_, i) => ({
    _step: i,
    seconds: next() < 0.05 ? 1 + 5 * next() : 0.58 + 0.02 * next(),
  }));
  await server.db.call('ingest', skewed.id, {
    files: {
      'wandb-history.jsonl': { offset: 0, content: skewedRows.map((row) => JSON.stringify(row)) },
    },
    complete: true,
  });
  const skewedView = await server.tools.execute('view_create', {
    project: 'test/skewed',
    name: 'Skewed',
    body: {
      generation: 'manual',
      panels: [
        {
          id: 'skewed-ema',
          plugin: 'line',
          metric: 'seconds',
          metrics: ['seconds'],
          title: 'Skewed',
          section: 'skewed',
          settings: { smoothingMethod: 'ema', smoothingValue: 0.95, showOriginal: true },
        },
      ],
      sections: [{ id: 'skewed', name: 'skewed' }],
      sectionLayouts: { skewed: { width: 340, height: 240, rows: 1 } },
      visible: [skewed.id],
      solo: [],
    },
  });
  await page.goto(base + '/test/skewed/workspace?view=' + skewedView.id);
  const skewedChart = page.locator('[data-panel-id="skewed-ema"] [_echarts_instance_]');
  await expect(skewedChart.locator('canvas').first()).toBeVisible();
  const drawn = await skewedChart.evaluate(async (host) => {
    const url = performance
      .getEntriesByType('resource')
      .map((e) => e.name)
      .find((n) => /\/assets\/engine-[^/]+\.js/.test(n));
    const mod = await import(url),
      series = Object.values(mod)
        .find((v) => v?.getInstanceByDom)
        .getInstanceByDom(host)
        .getOption().series;
    return {
      smoothed: series.find((s) => s.randlKey).data,
      original: series.find((s) => !s.randlKey && s.silent).data,
    };
  });
  const truth = skewedRows.slice(10_000).reduce((sum, row) => sum + row.seconds, 0) / 10_000;
  const tail = drawn.smoothed.slice(Math.floor(drawn.smoothed.length / 2)),
    level = tail.reduce((sum, p) => sum + p[1], 0) / tail.length;
  assert.ok(drawn.smoothed.length < drawn.original.length, 'smoothed from bucket means');
  assert.ok(Math.abs(level / truth - 1) < 0.05, `smoothed ${level} vs mean ${truth}`);
  assert.ok(Math.max(...drawn.original.map((p) => p[1])) > 5, 'original trace keeps spikes');
  checks.push(
    `a downsampled skewed metric smooths to its mean (${level.toFixed(3)} vs ${truth.toFixed(3)})`,
  );

  // Hover names the unsmoothed column by what it holds: downsampled, the bucket means the line
  // is smoothed from. A run too short to fill a bucket keeps its points, which are its means.
  async function seriesOf(chart) {
    await expect(chart.locator('canvas').first()).toBeVisible();
    return chart.evaluate(async (host) => {
      const url = performance
        .getEntriesByType('resource')
        .map((e) => e.name)
        .find((n) => /\/assets\/engine-[^/]+\.js/.test(n));
      const mod = await import(url);
      return Object.values(mod)
        .find((v) => v?.getInstanceByDom)
        .getInstanceByDom(host)
        .getOption()
        .series.filter((s) => s.randlKey)
        .map((s) => ({ key: s.randlKey, data: s.data }));
    });
  }
  const popupColumns = page.locator(
    '.plot-inspector[data-local="true"]:not([hidden]) .plot-inspector-columns',
  );
  await skewedChart.focus();
  await skewedChart.press('End');
  await expect(popupColumns).toHaveText(/Smoothed\s*Bucket mean/);
  await skewedChart.press('Escape');
  checks.push("hover labels a downsampled run's unsmoothed values as bucket means");
  const short = await server.db.call('upsert', {
    entity: 'test',
    project: 'skewed',
    name: 'short',
    displayName: 'Short run',
  });
  await server.db.call('ingest', short.id, {
    files: {
      'wandb-history.jsonl': {
        offset: 0,
        content: Array.from({ length: 50 }, (_, i) =>
          JSON.stringify({ _step: i * 408, seconds: 0.6 + (i % 2) * 0.1 }),
        ),
      },
    },
    complete: true,
  });
  const mixedView = await server.tools.execute('view_create', {
    project: 'test/skewed',
    name: 'Mixed',
    body: { ...skewedView.body, visible: [skewed.id, short.id] },
  });
  await page.goto(base + '/test/skewed/workspace?view=' + mixedView.id);
  const mixedChart = page.locator('[data-panel-id="skewed-ema"] [_echarts_instance_]');
  await expect.poll(async () => (await seriesOf(mixedChart)).length).toBe(2);
  await mixedChart.focus();
  await mixedChart.press('End');
  await expect(
    page.locator('.plot-inspector[data-local="true"]:not([hidden]) .plot-inspector-row'),
  ).toHaveCount(2);
  await expect(popupColumns).toHaveText(/Smoothed\s*Bucket mean/);
  await mixedChart.press('Escape');
  checks.push('a run too short to have means keeps the bucket mean label');

  // Each run is smoothed over its own point spacing: a run logged ten times less often over a
  // ten times longer X range leaves another run's X-aware smoothing unchanged.
  const pair = [];
  for (const [name, every] of [
    ['dense', 1],
    ['sparse', 10],
  ]) {
    const item = await server.db.call('upsert', {
      entity: 'test',
      project: 'pair',
      name,
      displayName: name,
    });
    await server.db.call('ingest', item.id, {
      files: {
        'wandb-history.jsonl': {
          offset: 0,
          content: Array.from({ length: 300 }, (_, i) =>
            JSON.stringify({ _step: i * every, loss: Math.sin(i / 15) + (i % 2 ? 1 : -1) }),
          ),
        },
      },
      complete: true,
    });
    pair.push(item.id);
  }
  const pairBody = (visible) => ({
    generation: 'manual',
    panels: ['twema', 'gaussian'].map((method) => ({
      id: 'pair-' + method,
      plugin: 'line',
      metric: 'loss',
      metrics: ['loss'],
      title: method,
      section: 'pair',
      settings: { smoothingMethod: method, resolution: 'full' },
    })),
    sections: [{ id: 'pair', name: 'pair' }],
    sectionLayouts: { pair: { width: 340, height: 240, rows: 1 } },
    visible,
    solo: [],
  });
  const denseLines = {};
  for (const visible of [[pair[0]], pair]) {
    const pairView = await server.tools.execute('view_create', {
      project: 'test/pair',
      name: 'Pair ' + visible.length,
      body: pairBody(visible),
    });
    await page.goto(base + '/test/pair/workspace?view=' + pairView.id);
    for (const method of ['twema', 'gaussian']) {
      const chart = page.locator(`[data-panel-id="pair-${method}"] [_echarts_instance_]`);
      await expect.poll(async () => (await seriesOf(chart)).length).toBe(visible.length);
      const dense = (await seriesOf(chart)).find((s) => s.key === pair[0] + ':loss').data;
      assert.equal(dense.length, 300, `${method}: the dense run is not downsampled`);
      if (visible.length === 1) denseLines[method] = dense;
      else assert.deepEqual(dense, denseLines[method], `${method}: another run changed it`);
    }
  }
  checks.push('twema and Gaussian smooth each run over its own point spacing');

  // With many runs the original traces recede beneath every smoothed line, and a highlighted
  // run's original trace comes back.
  const crowd = [];
  for (let r = 0; r < 40; r++) {
    const noisy = await server.db.call('upsert', {
      entity: 'test',
      project: 'crowd',
      name: 'r' + r,
      displayName: 'Run ' + r,
    });
    await server.db.call('ingest', noisy.id, {
      files: {
        'wandb-history.jsonl': {
          offset: 0,
          content: Array.from({ length: 80 }, (_, i) =>
            JSON.stringify({ _step: i, bias: (i % 2 ? 1 : -1) * 0.9 + r / 100 }),
          ),
        },
      },
      complete: true,
    });
    crowd.push(noisy.id);
  }
  const crowdView = await server.tools.execute('view_create', {
    project: 'test/crowd',
    name: 'Crowd',
    body: {
      generation: 'manual',
      panels: [
        {
          id: 'crowd-bias',
          plugin: 'line',
          metric: 'bias',
          metrics: ['bias'],
          title: 'Bias',
          section: 'crowd',
          settings: { smoothingMethod: 'twema', smoothingValue: 0.9, showOriginal: true },
        },
      ],
      sections: [{ id: 'crowd', name: 'crowd' }],
      sectionLayouts: { crowd: { width: 600, height: 300, rows: 1 } },
      visible: crowd,
      solo: [],
    },
  });
  await page.goto(base + '/test/crowd/workspace?view=' + crowdView.id);
  const crowdChart = page.locator('[data-panel-id="crowd-bias"] [_echarts_instance_]');
  await expect(crowdChart.locator('canvas').first()).toBeVisible();
  await expect
    .poll(() =>
      crowdChart.evaluate(async (host) => {
        const url = performance
          .getEntriesByType('resource')
          .map((e) => e.name)
          .find((n) => /\/assets\/engine-[^/]+\.js/.test(n));
        const mod = await import(url);
        return mod[Object.keys(mod).find((key) => mod[key]?.getInstanceByDom)]
          .getInstanceByDom(host)
          .getOption()
          .series.filter((s) => s.randlKey).length;
      }),
    )
    .toBe(40);
  const styles = await crowdChart.evaluate(async (host) => {
    const url = performance
      .getEntriesByType('resource')
      .map((e) => e.name)
      .find((n) => /\/assets\/engine-[^/]+\.js/.test(n));
    const mod = await import(url),
      series = Object.values(mod)
        .find((v) => v?.getInstanceByDom)
        .getInstanceByDom(host)
        .getOption().series;
    const originals = series.filter((s) => !s.randlKey && s.silent),
      smoothed = series.filter((s) => s.randlKey);
    return {
      opacity: originals[0].lineStyle.opacity,
      color: originals[0].lineStyle.color,
      lifted: originals[0].emphasis.lineStyle.opacity,
      runColor: smoothed[0].itemStyle.color,
      below: Math.max(...originals.map((s) => s.z)) < Math.min(...smoothed.map((s) => s.z)),
    };
  });
  assert.ok(styles.opacity <= 0.1, 'many original traces recede: ' + styles.opacity);
  assert.ok(styles.below, 'original traces sit beneath every smoothed line');
  assert.notEqual(styles.color, styles.runColor, 'original traces are lightened');
  assert.ok(styles.lifted > styles.opacity * 3, 'a highlighted run lifts its original trace');
  checks.push(
    `with 40 runs original traces recede to ${styles.opacity.toFixed(3)}, lightened and beneath the smoothed lines`,
  );
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ checks, roughnessRatios: results, errors }, null, 2));
} catch (error) {
  console.error({ checks });
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server?.app.close();
  await rm(directory, { recursive: true, force: true });
}
