import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect as baseExpect } from '@playwright/test';
import { createServer } from '../backend/dist/server.js';
import { launchBrowser, listen } from './helpers.mjs';
// The Studies page with a synthetic project: status tabs with counts, the area filter and
// search, a study's dossier (header pills, the current state edited in place, its baseline
// first, then arms with their change, parent, result and deltas at matched updates and a
// queued plan, config changes in a popover, arm visibility, one chart, verdict pills, metric
// formats, attached diagnostics, notes edited in place with a conflict, concluding and
// distilling a claim), and the bridges from Lineage and the run page.
const expect = baseExpect.configure({ timeout: 10000 });
const directory = await mkdtemp(join(tmpdir(), 'randl-studies-browser-'));
let server, browser;
const checks = [],
  errors = [];
// Steps that open another agent's page (Plans, Knowledge) only check the URL they reach.
let elsewhere = false;
try {
  server = await createServer(directory);
  const origin = await listen(server);
  const project = 'test/studies';
  const call = (name, payload) => server.tools.execute(name, payload);
  const metric = 'audit/rate';
  const seed = async (name, { lineage = {}, values = [], state = 'finished', jobType } = {}) => {
    const run = await server.db.call('upsert', {
      entity: 'test',
      project: 'studies',
      name,
      displayName: name,
      state,
      ...(jobType ? { jobType } : {}),
      config: { lineage: { value: lineage }, width: { value: lineage.width ?? 1 } },
    });
    if (values.length)
      await server.db.call('ingest', run.id, {
        files: {
          'wandb-history.jsonl': {
            offset: 0,
            content: values.map((value, index) =>
              JSON.stringify({
                _step: index,
                update: (index + 1) * 100,
                [metric]: value,
                loss: 1 - value,
              }),
            ),
          },
        },
        ...(state === 'running' ? {} : { complete: true }),
      });
    return run.id;
  };
  const base = await seed('v1_base', { lineage: { parent: null }, values: [0.4, 0.5, 0.6] });
  const wide = await seed('v2_wide', {
    lineage: {
      parent: { run_id: 'v1_base', update: 300 },
      study: 'wider-heads',
      width: 2,
      change: 'Wider heads, width 2',
      result: 'Holds more boxes',
    },
    values: [0.5, 0.6, 0.8],
  });
  // v3 grows from v2, so its changes are shown against v2 first; its lineage block rejects it.
  const slow = await seed('v3_slow', {
    lineage: {
      parent: { run_id: 'v2_wide', update: 300 },
      study: 'wider-heads',
      width: 3,
      verdict: { status: 'rejected', reason: 'Slower to converge' },
    },
    values: [0.3, 0.4, 0.5],
    state: 'running',
  });
  const audit = await seed('eval_v2', { jobType: 'evaluation' });
  // Settings need the project, which its first run creates.
  await call('project_areas_update', { id: project, areas: ['Model', 'Optimizer'] });
  await call('project_lineage_settings_update', {
    id: project,
    metric,
    goal: 'max',
    window: 2,
    progressKey: 'update',
  });
  await call('study_save', {
    project,
    id: 'wider-heads',
    title: 'Wider heads hold more boxes',
    area: 'Model',
    status: 'active',
    hypothesis: 'A wider head keeps more boxes in view.',
    baseline: base,
    runs: [{ run: audit, note: 'Video audit of v2' }],
  });
  // The sort check below needs deeper-trunk created and changed after wider-heads.
  await new Promise((resolve) => setTimeout(resolve, 20));
  await call('study_save', {
    project,
    id: 'deeper-trunk',
    title: 'Deeper trunk',
    status: 'active',
  });
  await call('study_save', {
    project,
    id: 'cosine-lr',
    title: 'Cosine learning rate',
    area: 'Optimizer',
    status: 'backlog',
    priority: 'high',
    waits_on: [{ kind: 'run', id: wide }],
  });
  await call('study_save', { project, id: 'parked-one', title: 'Parked idea', status: 'parked' });
  await call('study_save', {
    project,
    id: 'old-heads',
    title: 'Narrow heads',
    area: 'Model',
    status: 'concluded',
    outcome: 'ruled_out',
  });
  await call('plan_save', { project, id: 'v4-next', name: 'v4_next', study: 'wider-heads' });

  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (error) => elsewhere || errors.push(String(error)));
  page.on(
    'console',
    (message) => elsewhere || (message.type() === 'error' && errors.push(message.text())),
  );
  const leave = async (url) => {
    elsewhere = false;
    await page.goto(url);
  };

  // Tabs with counts, the area filter and search.
  await page.goto(`${origin}/${project}/studies`);
  const controls = page.getByRole('group', { name: 'Search and filter studies' });
  for (const name of ['Active (2)', 'Backlog (1)', 'Parked (1)', 'Concluded (1)'])
    await expect(controls.getByRole('tab', { name })).toBeVisible();
  const rows = page.locator('.studies-row');
  await expect(rows).toHaveCount(2);
  const wideRow = rows.filter({ hasText: 'Wider heads hold more boxes' });
  await expect(wideRow).toContainText('1 running');
  await expect(wideRow).toContainText('1 queued');
  await expect(wideRow).toContainText('vs v1_base');
  await controls.getByRole('tab', { name: 'Backlog (1)' }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('High priority');
  await expect(rows.first()).toContainText('Ready');
  await expect(page).toHaveURL(/status=backlog/);
  await controls.getByRole('combobox', { name: 'Area' }).selectOption({ label: 'Model' });
  await expect(page.locator('.studies-list')).toContainText('No studies match');
  await controls.getByRole('combobox', { name: 'Area' }).selectOption({ label: 'Optimizer' });
  await expect(rows).toHaveCount(1);
  await controls.getByRole('combobox', { name: 'Area' }).selectOption({ label: 'All areas' });
  await controls.getByRole('tab', { name: 'Active (2)' }).click();
  await page.locator('.page-rail-search .bx--search-magnifier').click();
  await controls.getByRole('searchbox', { name: 'Search studies' }).fill('trunk');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Deeper trunk');
  await controls.getByRole('searchbox', { name: 'Search studies' }).fill('');
  await expect(rows).toHaveCount(2);
  // Keyboard: arrows move through the list and open each study.
  const studyParam = () => new URL(page.url()).searchParams.get('study');
  await rows.first().click();
  await expect.poll(studyParam).not.toBeNull();
  const first = studyParam();
  await rows.first().focus();
  await page.keyboard.press('ArrowDown');
  await expect.poll(studyParam).not.toBe(first);
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect.poll(studyParam).toBe(first);
  // ?status= opens on that tab.
  await page.goto(`${origin}/${project}/studies?status=concluded`);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Narrow heads');
  checks.push(
    'Tabs count studies by status; area, search, ?status= and arrow keys narrow and move',
  );

  // The sort button orders a tab by creation or last change, kept in ?sort= across a reload.
  await page.goto(`${origin}/${project}/studies`);
  const titles = () => page.locator('.studies-row-title').allTextContents();
  const sortButton = page.locator('.studies-list-bar').getByRole('button', { name: 'Sort' });
  await expect(sortButton).toHaveAttribute('title', 'Sort: Default order');
  await expect.poll(titles).toEqual(['Deeper trunk', 'Wider heads hold more boxes']);
  await sortButton.click();
  const sortDialog = page.getByRole('dialog', { name: 'Sort studies' });
  await expect(sortDialog.getByRole('combobox', { name: 'Order' })).toBeDisabled();
  await sortDialog.getByRole('combobox', { name: 'Sort by' }).selectOption({ label: 'Created' });
  await sortDialog.getByRole('combobox', { name: 'Order' }).selectOption({ label: 'Oldest first' });
  await expect.poll(titles).toEqual(['Wider heads hold more boxes', 'Deeper trunk']);
  await expect(rows.first()).toContainText('Created ');
  await expect(sortButton).toHaveAttribute('title', 'Sort: Created, Oldest first');
  await expect(page.locator('.studies-list-bar .list-sort-dot')).toBeVisible();
  await expect.poll(() => new URL(page.url()).searchParams.get('sort')).toBe('created:asc');
  await page.reload();
  await expect.poll(titles).toEqual(['Wider heads hold more boxes', 'Deeper trunk']);
  await sortButton.click();
  await sortDialog
    .getByRole('combobox', { name: 'Sort by' })
    .selectOption({ label: 'Default order' });
  await expect.poll(titles).toEqual(['Deeper trunk', 'Wider heads hold more boxes']);
  await expect.poll(() => new URL(page.url()).searchParams.get('sort')).toBeNull();
  await page.keyboard.press('Escape');
  checks.push('The sort button orders studies by creation or last change and keeps it in ?sort=');

  // A backlog study's waits-on items show whether each is met and open where they live.
  await page.goto(`${origin}/${project}/studies?study=cosine-lr`);
  const waits = page.locator('.studies-waits li');
  await expect(waits).toHaveCount(1);
  await expect(waits).toHaveClass(/met/);
  await waits.getByRole('button', { name: 'v2_wide' }).click();
  await expect(page).toHaveURL(new RegExp(`/${project}/runs/v2_wide`));
  checks.push('Waits-on items show met state and open their run');

  // A study opened by link: the baseline first, the arms with deltas, then the queued plan.
  await page.goto(`${origin}/${project}/studies?study=wider-heads`);
  const dossier = page.locator('.studies-study');
  await expect(dossier.locator('#studies-title')).toHaveText('Wider heads hold more boxes');
  await expect(controls.getByRole('tab', { name: 'Active (2)' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  const armRows = dossier.locator('.studies-arms tbody tr');
  await expect(armRows).toHaveCount(4);
  await expect(armRows.nth(0)).toContainText('v1_base');
  await expect(armRows.nth(0)).toContainText('Baseline');
  await expect(armRows.nth(3)).toContainText('v4_next');
  await expect(armRows.nth(3)).toContainText(/Queued|Planned/);
  const wideArm = dossier.locator(`tr[data-arm="${wide}"]`),
    slowArm = dossier.locator(`tr[data-arm="${slow}"]`);
  // Deltas are matched by progress: the arm's last points against the baseline at the same update.
  await expect(wideArm.locator('.studies-delta')).toHaveText('+0.15 @ u300');
  await expect(wideArm.locator('.studies-delta')).toHaveClass(/better/);
  await expect(wideArm.locator('.studies-delta')).toHaveAttribute('title', /matched update 300/);
  await expect(slowArm.locator('.studies-delta')).toHaveText('−0.1 @ u300');
  await expect(slowArm.locator('.studies-delta')).toHaveClass(/worse/);
  // The change, the parent cue and the result stand in for raw config keys.
  await expect(wideArm.locator('.studies-change-text')).toHaveText('Wider heads, width 2');
  await expect(wideArm.locator('.studies-arm-sub')).toHaveText('from v1_base @ u300');
  await expect(wideArm.locator('.studies-arm-result')).toHaveText('Holds more boxes');
  await expect(slowArm.locator('.studies-arm-sub')).toHaveText('from v2_wide @ u300');
  await expect(slowArm.locator('.studies-arm-sub a')).toHaveAttribute('href', /runs\/v2_wide/);
  // A running arm that logs more history updates in place, chart included.
  const live = await server.app.inject({
    method: 'POST',
    url: '/files/' + slow + '/file_stream',
    payload: {
      files: {
        'wandb-history.jsonl': {
          offset: 3,
          content: [0.9, 0.9].map((value, index) =>
            JSON.stringify({
              _step: 3 + index,
              update: 400 + index * 100,
              [metric]: value,
              loss: 1 - value,
            }),
          ),
        },
      },
    },
  });
  assert.equal(live.statusCode, 200);
  // The recent mean follows the new points; the delta stays at the last update the baseline
  // reached, so it does not move.
  await expect(slowArm.locator('td.studies-num > span').first()).toHaveText('0.9', {
    timeout: 20000,
  });
  await expect(slowArm.locator('.studies-delta')).toHaveText('−0.1 @ u300');
  await expect(dossier.locator('.studies-panels canvas').first()).toBeVisible();
  await expect(dossier.locator('.studies-waits')).toHaveCount(0);
  checks.push(
    'The dossier lists the baseline first, arms with change, parent, result and deltas at a matched update, then the queued plan; a running arm updates live',
  );

  // Config changes open in a popover: against the parent arm first, then the baseline.
  await expect(wideArm.locator('.studies-keys')).toHaveText(/^\d+ keys?$/);
  await slowArm.locator('.studies-keys').click();
  const changes = page.getByRole('dialog', { name: 'Config changes of v3_slow' });
  await expect(slowArm.locator('.studies-keys')).toHaveText(/^\d+ keys? vs parent$/);
  const widthChange = changes.locator('li', { hasText: /^width/ });
  await expect(widthChange.locator('.studies-change-values')).toHaveText('2→3');
  await changes.getByRole('tab', { name: 'vs baseline v1_base' }).click();
  await expect(widthChange.locator('.studies-change-values')).toHaveText('1→3');
  await page.keyboard.press('Escape');
  await expect(changes).toBeHidden();
  checks.push(
    'An arm’s config changes open against its parent arm, with the baseline a switch away',
  );

  // Header pills change status, area and priority from small menus.
  await expect(dossier.getByRole('button', { name: 'Status: Active' })).toBeVisible();
  await dossier.getByRole('button', { name: 'Area: Model' }).click();
  await page.getByRole('menuitem', { name: 'Optimizer' }).click();
  await expect(dossier.getByRole('button', { name: 'Area: Optimizer' })).toBeVisible();
  await dossier.getByRole('button', { name: 'Priority: Medium priority' }).click();
  await page.getByRole('menuitem', { name: 'High priority' }).click();
  await expect(dossier.getByRole('button', { name: 'Priority: High priority' })).toBeVisible();
  let stored = (await call('study_get', { project, id: 'wider-heads' })).study;
  assert.equal(stored.area, 'Optimizer');
  assert.equal(stored.priority, 'high');
  await dossier.getByRole('button', { name: 'Area: Optimizer' }).click();
  await page.getByRole('menuitem', { name: 'Model' }).click();
  await expect(dossier.getByRole('button', { name: 'Area: Model' })).toBeVisible();
  checks.push('Header pills change the area and priority from their menus');

  // The current state sits at the top and is edited in place.
  const callout = dossier.locator('.studies-callout');
  await expect(callout).toContainText('No current state yet');
  await callout.getByRole('button', { name: 'Edit current state' }).first().click();
  await callout.getByRole('textbox').fill('v2_wide holds **more** boxes so far.');
  await callout.getByRole('button', { name: 'Save current state' }).click();
  await expect(callout.locator('strong')).toHaveText('more');
  await expect(callout.locator('a[data-ref-kind="run"]')).toHaveText('v2_wide');
  stored = (await call('study_get', { project, id: 'wider-heads' })).study;
  assert.equal(stored.summary, 'v2_wide holds **more** boxes so far.');
  checks.push('The current state renders as linked Markdown at the top and saves in place');

  // The report's panels: one line chart per pinned metric, drawing the baseline and the arms
  // shown in the table.
  const panels = dossier.locator('.studies-panels');
  const ratePanel = panels.locator('[data-report-panel="audit-rate"]');
  await expect(panels.locator('[data-report-panel]')).toHaveCount(1);
  await expect(ratePanel.locator('canvas').first()).toBeVisible();
  const seriesNames = () =>
    ratePanel.locator('[_echarts_instance_]').evaluate(async (host) => {
      const url = performance
        .getEntriesByType('resource')
        .map((entry) => entry.name)
        .find((name) => /\/assets\/engine-[^/]+\.js/.test(name));
      const module = await import(url);
      const instance = Object.values(module)
        .find((value) => value?.getInstanceByDom)
        .getInstanceByDom(host);
      return instance
        .getOption()
        .series.map((item) => String(item.name))
        .filter((name) => /^v\d_/.test(name))
        .sort();
    });
  await expect.poll(seriesNames).toEqual(['v1_base', 'v2_wide', 'v3_slow']);

  // Visibility: Hide rejected unticks the rejected arm, kept per study in this browser.
  const hiddenKey = `randl:study-hidden:${project}:wider-heads`;
  const slowShown = slowArm.getByRole('checkbox', { name: 'Show v3_slow in the chart' });
  await expect(slowShown).toBeChecked();
  await dossier.getByRole('button', { name: 'Hide rejected' }).click();
  await expect(slowShown).not.toBeChecked();
  await expect(slowArm).toHaveClass(/hidden-arm/);
  await expect.poll(seriesNames).toEqual(['v1_base', 'v2_wide']);
  await expect(dossier.getByRole('button', { name: 'Hide rejected' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  assert.deepEqual(JSON.parse(await page.evaluate((key) => localStorage.getItem(key), hiddenKey)), [
    slow,
  ]);
  await page.reload();
  await expect(slowShown).not.toBeChecked();
  await dossier.getByRole('button', { name: 'All', exact: true }).click();
  await expect(slowShown).toBeChecked();
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), hiddenKey), null);
  await wideArm.getByRole('checkbox', { name: 'Show v2_wide in the chart' }).uncheck();
  assert.deepEqual(JSON.parse(await page.evaluate((key) => localStorage.getItem(key), hiddenKey)), [
    wide,
  ]);
  await wideArm.getByRole('checkbox', { name: 'Show v2_wide in the chart' }).check();
  await expect.poll(seriesNames).toEqual(['v1_base', 'v2_wide', 'v3_slow']);
  checks.push(
    'Arm checkboxes and Hide rejected or All choose the arms the panels draw, kept in localStorage',
  );

  // Hover coupling: a run hovered in a panel highlights its row; leaving clears it. A row the
  // pointer is on publishes its own run, so it is not marked as focused from elsewhere.
  const focusedRows = dossier.locator('.studies-arms tr.focused');
  await expect(focusedRows).toHaveCount(0);
  const box = await ratePanel.locator('canvas').first().boundingBox();
  let hovered = null;
  for (const y of [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]) {
    for (const x of [0.85, 0.6, 0.4]) {
      await page.mouse.move(box.x + box.width * x, box.y + box.height * y);
      await page.waitForTimeout(60);
      if ((await focusedRows.count()) === 1) {
        hovered = await focusedRows.getAttribute('data-arm');
        break;
      }
    }
    if (hovered) break;
  }
  assert.ok([base, wide, slow].includes(hovered), `a panel hover focuses a row: ${hovered}`);
  await page.mouse.move(2, 2);
  await expect(focusedRows).toHaveCount(0);
  await wideArm.hover();
  await page.waitForTimeout(100);
  await expect(focusedRows).toHaveCount(0);
  await page.mouse.move(2, 2);
  checks.push('Hovering a run in a panel highlights its arm row');

  // Pinning a second metric adds its default chart.
  await dossier.getByRole('button', { name: 'Pinned metrics' }).click();
  const pins = page.getByRole('dialog', { name: 'Pinned metrics' });
  await pins.getByRole('combobox', { name: 'Pin a metric' }).fill('loss');
  await page.getByRole('option', { name: 'loss' }).click();
  await expect(panels.locator('[data-report-panel="loss"]')).toHaveCount(1);
  assert.deepEqual((await call('study_get', { project, id: 'wider-heads' })).study.metrics, [
    metric,
    'loss',
  ]);
  await page.keyboard.press('Escape');
  await expect(panels.locator('[data-report-panel="loss"] .chart-title')).toHaveText('loss');
  checks.push('Pinning a metric adds its default chart to the panels');

  // Add panel stores the default charts first, so they stay beside the new one.
  await panels.getByRole('button', { name: 'Add panel', exact: true }).click();
  const added = page.getByRole('dialog', { name: 'Add panel', exact: true });
  await expect(added.locator('.metric-picker')).toHaveAttribute('aria-busy', 'false');
  await added.getByRole('combobox', { name: 'Y metrics', exact: true }).fill('update');
  await page.getByRole('option', { name: 'update', exact: true }).click();
  await page.keyboard.press('Escape');
  await added.getByRole('button', { name: 'Save panel', exact: true }).click();
  await expect(panels.locator('[data-report-panel]')).toHaveCount(3);
  assert.deepEqual(
    (await call('study_get', { project, id: 'wider-heads' })).study.panels.map((item) => item.id),
    ['audit-rate', 'loss', 'update'],
  );
  checks.push('Add panel stores the default charts first and adds the new panel after them');

  // A verdict is the run's verdict:* tag, set from the verdict pill's menu; a lineage verdict's
  // reason is the pill's title.
  await expect(slowArm.getByRole('button', { name: /^Verdict of v3_slow/ })).toHaveText('Rejected');
  await expect(slowArm.getByRole('button', { name: /^Verdict of v3_slow/ })).toHaveAttribute(
    'title',
    'Slower to converge',
  );
  await wideArm.getByRole('button', { name: 'Verdict of v2_wide: No verdict' }).click();
  await page.getByRole('menuitem', { name: 'Adopted' }).click();
  await expect
    .poll(async () => {
      const { nodes } = await call('project_lineage', { id: project });
      return nodes.find((node) => node.id === wide).verdict;
    })
    .toBe('adopted');
  await expect(wideArm.getByRole('button', { name: /^Verdict of v2_wide/ })).toHaveText('Adopted');
  checks.push('The verdict pill sets the run’s verdict tag and shows a lineage verdict’s reason');

  // Metric formats: a percent format shows the values and deltas as percentages.
  await dossier.getByRole('button', { name: 'Pinned metrics' }).click();
  const formats = page.getByRole('dialog', { name: 'Pinned metrics' });
  await formats
    .locator('li', { hasText: metric })
    .getByRole('combobox', { name: 'Format' })
    .selectOption('percent');
  await expect(wideArm.locator('.studies-delta').first()).toHaveText('+15% @ u300');
  await formats
    .locator('li', { hasText: metric })
    .getByRole('combobox', { name: 'Goal' })
    .selectOption('min');
  await expect(wideArm.locator('.studies-delta').first()).toHaveClass(/worse/);
  assert.deepEqual(
    (await call('study_get', { project, id: 'wider-heads' })).study.metric_options[metric],
    { format: 'percent', goal: 'min' },
  );
  await page.keyboard.press('Escape');
  checks.push('Metric options set a percent format and a goal that colors the deltas');

  // Attached diagnostics fold away; they detach from their menu and attach from a picker.
  const evidence = dossier.locator('.studies-evidence');
  await evidence.getByRole('button', { name: '1 diagnostic or evidence run' }).click();
  await expect(evidence).toContainText('eval_v2');
  await expect(evidence).toContainText('Video audit of v2');
  await evidence.getByRole('button', { name: 'Actions for eval_v2' }).click();
  await page.getByRole('menuitem', { name: 'Detach from study' }).click();
  await expect(evidence).toHaveCount(0);
  await dossier.getByRole('button', { name: 'Attach run or diagnostic' }).click();
  const picker = page.getByRole('dialog', { name: 'Attach a run or diagnostic' });
  await picker.getByRole('combobox', { name: 'Run' }).fill('eval');
  await page.getByRole('option', { name: 'eval_v2' }).click();
  await picker.getByRole('button', { name: 'Attach run' }).click();
  await expect(picker).toBeHidden();
  await expect(evidence).toHaveCount(1);
  checks.push('Diagnostics detach from a row menu and attach again from a run picker');

  // Notes: edited in place; a newer version refuses the save, keeps the draft, and reloads.
  const notes = dossier.locator('.studies-notes');
  await notes.getByRole('button', { name: 'Edit notes' }).click();
  await notes.getByRole('textbox').fill('Width **2** helps.');
  await notes.getByRole('button', { name: 'Save notes' }).click();
  await expect(notes.locator('strong')).toHaveText('2');
  await notes.getByRole('button', { name: 'Edit notes' }).click();
  await notes.getByRole('textbox').fill('Width 2 helps; width 3 is slower.');
  await call('study_save', { project, id: 'wider-heads', hypothesis: 'Changed elsewhere.' });
  await notes.getByRole('button', { name: 'Save notes' }).click();
  await expect(dossier.getByText('This study changed')).toBeVisible();
  await expect(notes.getByRole('textbox')).toHaveValue('Width 2 helps; width 3 is slower.');
  await dossier.getByRole('button', { name: 'Reload study' }).click();
  await expect(dossier.locator('.studies-summary')).toContainText('Changed elsewhere.');
  await notes.getByRole('button', { name: 'Save notes' }).click();
  await expect(notes).toContainText('width 3 is slower');
  assert.equal(
    (await call('study_get', { project, id: 'wider-heads' })).study.hypothesis,
    'Changed elsewhere.',
  );
  checks.push('Notes edit in place; a conflicting save keeps the draft and saves after Reload');

  // A `::panel[ID]` line embeds that panel in the notes, not again in the grid; run names link.
  await call('study_save', {
    project,
    id: 'wider-heads',
    notes: 'Before the chart, v3_slow lags.\n\n::panel[update]\n\nAfter the chart.',
  });
  await page.reload();
  await expect(notes.locator('[data-report-panel="update"] [data-panel-id]')).toHaveCount(1);
  await expect(panels.locator('[data-report-panel="update"]')).toHaveCount(0);
  await expect(panels.locator('[data-report-panel]')).toHaveCount(2);
  await notes.locator('a[data-ref-kind="run"]', { hasText: 'v3_slow' }).click();
  await expect(page).toHaveURL(new RegExp(`/${project}/runs/v3_slow`));
  await page.goto(`${origin}/${project}/studies?study=wider-heads`);
  checks.push('Notes embed panels by ID and link run names to their runs');

  // Queue plan opens the Plans page's editor for this study.
  elsewhere = true;
  await dossier.getByRole('button', { name: 'Queue plan' }).click();
  // The Plans page takes `?queue=` off the URL and opens its editor on a new plan.
  await expect(page).toHaveURL(new RegExp(`/${project}/plans$`));
  await expect(page.getByRole('dialog', { name: /plan/i })).toBeVisible();
  await leave(`${origin}/${project}/studies?study=wider-heads`);
  checks.push('Queue plan opens the Plans editor on a new plan for the study');

  // Concluding asks for the outcome and decision, then offers to distill a claim.
  await dossier.getByRole('button', { name: 'Status: Active' }).click();
  await page.getByRole('menuitem', { name: 'Concluded' }).click();
  const conclude = dossier.locator('.studies-conclude');
  await expect(conclude.getByRole('button', { name: 'Conclude study' })).toBeDisabled();
  await conclude.getByText('Adopted', { exact: true }).click();
  await conclude.getByLabel('Decision').fill('Adopt width 2.');
  await conclude.getByRole('button', { name: 'Conclude study' }).click();
  await expect(dossier.getByRole('button', { name: 'Outcome: Adopted' })).toBeVisible();
  const prompt = dossier.locator('.studies-distill-prompt');
  await expect(prompt).toBeVisible();
  const concluded = (await call('study_get', { project, id: 'wider-heads' })).study;
  assert.equal(concluded.status, 'concluded');
  assert.equal(concluded.outcome, 'adopted');
  await dossier.getByRole('button', { name: 'Outcome: Adopted' }).click();
  await page.getByRole('menuitem', { name: 'Inconclusive' }).click();
  await expect(dossier.getByRole('button', { name: 'Outcome: Inconclusive' })).toBeVisible();
  assert.equal(
    (await call('study_get', { project, id: 'wider-heads' })).study.outcome,
    'inconclusive',
  );
  elsewhere = true;
  // The Knowledge page takes the parameters off its URL once it has read them, so the URL is
  // caught as the page navigates to it.
  let distillURL = '';
  const distilled = page.waitForEvent('framenavigated', {
    predicate: (frame) =>
      frame === page.mainFrame() && /\/knowledge\?/.test((distillURL = frame.url())),
  });
  await prompt.getByRole('button', { name: 'Distill claim' }).click();
  await distilled;
  const distill = new URL(distillURL).searchParams;
  assert.equal(distill.get('new'), '1');
  assert.equal(distill.get('study'), 'wider-heads');
  assert.equal(distill.get('area'), 'Model');
  assert.deepEqual(distill.get('cite').split(',').sort(), ['v2_wide', 'v3_slow']);
  checks.push('Concluding asks for an outcome and decision and surfaces Distill claim');

  // Lineage: a run's study chip, and a new study from the selected runs.
  await leave(`${origin}/${project}/lineage?run=${encodeURIComponent(wide)}`);
  const details = page.locator('.lineage-details');
  await details.locator('.lineage-details-meta .study-chip').click();
  await expect(page).toHaveURL(/\/studies\?study=wider-heads/);
  await expect(dossier.locator('#studies-title')).toHaveText('Wider heads hold more boxes');
  await page.goto(`${origin}/${project}/lineage?select=v1_base,v3_slow`);
  await page.getByRole('button', { name: 'New study from 2 selected runs' }).click();
  await expect(page).toHaveURL(/\/studies/);
  const form = page.getByRole('dialog', { name: 'New study' });
  await expect(form.locator('.studies-form-runs')).toContainText('v1_base');
  await expect(form.locator('.studies-form-runs')).toContainText('v3_slow');
  await expect(form.getByRole('combobox', { name: 'Baseline run' })).toHaveValue('v1_base');
  await form.getByLabel('Title').fill('Slow width sweep');
  await expect(form.getByLabel('Study ID')).toHaveValue('slow-width-sweep');
  await form.getByRole('button', { name: 'Create study' }).click();
  await expect(dossier.locator('#studies-title')).toHaveText('Slow width sweep');
  await expect(page).not.toHaveURL(/new=1/);
  const created = (await call('study_get', { project, id: 'slow-width-sweep' })).study;
  assert.equal(created.baseline, base);
  assert.deepEqual(
    created.runs.map((item) => item.run),
    [base, slow],
  );
  checks.push('Lineage opens a run’s study and starts a new study from the selected runs');

  // The run page lists the studies a run belongs to.
  await page.goto(`${origin}/${project}/runs/v2_wide/overview`);
  await page.locator('.run-ledger .study-chip', { hasText: 'Wider heads hold more boxes' }).click();
  await expect(page).toHaveURL(/\/studies\?study=wider-heads/);
  checks.push('The run page’s study chips open the study');

  // An ID repeated on one embed line shows once there, and again on another line; reference
  // links resolve across embed lines.
  await call('study_save', {
    project,
    id: 'report-checks',
    title: 'Report checks',
    status: 'active',
    baseline: base,
    metrics: [metric, 'loss'],
    notes: [
      '::panel[audit-rate] ::panel[audit-rate]',
      'See [the doc][d]; late-claim is not yet a claim.',
      '::panel[audit-rate]',
      '[d]: https://example.com/d',
    ].join('\n'),
  });
  await page.goto(`${origin}/${project}/studies?study=report-checks`);
  await expect(dossier.locator('#studies-title')).toHaveText('Report checks');
  const checkNotes = dossier.locator('.studies-notes');
  await expect(checkNotes.locator('[data-report-panel="audit-rate"] [data-panel-id]')).toHaveCount(
    2,
  );
  await expect(checkNotes.locator('a[href="https://example.com/d"]')).toHaveText('the doc');
  await expect(checkNotes.locator('a[data-ref-kind="claim"]')).toHaveCount(0);
  checks.push('A repeated embed shows once per line; reference links resolve across embeds');

  // Changing a default chart stores the defaults with the changed one in its place, and an open
  // edit of the current state follows both writes; the study's reload links a claim made since.
  await call('claim_save', { project, id: 'late-claim', title: 'Late', status: 'established' });
  await dossier.getByRole('button', { name: 'Edit current state' }).click();
  await dossier.getByLabel('Current state (Markdown)').fill('Saved after the chart writes.');
  const firstRate = checkNotes.locator('[data-report-panel="audit-rate"]').first();
  await firstRate.hover();
  await firstRate.getByRole('button', { name: 'Panel settings', exact: true }).click();
  const editing = page.getByRole('dialog', { name: 'Panel settings', exact: true });
  await expect(editing.locator('.metric-picker')).toHaveAttribute('aria-busy', 'false');
  await editing.getByLabel('Title', { exact: true }).fill('Audit rate');
  await editing.getByRole('button', { name: 'Save panel', exact: true }).click();
  await expect(firstRate.locator('h3')).toHaveText('Audit rate');
  const checkOrder = async () =>
    (await call('study_get', { project, id: 'report-checks' })).study.panels.map((item) => item.id);
  assert.deepEqual(await checkOrder(), ['audit-rate', 'loss']);
  await expect(checkNotes.locator('a[data-ref-kind="claim"]')).toHaveText('late-claim');
  await dossier.getByRole('button', { name: 'Save current state' }).click();
  await expect(dossier.locator('.studies-summary')).toContainText('Saved after the chart writes.');
  checks.push(
    'An edited default chart keeps its place, an open edit follows the writes, and a reload links a claim made since',
  );

  // A panel action of this page keeps an open notes draft saving; a change made elsewhere
  // still makes it conflict.
  const lossCard = panels.locator('[data-report-panel="loss"]');
  const duplicateLoss = async () => {
    await lossCard.hover();
    await lossCard.getByRole('button', { name: 'Panel actions', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Duplicate', exact: true }).click();
  };
  await checkNotes.getByRole('button', { name: 'Edit notes' }).click();
  await checkNotes.getByRole('textbox').fill('Kept across a panel write.');
  await duplicateLoss();
  await expect.poll(checkOrder).toEqual(['audit-rate', 'loss', 'loss-2']);
  await checkNotes.getByRole('button', { name: 'Save notes' }).click();
  await expect(checkNotes).toContainText('Kept across a panel write.');
  await checkNotes.getByRole('button', { name: 'Edit notes' }).click();
  await checkNotes.getByRole('textbox').fill('Refused after a change elsewhere.');
  await call('study_panel_save', {
    project,
    id: 'report-checks',
    panel: { id: 'elsewhere', plugin: 'line', metric },
  });
  await duplicateLoss();
  await expect.poll(checkOrder).toEqual(['audit-rate', 'loss', 'loss-3', 'loss-2', 'elsewhere']);
  await checkNotes.getByRole('button', { name: 'Save notes' }).click();
  await expect(dossier.getByText('This study changed')).toBeVisible();
  await checkNotes.getByRole('button', { name: 'Cancel' }).click();
  // The conclude form saves against the version shown when it is submitted.
  await dossier.getByRole('button', { name: 'Status: Active' }).click();
  await page.getByRole('menuitem', { name: 'Concluded' }).click();
  const concludeForm = dossier.locator('.studies-conclude');
  await concludeForm.getByText('Adopted', { exact: true }).click();
  await duplicateLoss();
  await expect.poll(checkOrder).toContain('loss-4');
  await concludeForm.getByRole('button', { name: 'Conclude study' }).click();
  await expect(dossier.getByRole('button', { name: 'Outcome: Adopted' })).toBeVisible();
  checks.push(
    'Own panel writes keep notes and conclude saving; a change elsewhere still conflicts',
  );

  // Deleting one of several default charts stores the others; a lone default chart offers no
  // Delete.
  await call('study_save', {
    project,
    id: 'report-delete',
    title: 'Report delete',
    status: 'active',
    baseline: base,
    metrics: [metric, 'loss'],
  });
  await page.goto(`${origin}/${project}/studies?study=report-delete`);
  await expect(dossier.locator('#studies-title')).toHaveText('Report delete');
  await lossCard.hover();
  await lossCard.getByRole('button', { name: 'Panel actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Delete panel', exact: true }).click();
  await expect(panels.locator('[data-report-panel]')).toHaveCount(1);
  assert.deepEqual(
    (await call('study_get', { project, id: 'report-delete' })).study.panels.map((item) => item.id),
    ['audit-rate'],
  );
  await call('study_save', {
    project,
    id: 'report-delete',
    metrics: [metric],
    panels: [],
  });
  await page.reload();
  await expect(panels.locator('[data-report-panel]')).toHaveCount(1);
  await ratePanel.hover();
  await ratePanel.getByRole('button', { name: 'Panel actions', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Duplicate', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Delete panel', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  checks.push('Deleting a default chart stores the others; a lone default chart has no Delete');

  // A link to a study opens its status tab, though opening it reloads the list too.
  await page.goto(`${origin}/${project}/studies?study=cosine-lr`);
  await expect(dossier.locator('#studies-title')).toHaveText('Cosine learning rate');
  await expect(controls.getByRole('tab', { name: /^Backlog/ })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(rows.filter({ hasText: 'Cosine learning rate' })).toBeVisible();
  checks.push('A link to a study opens on its status tab');

  // Phone width: the status tabs stay tabs above the list, the area filter moves into a
  // popover, and the dossier takes the page with a Back button.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/${project}/studies?study=wider-heads`);
  await expect(dossier.locator('#studies-title')).toBeVisible();
  await expect(page.locator('.studies-list')).toBeHidden();
  await dossier.getByRole('button', { name: 'Back to studies' }).click();
  await expect(page.locator('.studies-list')).toBeVisible();
  // The linked study's status tab is the selected one.
  await expect(page.locator('.studies-list [role="tab"]')).toHaveCount(4);
  await expect(page.locator('.studies-list [role="tab"][aria-selected="true"]')).toHaveCount(1);
  await page.getByRole('button', { name: 'Filter studies' }).click();
  const filters = page.getByRole('dialog', { name: 'Filter studies' });
  await expect(filters.getByRole('combobox', { name: 'Area' })).toBeVisible();
  await expect(filters.getByRole('combobox')).toHaveCount(1);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
    'no page-level horizontal scrolling at 390 px',
  );
  checks.push(
    'At phone width the status tabs stay above the list, the area filter folds into a popover and the dossier has a Back button',
  );

  // The two refused notes saves are the only failed requests.
  assert.deepEqual(errors, [
    'Failed to load resource: the server responded with a status of 409 (Conflict)',
    'Failed to load resource: the server responded with a status of 409 (Conflict)',
  ]);
  console.log(JSON.stringify({ checks }, null, 2));
} finally {
  await browser?.close();
  await server?.app.close();
  await rm(directory, { recursive: true, force: true });
}
