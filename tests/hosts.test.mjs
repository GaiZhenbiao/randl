import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from '../backend/dist/server.js';
import { listen } from './helpers.mjs';

// The server's hosts and connectors, with synthetic hosts and a fake ssh.
async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'randl-hosts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const server = await createServer(directory, options);
  t.after(() => server.app.close());
  await server.db.call('upsert', { entity: 'e', project: 'p', name: 'seed', state: 'finished' });
  const call = async (name, payload = {}, status = 200) => {
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/tools/' + name,
      payload,
    });
    assert.equal(response.statusCode, status, name + ': ' + response.body);
    return response.json();
  };
  return { server, directory, call };
}
const running = (name, host, gpus) => ({
  entity: 'e',
  project: 'p',
  name,
  config: {
    lineage: {
      value: {
        compute: {
          host,
          gpu_count: gpus.length,
          segments: [
            { host, gpu_ids: gpus, gpu_count: gpus.length, from_update: 0, to_update: null },
          ],
        },
      },
    },
  },
});

test('hosts: listed from the GPU inventory, kept with their hostname and agent settings', async (t) => {
  const { call } = await fixture(t);
  await call('gpus_save', {
    project: 'e/p',
    host: 'gpu-a',
    gpus: [0, 1],
    model: 'L4',
    memory_gb: 24,
  });
  let { hosts, connectors_running } = await call('hosts_list');
  assert.equal(connectors_running, false);
  assert.deepEqual(
    hosts.map((host) => [host.name, host.hostname, host.projects, host.connector]),
    [['gpu-a', '', [{ project: 'e/p', gpus: 2 }], null]],
  );
  const saved = await call('host_save', {
    host: 'gpu-a',
    hostname: 'node-17.cluster',
    settings: { python: '/opt/venv/bin/python', checkout: '/srv/code' },
    note: 'rack 3',
    by: 'me',
  });
  assert.equal(saved.status, 'updated');
  assert.equal((await call('host_save', { host: 'gpu-a', note: 'rack 3' })).status, 'unchanged');
  // A host with no GPUs yet, and names that are not host names.
  assert.equal((await call('host_save', { host: 'gpu-b' })).status, 'created');
  assert.equal((await call('host_save', { host: 'bad name' }, 400)).code, 'HOST_NAME_INVALID');
  await call('host_save', { host: 'gpu-b', settings: { '': 'x' } }, 400);
  ({ hosts } = await call('hosts_list'));
  assert.deepEqual(
    hosts.map((host) => [host.name, host.hostname, host.settings, host.note]),
    [
      [
        'gpu-a',
        'node-17.cluster',
        { python: '/opt/venv/bin/python', checkout: '/srv/code' },
        'rack 3',
      ],
      ['gpu-b', '', {}, ''],
    ],
  );
  // The agent's heartbeat: recorded, never for an unknown host.
  assert.equal((await call('host_heartbeat', { host: 'gpu-z' }, 404)).code, 'HOST_UNKNOWN');
  await call('host_heartbeat', { host: 'gpu-a', version: '1.2', free_gpus: [1], by: 'agent' });
  ({ hosts } = await call('hosts_list'));
  assert.deepEqual(
    [hosts[0].heartbeat.version, hosts[0].heartbeat.free_gpus, hosts[0].heartbeat.by],
    ['1.2', [1], 'agent'],
  );
});

test('hosts: GPUs and hosts a running run or a claimed plan holds cannot be removed', async (t) => {
  const { server, call } = await fixture(t);
  await call('gpus_save', { project: 'e/p', host: 'gpu-a', gpus: [0, 1, 2, 3], memory_gb: 24 });
  await server.db.call('upsert', running('by-hand', 'gpu-a', [3]));
  await call('plan_save', { project: 'e/p', id: 'p1', resources: { gpus: 2 } });
  const claim = await call('plan_claim', {
    project: 'e/p',
    host: 'gpu-a',
    free_gpus: [0, 1, 2],
    by: 'agent',
  });
  assert.deepEqual(claim.gpu_ids, [0, 1]);
  const refused = await call('gpus_delete', { project: 'e/p', host: 'gpu-a', gpus: [1, 2] }, 409);
  assert.equal(refused.code, 'GPU_IN_USE');
  assert.equal(refused.params.gpus, '1');
  assert.equal(refused.params.holders, 'p1');
  assert.equal(
    (
      await call(
        'gpus_save',
        { project: 'e/p', host: 'gpu-a', gpus: [0, 1, 2], replace: true },
        409,
      )
    ).params.holders,
    'by-hand',
  );
  assert.equal((await call('host_delete', { host: 'gpu-a' }, 409)).code, 'GPU_IN_USE');
  // A free GPU goes; the rest stay.
  assert.equal(
    (await call('gpus_delete', { project: 'e/p', host: 'gpu-a', gpus: [2] })).removed,
    1,
  );
  // Once the claim is given back and the run ends, the host can go with its GPUs.
  await call('plan_save', { project: 'e/p', id: 'p1', status: 'planned' });
  await server.db.call('upsert', { ...running('by-hand', 'gpu-a', [3]), state: 'finished' });
  const removed = await call('host_delete', { host: 'gpu-a', by: 'me' });
  assert.deepEqual([removed.status, removed.gpus], ['deleted', 3]);
  assert.deepEqual((await call('gpus_list', { project: 'e/p' })).hosts, []);
});

test('hosts: a rename moves randl records to the new name and keeps the old one as an alias', async (t) => {
  const { server, call } = await fixture(t);
  await call('gpus_save', { project: 'e/p', host: 'old-a', gpus: [0, 1, 2, 3], memory_gb: 24 });
  await call('gpus_save', { project: 'e/p', host: 'gpu-b', gpus: [0], memory_gb: 24 });
  await call('plan_save', { project: 'e/p', id: 'p1', resources: { gpus: 1, hosts: ['old-a'] } });
  await call('plan_save', {
    project: 'e/p',
    id: 'p2',
    resources: { gpus: 1, hosts: ['old-a', 'gpu-b'] },
  });
  await call('plan_claim', { project: 'e/p', host: 'old-a', free_gpus: [0], by: 'agent' });
  await call('study_save', {
    project: 'e/p',
    id: 'i1',
    title: 'Study',
    draft: { resources: { gpus: 1, hosts: ['old-a'] } },
  });
  await call('connector_save', { host: 'old-a', destination: 'user@node-a' });
  // A run that logged the old name keeps it.
  await server.db.call('upsert', running('legacy', 'old-a', [3]));
  assert.equal(
    (await call('host_save', { host: 'old-a', rename_to: 'gpu-b' }, 400)).code,
    'HOST_NAME_IN_USE',
  );
  const renamed = await call('host_save', { host: 'old-a', rename_to: 'gpu-a', by: 'me' });
  assert.equal(renamed.renamed_from, 'old-a');
  assert.deepEqual(renamed.host.aliases, ['old-a']);
  const { plans } = await call('plans_list', { project: 'e/p' });
  const byId = Object.fromEntries(plans.map((plan) => [plan.id, plan]));
  assert.deepEqual(byId.p1.allocation.host, 'gpu-a');
  assert.deepEqual(byId.p1.claim.host, 'gpu-a');
  assert.deepEqual(byId.p2.resources.hosts, ['gpu-a', 'gpu-b']);
  const { studies } = await call('studies_list', { project: 'e/p' });
  assert.deepEqual(studies[0].draft.resources.hosts, ['gpu-a']);
  assert.equal((await call('connector_list')).connectors[0].host, 'gpu-a');
  // The run that logged old-a holds GPU 3 of gpu-a.
  const gpus = (await call('gpus_list', { project: 'e/p' })).hosts.find(
    (host) => host.host === 'gpu-a',
  );
  assert.deepEqual(
    gpus.gpus.map((gpu) => gpu.holder?.name ?? null),
    ['p1', null, null, 'legacy'],
  );
  // Agents still using the old name are understood.
  const claim = await call('plan_claim', {
    project: 'e/p',
    host: 'old-a',
    free_gpus: [1, 3],
    by: 'agent',
  });
  assert.deepEqual([claim.host, claim.gpu_ids, claim.plan.id], ['gpu-a', [1], 'p2']);
  await call('gpus_save', { project: 'e/p', host: 'old-a', gpus: [4] });
  await call('host_heartbeat', { host: 'old-a', version: '2' });
  const { hosts } = await call('hosts_list');
  assert.deepEqual(
    hosts.map((host) => [host.name, host.projects[0]?.gpus, host.heartbeat?.version ?? null]),
    [
      ['gpu-a', 5, '2'],
      ['gpu-b', 1, null],
    ],
  );
  // The timeline places the run on gpu-a.
  const occupancy = await call('project_occupancy', { project: 'e/p' });
  assert.deepEqual(
    occupancy.hosts.map((host) => host.host),
    ['gpu-a', 'gpu-b'],
  );
  // Plans and connectors named by the old name mean the host.
  await call('plan_save', { project: 'e/p', id: 'p3', resources: { gpus: 1, hosts: ['old-a'] } });
  assert.deepEqual(
    (await call('plans_list', { project: 'e/p' })).plans.find((plan) => plan.id === 'p3').resources
      .hosts,
    ['gpu-a'],
  );
  assert.equal((await call('connector_restart', { host: 'old-a' }, 409)).code, 'CONNECTORS_OFF');
  // Renaming back takes the alias off.
  const back = await call('host_save', { host: 'gpu-a', rename_to: 'old-a' });
  assert.deepEqual(back.host.aliases, ['gpu-a']);
});

test('connectors: validated, listed off on a server that runs none', async (t) => {
  const { call } = await fixture(t);
  await call('host_save', { host: 'gpu-a' });
  assert.equal(
    (await call('connector_save', { host: 'gpu-z', destination: 'node' }, 404)).code,
    'HOST_UNKNOWN',
  );
  assert.equal(
    (await call('connector_save', { host: 'gpu-a' }, 400)).code,
    'CONNECTOR_DESTINATION_REQUIRED',
  );
  // Nothing ssh could read as an option or a second argument.
  for (const destination of ['-oProxyCommand=touch x', 'user@node -R1:2', 'a b', '@node'])
    await call('connector_save', { host: 'gpu-a', destination }, 400);
  for (const remote_bind of ['127.0.0.1; rm', '-x', 'node:1/2'])
    await call('connector_save', { host: 'gpu-a', destination: 'node', remote_bind }, 400);
  const saved = await call('connector_save', {
    host: 'gpu-a',
    destination: 'user@node-a',
    by: 'me',
  });
  assert.equal(saved.status, 'created');
  assert.deepEqual(
    [
      saved.connector.remote_bind,
      saved.connector.remote_port,
      saved.connector.check_seconds,
      saved.connector.failures,
      saved.connector.enabled,
      saved.state.status,
    ],
    ['127.0.0.1', null, 40, 3, true, 'off'],
  );
  const { connectors, connectors_running } = await call('connector_list');
  assert.deepEqual([connectors_running, connectors[0].state.status], [false, 'off']);
  assert.equal((await call('connector_restart', { host: 'gpu-a' }, 409)).code, 'CONNECTORS_OFF');
  assert.equal((await call('connector_delete', { host: 'gpu-a' })).status, 'deleted');
  // The in-app assistant cannot reach them.
  const { toolCatalog } = await import('../backend/dist/tools.js');
  for (const name of [
    'hosts_list',
    'host_save',
    'host_delete',
    'host_heartbeat',
    'connector_list',
    'connector_save',
    'connector_delete',
    'connector_restart',
  ])
    assert.equal(toolCatalog.find((tool) => tool.name === name).agent, false, name);
});

// A stand-in for ssh: the tunnel runs (or fails to bind its remote port) as mode.json says, and a
// check succeeds or fails as it says; every call is logged with its arguments.
async function fakeSsh(directory) {
  const path = join(directory, 'fake-ssh.mjs');
  await writeFile(
    path,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const here = ${JSON.stringify(directory)};
const args = process.argv.slice(2);
appendFileSync(here + '/calls.log', JSON.stringify({ pid: process.pid, args }) + '\\n');
const mode = JSON.parse(readFileSync(here + '/mode.json', 'utf8'));
if (args.includes('-N')) {
  if (mode.tunnel === 'port-in-use') {
    console.error('Error: remote port forwarding failed for listen port 1');
    process.exit(255);
  }
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000);
} else if (mode.check === 'slow') setTimeout(() => process.exit(7), 1500);
else process.exit({ ok: 0, nocurl: 127 }[mode.check] ?? 7);
`,
  );
  await chmod(path, 0o755);
  const mode = (value) => writeFile(join(directory, 'mode.json'), JSON.stringify(value));
  await mode({ tunnel: 'run', check: 'ok' });
  const calls = async () =>
    (await readFile(join(directory, 'calls.log'), 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  return { path, mode, calls };
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(check, what, timeout = 8000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw Error('Timed out waiting for ' + what);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('connectors: the server keeps a tunnel up, restarts it after failed checks and stops only its own ssh', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'randl-fake-ssh-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const ssh = await fakeSsh(scratch);
  let local = true;
  const { server, call, directory } = await fixture(t, {
    connectors: {
      ssh: ssh.path,
      firstCheck: 50,
      checkInterval: 100,
      backoffMin: 100,
      backoffMax: 400,
      localCheck: async () => local,
    },
  });
  const url = await listen(server);
  const port = Number(new URL(url).port);
  await call('host_save', { host: 'gpu-a' });
  await call('connector_save', { host: 'gpu-a', destination: 'user@node-a', failures: 2 });
  const state = async () => (await call('connector_list')).connectors[0].state;
  const up = await until(async () => {
    const value = await state();
    return value.status === 'up' && value;
  }, 'the tunnel to come up');
  assert.ok(alive(up.pid));
  const [tunnel] = (await ssh.calls()).filter((item) => item.args.includes('-N'));
  assert.deepEqual(tunnel.args.slice(-4), [
    '-R',
    `127.0.0.1:${port}:127.0.0.1:${port}`,
    '--',
    'user@node-a',
  ]);
  for (const option of [
    'BatchMode=yes',
    'ExitOnForwardFailure=yes',
    'ServerAliveInterval=15',
    'ControlPath=none',
  ])
    assert.ok(tunnel.args.includes(option), option);
  assert.ok(!tunnel.args.includes('ClearAllForwardings=yes'));
  const check = (await ssh.calls()).find((item) => !item.args.includes('-N'));
  for (const option of ['BatchMode=yes', 'ControlPath=none', 'ClearAllForwardings=yes'])
    assert.ok(check.args.includes(option), option);
  assert.deepEqual(check.args.slice(-3), [
    '--',
    'user@node-a',
    `curl -sS -m 5 -o /dev/null http://127.0.0.1:${port}/api/health`,
  ]);
  // Checks that fail while this server does not answer locally are not counted.
  local = false;
  await ssh.mode({ tunnel: 'run', check: 'fail' });
  await until(
    async () => (await state()).log.some((line) => /not counted/.test(line.text)),
    'an uncounted check',
  );
  assert.equal((await state()).pid, up.pid);
  // Counted failures restart the tunnel: a new ssh, the old one stopped.
  local = true;
  const restarted = await until(async () => {
    const value = await state();
    return value.pid && value.pid !== up.pid && value;
  }, 'a restart');
  assert.ok(restarted.restarts >= 1);
  await until(() => !alive(up.pid), 'the old ssh to exit');
  await ssh.mode({ tunnel: 'run', check: 'ok' });
  const again = await until(async () => {
    const value = await state();
    return value.status === 'up' && value;
  }, 'up again');
  // Restart on request.
  const asked = await call('connector_restart', { host: 'gpu-a', by: 'me' });
  assert.equal(asked.status, 'restarted');
  await until(() => !alive(again.pid), 'the restarted ssh to exit');
  // A remote port someone else holds: failing, retried after a backoff.
  await ssh.mode({ tunnel: 'port-in-use', check: 'ok' });
  await call('connector_restart', { host: 'gpu-a' });
  const failing = await until(async () => {
    const value = await state();
    return (
      value.status === 'failing' && value.problem === 'port_in_use' && value.next_attempt && value
    );
  }, 'a port-in-use failure');
  assert.equal(failing.pid, null);
  // Disabled: stopped, no ssh left.
  await ssh.mode({ tunnel: 'run', check: 'ok' });
  const current = await until(async () => (await state()).pid, 'a running ssh again');
  await call('connector_save', { host: 'gpu-a', enabled: false });
  assert.equal((await state()).status, 'stopped');
  await until(() => !alive(current), 'the disabled ssh to exit');
  // Enabled again, then the server shuts down: its ssh goes with it.
  await call('connector_save', { host: 'gpu-a', enabled: true });
  const last = await until(async () => (await state()).pid, 'the tunnel to start');
  const recorded = JSON.parse(await readFile(join(directory, 'connectors.pids.json'), 'utf8'));
  assert.deepEqual(
    [recorded.server, recorded.running.map((item) => item.pid)],
    [process.pid, [last]],
  );
  await server.app.close();
  assert.equal(alive(last), false);
});

test('connectors: on a server with an API key, a 401 counts as an answer; a host without curl restarts nothing', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'randl-fake-ssh-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const ssh = await fakeSsh(scratch);
  const key = 'k'.repeat(48);
  const { server } = await fixture(t, {
    apiKey: key,
    connectors: { ssh: ssh.path, firstCheck: 50, checkInterval: 100, backoffMin: 100 },
  });
  await listen(server);
  const call = async (name, payload = {}) =>
    (
      await server.app.inject({
        method: 'POST',
        url: '/api/tools/' + name,
        headers: { authorization: 'Bearer ' + key },
        payload,
      })
    ).json();
  await call('host_save', { host: 'gpu-a' });
  await call('connector_save', { host: 'gpu-a', destination: 'node-a', failures: 2 });
  const state = async () => (await call('connector_list')).connectors[0].state;
  const up = await until(async () => {
    const value = await state();
    return value.status === 'up' && value;
  }, 'up');
  // No curl on the host: the check says nothing about the tunnel.
  await ssh.mode({ tunnel: 'run', check: 'nocurl' });
  await until(async () => (await state()).problem === 'check_unavailable', 'check_unavailable');
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual([(await state()).pid, (await state()).restarts], [up.pid, 0]);
  // The local check reaches this server although it answers 401, so failures count.
  await ssh.mode({ tunnel: 'run', check: 'fail' });
  await until(async () => (await state()).restarts > 0, 'a counted restart');
});

test('connectors: a check still running when its ssh exits says nothing about the next ssh', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'randl-fake-ssh-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const ssh = await fakeSsh(scratch);
  const { server, call } = await fixture(t, {
    connectors: {
      ssh: ssh.path,
      firstCheck: 50,
      checkInterval: 100,
      backoffMin: 100,
      localCheck: async () => true,
    },
  });
  await listen(server);
  await call('host_save', { host: 'gpu-a' });
  await call('connector_save', { host: 'gpu-a', destination: 'node-a', failures: 1 });
  const state = async () => (await call('connector_list')).connectors[0].state;
  const checks = async () => (await ssh.calls()).filter((item) => !item.args.includes('-N'));
  const first = await until(async () => {
    const value = await state();
    return value.status === 'up' && value;
  }, 'up');
  // A slow check is under way when the ssh dies (as in an outage).
  await ssh.mode({ tunnel: 'run', check: 'slow' });
  const before = (await checks()).length;
  await until(async () => (await checks()).length > before, 'a slow check to start');
  process.kill(first.pid, 'SIGKILL');
  await ssh.mode({ tunnel: 'run', check: 'ok' });
  const second = await until(async () => {
    const value = await state();
    return value.status === 'up' && value.pid && value.pid !== first.pid && value;
  }, 'the next ssh to come up');
  // The slow check has ended by now; its failure was the first ssh's, so the next one stays.
  await new Promise((resolve) => setTimeout(resolve, 1800));
  const after = await state();
  assert.deepEqual([after.status, after.pid, after.restarts], ['up', second.pid, second.restarts]);
  assert.ok(!after.log.some((line) => /Check failed/.test(line.text)), JSON.stringify(after.log));
  // Its ssh and checks stop before the fake ssh's directory is removed.
  await server.app.close();
});

test(
  'connectors: a server stops the tunnels a killed server left behind, and nothing else',
  { skip: process.platform !== 'linux' && 'reads /proc' },
  async (t) => {
    const scratch = await mkdtemp(join(tmpdir(), 'randl-fake-ssh-'));
    t.after(() => rm(scratch, { recursive: true, force: true }));
    const ssh = await fakeSsh(scratch);
    const directory = await mkdtemp(join(tmpdir(), 'randl-hosts-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const args = ['-N', '-R', '127.0.0.1:1:127.0.0.1:1', '--', 'node-a'];
    const orphan = spawn(ssh.path, args, { stdio: 'ignore' }),
      other = spawn(ssh.path, [...args, 'x'], { stdio: 'ignore' });
    t.after(() => {
      orphan.kill('SIGKILL');
      other.kill('SIGKILL');
    });
    await until(async () => (await ssh.calls()).length === 2, 'the processes to start');
    const dead = spawn(process.execPath, ['-e', '']);
    await new Promise((resolve) => dead.on('exit', resolve));
    // The recorded command line, as /proc shows it: node runs the fake ssh script.
    const line = (await readFile(`/proc/${orphan.pid}/cmdline`, 'utf8')).split('\0').slice(0, -1);
    await writeFile(
      join(directory, 'connectors.pids.json'),
      JSON.stringify({
        server: dead.pid,
        running: [
          { pid: orphan.pid, args: line },
          { pid: other.pid, args: line },
        ],
      }),
    );
    const server = await createServer(directory, { connectors: { ssh: ssh.path } });
    t.after(() => server.app.close());
    await listen(server);
    await until(() => !alive(orphan.pid), 'the orphan to stop');
    assert.ok(alive(other.pid));
  },
);
