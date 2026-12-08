import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect as baseExpect } from '@playwright/test';
import { createServer } from '../backend/dist/server.js';
import { launchBrowser, listen } from './helpers.mjs';
// The run page's Config and Summary search: a nested key is found by any part of its dotted
// path and shown as its own row, a matching branch shows whole, and clearing the search
// restores the top-level fields.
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

  assert.deepEqual(errors, []);
  console.log('run fields browser: nested config and summary search pass');
} finally {
  await browser?.close();
  await server?.app.close();
  await rm(directory, { recursive: true, force: true });
}
