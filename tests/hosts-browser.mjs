import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect as baseExpect } from '@playwright/test';
import { createServer } from '../backend/dist/server.js';
import { launchBrowser, listen } from './helpers.mjs';
// Hosts and GPUs, from the Plans page and App settings, on a synthetic server whose connectors
// run a stand-in for ssh: add a host, add GPUs as a range, edit and remove them (not one a run
// holds), set the hostname and agent settings, rename the host, add a connector and see it come
// up, stop it, and delete the host.
const expect = baseExpect.configure({ timeout: 10000 });
const directory = await mkdtemp(join(tmpdir(), 'randl-hosts-browser-'));
const ssh = join(directory, 'ssh.mjs');
await writeFile(
  ssh,
  `#!/usr/bin/env node
if (process.argv.includes('-N')) {
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000);
} else process.exit(0);
`,
);
await chmod(ssh, 0o755);
let server, browser;
const checks = [],
  errors = [];
try {
  server = await createServer(join(directory, 'data'), {
    connectors: { ssh, firstCheck: 200 },
  });
  const origin = await listen(server);
  const call = (name, payload) => server.tools.execute(name, payload);
  await call('project_create', { id: 'test/hosts', name: 'Hosts' });
  const busy = await server.db.call('upsert', {
    entity: 'test',
    project: 'hosts',
    name: 'busy_run',
    state: 'running',
    config: {
      lineage: {
        value: {
          compute: {
            host: 'gpu-a',
            gpu_count: 1,
            segments: [{ host: 'gpu-a', gpu_ids: [0], gpu_count: 1, from_update: 0 }],
          },
        },
      },
    },
  });

  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', (error) => errors.push(error.message));
  // The refused delete below answers 409 on purpose; the browser logs it.
  page.on(
    'console',
    (message) =>
      message.type() === 'error' &&
      !message.text().includes('status of 409') &&
      errors.push(message.text()),
  );
  await page.goto(origin + '/test/hosts/plans');
  await page.getByRole('button', { name: 'Hosts', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Hosts and GPUs' });
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText('No hosts yet.');

  // A new host, then GPUs 0-3 as one range.
  await drawer.getByLabel('New host').fill('bad name');
  await drawer.getByRole('button', { name: 'Add host' }).click();
  await expect(drawer).toContainText('Use letters, digits, dots');
  await drawer.getByLabel('New host').fill('gpu-a');
  await drawer.getByRole('button', { name: 'Add host' }).click();
  const card = drawer.locator('.host-card').filter({ hasText: 'gpu-a' });
  await expect(card.locator('.host-card-head')).toHaveAttribute('aria-expanded', 'true');
  await card.getByLabel('GPU indices').fill('0-3');
  await card.getByRole('combobox', { name: 'Model' }).fill('L4');
  await card.locator('.host-gpu-add').getByLabel('Memory (GB)').fill('24');
  await card.getByRole('button', { name: 'Add 4 GPUs' }).click();
  await expect(card.locator('.host-gpu-row:not(.host-gpu-heads)')).toHaveCount(4);
  // The GPU the running run logs is held: it shows the run and cannot be removed.
  const held = card.locator('.host-gpu-row').filter({ has: page.getByLabel('Model of GPU 0') });
  await expect(held.locator('.run-label')).toContainText('busy_run');
  await expect(held.getByRole('button', { name: /Held by busy_run/ })).toBeDisabled();
  checks.push('A host is added and gets GPUs 0-3 as a range; a GPU a run holds names the run');

  // Edits in place, saved together; a free GPU removed; reserved shows on the strip.
  await card.getByLabel('Note on GPU 3').fill('display');
  await card.getByLabel('GPU 3 can be given to plans').uncheck({ force: true });
  await card.getByRole('button', { name: 'Save 1 GPU' }).click();
  await expect(card.locator('.host-card-gpus .gpu-cell.state-reserved')).toHaveText('3');
  await card.getByRole('button', { name: 'Remove GPU 2' }).click();
  await expect(card.locator('.host-gpu-row:not(.host-gpu-heads)')).toHaveCount(3);
  const gpus = (await call('gpus_list', { project: 'test/hosts' })).hosts[0].gpus;
  assert.deepEqual(
    gpus.map((gpu) => [gpu.gpu, gpu.model, gpu.memory_gb, gpu.allowed, gpu.note]),
    [
      [0, 'L4', 24, true, ''],
      [1, 'L4', 24, true, ''],
      [3, 'L4', 24, false, 'display'],
    ],
  );
  // The Plans page strip follows.
  await expect(page.locator('.gpu-strip .gpu-host')).toContainText('gpu-a');
  checks.push('GPU edits save together, a free GPU is removed, and the queue strip follows');

  // Hostname and agent settings; a duplicate key is caught before saving.
  await card.getByLabel('Hostname').fill('node-a.example');
  await card.getByRole('button', { name: 'Add setting' }).click();
  await card.getByRole('textbox', { name: 'Key' }).first().fill('python');
  await card.getByRole('textbox', { name: 'Value' }).first().fill('/opt/venv/bin/python');
  await card.getByRole('button', { name: 'Add setting' }).click();
  await card.locator('.host-setting-row').nth(1).getByRole('textbox').first().fill('python');
  await expect(card).toContainText('Each key can appear once.');
  await expect(card.getByRole('button', { name: 'Save host' })).toBeDisabled();
  await card.getByRole('button', { name: 'Remove setting python' }).nth(1).click();
  await card.getByRole('button', { name: 'Save host' }).click();
  await expect(card.locator('.host-card-title')).toContainText('node-a.example');
  // A rename keeps the old name as an alias.
  await card.getByLabel('Name', { exact: true }).fill('gpu-north');
  await card.getByRole('button', { name: 'Save host' }).click();
  const renamed = drawer.locator('.host-card').filter({ hasText: 'gpu-north' });
  await expect(renamed).toContainText('Also known as gpu-a');
  const [host] = (await call('hosts_list', {})).hosts;
  assert.deepEqual(
    [host.name, host.hostname, host.settings, host.aliases],
    ['gpu-north', 'node-a.example', { python: '/opt/venv/bin/python' }, ['gpu-a']],
  );
  await expect(renamed.locator('.host-gpu-row').filter({ hasText: 'busy_run' })).toHaveCount(1);
  checks.push('Hostname and agent settings save; a rename keeps the old name as an alias');

  // A connector: an invalid destination is caught, a valid one comes up; stop and start it.
  await renamed.getByLabel('SSH destination').fill('-oProxyCommand=x');
  await expect(renamed).toContainText('Use an SSH config alias');
  await expect(renamed.getByRole('button', { name: 'Add connector' })).toBeDisabled();
  await renamed.getByLabel('SSH destination').fill('trainer@node-a');
  await renamed.getByRole('button', { name: 'Add connector' }).click();
  await expect(renamed.locator('.connector-state')).toContainText('Up', { timeout: 15000 });
  await expect(renamed.locator('.host-card-head')).toContainText('Up');
  await renamed.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(renamed.locator('.connector-state')).toContainText('Stopped');
  await renamed.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(renamed.locator('.connector-state')).toContainText('Up', { timeout: 15000 });
  await renamed.locator('.connector-log summary').click();
  await expect(renamed.locator('.connector-log')).toContainText('trainer@node-a');
  checks.push('A connector is checked, saved, comes up, and stops and starts');

  // App settings lists the same hosts with the project's GPUs.
  await page.goto(origin + '/?page=app-settings');
  await page.getByRole('tab', { name: 'Hosts' }).click();
  const settings = page.locator('.hosts-settings');
  await expect(settings.getByLabel('Project whose GPUs are shown')).toHaveValue('test/hosts');
  await expect(settings.locator('.host-card')).toContainText('3 GPUs');
  await expect(settings.locator('.host-card')).toContainText('Up');
  checks.push('App settings shows the same hosts and connector state');

  // Deleting is refused while the run holds a GPU, then goes through once it ends.
  await settings.getByRole('button', { name: /^gpu-north/ }).click();
  await settings.getByRole('button', { name: 'Delete host' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete host' }).click();
  await expect(settings).toContainText('gpu-north GPU 0 is held by busy_run');
  await server.db.call('upsert', {
    ...{ entity: 'test', project: 'hosts', name: 'busy_run' },
    state: 'finished',
  });
  await settings.getByRole('button', { name: 'Delete host' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete host' }).click();
  await expect(settings).toContainText('No hosts yet.');
  assert.deepEqual((await call('connector_list', {})).connectors, []);
  checks.push('Deleting a host is refused while a run holds its GPUs, then removes it all');

  assert.ok(busy.id);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ checks }, null, 2));
} finally {
  await browser?.close();
  await server?.app.close();
  await rm(directory, { recursive: true, force: true });
}
