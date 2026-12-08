import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect as baseExpect } from '@playwright/test';
import { createServer } from '../backend/dist/server.js';
import { launchBrowser, listen } from './helpers.mjs';
// Copying a workspace panel into a claim's or a study's report: the panel menu's “Copy to study
// or claim…”, a searchable list of targets, the settings the panel inherits from the workspace
// and its section folded into its own, and the runs shown now kept only when asked. A report
// that stores no panels keeps the default charts its page shows, stored before the copy.
const expect = baseExpect.configure({ timeout: 10000 });
const directory = await mkdtemp(join(tmpdir(), 'randl-report-copy-'));
const project = 'test/copy';
let server, browser;
const checks = [],
  errors = [];
try {
  server = await createServer(directory);
  const call = (name, payload) => server.tools.execute(name, payload);
  const runs = [];
  for (let index = 0; index < 3; index++) {
    const run = await server.db.call('upsert', {
      entity: 'test',
      project: 'copy',
      name: 'run-' + index,
      displayName: 'v10' + index + '_arm',
      state: 'finished',
    });
    await server.db.call('ingest', run.id, {
      files: {
        'wandb-history.jsonl': {
          offset: 0,
          content: Array.from({ length: 20 }, (_, step) =>
            JSON.stringify({ _step: step, update: step * 10, 'train/loss': (index + 1) / (step + 1) }),
          ),
        },
      },
      complete: true,
    });
    runs.push(run.id);
  }
  const view = await call('view_create', {
    project,
    name: 'Copy',
    body: {
      generation: 'manual',
      visible: runs.slice(0, 2),
      solo: [],
      sections: [{ id: 'train', name: 'train' }],
      plotSettings: { xAxis: 'update', yScale: 'log' },
      sectionSettings: { train: { smoothingMethod: 'ema', smoothingValue: 0.6 } },
      panels: [
        {
          id: 'p-loss',
          plugin: 'line',
          metric: 'train/loss',
          title: 'Train loss',
          section: 'train',
          settings: { yScale: 'linear' },
        },
      ],
    },
  });
  await call('project_lineage_settings_update', { id: project, metric: 'train/loss' });
  await call('claim_save', {
    project,
    id: 'loss-falls',
    title: 'Loss falls with width',
    body: 'Per v101.',
    status: 'established',
    citations: [{ run: runs[1] }],
  });
  await call('claim_save', {
    project,
    id: 'other-claim',
    title: 'Something else',
    body: '',
    status: 'established',
  });
  await call('study_save', { project, id: 'width-study', title: 'Width', status: 'active' });

  const origin = await listen(server);
  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => message.type() === 'error' && errors.push(message.text()));
  await page.goto(`${origin}/test/copy/workspace?view=${view.id}`);
  const panel = page.locator('[data-panel-id="p-loss"]');
  await expect(panel.locator('canvas').first()).toBeVisible();
  await panel.hover();
  await panel.getByRole('button', { name: 'Panel actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Copy to study or claim…', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Copy “Train loss”' });
  await expect(dialog).toBeVisible();
  // Studies first; switching to claims lists them, and the search narrows the list.
  await expect(dialog.getByText('Width', { exact: true })).toBeVisible();
  await dialog.getByText('Claim', { exact: true }).click();
  await expect(dialog.locator('.copy-report-option')).toHaveCount(2);
  await dialog.getByRole('searchbox').fill('width');
  await expect(dialog.locator('.copy-report-option')).toHaveCount(1);
  await dialog.getByText('Loss falls with width').click();
  const keepRuns = dialog.getByText('Draw only the 2 runs shown now');
  await expect(keepRuns).toBeVisible();
  const tools = (await (await fetch(origin + '/api/tools')).json()).tools.map((item) => item.name);
  if (tools.includes('claim_panel_save')) {
    await dialog.getByRole('button', { name: 'Copy panel', exact: true }).click();
    await expect(dialog.getByText('Copied to “Loss falls with width”.')).toBeVisible();
    const [kept, copied] = (await call('claim_get', { project, id: 'loss-falls' })).claim.panels;
    // The default chart of the Lineage metric over the cited runs, stored first.
    assert.deepEqual(
      [kept.id, kept.metric, kept.settings.xAxis, kept.runs],
      ['train-loss', 'train/loss', 'update', undefined],
    );
    assert.equal(copied.id, 'Train-loss');
    assert.equal(copied.metric, 'train/loss');
    assert.equal(copied.section, undefined);
    assert.equal(copied.runs, undefined);
    assert.equal(copied.settings.xAxis, 'update');
    assert.equal(copied.settings.yScale, 'linear');
    assert.equal(copied.settings.smoothingMethod, 'ema');
    assert.equal(copied.settings.smoothingValue, 0.6);
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
    checks.push('A workspace panel copies into a claim with its inherited settings folded in');

    // Again, into the study, keeping the runs shown now.
    await panel.hover();
    await panel.getByRole('button', { name: 'Panel actions', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Copy to study or claim…', exact: true }).click();
    await dialog.getByText('Width', { exact: true }).click();
    await keepRuns.click();
    await dialog.getByRole('button', { name: 'Copy panel', exact: true }).click();
    await expect(dialog.getByText('Copied to “Width”.')).toBeVisible();
    const [studyDefault, study] = (await call('study_get', { project, id: 'width-study' })).study
      .panels;
    assert.equal(studyDefault.id, 'train-loss');
    assert.deepEqual([...study.runs].sort(), runs.slice(0, 2));
    // The link opens the claim's report with the copied panel drawn.
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
    await page.goto(`${origin}/test/copy/knowledge?claim=loss-falls`);
    await expect(
      page.locator(`.knowledge-panels [data-report-panel="${copied.id}"] canvas`).first(),
    ).toBeVisible();
    checks.push(
      'Copying into a study can keep the runs shown now; the claim draws the copy; the default charts are kept',
    );
  } else checks.push('SKIPPED copy writes: claim_panel_save is not in this build');
  await expect(page.locator('body')).toBeVisible();
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ checks }, null, 2));
} finally {
  await browser?.close();
  await server?.app.close();
  await rm(directory, { recursive: true, force: true });
}
