import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect as baseExpect } from '@playwright/test';
import { createServer } from '../backend/dist/server.js';
import { launchBrowser, listen } from './helpers.mjs';
// The run page's Config tab as a tree: sections open in place without moving the other rows'
// values; a search lists each nested match by its dotted path; a key or section pinned on one
// run is saved on the workspace view and shows first on every run, marked when that run did
// not log it; and the run page has no Summary tab.
const expect = baseExpect.configure({ timeout: 10000 });
const directory = await mkdtemp(join(tmpdir(), 'randl-run-fields-browser-'));
let server, browser;
const errors = [];
try {
  server = await createServer(directory);
  const origin = await listen(server);
  await server.db.call('upsert', {
    entity: 'test',
    project: 'fields',
    name: 'nested',
    displayName: 'v900_nested',
    state: 'finished',
    config: {
      seed: { value: 7 },
      rl: {
        value: {
          algorithm: { learning_rate: 0.0003, actor_step_kl: { limit: null } },
          environment: { total_envs: 4096 },
        },
      },
      data: { value: { stages: [{ gate: 0.5 }, { gate: 0.7 }], size: [28, 8, 6] } },
    },
  });
  await server.db.call('upsert', {
    entity: 'test',
    project: 'fields',
    name: 'other',
    displayName: 'v901_other',
    state: 'finished',
    config: { seed: { value: 8 }, rl: { value: { environment: { total_envs: 1024 } } } },
  });

  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => message.type() === 'error' && errors.push(message.text()));
  const tree = page.locator('.field-tree:visible');
  const labels = () => tree.locator('.field-row .field-label').allTextContents();
  const row = (label) =>
    tree.locator('.field-row', {
      has: page.locator('.field-label', { hasText: new RegExp(`^${label}$`) }),
    });
  const toggle = (label) => row(label).locator('.field-toggle').click();

  await page.goto(`${origin}/test/fields/runs/nested/config`);
  await expect(page.getByRole('tab', { name: 'Summary', exact: true })).toHaveCount(0);
  await expect.poll(labels).toEqual(['seed', 'rl', 'data']);
  await expect(row('seed').locator('.config-value')).toHaveText('7');

  // Opening sections shows their fields under them and leaves the top-level values in place.
  const valueX = () =>
    row('seed')
      .locator('.field-value')
      .evaluate((node) => node.getBoundingClientRect().left);
  const before = await valueX();
  await toggle('rl');
  await toggle('algorithm');
  await toggle('data');
  await toggle('stages');
  await expect
    .poll(labels)
    .toEqual([
      'seed',
      'rl',
      'algorithm',
      'learning_rate',
      'actor_step_kl',
      'environment',
      'data',
      'stages',
      '[0]',
      '[1]',
      'size',
    ]);
  assert.equal(await valueX(), before);
  await expect(row('learning_rate').locator('.config-value')).toHaveText('0.0003');
  await expect(row('size').locator('.config-value')).toHaveText('[28, 8, 6]');
  await expect(row('rl').locator('.field-toggle')).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('button', { name: 'Collapse all' }).click();
  await expect.poll(labels).toEqual(['seed', 'rl', 'data']);
  await page.getByRole('button', { name: 'Expand all' }).click();
  await expect(row('limit')).toHaveCount(1);
  await page.getByRole('button', { name: 'Collapse all' }).click();

  // A search lists each nested match by its whole path.
  const search = page.getByRole('searchbox', { name: 'Search configuration' });
  await search.fill('Learning');
  await expect.poll(labels).toEqual(['rl.algorithm.learning_rate']);
  await expect(tree.locator('mark')).toHaveText('learning');
  await search.fill('gate');
  await expect.poll(labels).toEqual(['data.stages.0.gate', 'data.stages.1.gate']);
  await search.fill('no_such_key');
  await expect(page.getByText('No matching fields', { exact: true })).toBeVisible();

  // Pin a nested key from a search and a section from the tree.
  await search.fill('learning_rate');
  await page
    .getByRole('button', { name: 'Pin rl.algorithm.learning_rate for every run', exact: true })
    .click();
  await search.fill('');
  await toggle('rl');
  await page.getByRole('button', { name: 'Pin rl.environment for every run', exact: true }).click();
  const pinnedGroup = tree.locator('[role=rowgroup]').first();
  await expect
    .poll(() => tree.locator('.field-group').allTextContents())
    .toEqual(['Pinned', 'All fields']);
  await expect
    .poll(() => pinnedGroup.locator('.field-row .field-label').allTextContents())
    .toEqual(['rl.algorithm.learning_rate', 'rl.environment']);
  await expect
    .poll(async () => {
      const listed = (await (await fetch(`${origin}/api/views`)).json()).views;
      const pins = [];
      for (const view of listed.filter((view) => !view.run))
        pins.push((await (await fetch(`${origin}/api/views/${view.id}`)).json()).body.configPins);
      return pins;
    })
    .toEqual([['rl.algorithm.learning_rate', 'rl.environment']]);

  // Another run shows the same pins first; one it did not log is marked.
  await page.goto(`${origin}/test/fields/runs/other/config`);
  await expect
    .poll(() => pinnedGroup.locator('.field-row .field-label').allTextContents())
    .toEqual(['rl.algorithm.learning_rate', 'rl.environment']);
  await expect(pinnedGroup.locator('.field-missing')).toHaveText('Not logged in this run');
  // A pinned section opens on its own, without opening it in the tree below.
  await pinnedGroup.locator('.field-toggle').click();
  await expect(pinnedGroup.locator('.config-value')).toHaveText('1024');
  await expect(
    tree
      .locator('[role=rowgroup]')
      .nth(1)
      .locator('.field-row', { hasText: /^rl/ })
      .locator('.field-toggle'),
  ).toHaveAttribute('aria-expanded', 'false');
  // A pin inside another open pin shows in both places.
  await pinnedGroup
    .getByRole('button', { name: 'Pin rl.environment.total_envs for every run', exact: true })
    .click();
  await expect
    .poll(() => pinnedGroup.locator('.field-row .field-label').allTextContents())
    .toEqual([
      'rl.algorithm.learning_rate',
      'rl.environment',
      'total_envs',
      'rl.environment.total_envs',
    ]);
  await page.getByRole('button', { name: 'Expand all' }).click();
  await pinnedGroup
    .getByRole('button', { name: 'Unpin rl.environment.total_envs', exact: true })
    .first()
    .click();
  // A pinned field's unpin button leads its key, and a key that fits stays on one line.
  const lead = await pinnedGroup
    .locator('.field-row')
    .first()
    .evaluate((node) => {
      const pin = node.querySelector('.field-pin').getBoundingClientRect(),
        label = node.querySelector('.field-label').getBoundingClientRect();
      return { before: pin.right <= label.left, lines: Math.round(label.height / 20) };
    });
  assert.deepEqual(lead, { before: true, lines: 1 });
  // Only the Config tab keeps the scrollbar's room.
  const gutter = () =>
    page.locator('main').evaluate((node) => getComputedStyle(node).scrollbarGutter);
  await expect.poll(gutter).toBe('stable');
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await expect.poll(gutter).toBe('auto');
  await page.getByRole('tab', { name: 'Config', exact: true }).click();
  await page.getByRole('button', { name: 'Unpin rl.algorithm.learning_rate', exact: true }).click();
  await expect
    .poll(() => pinnedGroup.locator('.field-row .field-label').allTextContents())
    .toEqual(['rl.environment', 'total_envs']);

  assert.deepEqual(errors, []);
  console.log('run fields browser: config tree, search and workspace pins pass');
} finally {
  await browser?.close();
  await server?.app.close();
  await rm(directory, { recursive: true, force: true });
}
