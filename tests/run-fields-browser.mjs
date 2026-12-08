import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect as baseExpect } from '@playwright/test';
import { createServer } from '../backend/dist/server.js';
import { launchBrowser, listen } from './helpers.mjs';
// The run page's Config and Summary search: a nested key is found by any part of its dotted
// path and shown as its own row, a matching branch shows whole, and clearing the search
// restores the top-level fields. A config key pinned on one run is saved on the workspace view
// and shows first on every run's Config tab, marked when that run did not log it.
const expect = baseExpect.configure({ timeout: 10000 });
const directory = await mkdtemp(join(tmpdir(), 'randl-run-fields-browser-'));
let server, browser;
const errors = [];
try {
  server = await createServer(directory);
  const origin = await listen(server);
  const run = await server.db.call('upsert', {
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
    },
  });
  await server.db.call('ingest', run.id, {
    files: {
      'wandb-summary.json': {
        offset: 0,
        content: [JSON.stringify({ audit: { navigation: { success: 0.75 } } })],
      },
    },
    complete: true,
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
  const rowNames = () =>
    page.locator('.metadata-section:visible tbody .metadata-key').allTextContents();

  await page.goto(`${origin}/test/fields/runs/nested`);
  await page.getByRole('tab', { name: 'Config', exact: true }).click();
  const search = page.getByRole('searchbox', { name: 'Search configuration' });
  await expect(page.locator('.metadata-section:visible tbody tr')).toHaveCount(2);
  assert.deepEqual((await rowNames()).sort(), ['rl', 'seed']);

  await search.fill('Learning');
  await expect(page.locator('.metadata-section:visible tbody tr')).toHaveCount(1);
  assert.deepEqual(await rowNames(), ['rl.algorithm.learning_rate']);
  await expect(page.locator('.metadata-section:visible tbody .metadata-scalar')).toHaveText(
    '0.0003',
  );

  await search.fill('algorithm');
  await expect(page.locator('.metadata-section:visible tbody tr')).toHaveCount(1);
  assert.deepEqual(await rowNames(), ['rl.algorithm']);

  await search.fill('no_such_key');
  await expect(page.getByText('No matching fields', { exact: true })).toBeVisible();

  await search.fill('');
  await expect(page.locator('.metadata-section:visible tbody tr')).toHaveCount(2);

  await page.getByRole('tab', { name: 'Summary', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Search summary' }).fill('success');
  await expect(page.locator('.metadata-section:visible tbody tr')).toHaveCount(1);
  assert.deepEqual(await rowNames(), ['audit.navigation.success']);

  // Pin two nested keys on this run; the second run shows both first, one of them unlogged.
  await page.getByRole('tab', { name: 'Config', exact: true }).click();
  for (const key of ['rl.algorithm.learning_rate', 'rl.environment.total_envs']) {
    await search.fill(key);
    await expect(page.locator('.metadata-section:visible tbody tr')).toHaveCount(1);
    await page.getByRole('button', { name: `Pin ${key} for every run`, exact: true }).click();
    await expect(page.getByRole('button', { name: `Unpin ${key}`, exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  }
  await search.fill('');
  await expect
    .poll(rowNames)
    .toEqual(['rl.algorithm.learning_rate', 'rl.environment.total_envs', 'seed', 'rl']);
  await expect
    .poll(async () => {
      const listed = (await (await fetch(`${origin}/api/views`)).json()).views;
      const bodies = [];
      for (const view of listed.filter((view) => !view.run))
        bodies.push((await (await fetch(`${origin}/api/views/${view.id}`)).json()).body.configPins);
      return bodies;
    })
    .toEqual([['rl.algorithm.learning_rate', 'rl.environment.total_envs']]);

  await page.goto(`${origin}/test/fields/runs/other/config`);
  await expect
    .poll(rowNames)
    .toEqual(['rl.algorithm.learning_rate', 'rl.environment.total_envs', 'seed', 'rl']);
  const first = page.locator('.metadata-section:visible tbody tr').first();
  await expect(first.locator('.metadata-missing')).toHaveText('Not logged in this run');
  await expect(
    page.locator('.metadata-section:visible tbody tr').nth(1).locator('.metadata-scalar'),
  ).toHaveText('1024');

  // Unpinning on the second run removes the pin from the workspace.
  await page.getByRole('button', { name: 'Unpin rl.algorithm.learning_rate', exact: true }).click();
  await expect.poll(rowNames).toEqual(['rl.environment.total_envs', 'seed', 'rl']);

  // A section inside the config tree is pinnable at any depth, from its own pin button.
  const tree = (name) =>
    page.locator('.metadata-section:visible tbody tr', {
      has: page.locator('.metadata-key', { hasText: new RegExp(`^${name}$`) }),
    });
  await tree('rl').locator('summary').first().click();
  await page.getByRole('button', { name: 'Pin rl.environment for every run', exact: true }).click();
  await expect
    .poll(rowNames)
    .toEqual(['rl.environment.total_envs', 'rl.environment', 'seed', 'rl']);
  await page.goto(`${origin}/test/fields/runs/nested/config`);
  await expect
    .poll(rowNames)
    .toEqual(['rl.environment.total_envs', 'rl.environment', 'seed', 'rl']);
  await tree('rl').locator('summary').first().click();
  await tree('rl').locator('.metadata-tree .metadata-tree summary').first().click();
  await page
    .getByRole('button', { name: 'Pin rl.algorithm.actor_step_kl for every run', exact: true })
    .click();
  await expect
    .poll(rowNames)
    .toEqual([
      'rl.environment.total_envs',
      'rl.environment',
      'rl.algorithm.actor_step_kl',
      'seed',
      'rl',
    ]);
  // The nested pin shows as pinned inside the tree too, and unpins from there.
  await expect(
    tree('rl').getByRole('button', { name: 'Unpin rl.environment', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await tree('rl').getByRole('button', { name: 'Unpin rl.environment', exact: true }).click();
  await expect
    .poll(rowNames)
    .toEqual(['rl.environment.total_envs', 'rl.algorithm.actor_step_kl', 'seed', 'rl']);
  // Pins are for config only.
  await page.goto(`${origin}/test/fields/runs/nested/summary`);
  await expect(page.locator('.metadata-section:visible .metadata-pin')).toHaveCount(0);

  assert.deepEqual(errors, []);
  console.log('run fields browser: nested search and workspace config pins pass');
} finally {
  await browser?.close();
  await server?.app.close();
  await rm(directory, { recursive: true, force: true });
}
