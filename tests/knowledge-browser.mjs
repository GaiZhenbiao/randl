import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect as baseExpect } from '@playwright/test';
import { createServer } from '../backend/dist/server.js';
import { launchBrowser, listen } from './helpers.mjs';
// The Knowledge page with 500 synthetic claims across areas (one a whole sentence, some
// unassigned), all three validities, a supersession pair, claims from a study and citations
// on runs with history: the Current default, filters with counts, search, area groups that
// stay collapsed, deep links, the supersession banner and Supersede, one combined chart of
// the cited runs, a new claim prefilled from the URL, a refused stale save, bulk validity
// changes, keyboard navigation, and the Areas editor in Project settings.
const expect = baseExpect.configure({ timeout: 10000 });
const directory = await mkdtemp(join(tmpdir(), 'randl-knowledge-browser-'));
const project = 'test/knowledge';
let server, browser;
const checks = [],
  errors = [];
try {
  server = await createServer(directory);
  const origin = await listen(server);
  const call = (name, payload) => server.tools.execute(name, payload);
  const metric = 'eval/success';
  const seed = async (name, values) => {
    const run = await server.db.call('upsert', {
      entity: 'test',
      project: 'knowledge',
      name,
      displayName: name,
      state: 'finished',
    });
    await server.db.call('ingest', run.id, {
      files: {
        'wandb-history.jsonl': {
          offset: 0,
          content: values.map((value, index) =>
            JSON.stringify({ _step: index * 10, update: (index + 1) * 100, [metric]: value }),
          ),
        },
      },
      complete: true,
    });
    return run.id;
  };
  const base = await seed('v1_base', [0.4, 0.5, 0.6, 0.62]);
  const arm = await seed('v2_arm', [0.5, 0.6, 0.8, 0.82]);
  // The lineage metric, over the default progress key `update`.
  await call('project_lineage_settings_update', { id: project, metric });
  // One area is a whole sentence, as imported ledgers have; every fifth claim has none.
  const areas = [
    'Model',
    'Optimizer',
    'Reward',
    'Evaluation / Flight physics and realism from the November 1 and 2 logs',
  ];
  await call('project_areas_update', { id: project, areas });
  await call('study_save', {
    project,
    id: 'wide-heads-study',
    title: 'Wider heads',
    area: 'Model',
    status: 'active',
  });
  const claims = [];
  for (let i = 0; i < 500; i++) {
    const claim = {
      project,
      id: 'c' + i,
      area: i % 5 === 4 ? '' : areas[i % 5],
      title: `Claim ${i}: ${i % 7 ? 'helps' : 'stalls'}`,
      body: `Claim **${i}** rose at update ${1000 + i}.` + (i === 123 ? ' Needle here.' : ''),
      status: i % 4 ? 'established' : 'ruled_out',
      validity: i % 10 === 9 ? 'historical' : 'current',
      citations: i % 3 ? [{ run: arm, update: 100 * ((i % 3) + 1) }] : [],
      ...(i % 7 === 0 ? { study_id: 'wide-heads-study' } : {}),
      ...(i % 2 ? { recipe_run: base } : {}),
      by: i % 2 ? 'backfill' : 'me',
    };
    claims.push(claim);
    await call('claim_save', claim);
  }
  // A claim citing both runs, for the combined chart.
  await call('claim_save', {
    project,
    id: 'both-runs',
    area: 'Model',
    title: 'The arm beats the base at matched updates',
    body: 'Both runs, **matched** at update 200 and 300.',
    status: 'established',
    citations: [
      { run: base, update: 200 },
      { run: arm, update: 300, note: 'the arm' },
    ],
  });
  // The supersession pair: c0 superseded by c0-new.
  await call('claim_supersede', {
    project,
    id: 'c0',
    new_id: 'c0-new',
    title: 'Claim 0, restated',
    body: 'The restated claim.',
  });
  const all = (await call('knowledge_list', { project })).claims;
  assert.equal(all.length, 502);
  const count = (test) => all.filter(test).length;
  const current = count((claim) => claim.validity === 'current');
  assert.equal(
    count((claim) => claim.validity === 'superseded'),
    1,
  );

  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (error) => errors.push(String(error)));
  // The stale save and the in-use area below are refused with 409 on purpose; the browser logs
  // each.
  let refused = 0;
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    if (message.text().includes('status of 409')) refused++;
    else errors.push(message.text());
  });
  const rows = page.locator('tr[data-claim]');
  const row = (id) => page.locator(`tr[data-claim="${id}"]`);
  const reader = page.locator('.knowledge-reader');
  const title = reader.locator('h2');
  const url = (query = '') => `${origin}/test/knowledge/knowledge${query}`;

  // A link to one claim opens it; the list shows current claims by default.
  await page.goto(url('?claim=c123'));
  await expect(title).toHaveText('Claim 123: helps');
  await expect(reader).toContainText('Needle here.');
  await expect(row('c123')).toBeInViewport();
  await expect(rows).toHaveCount(current);
  const controls = page.getByRole('group', { name: 'Search and filter claims' });
  assert.equal(await controls.evaluate((element) => !!element.closest('header')), true);
  await expect(controls.getByLabel('Validity')).toHaveValue('current');
  // Only the open claim's Markdown is rendered.
  await expect(page.locator('.knowledge-body')).toHaveCount(1);
  // A long area name in the filter does not push the page's action under the header's own.
  const action = await controls.getByRole('button', { name: 'New claim' }).boundingBox(),
    assistant = await page.getByRole('button', { name: 'Assistant' }).first().boundingBox();
  assert.ok(action.x + action.width <= assistant.x, 'the rail ends before the Assistant button');
  checks.push('A linked claim opens in the reader; the list defaults to current claims');

  // Filters: validity, area, type and text combine; each option counts what the others leave.
  const search = controls.getByRole('searchbox', { name: 'Search claims' });
  const find = async (text) => {
    if (!(await search.isVisible()))
      await controls.locator('.page-rail-search .bx--search-magnifier').click();
    await search.fill(text);
  };
  const historical = count((claim) => claim.validity === 'historical');
  await expect(controls.getByLabel('Validity').locator('option[value="historical"]')).toHaveText(
    `Historical (${historical})`,
  );
  await expect(controls.getByLabel('Validity').locator('option[value="superseded"]')).toHaveText(
    'Superseded (1)',
  );
  const timed = async (action, expected) => {
    const start = Date.now();
    await action();
    await expect(rows).toHaveCount(expected);
    return Date.now() - start;
  };
  const isCurrent = (claim) => claim.validity === 'current';
  const times = [
    await timed(() => find('needle'), 1),
    await timed(() => find(''), current),
    await timed(
      () => controls.getByLabel('Area').selectOption({ value: '=Reward' }),
      count((claim) => isCurrent(claim) && claim.area === 'Reward'),
    ),
    await timed(
      () => controls.getByLabel('Type').selectOption({ value: 'ruled_out' }),
      count((claim) => isCurrent(claim) && claim.area === 'Reward' && claim.status === 'ruled_out'),
    ),
  ];
  assert.ok(Math.max(...times) < 1000, 'filters update quickly: ' + times.join(', '));
  await controls.getByLabel('Area').selectOption({ value: '=' });
  await expect(rows).toHaveCount(
    count((claim) => isCurrent(claim) && claim.area === '' && claim.status === 'ruled_out'),
  );
  await expect(page.locator('.knowledge-group-toggle')).toHaveText(/Unassigned/);
  await controls.getByLabel('Type').selectOption({ value: 'all' });
  await controls.getByLabel('Area').selectOption({ value: '*' });
  await controls.getByLabel('Validity').selectOption({ value: 'historical' });
  await expect(rows).toHaveCount(historical);
  await controls.getByLabel('Validity').selectOption({ value: 'all' });
  await expect(rows).toHaveCount(all.length);
  await expect(page.locator('.knowledge-list-bar')).toContainText('502 claims');
  await controls.getByLabel('Validity').selectOption({ value: 'current' });
  await expect(rows).toHaveCount(current);
  checks.push(
    `Validity, area, type and search filters combine with counts over 502 claims (${times.join(', ')} ms)`,
  );

  // Groups follow the project's area order, Unassigned last; a collapsed group stays so.
  await expect(page.locator('.knowledge-group-name')).toHaveText([...areas, 'Unassigned']);
  const model = page.getByRole('button', { name: /^Model/ });
  await expect(model).toHaveAttribute('aria-expanded', 'true');
  await model.click();
  await expect(model).toHaveAttribute('aria-expanded', 'false');
  const modelCurrent = count((claim) => isCurrent(claim) && claim.area === 'Model');
  await expect(rows).toHaveCount(current - modelCurrent);
  await page.reload();
  await expect(page.getByRole('button', { name: /^Model/ })).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await page.getByRole('button', { name: /^Model/ }).click();
  await expect(rows).toHaveCount(current);
  // Within an area, established claims come first, newest first.
  const firstModel = await rows.first().getAttribute('data-claim');
  const modelClaims = all
    .filter((claim) => isCurrent(claim) && claim.area === 'Model')
    .sort(
      (a, b) =>
        (a.status === b.status ? 0 : a.status === 'established' ? -1 : 1) || b.created - a.created,
    );
  assert.equal(firstModel, modelClaims[0].id);
  checks.push('Claims group by area in the project order; collapsed groups are remembered');

  // Sorted by time, the claims form one list without area groups, collapsed ones included.
  await page.getByRole('button', { name: /^Model/ }).click();
  await expect(rows).toHaveCount(current - modelCurrent);
  const byTime = (field, sign) =>
    all
      .filter(isCurrent)
      .sort((a, b) => sign * (a[field] - b[field]) || a.id.localeCompare(b.id))
      .map((claim) => claim.id);
  const sortButton = page.locator('.knowledge-list-bar').getByRole('button', { name: 'Sort' });
  await sortButton.click();
  const sortDialog = page.getByRole('dialog', { name: 'Sort claims' });
  await sortDialog
    .getByRole('combobox', { name: 'Sort by' })
    .selectOption({ label: 'Last modified' });
  await expect(page.locator('.knowledge-group-row')).toHaveCount(0);
  await expect(rows).toHaveCount(current);
  const ids = () =>
    rows.evaluateAll((items) => items.slice(0, 5).map((item) => item.dataset.claim));
  await expect.poll(ids).toEqual(byTime('updated', -1).slice(0, 5));
  await expect(rows.first()).toContainText('Modified ');
  await sortDialog.getByRole('combobox', { name: 'Sort by' }).selectOption({ label: 'Created' });
  await sortDialog.getByRole('combobox', { name: 'Order' }).selectOption({ label: 'Oldest first' });
  await expect.poll(ids).toEqual(byTime('created', 1).slice(0, 5));
  await expect.poll(() => new URL(page.url()).searchParams.get('sort')).toBe('created:asc');
  await sortDialog.getByRole('combobox', { name: 'Sort by' }).selectOption({ label: 'Area' });
  await expect(page.locator('.knowledge-group-name')).toHaveText([...areas, 'Unassigned']);
  await expect(rows).toHaveCount(current - modelCurrent);
  await expect.poll(() => new URL(page.url()).searchParams.get('sort')).toBeNull();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /^Model/ }).click();
  await expect(rows).toHaveCount(current);
  checks.push('Sorting by last change or creation lists the claims without area groups');

  // The superseded claim: a banner links to its replacement, which lists what it supersedes.
  await page.goto(url('?claim=c0'));
  await expect(title).toHaveText('Claim 0: stalls');
  await expect(controls.getByLabel('Validity')).toHaveValue('all');
  await expect(reader.getByRole('note')).toContainText('Superseded.');
  await reader.getByRole('note').getByRole('button', { name: 'Claim 0, restated' }).click();
  await expect(title).toHaveText('Claim 0, restated');
  await expect(reader).toContainText('Supersedes');
  await expect(reader.getByRole('button', { name: 'Claim 0: stalls' })).toBeVisible();
  // The source study opens on the Studies page.
  await page.goto(url('?claim=c7'));
  await reader.locator('.study-chip').click();
  await expect(page).toHaveURL(/\/test\/knowledge\/studies\?study=wide-heads-study/);
  checks.push(
    'A superseded claim links to its replacement, and back; the study chip opens the study',
  );

  // Supersede: a new claim prefilled from the old one replaces it.
  await page.goto(url('?claim=c5'));
  await reader.getByRole('button', { name: 'Supersede…' }).click();
  const supersede = page.getByRole('dialog', { name: 'Supersede “Claim 5: helps”' });
  await expect(supersede.getByLabel('New claim ID')).toHaveValue('c5-2');
  await expect(supersede.getByLabel('Title')).toHaveValue('Claim 5: helps');
  await expect(supersede.getByLabel('Text')).toHaveValue(/Claim \*\*5\*\*/);
  await supersede.getByLabel('Title').fill('Claim 5, with more seeds');
  await supersede.getByRole('button', { name: 'Supersede', exact: true }).click();
  await expect(title).toHaveText('Claim 5, with more seeds');
  const replaced = (await call('claim_get', { project, id: 'c5' })).claim;
  assert.equal(replaced.validity, 'superseded');
  assert.equal(replaced.superseded_by, 'c5-2');
  await expect(row('c5')).toHaveCount(0);
  // Made current again, the old claim no longer points at its replacement.
  await page.goto(url('?claim=c5'));
  await reader.getByLabel('Validity').selectOption({ value: 'current' });
  await expect(reader.getByRole('note')).toHaveCount(0);
  const restored = (await call('claim_get', { project, id: 'c5' })).claim;
  assert.equal(restored.validity, 'current');
  assert.equal(restored.superseded_by, null);
  checks.push(
    'Supersede creates the replacement and marks the old claim superseded; making it current again clears the link',
  );

  // One chart for every cited run, each cited update marked: the claim's default panel.
  await page.goto(url('?claim=both-runs'));
  const panel = reader.locator('.knowledge-panels [data-report-panel="eval-success"]');
  await expect(panel).toHaveCount(1);
  await expect(reader.locator('.knowledge-panels [data-panel-id]')).toHaveCount(1);
  const option = await panel.locator('[_echarts_instance_]').evaluate(async (host) => {
    const url = performance
      .getEntriesByType('resource')
      .map((entry) => entry.name)
      .find((name) => /\/assets\/engine-[^/]+\.js/.test(name));
    const module = await import(url),
      instance = Object.values(module)
        .find((value) => value?.getInstanceByDom)
        .getInstanceByDom(host);
    const series = instance.getOption().series;
    return {
      names: series.map((item) => item.name),
      marks: series[0].markLine?.data?.map((item) => item.xAxis) ?? [],
    };
  });
  assert.ok(
    option.names.some((name) => String(name).includes('v1_base')),
    option.names.join(),
  );
  assert.ok(
    option.names.some((name) => String(name).includes('v2_arm')),
    option.names.join(),
  );
  assert.deepEqual([...option.marks].sort(), [200, 300]);
  checks.push('The reader draws one chart of all cited runs with a mark at each cited update');

  // A panel embedded in the body sits between its paragraphs and is not repeated below; names
  // of runs and claims in the body link to them.
  const probe = await seed('v123_probe', [0.3, 0.4, 0.5, 0.55]);
  await call('claim_save', {
    project,
    id: 'embedded-chart',
    area: 'Model',
    title: 'An embedded chart',
    body: [
      'Before the chart, v123 leads.',
      '',
      '::panel[eval-success]',
      '',
      'After the chart, `both-runs` agrees.',
    ].join('\n'),
    status: 'established',
    citations: [{ run: probe, update: 200 }, { run: arm }],
  });
  await page.goto(url('?claim=embedded-chart'));
  const body = reader.locator('.knowledge-body');
  await expect(body.locator('[data-report-panel="eval-success"] [data-panel-id]')).toHaveCount(1);
  await expect(reader.locator('.knowledge-panels [data-report-panel]')).toHaveCount(0);
  assert.deepEqual(
    await body.evaluate((node) =>
      [...node.children].map((child) =>
        child.matches('.report-panels') ? 'panels' : child.textContent.trim().split(',')[0],
      ),
    ),
    ['Before the chart', 'panels', 'After the chart'],
  );
  const runLink = body.locator('a[data-ref-kind="run"]');
  await expect(runLink).toHaveText('v123');
  await expect(runLink).toHaveAttribute('href', '/test/knowledge/runs/v123_probe');
  await runLink.click();
  await expect(page).toHaveURL(/\/test\/knowledge\/runs\/v123_probe/);
  await page.goBack();
  await expect(title).toHaveText('An embedded chart');
  await body.locator('a[data-ref-kind="claim"]').click();
  await expect(title).toHaveText('The arm beats the base at matched updates');
  checks.push(
    'An embedded panel mounts between its paragraphs, not again below; v123 and a claim ID in the body open the run and the claim',
  );

  // An ID repeated on one embed line shows once there, and again on another line; reference
  // links resolve across embed lines; the lone default chart offers no Delete.
  const embeddedBody = (await call('claim_get', { project, id: 'embedded-chart' })).claim.body;
  await call('claim_save', {
    project,
    id: 'embedded-chart',
    body: [
      '::panel[eval-success] ::panel[eval-success]',
      'See [the doc][d].',
      '::panel[eval-success]',
      '[d]: https://example.com/d',
    ].join('\n'),
  });
  await page.goto(url('?claim=embedded-chart'));
  await expect(body.locator('[data-report-panel="eval-success"] [data-panel-id]')).toHaveCount(2);
  await expect(body.locator('a[href="https://example.com/d"]')).toHaveText('the doc');
  const lone = body.locator('[data-report-panel="eval-success"]').first();
  await lone.hover();
  await lone.getByRole('button', { name: 'Panel actions', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Duplicate', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Delete panel', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await call('claim_save', { project, id: 'embedded-chart', body: embeddedBody });
  checks.push(
    'A repeated embed shows once per line, reference links resolve across embeds, and a lone default chart has no Delete',
  );

  // Panels of the claim's own (claim_panel_save): they replace the default chart; the panel
  // menu duplicates and removes them, and the reader's Add panel opens the report editor.
  const tools = (await (await fetch(origin + '/api/tools')).json()).tools.map((item) => item.name);
  if (tools.includes('claim_panel_save')) {
    await call('claim_panel_save', {
      project,
      id: 'embedded-chart',
      panel: {
        id: 'probe-only',
        plugin: 'line',
        metric,
        runs: [probe],
        width: 'full',
        caption: 'Only v123, alone.',
      },
    });
    await page.goto(url('?claim=embedded-chart'));
    const grid = reader.locator('.knowledge-panels');
    const own = grid.locator('[data-report-panel="probe-only"]');
    await expect(own).toHaveCount(1);
    // The embed names the default panel, which a claim with panels of its own no longer has.
    await expect(body.locator('.report-panel-missing')).toContainText('eval-success');
    await expect(own).toHaveClass(/full/);
    await expect(own.locator('figcaption a[data-ref-kind="run"]')).toHaveText('v123');
    await own.hover();
    await own.getByRole('button', { name: 'Panel actions', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Duplicate', exact: true }).click();
    await expect(grid.locator('[data-report-panel]')).toHaveCount(2);
    const saved = (await call('claim_get', { project, id: 'embedded-chart' })).claim.panels;
    assert.deepEqual(
      saved.map((item) => [item.id, item.runs]),
      [
        ['probe-only', [probe]],
        ['probe-only-2', [probe]],
      ],
    );
    const copy = grid.locator('[data-report-panel="probe-only-2"]');
    await copy.hover();
    await copy.getByRole('button', { name: 'Panel actions', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Delete panel', exact: true }).click();
    await expect(grid.locator('[data-report-panel]')).toHaveCount(1);
    await grid.getByRole('button', { name: 'Add panel', exact: true }).click();
    const panelEditor = page.locator('.panel-editor-modal.is-visible');
    await expect(panelEditor.getByText('Runs', { exact: true })).toBeVisible();
    await expect(panelEditor.getByLabel('v123_probe')).not.toBeChecked();
    await expect(panelEditor.getByLabel('Full width')).toBeVisible();
    await expect(panelEditor.getByLabel('Caption')).toBeVisible();
    await panelEditor.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(panelEditor).toHaveCount(0);
    checks.push(
      "A claim's own panels replace the default chart, keep their width, runs and linked caption, and duplicate and delete from the panel menu",
    );

    // The report editor adds a panel to a claim showing the default chart, which is stored
    // first so it stays.
    await page.goto(url('?claim=both-runs'));
    await grid.getByRole('button', { name: 'Add panel', exact: true }).click();
    const added = page.getByRole('dialog', { name: 'Add panel', exact: true });
    await expect(added.locator('.metric-picker')).toHaveAttribute('aria-busy', 'false');
    await added.getByRole('combobox', { name: 'Y metrics', exact: true }).fill('update');
    await page.getByRole('option', { name: 'update', exact: true }).click();
    await page.keyboard.press('Escape');
    await added.getByText('v2_arm', { exact: true }).click();
    await added.getByText('Full width', { exact: true }).click();
    await added.getByLabel('Caption').fill('The arm alone.');
    await added.getByRole('button', { name: 'Save panel', exact: true }).click();
    await expect(grid.locator('[data-report-panel]')).toHaveCount(2);
    const both = (await call('claim_get', { project, id: 'both-runs' })).claim.panels;
    assert.deepEqual(
      both.map((item) => [item.id, item.metric, item.runs, item.width, item.caption]),
      [
        ['eval-success', metric, undefined, 'half', undefined],
        ['update', 'update', [arm], 'full', 'The arm alone.'],
      ],
    );
    assert.equal(both[0].settings.marks, undefined);
    await expect(grid.locator('[data-report-panel="update"] figcaption')).toHaveText(
      'The arm alone.',
    );
    checks.push(
      'The report editor adds a panel with its runs, width and caption; the default chart is kept',
    );

    // Duplicating places the copy after its panel; the menu moves panels; editing keeps a
    // panel's ID and place.
    const order = async () =>
      (await call('claim_get', { project, id: 'both-runs' })).claim.panels.map((item) => item.id);
    const menu = async (id, item) => {
      const card = grid.locator(`[data-report-panel="${id}"]`);
      await card.hover();
      await card.getByRole('button', { name: 'Panel actions', exact: true }).click();
      await page.getByRole('menuitem', { name: item, exact: true }).click();
    };
    await menu('eval-success', 'Duplicate');
    await expect.poll(order).toEqual(['eval-success', 'eval-success-2', 'update']);
    await menu('update', 'Move to first');
    await expect.poll(order).toEqual(['update', 'eval-success', 'eval-success-2']);
    await menu('update', 'Move later');
    await expect.poll(order).toEqual(['eval-success', 'update', 'eval-success-2']);
    await expect(grid.locator('[data-report-panel]')).toHaveCount(3);
    // The grid follows once the claim reloads, after the stored order changed.
    await expect
      .poll(() =>
        grid
          .locator('[data-report-panel]')
          .evaluateAll((items) => items.map((item) => item.dataset.reportPanel)),
      )
      .toEqual(['eval-success', 'update', 'eval-success-2']);
    const copyCard = grid.locator('[data-report-panel="eval-success-2"]');
    await copyCard.hover();
    await copyCard.getByRole('button', { name: 'Panel settings', exact: true }).click();
    const editing = page.getByRole('dialog', { name: 'Panel settings', exact: true });
    await expect(editing.locator('.metric-picker')).toHaveAttribute('aria-busy', 'false');
    // A live run's new history keeps the open editor's catalog in place.
    await server.db.call('ingest', arm, {
      files: {
        'wandb-history.jsonl': {
          offset: 4,
          content: [JSON.stringify({ _step: 40, update: 500, [metric]: 0.83 })],
        },
      },
    });
    await page.waitForTimeout(1500);
    await expect(editing.locator('.metric-picker')).toHaveAttribute('aria-busy', 'false');
    await editing.getByLabel('Title', { exact: true }).fill('Success, again');
    await editing.getByRole('button', { name: 'Save panel', exact: true }).click();
    await expect(grid.locator('[data-report-panel="eval-success-2"] h3')).toHaveText(
      'Success, again',
    );
    assert.deepEqual(await order(), ['eval-success', 'update', 'eval-success-2']);
    checks.push(
      'Report panels duplicate in place, move from the menu, and keep their ID and place when edited',
    );
  } else checks.push('SKIPPED claim panel writes: claim_panel_save is not in this build');
  await call('claim_delete', { project, id: 'embedded-chart' });

  // A new claim prefilled from the URL (a study's Record claim action); the params then go.
  await page.goto(url('?new=1&study=wide-heads-study&area=Reward&cite=v1_base,v2_arm'));
  const editor = page.getByRole('dialog', { name: 'New claim' });
  await expect(editor.getByLabel('Area')).toHaveValue('Reward');
  await expect(editor.getByRole('combobox', { name: 'Study' })).toHaveValue('Wider heads');
  await expect(editor.locator('.knowledge-citation-row')).toHaveCount(2);
  await expect(page).not.toHaveURL(/new=1/);
  await editor.getByLabel('Title').fill('A prefilled claim');
  await editor.getByRole('button', { name: 'Save claim' }).click();
  await expect(title).toHaveText('A prefilled claim');
  const prefilled = (await call('claim_get', { project, id: 'a-prefilled-claim' })).claim;
  assert.equal(prefilled.area, 'Reward');
  assert.equal(prefilled.study_id, 'wide-heads-study');
  assert.deepEqual(
    prefilled.citations.map((citation) => citation.run),
    [base, arm],
  );
  checks.push('?new=1 opens the new-claim editor with the study, area and citations filled in');

  // A save over a newer version is refused; the draft stays until the reader reloads it.
  await page.goto(url('?claim=c10'));
  await reader.getByRole('button', { name: 'Edit claim' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit claim' });
  await edit.getByLabel('Title').fill('My edit of claim 10');
  const latest = (await call('claim_get', { project, id: 'c10' })).claim;
  await call('claim_save', {
    project,
    id: 'c10',
    title: 'Someone else edited claim 10',
    version: latest.version,
  });
  await edit.getByRole('button', { name: 'Save claim' }).click();
  await expect(edit).toContainText('This claim changed since you opened it.');
  await expect(edit.getByLabel('Title')).toHaveValue('My edit of claim 10');
  await edit.getByRole('button', { name: 'Load the saved version' }).click();
  await expect(edit.getByLabel('Title')).toHaveValue('Someone else edited claim 10');
  await edit.getByRole('button', { name: 'Cancel' }).click();
  checks.push(
    'A stale save is refused with the draft kept, and the saved version loads on request',
  );

  // Keyboard: arrows move through the list and open each claim, Space checks, / searches.
  await page.goto(url());
  await rows.first().click();
  const first = await rows.first().getAttribute('data-claim'),
    second = await rows.nth(1).getAttribute('data-claim'),
    third = await rows.nth(2).getAttribute('data-claim');
  await expect(row(first)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowDown');
  await expect(row(second)).toBeFocused();
  await expect(row(second)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowUp');
  await expect(row(second)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.knowledge-list-bar')).toContainText('2 selected');
  await page.keyboard.press('/');
  await expect(search).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(row(second)).toHaveAttribute('aria-selected', 'true');
  checks.push('Arrow keys move through claims, Space checks them and / searches');

  // Bulk: the two checked claims become historical, leaving the Current list.
  await page.getByRole('button', { name: 'Mark as historical' }).click();
  await expect(row(second)).toHaveCount(0);
  await expect(row(third)).toHaveCount(0);
  for (const id of [second, third])
    assert.equal((await call('claim_get', { project, id })).claim.validity, 'historical');
  // Then deleted after a confirmation.
  await controls.getByLabel('Validity').selectOption({ value: 'historical' });
  await row(second).locator('input').check();
  await row(third).locator('input').check();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Delete 2 claims?' })
    .getByRole('button', { name: 'Delete', exact: true })
    .click();
  await expect(row(second)).toHaveCount(0);
  const remaining = (await call('knowledge_list', { project })).claims;
  assert.ok(!remaining.some((claim) => claim.id === second || claim.id === third));
  checks.push('Checked claims change validity together, and are deleted after a confirmation');

  // Narrow windows: the reader takes the page; phones open the filters from an icon.
  await controls.getByLabel('Validity').selectOption({ value: 'current' });
  await page.setViewportSize({ width: 900, height: 900 });
  // Below 1056 px the three filters open from an icon so the header keeps one row.
  await expect(controls.getByRole('button', { name: 'Filter claims' })).toBeVisible();
  await expect(controls.getByLabel('Validity')).toHaveCount(0);
  await rows.first().click();
  await expect(page.locator('.knowledge-list')).toBeHidden();
  await page.getByRole('button', { name: 'Close claim' }).click();
  await expect(page.locator('.knowledge-list')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 800 });
  const header = await page.locator('header').first().boundingBox();
  assert.ok(header.height <= 56, 'one header row on a phone: ' + header.height);
  await controls.getByRole('button', { name: 'Filter claims' }).click();
  const popover = page.getByRole('dialog', { name: 'Filter claims' });
  await popover.getByLabel('Type').selectOption({ value: 'ruled_out' });
  await expect(rows.first()).toBeVisible();
  const widths = await page.evaluate(() => [
    document.documentElement.scrollWidth,
    document.documentElement.clientWidth,
  ]);
  assert.ok(widths[0] <= widths[1], 'no page-level horizontal scroll: ' + widths.join(' > '));
  await popover.getByLabel('Type').selectOption({ value: 'all' });
  checks.push('Narrow windows give the reader the page; phones open the filters from an icon');

  // The Areas editor in Project settings.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/test/knowledge/settings`);
  const list = page.getByRole('list', { name: 'Areas in order' });
  await expect(list.getByRole('listitem')).toHaveCount(areas.length);
  // Add.
  await page.getByRole('textbox', { name: 'New area' }).fill('Safety');
  await page.getByRole('button', { name: 'Add area' }).click();
  await expect(list.getByRole('listitem')).toHaveCount(areas.length + 1);
  assert.deepEqual((await call('project_areas_get', { id: project })).areas, [...areas, 'Safety']);
  // Rename renames the area on every claim and study that uses it.
  await page.getByRole('button', { name: 'Rename “Reward”' }).click();
  const rename = page.getByRole('textbox', { name: 'New name for “Reward”' });
  await expect(rename).toBeFocused();
  await rename.fill('Rewards');
  await rename.press('Enter');
  await expect(list).toContainText('Rewards');
  const renamed = (await call('knowledge_list', { project })).claims;
  assert.ok(renamed.some((claim) => claim.area === 'Rewards'));
  assert.ok(!renamed.some((claim) => claim.area === 'Reward'));
  // Reorder from the keyboard.
  const down = page.getByRole('button', { name: 'Move “Model” down' });
  await down.focus();
  await page.keyboard.press('Enter');
  await expect
    .poll(async () => (await call('project_areas_get', { id: project })).areas.slice(0, 2))
    .toEqual(['Optimizer', 'Model']);
  await expect(page.getByRole('button', { name: 'Move “Model” down' })).toBeFocused();
  // An area in use cannot be removed; an unused one can.
  await page.getByRole('button', { name: 'Remove “Model”' }).click();
  await expect(page.getByText(/“Model” is still used by studies/)).toBeVisible();
  assert.ok((await call('project_areas_get', { id: project })).areas.includes('Model'));
  await page.getByRole('button', { name: 'Remove “Safety”' }).click();
  await expect(list.getByRole('listitem')).toHaveCount(areas.length);
  // Reorder by dragging a row's handle onto another row.
  await list
    .locator(`[data-area="${areas[3]}"] .areas-handle`)
    .dragTo(list.locator('[data-area="Optimizer"]'));
  await expect
    .poll(async () => (await call('project_areas_get', { id: project })).areas)
    .toEqual([areas[3], 'Optimizer', 'Model', 'Rewards']);
  // Knowledge follows: the renamed area's group and the new order.
  await page.goto(url());
  await expect(page.locator('.knowledge-group-name')).toHaveText([
    areas[3],
    'Optimizer',
    'Model',
    'Rewards',
    'Unassigned',
  ]);
  checks.push(
    'Project settings add, rename (everywhere), reorder by keyboard and by drag, and remove unused areas; in-use areas are refused',
  );

  assert.deepEqual(errors, []);
  assert.equal(refused, 2, 'only the stale save and the in-use area are refused');
  console.log(JSON.stringify({ checks }, null, 2));
} finally {
  await browser?.close();
  await server?.app.close();
  await rm(directory, { recursive: true, force: true });
}
